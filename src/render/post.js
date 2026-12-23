// The film-grade post chain. Feature 'post': last in init order, owns ctx.renderFrame.
//
// Everything up to the tone curve is scene-linear HDR:
//
//   scene pass (MRT: output, normal, velocity for temporal AA), rendered at ctx.renderScale of the canvas
//     -> [screen-space AO / GI / SSR slot, next phase]
//     -> volumetrics composite (ctx.api.volumetrics.build, optional)
//     -> temporal AA on ultra (TRAA at scale 1, TAAU below 1)
//     -> bloom pyramid: 13-tap downsamples, tent upsamples, no threshold, energy conserving mix(scene, bloom, k)
//     -> halation (red-orange, from two pyramid levels) and a hand-built anamorphic streak (horizontal blur chain)
//     -> lens: radial chromatic aberration, sharpen on upscale, vignette
//     -> exposure: ctx.u.exposure x photo-mode bias x auto adaptation clamped to +/- 1 EV (1 pixel ping-pong)
//     -> grade (saturation, split tone) -> filmic curve with a real toe and a display-peak parameter (HDR canvas)
//   display-referred from here:
//     -> sRGB encode -> FXAA when there is no temporal AA -> film grain (luminance weighted) -> dither
//
// URL parameters (for captures and for trying things on a real GPU):
//   postview=<name>   start in a debug view (see DEBUG_VIEWS)       split=0..1   ctx.u.xraySplit (default 1 with postview)
//   aa=traa|taau|fxaa|none   override the tier's anti-aliasing      peak=4       HDR peak as a multiple of SDR white
//   postbreak=<stage>|all|shader   make a stage fail on purpose, to see the degrade path
//   pp=bloom:0.1,grain:0   set scalar parameters                    postoff=streak,grain   switch parts off
//
// The canvas stays at native pixel ratio while this feature runs: main.js multiplies the pixel ratio by
// ctx.renderScale, and this feature puts it back (on the 'resize' event) and applies the scale to the scene pass
// instead, so the HUD, the grain and the final lens pass stay sharp and the upscale is ours to sharpen.

import { fxaa } from 'three/addons/tsl/display/FXAANode.js'
import { taau } from 'three/addons/tsl/display/TAAUNode.js'
import { traa } from 'three/addons/tsl/display/TRAANode.js'
import {
    clamp,
    packNormalToRGB,
    dot,
    exp,
    exp2,
    float,
    floor,
    Fn,
    length,
    fract,
    log2,
    luminance,
    max,
    min,
    mix,
    mrt,
    normalView,
    output,
    pass,
    pow,
    rtt,
    screenCoordinate,
    screenUV,
    select,
    smoothstep,
    sRGBTransferOETF,
    step,
    texture,
    uniform,
    uv,
    vec2,
    vec3,
    vec4,
    velocity,
    wgslFn,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

import { canvasPixelRatio } from '../core/tiers.js'
import { createRenderGuard, restoreCanvasDepth } from './renderer.js'

export const DEBUG_VIEWS = ['final', 'no-post', 'normals', 'depth', 'bloom', 'volumetrics', 'streak', 'zones']
const PARTS = [
    'bloom',
    'halation',
    'streak',
    'aberration',
    'vignette',
    'grain',
    'grade',
    'autoExposure',
    'volumetrics',
    'sharpen',
    'aa',
]

// Auto exposure (research/art-direction.md section 3): the clamp matters more than the metering.
const ADAPT_FAST_S = 0.35 // dark to bright
const ADAPT_SLOW_S = 1.6 // bright to dark
const ADAPT_SNAP_FRAMES = 3 // a cut (boot, capture) starts adapted
const ADAPT_FLASH_SEED = 2 // the +1 EV clamp: where the dark hall sits before a flash

const LUMA = vec3(0.2126, 0.7152, 0.0722)
const lum = (color) => dot(color, LUMA)

/** Cheap white noise in [0, 1) from a pixel coordinate; fract-only so it is the same on WebGPU and WebGL 2. */
const hash12 = Fn(([p, seed]) => {
    const p3 = fract(vec3(p.x, p.y, p.x).mul(0.1031).add(seed)).toVar()
    p3.addAssign(dot(p3, p3.yzx.add(33.33)))
    return fract(p3.x.add(p3.y).mul(p3.z))
})

/**
 * The tone curve: Uchimura's Gran Turismo curve, per channel. A power toe (c) keeps the night inky without
 * crushing it, a linear middle carries the grade unchanged, and the shoulder is asymptotic to P: 1 on an SDR
 * canvas, the display headroom on an HDR one, so highlights above paper white survive instead of clamping.
 * Below the end of the SDR linear section (about 0.53) the SDR and HDR images are identical: one grade.
 */
const filmicCurve = Fn(([color, peak, contrast, toe]) => {
    const x = max(color, 0)
    const m = float(0.22) // where the toe hands over to the linear section
    const l0 = peak.sub(m).mul(0.4).div(contrast)
    const s0 = m.add(l0)
    const s1 = m.add(contrast.mul(l0))
    const c2 = contrast.mul(peak).div(peak.sub(s1))
    const w0 = smoothstep(0, m, x).oneMinus()
    const w2 = step(s0, x)
    const w1 = w0.oneMinus().sub(w2)
    const toePart = m.mul(pow(x.div(m), vec3(toe)))
    const linearPart = m.add(contrast.mul(x.sub(m)))
    const shoulderPart = peak.sub(peak.sub(s1).mul(exp(c2.negate().div(peak).mul(x.sub(s0)))))
    return toePart.mul(w0).add(linearPart.mul(w1)).add(shoulderPart.mul(w2))
})

function pickAa(ctx) {
    const asked = ctx.params.get('aa')
    if (asked === 'none' || asked === 'fxaa' || asked === 'traa' || asked === 'taau') return asked
    // Temporal AA is the ultra tier's; below it FXAA is one cheap display-space pass (the brief: cheaper AA below).
    if (ctx.tier.level >= 2 && ctx.tier.traa) return ctx.renderScale < 0.999 ? 'taau' : 'traa'
    return 'fxaa'
}

export const feature = {
    id: 'post',
    label: 'Post pipeline',
    describe: 'Film-grade post: temporal AA, bloom, halation, anamorphic streak, exposure, filmic curve, grain, HDR',

    async init(ctx) {
        const { renderer, scene, camera, tier } = ctx
        const hdr = ctx.caps.hdr === true
        const breakStage = ctx.params.get('postbreak')

        // ---- live parameters (photo mode writes .value) ----------------------------------------------------
        const P = {
            exposure: uniform(0), // EV bias on top of ctx.u.exposure
            autoExposure: uniform(1), // 0..1 strength of the adaptation
            key: uniform(0.111), // target log-average luminance: the Pillar Hall's (art-direction, section 3)
            bloom: uniform(tier.level >= 2 ? 0.06 : tier.level === 1 ? 0.05 : 0.04),
            bloomRadius: uniform(0.72), // share handed to the next wider level at each upsample
            halation: uniform(tier.level >= 1 ? 0.12 : 0),
            streak: uniform(0.05),
            streakWidth: uniform(0.09), // reach to one side, fraction of the frame width
            aberration: uniform(0.0008), // shift at the corner, fraction of the frame width
            vignette: uniform(0.6), // EV lost at the corners
            grain: uniform(hdr ? 0.025 : 0.028), // sigma in display space
            grainSize: uniform(1.5), // cell in pixels at 1080p
            sharpen: uniform(0.6),
            saturation: uniform(1.1),
            shadowTint: uniform(new THREE.Color(0.9, 1.0, 1.1)),
            highlightTint: uniform(new THREE.Color(1.04, 1.0, 0.95)),
            toe: uniform(1.4),
            contrast: uniform(1.0),
            peak: uniform(hdr ? Number.parseFloat(ctx.params.get('peak') ?? '') || 4 : 1),
        }
        const on = {}
        for (const part of PARTS) on[part] = uniform(1)

        // ---- uniforms this module drives every frame -------------------------------------------------------
        const U = {
            invCanvas: uniform(new THREE.Vector2(1 / 1280, 1 / 720)),
            srcTexel: uniform(new THREE.Vector2(1 / 1280, 1 / 720)), // one texel of the scene buffer, in uv
            aspect: uniform(new THREE.Vector2(1, 1)), // scales uv - 0.5 so the corner has length 1
            sharpenAmount: uniform(0),
            grainCell: uniform(1),
            grainAmount: uniform(0),
            grainSeed: uniform(0),
            adaptFast: uniform(1),
            adaptSlow: uniform(1),
            adaptValid: uniform(0),
            adaptSeed: uniform(1), // what a cut starts from: 1, or the dark-adapted clamp inside a flash
            split: ctx.u.xraySplit,
        }

        const state = {
            aa: pickAa(ctx),
            aaOn: true,
            safe: false, // the minimal chain: scene -> exposure -> curve
            quality: 'full', // or 'lite' or 'bare': see setQuality
            needNormals: tier.level >= 1, // AO, GI and SSR will read them next phase; low pays only in the debug view
            view: 'final',
            appliedScale: -1,
            frames: 0,
            skipped: [],
            adapted: 1, // last adaptation multiplier read back (diagnostic)
            reading: false,
        }
        // ?pp=bloom:0.1,grain:0 sets scalar parameters and ?postoff=streak,grain switches parts off: for captures.
        for (const pair of (ctx.params.get('pp') ?? '').split(',')) {
            const [name, text] = pair.split(':')
            const value = Number.parseFloat(text ?? '')
            if (Object.hasOwn(P, name) && typeof P[name].value === 'number' && Number.isFinite(value))
                P[name].value = value
        }
        for (const part of (ctx.params.get('postoff') ?? '').split(',')) {
            if (Object.hasOwn(on, part)) on[part].value = 0
            if (part === 'aa') state.aaOn = false
        }
        const askedView = ctx.params.get('postview')
        if (askedView && DEBUG_VIEWS.includes(askedView)) {
            state.view = askedView
            if (askedView === 'normals') state.needNormals = true
            const split = Number.parseFloat(ctx.params.get('split') ?? '')
            ctx.u.xraySplit.value = Number.isFinite(split) ? split : 1
        }

        // ---- auto exposure: two 1 x 1 targets, ping-ponged by hand -----------------------------------------
        const adaptTargets = [0, 1].map((i) => {
            const target = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false })
            target.texture.name = `postAdapt${i}`
            return target
        })
        const adaptRead = texture(adaptTargets[0].texture) // what the frame's shaders read
        const adaptPrev = texture(adaptTargets[0].texture) // what the meter blends from
        const meterQuad = new THREE.QuadMesh(new THREE.NodeMaterial())
        meterQuad.name = 'post-meter'
        meterQuad.material.name = 'post-meter'
        let meterReady = false
        let adaptIndex = 0

        const pipeline = new THREE.RenderPipeline(renderer)
        pipeline.outputColorTransform = false // the curve and the encode are ours
        let graph = null
        const outputs = new Map()
        const disposables = []

        const keep = (node) => {
            disposables.push(node)
            return node
        }
        /** A pass of its own for this node. No depth: nobody reads it, and it is as large as the color. */
        const target = (node, options) => keep(rtt(node, null, null, { depthBuffer: false, ...options }))

        /** Build one optional stage; a throw skips it and the chain carries on without. */
        function stage(name, build) {
            if (state.safe) return null
            try {
                if (breakStage === name || breakStage === 'all')
                    throw new Error(`broken on purpose (?postbreak=${name})`)
                return build() ?? null
            } catch (error) {
                console.warn(`[post] stage "${name}" failed to build and is skipped`, error)
                state.skipped.push(name)
                return null
            }
        }

        /** Total exposure multiplier as a node: the act's exposure, the photo-mode bias and the adaptation. */
        function exposureNode() {
            if (!meterReady) return ctx.u.exposure.mul(exp2(P.exposure))
            // The meter writes 0.5 to 2. Anything else is a target that was never drawn: read it as "no change".
            const stored = adaptRead.sample(vec2(0.5, 0.5)).r
            const adapt = select(stored.greaterThan(0.25), stored, float(1))
            const auto = mix(float(1), adapt, P.autoExposure.mul(on.autoExposure))
            return ctx.u.exposure.mul(exp2(P.exposure)).mul(auto)
        }

        function buildGraph() {
            const g = { fog: null, fogInBase: false, bloom: null, down: [], halo: null, streak: null, normalTex: null }
            const aa = state.aaOn && !state.safe && state.quality !== 'bare' ? state.aa : 'none'
            g.aa = aa
            g.temporal = aa === 'traa' || aa === 'taau'

            // ---- scene pass ----
            const scenePass = pass(scene, camera)
            scenePass.name = 'postScene'
            const targets = { output }
            if (state.needNormals && !state.safe) targets.normal = packNormalToRGB(normalView)
            if (g.temporal) targets.velocity = velocity
            if (Object.keys(targets).length > 1) scenePass.setMRT(mrt(targets))
            g.scenePass = scenePass
            g.sceneColor = scenePass.getTextureNode('output')
            g.depth = scenePass.getTextureNode('depth')
            g.viewZ = scenePass.getViewZNode()
            if (targets.normal) {
                g.normalTex = scenePass.getTextureNode('normal')
                // Packed to 0..1, so eight bits are enough: a quarter of the default half-float attachment.
                scenePass.getTexture('normal').type = THREE.UnsignedByteType
            }

            // ---- screen-space layers slot (next phase) ----
            // AO, GI and SSR go here, before the fog: they turn g.sceneColor into an expression of the scene
            // textures. The rest of the chain samples `base` at several uvs, so wrap that expression with
            // rtt(node, null, null, { resolutionScale }) and follow ctx.renderScale like the TAA beauty below.
            let lit = g.sceneColor

            // ---- volumetrics (contract: vec4, rgb in-scatter, a transmittance) ----
            g.fog = stage('volumetrics', () => {
                const build = ctx.api.volumetrics?.build
                if (typeof build !== 'function') return null
                const node = build({ colorNode: lit, depthNode: g.depth, viewZNode: g.viewZ, camera })
                if (!node || node.isNode !== true) return null
                return vec4(node)
            })
            const withFog = (color, fog) => mix(color, color.mul(fog.a).add(fog.rgb), on.volumetrics)

            // ---- temporal AA: needs the fog inside its input, so the composite gets its own target ----
            g.base = lit
            g.baseScaled = true // base is at the scene pass resolution (ctx.renderScale of the canvas)
            if (g.temporal) {
                const resolved = stage(aa, () => {
                    let beauty = lit
                    if (g.fog) {
                        const composite = Fn(() => vec4(withFog(lit.sample(uv()).rgb, g.fog), 1))()
                        beauty = target(composite, { resolutionScale: ctx.renderScale })
                        // Node names become WGSL identifiers (name_sampler) in a temporal pass: no hyphens.
                        beauty.name = 'postBeauty'
                        g.beautyRtt = beauty
                    }
                    const make = aa === 'taau' ? taau : traa
                    const node = make(beauty, g.depth, scenePass.getTextureNode('velocity'), camera)
                    g.temporalNode = keep(node)
                    return node.getTextureNode()
                })
                if (resolved) {
                    g.base = resolved
                    g.fogInBase = g.fog !== null
                    g.baseScaled = aa !== 'taau' // TAAU resolves to canvas resolution
                } else {
                    g.temporal = false
                    g.aa = tier.level >= 1 ? 'fxaa' : 'none'
                }
            }
            const base = g.base
            const baseTexel = g.baseScaled ? U.srcTexel : U.invCanvas
            const sampleLit = (coord) => {
                const color = base.sample(coord).rgb
                return g.fog && !g.fogInBase ? withFog(color, g.fog) : color
            }

            // ---- bloom pyramid ----
            const size = renderer.getDrawingBufferSize(new THREE.Vector2())
            const height = Math.max(size.y, 90)
            const firstScale = tier.level >= 1 ? 0.5 : 0.25 // low starts a level down: its scene is 0.55 already
            const most = state.quality === 'full' ? (tier.bloomLevels ?? 8) : 3
            const levels = Math.min(most, Math.max(3, Math.floor(Math.log2((height * firstScale) / 8)) + 1))
            const scaleOf = (i) => firstScale * 0.5 ** i
            const levelAt = (scale) => Math.min(levels - 1, Math.max(0, Math.round(Math.log2(firstScale / scale))))

            stage('bloom', () => {
                const down13 = (sample, texel) => {
                    const u = uv()
                    const tap = (x, y) => sample(u.add(vec2(x, y).mul(texel)))
                    const center = tap(0, 0).mul(0.125)
                    const far = tap(-2, 2).add(tap(2, 2)).add(tap(-2, -2)).add(tap(2, -2)).mul(0.03125)
                    const edge = tap(0, 2).add(tap(-2, 0)).add(tap(2, 0)).add(tap(0, -2)).mul(0.0625)
                    const near = tap(-1, 1).add(tap(1, 1)).add(tap(-1, -1)).add(tap(1, -1)).mul(0.125)
                    return center.add(far).add(edge).add(near)
                }
                const down = []
                for (let i = 0; i < levels; i++) {
                    const source = down[i - 1]
                    const node =
                        i === 0
                            ? // The fog rides along (once, at the level's own uv): a lamp dimmed by fog blooms dimmer.
                              Fn(() => {
                                  const sum = down13((c) => min(max(base.sample(c).rgb, 0), 96), baseTexel)
                                  return vec4(g.fog && !g.fogInBase ? withFog(sum, g.fog) : sum, 1)
                              })()
                            : Fn(() =>
                                  vec4(
                                      down13((c) => source.sample(c).rgb, U.invCanvas.div(scaleOf(i - 1))),
                                      1,
                                  ),
                              )()
                    const level = target(node, { resolutionScale: scaleOf(i) })
                    level.name = `postBloomDown${i}`
                    down.push(level)
                }
                let up = down[levels - 1]
                for (let i = levels - 2; i >= 0; i--) {
                    const wide = up
                    const sharp = down[i]
                    const texel = U.invCanvas.div(scaleOf(i + 1))
                    const node = Fn(() => {
                        const u = uv()
                        const tap = (x, y) => wide.sample(u.add(vec2(x, y).mul(texel))).rgb
                        const corners = tap(-1, -1).add(tap(1, -1)).add(tap(-1, 1)).add(tap(1, 1))
                        const sides = tap(0, -1).add(tap(-1, 0)).add(tap(1, 0)).add(tap(0, 1)).mul(2)
                        const tent = corners.add(sides).add(tap(0, 0).mul(4)).div(16)
                        return vec4(mix(sharp.sample(u).rgb, tent, P.bloomRadius), 1)
                    })()
                    up = target(node, { resolutionScale: scaleOf(i) })
                    up.name = `postBloomUp${i}`
                }
                g.down = down
                g.bloom = up
            })

            // ---- auto exposure meter: log-average of the smallest pyramid level, center weighted ----
            meterReady = false
            if (g.down.length > 0) {
                stage('autoExposure', () => {
                    const small = texture(g.down[g.down.length - 1].renderTarget.texture)
                    meterQuad.material.fragmentNode = Fn(() => {
                        const sum = float(0).toVar()
                        let total = 0
                        for (let y = 0; y < 4; y++) {
                            for (let x = 0; x < 6; x++) {
                                const coord = vec2((x + 0.5) / 6, (y + 0.5) / 4)
                                const dx = (x + 0.5) / 6 - 0.5
                                const dy = (y + 0.5) / 4 - 0.5
                                const weight = 1 - 0.6 * Math.min(1, (dx * dx + dy * dy) / 0.5)
                                // Clamped per tap so a lamp in view does not own the average.
                                const l = clamp(lum(small.sample(coord).rgb), 0.004, 4)
                                sum.addAssign(log2(l).mul(weight))
                                total += weight
                            }
                        }
                        const average = exp2(sum.div(total))
                        const wanted = exp2(clamp(log2(P.key.div(average)), -1, 1))
                        const previous = adaptPrev.sample(vec2(0.5, 0.5)).r
                        const rate = select(wanted.lessThan(previous), U.adaptFast, U.adaptSlow)
                        return vec4(vec3(mix(U.adaptSeed, mix(previous, wanted, rate), U.adaptValid)), 1)
                    })()
                    meterQuad.material.needsUpdate = true
                    meterReady = true
                })
            }

            // ---- halation and the anamorphic streak live off the pyramid ----
            const k = Math.min(2, Math.max(-1, Math.round(Math.log2(height / 1080))))
            if (g.down.length > 0 && tier.level >= 1) {
                stage('halation', () => {
                    g.halo = { core: g.down[levelAt(0.25 * 0.5 ** k)], outer: g.down[levelAt(0.125 * 0.5 ** k)] }
                })
            }
            if (g.down.length > 0 && state.quality === 'full') {
                stage('streak', () => {
                    const scale = 0.25 * 0.5 ** k
                    const source = g.down[levelAt(scale)]
                    const weights = [0.2042, 0.1802, 0.1238, 0.0663, 0.0276]
                    const tint = vec3(0.353, 0.627, 1.0) // #5AA0FF
                    // Only what is far above white after exposure streaks: lamps, muzzle, sparks, lightning.
                    const bright = (coord) => {
                        const c = source.sample(coord).rgb
                        const l = lum(c)
                        const over = max(l.sub(float(4).div(exposureNode())), 0)
                        const kept = c.mul(over.div(max(l, 1e-4)))
                        return mix(kept, tint.mul(lum(kept)).mul(1.5), 0.75)
                    }
                    const blur = (sample, stepUv, keepCore) =>
                        Fn(() => {
                            const u = uv()
                            const core = sample(u)
                            const sum = core.mul(weights[0]).toVar()
                            for (let i = 1; i < weights.length; i++) {
                                const offset = vec2(stepUv.mul(i), 0)
                                sum.addAssign(
                                    sample(u.add(offset))
                                        .add(sample(u.sub(offset)))
                                        .mul(weights[i]),
                                )
                            }
                            // Keeping part of the narrower pass gives the long tail of a real streak.
                            return vec4(mix(sum, core, keepCore), 1)
                        })()
                    let streak = null
                    const steps = tier.smallTargets ? [1.5 / 52, 7 / 52] : [1 / 52, 3 / 52, 9 / 52]
                    for (let i = 0; i < steps.length; i++) {
                        const previous = streak
                        const sample = i === 0 ? bright : (coord) => previous.sample(coord).rgb
                        const node = blur(sample, P.streakWidth.mul(steps[i]), i === 0 ? 0 : 0.3)
                        streak = target(node, { resolutionScale: scale })
                        streak.name = `postStreak${i}`
                    }
                    g.streak = streak
                })
            }

            // ---- shared pieces of the final shader ----
            g.lensGlow = (color, coord) => {
                let out = color
                if (g.bloom) out = mix(out, g.bloom.sample(coord).rgb, P.bloom.mul(on.bloom))
                if (g.halo) {
                    const threshold = float(1.5).div(exposureNode())
                    const over = (level) => max(lum(level.sample(coord).rgb).sub(threshold), 0)
                    const core = over(g.halo.core)
                    const outer = over(g.halo.outer)
                    // Red light scattered back through the film base: orange at the core, red further out, and
                    // only on the dark side of the edge.
                    const glow = vec3(1.0, 0.42, 0.12)
                        .mul(core)
                        .mul(0.5)
                        .add(vec3(1.0, 0.2, 0.05).mul(outer))
                    const dark = lum(out).mul(exposureNode()).saturate().oneMinus()
                    out = out.add(glow.div(glow.r.mul(0.15).add(1)).mul(dark).mul(P.halation.mul(on.halation)))
                }
                if (g.streak) out = out.add(g.streak.sample(coord).rgb.mul(P.streak.mul(on.streak)))
                return out
            }

            g.grade = (color) => {
                const l = lum(color)
                const saturated = mix(vec3(l), color, P.saturation)
                const tinted = saturated.mul(mix(P.shadowTint, P.highlightTint, smoothstep(0.02, 0.7, l)))
                return mix(color, max(tinted, 0), on.grade)
            }
            // A per-channel curve clips red first and lets green climb, so a sodium core lands on lemon yellow.
            // Above 0.8x white the color eases toward its own luminance, as film does; below it nothing changes.
            const rollToWhite = (linear) => {
                const x = max(linear, 0)
                const l = lum(x)
                return mix(x, vec3(l), smoothstep(0.8, 4.0, l).mul(0.7))
            }
            g.toDisplay = (linear) => sRGBTransferOETF(filmicCurve(rollToWhite(linear), P.peak, P.contrast, P.toe))

            g.sampleLit = sampleLit
            g.baseTexel = baseTexel
            return g
        }

        /** The graded frame, display-referred (sRGB encoded, above 1 on an HDR canvas), before AA, grain and dither. */
        function finalDisplay(g) {
            // A shader that cannot compile, on purpose: proves the validation scope and the safe chain.
            if (breakStage === 'shader' && !state.safe) {
                return vec4(wgslFn('fn postBroken() -> vec3<f32> { return noSuchSymbol; }')(), 1)
            }
            return Fn(() => {
                const u = screenUV
                if (state.safe) return vec4(g.toDisplay(g.sceneColor.sample(u).rgb.mul(ctx.u.exposure)), 1)

                const fromCenter = u.sub(0.5)
                const radial = fromCenter.mul(U.aspect)
                const r2 = dot(radial, radial) // 0 at the center, 1 at the corner

                // Lens: red and blue slide apart along the radius; green stays, so the image does not move.
                // Capped at 0.75 output pixels: past that a 1 px silhouette splits into a pure red line.
                const wide = fromCenter.mul(r2).mul(P.aberration.mul(on.aberration)).mul(1.414)
                const widePx = max(length(wide.div(U.invCanvas)), 1e-5)
                const shift = wide.mul(min(float(1), float(0.75).div(widePx)))
                const center = g.sampleLit(u).toVar()
                const color = vec3(g.sampleLit(u.add(shift)).r, center.g, g.sampleLit(u.sub(shift)).b).toVar()

                // Sharpen on upscale: a clamped unsharp step, so edges steepen and nothing rings.
                const texel = g.baseTexel
                const n = g.sampleLit(u.add(vec2(0, texel.y.negate())))
                const s = g.sampleLit(u.add(vec2(0, texel.y)))
                const e = g.sampleLit(u.add(vec2(texel.x, 0)))
                const w = g.sampleLit(u.sub(vec2(texel.x, 0)))
                const low = min(center, min(min(n, s), min(e, w)))
                const high = max(center, max(max(n, s), max(e, w)))
                const blurred = n.add(s).add(e).add(w).mul(0.25)
                const sharpened = clamp(center.add(center.sub(blurred).mul(U.sharpenAmount)), low, high)
                color.addAssign(sharpened.sub(center))

                const glowing = g.lensGlow(color, u)
                const vignette = exp2(
                    P.vignette
                        .mul(on.vignette)
                        .negate()
                        .mul(smoothstep(0.08, 1.0, r2)),
                )
                const exposed = glowing.mul(exposureNode()).mul(vignette)
                return vec4(g.toDisplay(g.grade(exposed)), 1)
            })()
        }

        /** A debug view, display-referred. */
        function debugDisplay(g, view) {
            const u = screenUV
            const plain = (linear) => g.toDisplay(max(linear, 0).mul(ctx.u.exposure))
            if (view === 'no-post') return vec4(plain(g.sceneColor.sample(u).rgb), 1)
            if (view === 'normals' && g.normalTex) return vec4(g.normalTex.sample(u).rgb, 1)
            if (view === 'depth') {
                // Log-ish so both the handrail and the far wall read: white near, black at about 200 m.
                const meters = g.viewZ.negate()
                return vec4(vec3(exp(meters.mul(-0.018)).pow(0.8)), 1)
            }
            if (view === 'bloom' && g.bloom) {
                return vec4(plain(g.lensGlow(vec3(0), u).mul(float(1).div(max(P.bloom, 0.001)).mul(0.25))), 1)
            }
            if (view === 'volumetrics' && g.fog) return vec4(plain(g.fog.rgb), 1)
            if (view === 'streak' && g.streak) return vec4(plain(g.streak.sample(u).rgb), 1)
            if (view === 'zones') {
                // False color over the graded frame: blue = crushed (below 2/255), red = clipped, green = mid gray.
                const shown = finalDisplay(g).rgb
                const l = lum(shown)
                const gray = vec3(l)
                const crushed = mix(gray, vec3(0.1, 0.2, 1.0), step(l, 2 / 255))
                const clipped = mix(crushed, vec3(1.0, 0.1, 0.1), step(0.985, min(l, 1)))
                return vec4(mix(clipped, vec3(0.1, 0.9, 0.2), step(0.44, l).mul(step(l, 0.48))), 1)
            }
            // The stage this view shows is not running (failed, absent or off on this tier): say so with a color.
            return vec4(0.05, 0.0, 0.08, 1)
        }

        /** Triangular, one 8-bit step wide, per pixel: gradients in the fog must not band. */
        const dither = (seed) =>
            hash12(screenCoordinate.xy, U.grainSeed.add(seed))
                .add(hash12(screenCoordinate.xy, U.grainSeed.add(seed + 0.18)))
                .sub(1)
                .div(255)

        /** FXAA where there is no temporal AA, then grain and dither: the last things before the canvas. */
        function finish(g, display) {
            if (state.safe) return display
            let shown = display
            if (g.aa === 'fxaa') {
                const smoothed = stage('fxaa', () => {
                    // Eight bits for an encoded picture: half the memory, and dithered here, where it is rounded.
                    const small = tier.smallTargets && !hdr
                    const buffer = small
                        ? target(vec4(display.rgb.add(dither(0.17)), 1), { type: THREE.UnsignedByteType })
                        : target(display)
                    buffer.name = 'postDisplay'
                    return keep(fxaa(buffer))
                })
                if (smoothed) shown = smoothed
            }
            return Fn(() => {
                const rgb = vec3(shown.rgb).toVar()
                const l = lum(rgb)
                const cell = floor(screenCoordinate.xy.div(U.grainCell))
                const n1 = hash12(cell, U.grainSeed)
                const n2 = hash12(cell, U.grainSeed.add(0.37))
                const n3 = hash12(cell, U.grainSeed.add(0.71))
                const n4 = hash12(cell, U.grainSeed.add(0.53))
                // Two hashes summed are triangular (sd 0.41); scaled to the sigma asked for. Mostly luma, some chroma.
                const mono = n1.add(n2).sub(1)
                const chroma = vec3(n3, n4, n1).sub(0.5).mul(1.4)
                const noise = mix(vec3(mono), chroma, 0.08).mul(2.45)
                // Strongest around 15 to 25 percent, fading into the highlights, and zero at black so OLED black stays.
                const body = mix(float(0.2), float(1), smoothstep(0.02, 0.2, l))
                const weight = smoothstep(0.0, 0.02, l)
                    .mul(body)
                    .mul(mix(float(1), float(0.35), smoothstep(0.3, 0.9, l)))
                rgb.addAssign(noise.mul(weight).mul(U.grainAmount))
                if (!hdr) rgb.addAssign(dither(0.11))
                return vec4(max(rgb, 0), 1)
            })()
        }

        function outputFor(view) {
            const cached = outputs.get(view)
            if (cached) return cached
            const graded = finalDisplay(graph)
            let display = graded
            if (view !== 'final') {
                const debug = debugDisplay(graph, view)
                const line = step(screenUV.x.sub(U.split).abs(), U.invCanvas.x.mul(1.5)).mul(step(0.001, U.split))
                const left = step(screenUV.x, U.split)
                display = vec4(mix(mix(graded.rgb, debug.rgb, left), vec3(1), line.mul(step(U.split, 0.999))), 1)
            }
            const node = finish(graph, display)
            outputs.set(view, node)
            return node
        }

        function disposeGraph() {
            for (const node of disposables) {
                try {
                    node.dispose?.()
                } catch {
                    // A node that was never built has nothing to free.
                }
            }
            disposables.length = 0
            try {
                graph?.scenePass?.dispose()
            } catch {
                // same
            }
            outputs.clear()
        }

        function build() {
            disposeGraph()
            state.skipped.length = 0
            graph = buildGraph()
            pipeline.outputNode = outputFor(state.view)
            pipeline.needsUpdate = true
            state.appliedScale = -1
            state.frames = 0
            if (state.skipped.length > 0) {
                ctx.toast(
                    `Post: ${state.skipped.join(', ')} failed and is skipped; the rest of the chain runs.`,
                    'warn',
                )
            }
        }

        // ---- per frame ----------------------------------------------------------------------------------------
        const bufferSize = new THREE.Vector2()

        function syncUniforms() {
            const dt = ctx.time.dt
            renderer.getDrawingBufferSize(bufferSize)
            const width = Math.max(1, bufferSize.x)
            const height = Math.max(1, bufferSize.y)
            const scale = Math.min(1, Math.max(0.25, ctx.renderScale))

            if (scale !== state.appliedScale) {
                state.appliedScale = scale
                graph.scenePass.setResolutionScale(scale)
                graph.beautyRtt?.setResolutionScale(scale)
            }
            U.invCanvas.value.set(1 / width, 1 / height)
            U.srcTexel.value.set(1 / (width * scale), 1 / (height * scale))
            const aspect = width / height
            const corner = 0.5 * Math.hypot(aspect, 1)
            U.aspect.value.set(aspect / corner, 1 / corner)
            // Upscaling wants the most; a temporal resolve is a little soft at any scale.
            const upscale = Math.min(1, (1 - scale) * 2.5)
            U.sharpenAmount.value = P.sharpen.value * on.sharpen.value * (graph.temporal ? 0.35 : upscale)
            U.grainCell.value = Math.max(1, (P.grainSize.value * height) / 1080)
            // Below 1080p a grain cell cannot shrink under a pixel, so it reads coarser: ease the amplitude instead.
            U.grainAmount.value = P.grain.value * on.grain.value * Math.min(1, Math.max(0.35, height / 1080))
            // Grain changes 24 times a second, like the film it imitates.
            U.grainSeed.value = (Math.floor(ctx.time.t * 24) % 1024) * 0.618

            const snap = state.frames <= ADAPT_SNAP_FRAMES
            // Frozen for a lightning flash: the flash should blow out, not be metered away.
            const frozen = ctx.u.lightning.value > 0.05
            U.adaptFast.value = frozen ? 0 : snap ? 1 : 1 - Math.exp(-dt / ADAPT_FAST_S)
            U.adaptSlow.value = frozen ? 0 : snap ? 1 : 1 - Math.exp(-dt / ADAPT_SLOW_S)
            U.adaptValid.value = state.frames > 0 && !(snap && frozen) ? 1 : 0
            // A cut that lands inside a flash has nothing to meter and a frozen rate: start it where a
            // dark-adapted eye was before the flash (the hall sits on the +1 EV clamp), not at 1.0x.
            U.adaptSeed.value = frozen ? ADAPT_FLASH_SEED : 1
        }

        /** Read the adapted exposure back now and then (WebGPU only), so a capture can confirm its level. */
        function logAdapted() {
            if (!meterReady || state.reading || renderer.backend?.isWebGPUBackend !== true) return
            if (state.frames !== 2 && state.frames % 600 !== 0) return
            const first = state.frames === 2
            state.reading = true
            renderer
                .readRenderTargetPixelsAsync(adaptTargets[adaptIndex], 0, 0, 1, 1)
                .then((pixels) => {
                    const raw = pixels[0]
                    const value = pixels instanceof Uint16Array ? THREE.DataUtils.fromHalfFloat(raw) : raw
                    const adapt = value > 0.25 ? value : 1
                    state.adapted = 1 + (adapt - 1) * P.autoExposure.value * on.autoExposure.value
                    const shot = ctx.params.get('shot') ?? '-'
                    if (first) console.info(`[post] adapted exposure ${state.adapted.toFixed(3)}x (shot ${shot})`)
                })
                .catch(() => {
                    // A backend that cannot read a half-float target back: the number is only a diagnostic.
                })
                .finally(() => {
                    state.reading = false
                })
        }

        function meter() {
            if (!meterReady) return
            const write = adaptTargets[1 - adaptIndex]
            adaptPrev.value = adaptTargets[adaptIndex].texture
            renderer.setRenderTarget(write)
            meterQuad.render(renderer)
            renderer.setRenderTarget(null)
            adaptIndex = 1 - adaptIndex
            adaptRead.value = write.texture
        }

        function renderFrame() {
            syncUniforms()
            // The instancing owner's contract: cull against this frame's camera, after it moved and before the draw.
            ctx.api.instancing?.cullNow?.()
            meter()
            pipeline.render()
            logAdapted()
            state.frames++
        }

        // ---- the canvas stays native; the scene pass carries the render scale ------------------------------
        function nativePixelRatio() {
            const { canvas } = ctx
            const ratio = canvasPixelRatio(
                tier,
                canvas.clientWidth || window.innerWidth,
                canvas.clientHeight || window.innerHeight,
            )
            if (renderer.getPixelRatio() !== ratio) renderer.setPixelRatio(ratio)
        }

        /**
         * Compile what the scene pass draws, a few pipelines at a time, so that the page can say how far it is and
         * the browser does not take it for dead. What this misses is compiled by the first frames, as ever.
         */
        async function prepare(job) {
            const { scenePass } = graph
            const guard = createRenderGuard(renderer)
            guard.save()
            try {
                // As PassNode.compileAsync(), which takes no progress callback.
                scenePass.renderTarget.samples = 0
                scenePass.renderTarget.texture.type = renderer.getOutputBufferType()
                renderer.getDrawingBufferSize(bufferSize)
                scenePass.setSize(bufferSize.x, bufferSize.y)
                renderer.setRenderTarget(scenePass.renderTarget)
                renderer.setMRT(scenePass.getMRT())
                // compileAsync asks the renderer, not the target, whether there is depth, and a pipeline made for
                // the wrong answer is made again in the first frame. It asks at once: the frames that may already
                // run while we wait must find the flag as it was.
                renderer.depth = true
                const compiled = renderer.compileAsync(scene, camera, null, (event) =>
                    job.onProgress(event.loaded, event.total),
                )
                renderer.depth = false
                await compiled
                renderer.setRenderTarget(null)
                renderer.setMRT(null)
            } catch (error) {
                // Late, the state saved above is not ours to put back: frames have run since.
                if (job.late) {
                    renderer.setRenderTarget(null)
                    renderer.setMRT(null)
                } else guard.recover()
                renderer.depth = false
                console.warn('[post] could not prepare the shaders ahead of time', error)
            }
        }

        /**
         * Draw one frame of the chain with the scene hidden inside a GPU validation scope, so a shader of ours
         * that does not compile is caught here (and not blamed on a neighbour's material, or shown as black).
         */
        async function validates() {
            const device = renderer.backend?.device
            const guard = createRenderGuard(renderer)
            const hidden = []
            for (const child of scene.children) {
                if (!child.visible) continue
                child.visible = false
                hidden.push(child)
            }
            let ok = true
            const errorsBefore = ctx.health.threeErrors
            try {
                device?.pushErrorScope?.('validation')
                guard.save()
                try {
                    renderFrame()
                } catch (error) {
                    guard.recover()
                    console.warn('[post] the chain threw on its first frame', error)
                    ok = false
                }
                const gpuError = await device?.popErrorScope?.()
                if (gpuError) {
                    console.warn(`[post] the chain failed GPU validation: ${gpuError.message}`)
                    ok = false
                }
                if (ctx.health.threeErrors > errorsBefore) ok = false
            } finally {
                for (const child of hidden) child.visible = true
            }
            // The warm-up frame saw an empty scene: history and adaptation start over on the first real frame.
            graph.temporalNode?._historyRenderTarget?.setSize(1, 1)
            state.frames = 0
            return ok
        }

        function restorePlain() {
            restoreCanvasDepth(renderer)
            renderer.toneMapping = THREE.ACESFilmicToneMapping
            renderer.outputColorSpace = THREE.SRGBColorSpace
            ctx.events.off('resize', nativePixelRatio)
            nativePixelRatio()
            renderer.setPixelRatio(renderer.getPixelRatio() * ctx.renderScale)
        }

        renderer.toneMapping = THREE.NoToneMapping
        renderer.depth = false // the canvas gets one full-screen triangle; the plain path needs its depth back
        nativePixelRatio()
        ctx.events.on('resize', nativePixelRatio)

        try {
            build()
            if (!(await validates())) {
                ctx.toast(
                    'Post: the full chain failed on this GPU; using the safe chain (exposure and tone curve).',
                    'warn',
                )
                state.safe = true
                build()
                if (!(await validates())) throw new Error('the safe chain failed too')
            }
        } catch (error) {
            disposeGraph()
            restorePlain()
            throw error // the registry reports it and keeps the plain render
        }

        ctx.renderFrame = renderFrame

        ctx.api.post = {
            debugViews: DEBUG_VIEWS,
            parts: PARTS,
            params: P,
            /** Read-only facts for the profiler and the X-ray panel. */
            get info() {
                return {
                    aa: graph.aa,
                    safe: state.safe,
                    view: state.view,
                    skipped: state.skipped,
                    hdr,
                    peak: P.peak.value,
                    adaptedExposure: state.adapted,
                }
            },
            /** Show a debug view left of ctx.u.xraySplit (0 = all final, 1 = all debug). 'final' removes the split. */
            setDebugView(name) {
                const view = DEBUG_VIEWS.includes(name) ? name : 'final'
                if (view === state.view) return
                state.view = view
                if (view === 'normals' && !state.needNormals) {
                    state.needNormals = true
                    build()
                    return
                }
                pipeline.outputNode = outputFor(view)
                pipeline.needsUpdate = true
            },
            /** X-ray toggle for one part of the chain. Cheap: a uniform, except 'aa', which rebuilds the graph. */
            setEnabled(part, enabled) {
                if (!(part in on)) return false
                on[part].value = enabled ? 1 : 0
                if (part === 'aa' && state.aaOn !== enabled) {
                    state.aaOn = enabled
                    build()
                }
                return enabled
            },
            prepare,
            /**
             * Fewer passes, for the scaler: 'lite' has no streak and three bloom levels, 'bare' no FXAA either. Unlike
             * setEnabled, which only zeroes a term, this rebuilds the chain (a hitch) and the passes are gone.
             */
            setQuality(name) {
                if (state.quality === name) return
                state.quality = name
                build()
            },
            /** Rebuild the whole graph (after a tier change, or when a feature that hooks in arrives late). */
            rebuild() {
                state.aa = pickAa(ctx)
                build()
            },
        }
    },
}
