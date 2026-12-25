// Volumetric fog and light (feature 'volumetrics').
//
// One fullscreen raymarch from the camera to the scene depth, at ctx.tier.fogScale resolution with
// ctx.tier.fogSteps jittered steps, then a 4x4 depth-aware filter that both removes the jitter noise and upsamples
// to the frame without halos at silhouettes. Post calls ctx.api.volumetrics.build(...) once and composites
// `color * fog.a + fog.rgb`.
//
// What lights the fog, in order of cost:
//   1. The light grid (ctx.api.lightgrid.sampleFog): every lamp in the level, with pillar occlusion, for one 3D
//      texture sample a step. If the shading feature is absent a small lamp grid is baked here instead.
//   2. The storm shafts: each sample is projected along ctx.u.lightningDir up to the ceiling plane and tested
//      against an analytic gobo of the ceiling openings (rect, bars, penumbra that widens with the fall). No
//      shadow map, no aliasing: the bar pattern is prefiltered by the step's footprint on the ceiling.
//   3. Lamp halos (ultra and high on WebGPU): every layout lamp's glow in closed form, once per ray and not
//      per step, so a lamp has a crisp, noise-free halo however coarse the grid or the march is.
//   4. Up to MAX_LIGHTS dynamic cone lights (searchlights, the flashlight): the ray is clipped to each cone
//      analytically and only that interval is sampled, so a 2.5 degree beam is as clean as a wide one.
//
// Density is a thin uniform haze (ctx.u.fogDensity) plus a ground layer that hugs ctx.u.waterLevel and is broken
// into slowly drifting wisps by a tiny tiling 3D noise texture.
//
// Cost (reasoned, not measured; the build machine has no GPU), per step: 2 noise taps + 1 grid tap + about 120
// scalar ops for the gobo.
//   ultra  3840x2160 x 1.0 scale, 48 steps: 400 M step evaluations, 1.2 G small-3D-texture taps: about 2.5 to 4 ms
//          on an RTX 5090; the 4x4 filter adds 32 taps a pixel (0.5 ms). The first thing to cut is fogScale -> 0.5.
//   high   M1 at 0.7 scale (about 2100x1350), fog at half of that: 0.72 M rays x 24 steps = 17 M steps, about
//          1.5 ms; the filter runs at scene resolution, 2.9 M px x 32 taps, about 1 ms.
//   low    0.55 scale, half res, 8 steps: under 0.5 ms on anything that runs WebGPU or WebGL 2 at all.
//   Halos: one loop over the layout's 84 lamps per ray, about 12 scalar ops for each lamp the ray misses and
//          two arctangents for each it passes: 8.3 M rays x 84 on ultra is about 0.5 ms, under 0.3 ms on high.
//   Each dynamic cone light adds its samples (8/6/4 by tier) only on rays that cross its cone.

import {
    abs,
    atan,
    clamp,
    dot,
    exp,
    float,
    floor,
    Fn,
    fract,
    getViewPosition,
    If,
    int,
    interleavedGradientNoise,
    length,
    Loop,
    max,
    min,
    mix,
    perspectiveDepthToViewZ,
    reference,
    rtt,
    saturate,
    screenCoordinate,
    screenUV,
    select,
    smoothstep,
    sqrt,
    texture3D,
    textureSize,
    uniform,
    uniformArray,
    uv,
    vec2,
    vec3,
    vec4,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

import { lampPowerNode } from '../sim/flood.js'

const MAX_GRATES = 8
const MAX_LIGHTS = 8
const MAX_HALOS = 128
const HALO_RADIUS_M = 6
const NOISE_SIZE = 32
const FALLBACK_CELL_M = 2

// Art-directed numbers (research/art-direction.md section 6). Scene-linear, pre-exposure.
const FOG_TINT = [0.92, 0.96, 1.0]
const STORM_COLOR = [0.58, 0.72, 1.0]
const MIN_INSCATTER = 0.004

const scratchA = new THREE.Vector3()
const scratchB = new THREE.Vector3()

/** Reads [x, y, z], { x, y, z } or { r, g, b } into a Vector3. */
function readTriple(value, target, fallback) {
    if (Array.isArray(value)) return target.set(value[0] ?? 0, value[1] ?? 0, value[2] ?? 0)
    if (value && typeof value === 'object') {
        if (value.isColor || value.r !== undefined) return target.set(value.r ?? 0, value.g ?? 0, value.b ?? 0)
        return target.set(value.x ?? 0, value.y ?? 0, value.z ?? 0)
    }
    return target.copy(fallback)
}

/** A tiling value-noise volume: random voxels, box-blurred with wrap-around, stretched to the full 0..255 range. */
function makeNoiseTexture(rng) {
    const n = NOISE_SIZE
    let a = new Float32Array(n * n * n)
    let b = new Float32Array(n * n * n)
    for (let i = 0; i < a.length; i++) a[i] = rng()
    const strides = [1, n, n * n]
    for (let pass = 0; pass < 6; pass++) {
        const axis = pass % 3
        const stride = strides[axis]
        const span = stride * n
        for (let i = 0; i < a.length; i++) {
            const line = i - (i % span)
            const offset = i - line
            const prev = line + ((offset - stride + span) % span)
            const next = line + ((offset + stride) % span)
            b[i] = (a[prev] + a[i] * 2 + a[next]) * 0.25
        }
        const swap = a
        a = b
        b = swap
    }
    let lo = Infinity
    let hi = -Infinity
    for (let i = 0; i < a.length; i++) {
        lo = Math.min(lo, a[i])
        hi = Math.max(hi, a[i])
    }
    // RGBA8 with the value in every channel: the one 3D format that filters and repeats on every backend
    // without a row-alignment setting.
    const data = new Uint8Array(n * n * n * 4)
    for (let i = 0; i < a.length; i++) {
        const v = Math.round(((a[i] - lo) / (hi - lo)) * 255)
        data[i * 4] = v
        data[i * 4 + 1] = v
        data[i * 4 + 2] = v
        data[i * 4 + 3] = 255
    }
    const tex = new THREE.Data3DTexture(data, n, n, n)
    tex.name = 'volumetrics-noise'
    tex.format = THREE.RGBAFormat
    tex.type = THREE.UnsignedByteType
    tex.minFilter = tex.magFilter = THREE.LinearFilter
    tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping
    tex.needsUpdate = true
    return tex
}

/** Does the segment from p to q cross the box? Slab test, no allocation. */
function segmentHitsBox(px, py, pz, qx, qy, qz, box) {
    let t0 = 0
    let t1 = 1
    const p = [px, py, pz]
    const d = [qx - px, qy - py, qz - pz]
    for (let k = 0; k < 3; k++) {
        if (Math.abs(d[k]) < 1e-6) {
            if (p[k] < box.min[k] || p[k] > box.max[k]) return false
            continue
        }
        let a = (box.min[k] - p[k]) / d[k]
        let b = (box.max[k] - p[k]) / d[k]
        if (a > b) [a, b] = [b, a]
        t0 = Math.max(t0, a)
        t1 = Math.min(t1, b)
        if (t0 > t1) return false
    }
    return true
}

/**
 * The lamp grid used when the shading feature's light grid is absent: irradiance from every layout lamp with
 * pillar shadows, on the CPU at load, in the contract's units (about 1.0 three meters from a sodium lamp).
 * Returns { sample(posW) -> vec3 node } or null when the layout has no lamps.
 */
function makeFallbackLampGrid(layout) {
    const lamps = layout?.lamps ?? []
    const hall = layout?.hall
    if (!hall || lamps.length === 0) return null
    const gmin = hall.min
    const gmax = hall.max
    const dims = [0, 1, 2].map((k) => Math.max(2, Math.round((gmax[k] - gmin[k]) / FALLBACK_CELL_M)))
    const [nx, ny, nz] = dims
    const cell = [0, 1, 2].map((k) => (gmax[k] - gmin[k]) / dims[k])
    const acc = new Float32Array(nx * ny * nz * 3)
    const boxes = (layout.pillars ?? []).map((p) => {
        const [x, y, z] = p.pos
        const [sx, sy, sz] = p.size
        // Slightly shrunk so a lamp bracketed on the face is never inside its own pillar.
        return { min: [x - sx / 2 + 0.15, y, z - sz / 2 + 0.15], max: [x + sx / 2 - 0.15, y + sy, z + sz / 2 - 0.15] }
    })
    for (const lamp of lamps) {
        const [lx, ly, lz] = lamp.pos
        const range = lamp.range ?? 12
        const power = (lamp.intensity ?? 1) * 9 // 1.0 at 3 m
        const dir = lamp.dir ?? [0, -1, 0]
        const cosCone = lamp.cone > 0 ? Math.cos((lamp.cone * Math.PI) / 360) : -1
        const near = boxes.filter((b) => {
            const cx = Math.max(b.min[0], Math.min(lx, b.max[0]))
            const cz = Math.max(b.min[2], Math.min(lz, b.max[2]))
            return (cx - lx) ** 2 + (cz - lz) ** 2 < range * range
        })
        const i0 = Math.max(0, Math.floor((lx - range - gmin[0]) / cell[0]))
        const i1 = Math.min(nx - 1, Math.ceil((lx + range - gmin[0]) / cell[0]))
        const j0 = Math.max(0, Math.floor((ly - range - gmin[1]) / cell[1]))
        const j1 = Math.min(ny - 1, Math.ceil((ly + range - gmin[1]) / cell[1]))
        const k0 = Math.max(0, Math.floor((lz - range - gmin[2]) / cell[2]))
        const k1 = Math.min(nz - 1, Math.ceil((lz + range - gmin[2]) / cell[2]))
        for (let k = k0; k <= k1; k++) {
            const z = gmin[2] + (k + 0.5) * cell[2]
            for (let j = j0; j <= j1; j++) {
                const y = gmin[1] + (j + 0.5) * cell[1]
                for (let i = i0; i <= i1; i++) {
                    const x = gmin[0] + (i + 0.5) * cell[0]
                    const dx = x - lx
                    const dy = y - ly
                    const dz = z - lz
                    const d2 = dx * dx + dy * dy + dz * dz
                    if (d2 > range * range) continue
                    const d = Math.sqrt(d2)
                    const window = (1 - d2 / (range * range)) ** 2
                    let shape = 1
                    if (cosCone > -1 && d > 0.01) {
                        const c = (dx * dir[0] + dy * dir[1] + dz * dir[2]) / d
                        const s = Math.min(1, Math.max(0, (c - cosCone + 0.35) / 0.5))
                        shape = 0.25 + 0.75 * s * s * (3 - 2 * s)
                    }
                    let e = (power * window * shape) / (d2 + 1.5)
                    if (e < 1e-4) continue
                    for (const b of near) {
                        if (segmentHitsBox(lx, ly, lz, x, y, z, b)) {
                            e = 0
                            break
                        }
                    }
                    const o = (i + nx * (j + ny * k)) * 3
                    acc[o] += e * lamp.color[0]
                    acc[o + 1] += e * lamp.color[1]
                    acc[o + 2] += e * lamp.color[2]
                }
            }
        }
    }
    const data = new Uint16Array(nx * ny * nz * 4)
    for (let i = 0; i < nx * ny * nz; i++) {
        // Doubled and lifted by a storm-blue floor: a stand-in for the bounce and ambient the real grid has.
        data[i * 4] = THREE.DataUtils.toHalfFloat(Math.min(acc[i * 3] * 2 + 0.012, 60))
        data[i * 4 + 1] = THREE.DataUtils.toHalfFloat(Math.min(acc[i * 3 + 1] * 2 + 0.016, 60))
        data[i * 4 + 2] = THREE.DataUtils.toHalfFloat(Math.min(acc[i * 3 + 2] * 2 + 0.022, 60))
        data[i * 4 + 3] = THREE.DataUtils.toHalfFloat(1)
    }
    const tex = new THREE.Data3DTexture(data, nx, ny, nz)
    tex.name = 'volumetrics-lamp-grid'
    tex.format = THREE.RGBAFormat
    tex.type = THREE.HalfFloatType
    tex.minFilter = tex.magFilter = THREE.LinearFilter
    tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping
    tex.needsUpdate = true
    const origin = vec3(gmin[0], gmin[1], gmin[2])
    const invSize = vec3(1 / (gmax[0] - gmin[0]), 1 / (gmax[1] - gmin[1]), 1 / (gmax[2] - gmin[2]))
    return {
        texture: tex,
        sample: (posW) => texture3D(tex, posW.sub(origin).mul(invSize), 0).rgb,
    }
}

/** Two-lobe Henyey-Greenstein, scaled by 4 pi so an isotropic medium reads 1. */
const phase = Fn(([cosTheta]) => {
    const lobe = (g) => {
        const g2 = g * g
        const base = float(1 + g2).sub(cosTheta.mul(2 * g))
        return float(1 - g2).div(base.mul(sqrt(base)))
    }
    return lobe(0.75).mul(0.7).add(lobe(-0.2).mul(0.3))
})

export const feature = {
    id: 'volumetrics',
    label: 'Volumetric light and fog',
    describe: 'Raymarched fog lit by the lamps, the storm and searchlights',

    async init(ctx) {
        const tier = ctx.tier
        const layout = ctx.layout
        const camera = ctx.camera
        const u = ctx.u

        // --- Lamp halos: every layout lamp as (position, radius) and (radiance at 1 m) ---
        // Off on the low tier and on WebGL 2, whose fragment uniform budget two 128-vector arrays would eat.
        const haloLamps = tier.level >= 1 && ctx.backend === 'webgpu' ? (layout?.lamps ?? []).slice(0, MAX_HALOS) : []
        const haloCount = haloLamps.length
        const haloPosRadius = haloLamps.map(
            (l) => new THREE.Vector4(l.pos[0], l.pos[1], l.pos[2], Math.min((l.range ?? 8) * 0.6, HALO_RADIUS_M)),
        )
        const haloColor = haloLamps.map((l) => {
            const k = (l.intensity ?? 1) * 9 // the contract's unit: 1.0 at 3 m
            return new THREE.Vector4(l.color[0] * k, l.color[1] * k, l.color[2] * k, 0)
        })
        const uHaloPosRadius = haloCount > 0 ? uniformArray(haloPosRadius, 'vec4') : null
        const uHaloColor = haloCount > 0 ? uniformArray(haloColor, 'vec4') : null

        // --- Parameters: every one a uniform, so post, the director and the auto scaler can move them live ---
        const params = {
            steps: uniform(Math.max(2, tier.fogSteps | 0), 'int'),
            maxDistM: uniform(230),
            groundDensity: uniform(0.035), // extra extinction at the water line, 1/m
            groundHeightM: uniform(2.5), // scale height of the ground layer
            wispiness: uniform(1), // 0 = an even layer, 1 = broken into drifting wisps
            lampGain: uniform(0.15), // light grid -> in-scatter
            lampFloor: uniform(0.06), // linear part of the lamp response (the far wash)
            lampBoost: uniform(haloCount > 0 ? 1 : 2), // part that grows with irradiance (the pools)
            haloGain: uniform(0.7), // analytic lamp halos
            haloHaze: uniform(0.002), // extra scattering around a lamp (dust, spray), 1/m
            haloCount: uniform(haloCount, 'int'), // lamps with an analytic halo; 0 switches them off
            ambient: uniform(2.0), // multiplies the never-black storm-blue floor (MIN_INSCATTER)
            stormGlow: uniform(2.4), // shafts with no lightning
            flashGain: uniform(40), // shafts at ctx.u.lightning = 1: a strike has to clip under the grate
            flashAmbient: uniform(0.012), // the hall's air lifts a little in a flash; the shafts carry it
            shaftMist: uniform(0.014), // rain mist inside the shafts, 1/m of extra scattering
            barPeriodM: uniform(1), // grate bars run along Z, one every barPeriodM
            barDuty: uniform(0.26), // fraction of the opening the bars block
            beamGain: uniform(7), // dynamic cone lights
            beamHaze: uniform(0.004), // extra scattering so a beam shows in the thinnest air
            maxOpacity: uniform(0.9), // cap, so far lamps and silhouettes survive (the INSIDE trick)
            // Rotate the jitter every frame. Only right when post resolves temporally (update() follows post's
            // actual graph): under FXAA the rotating pattern is crawl with nothing to average it.
            temporal: uniform(tier.level >= 2 && tier.traa ? 1 : 0),
            enabled: uniform(1),
        }
        const frameJitter = uniform(0)

        // --- Ceiling openings as a uniform array: (minX, minZ, maxX, maxZ) ---
        const grates = (layout?.grates ?? []).slice(0, MAX_GRATES)
        const grateRects = []
        for (let i = 0; i < MAX_GRATES; i++) {
            const g = grates[i]
            grateRects.push(g ? new THREE.Vector4(g.min[0], g.min[1], g.max[0], g.max[1]) : new THREE.Vector4())
        }
        const uGrates = uniformArray(grateRects, 'vec4')
        const ceilingY = uniform(grates[0]?.y ?? layout?.hall?.max?.[1] ?? 22)

        // --- Dynamic cone lights ---
        const lightPosRange = []
        const lightDirCos = []
        const lightColor = []
        for (let i = 0; i < MAX_LIGHTS; i++) {
            lightPosRange.push(new THREE.Vector4(0, 0, 0, 1))
            lightDirCos.push(new THREE.Vector4(0, -1, 0, 0.9))
            lightColor.push(new THREE.Vector4(0, 0, 0, 0))
        }
        const uLightPosRange = uniformArray(lightPosRange, 'vec4')
        const uLightDirCos = uniformArray(lightDirCos, 'vec4')
        const uLightColor = uniformArray(lightColor, 'vec4')
        const uLightCount = uniform(0, 'int')
        const slots = [] // live handles, in slot order
        const white = new THREE.Vector3(1, 1, 1)
        const down = new THREE.Vector3(0, -1, 0)

        /**
         * Register a cone light that scatters in the fog. The desc is read every frame, so mutate it freely:
         *   pos, dir   [x, y, z] or Vector3 (dir need not be unit length)
         *   color      [r, g, b], Color or Vector3, scene-linear
         *   range      meters; clip it to a raycast hit to stop the beam at a wall (there is no shadow map)
         *   cone       full cone angle in degrees (layout lamp convention); 5 = searchlight, 40 = flashlight
         *   intensity  optional, default 1 (a 5 degree searchlight at 1 reads clearly from the side at 30 m;
         *              a 40 degree flashlight wants about 0.15)
         *   on         optional, false mutes it without giving up the slot
         * Returns { desc, remove() }. Beyond MAX_LIGHTS the handle is inert.
         */
        function addLight(desc) {
            const handle = {
                desc,
                active: slots.length < MAX_LIGHTS,
                remove() {
                    const index = slots.indexOf(handle)
                    if (index >= 0) slots.splice(index, 1)
                    handle.active = false
                },
            }
            if (handle.active) slots.push(handle)
            else ctx.toast(`Volumetrics: more than ${MAX_LIGHTS} fog lights; the extra one is ignored.`, 'warn')
            return handle
        }

        function writeLights() {
            let count = 0
            for (let i = 0; i < slots.length; i++) {
                const desc = slots[i].desc
                if (!desc || desc.on === false) continue
                const coneDeg = Math.min(Math.max(desc.cone ?? 30, 1), 170)
                const cosHalf = Math.cos((coneDeg * Math.PI) / 360)
                const pos = readTriple(desc.pos, scratchA, scratchA.set(0, 0, 0))
                lightPosRange[count].set(pos.x, pos.y, pos.z, Math.max(desc.range ?? 30, 0.5))
                const dir = readTriple(desc.dir, scratchB, down)
                if (dir.lengthSq() < 1e-8) dir.copy(down)
                dir.normalize()
                lightDirCos[count].set(dir.x, dir.y, dir.z, cosHalf)
                const color = readTriple(desc.color, scratchA, white)
                // Same flux in a tighter cone is a brighter beam.
                const k = (desc.intensity ?? 1) / (2 * Math.PI * (1 - cosHalf))
                lightColor[count].set(color.x * k, color.y * k, color.z * k, 1)
                count++
            }
            uLightCount.value = count
        }

        // --- Textures ---
        const noiseTex = makeNoiseTexture(ctx.rng(9107))
        const gridSampler = typeof ctx.api.lightgrid?.sampleFog === 'function' ? ctx.api.lightgrid.sampleFog : null
        const fallbackGrid = gridSampler ? null : makeFallbackLampGrid(layout)
        const sampleLamps = (posW) => {
            if (gridSampler) return vec3(gridSampler(posW))
            if (fallbackGrid) return fallbackGrid.sample(posW)
            return vec3(0)
        }

        // The camera is passed by reference: inside rtt() the builder's own camera nodes are the fullscreen
        // quad's, not the player's.
        const tint = vec3(...FOG_TINT)
        const stormColor = vec3(...STORM_COLOR)

        /** Drifting wisps, 0.12 to 1.82 around a mean near 1: two noise taps. */
        const wispsAt = (posW) => {
            // Two scales of the same tiling volume, drifting with the draft toward the Heart.
            const drift = vec3(0.011, 0.004, -0.023).mul(u.time)
            const n1 = texture3D(noiseTex, posW.mul(vec3(0.043, 0.11, 0.043)).add(drift), 0).r
            const n2 = texture3D(noiseTex, posW.mul(vec3(0.0117, 0.031, 0.0117)).sub(drift.mul(0.4)), 0).r
            return saturate(n1.mul(n2).mul(5.2).sub(0.25)).mul(1.7).add(0.12)
        }

        /** Fog extinction at a world position, 1/m. `wisps` null gives the even layer with no noise taps. */
        const densityAt = (posW, wisps) => {
            const h = max(posW.y.sub(u.waterLevel), 0)
            let layer = params.groundDensity.mul(exp(h.div(params.groundHeightM).negate()))
            if (wisps) layer = layer.mul(mix(float(1), wisps, params.wispiness))
            return u.fogDensity.add(layer)
        }

        /**
         * Storm light reaching a point: project it along the storm direction onto the ceiling plane and read
         * the opening there. `footprint` is how far one march step moves that projection (x, z in meters); the
         * bar pattern fades to its mean as the footprint nears the bar period, which is exact prefiltering.
         */
        const stormGobo = (posW, footprint) => {
            const L = u.lightningDir
            const fall = max(ceilingY.sub(posW.y), 0)
            const q = posW.xz.add(L.xz.mul(fall.div(max(L.y, 0.05))))
            // Penumbra: the storm sky is a wide source, so edges soften with the fall: 0.6 m at the grate, about
            // 4.6 m after 20 m of fall. Any narrower and a shaft seen edge-on reads as a pane of glass.
            const soft = fall.mul(0.2).add(0.6)
            const mask = float(0).toVar()
            for (let i = 0; i < grates.length; i++) {
                const rect = uGrates.element(i)
                const local = q.sub(rect.xy)
                const inner = min(local, rect.zw.sub(q))
                // The edge is widened by the step's footprint as well (a box filter over the step), so a far
                // shaft marched in 5 m steps has a soft edge and not a noisy one.
                // The ramp is centered on the opening's edge, so a wider penumbra does not shrink the shaft.
                const ramp = saturate(inner.add(footprint.mul(0.5)).add(soft.mul(0.5)).div(footprint.add(soft)))
                // Smoothstep-shaped: a linear ramp has a kink at each end that the eye finds as a ruled line.
                const eased = ramp.mul(ramp).mul(ramp.mul(-2).add(3))
                const inside = eased.x.mul(eased.y)
                // Bars along Z every barPeriodM, cross beams along X every 4 periods.
                const bars = (coord, period, duty, fp) => {
                    const phaseX = abs(fract(coord.div(period)).sub(0.5)).mul(2) // 1 at a bar's center line
                    const edge = float(1).sub(duty)
                    const blur = max(soft.div(period).mul(1.2), 0.03)
                    const open = float(1).sub(smoothstep(edge.sub(blur), edge.add(blur), phaseX))
                    const keep = saturate(float(1).sub(fp.div(period).mul(1.4)))
                    return mix(float(1).sub(duty), open, keep)
                }
                const barX = bars(local.x, params.barPeriodM, params.barDuty, footprint.x)
                const barZ = bars(local.y, params.barPeriodM.mul(4), params.barDuty.mul(0.4), footprint.y)
                mask.addAssign(inside.mul(barX).mul(barZ))
            }
            // Brightest under the opening, spent by the time it reaches the water, and faded into the opening
            // itself over its top 2 m so the shaft has no razor top edge.
            const topFade = float(1).sub(smoothstep(ceilingY, ceilingY.add(2), posW.y))
            return mask.div(fall.mul(0.08).add(1)).mul(topFade)
        }

        /** The raymarch: vec4(in-scatter rgb, transmittance). Runs in its own target at fogScale. */
        function marchNode(depthNode) {
            const camWorld = uniform(camera.matrixWorld)
            const projInv = uniform(camera.projectionMatrixInverse)
            const coneSamples = [4, 6, 8][tier.level] ?? 4

            return Fn(() => {
                const uvN = uv()
                const depth = depthNode.sample(uvN).r
                const viewPos = getViewPosition(uvN, depth, projInv)
                const sceneDist = length(viewPos)
                const rd = camWorld
                    .mul(vec4(viewPos.div(sceneDist), 0))
                    .xyz.normalize()
                    .toVar()
                const ro = camWorld.mul(vec4(0, 0, 0, 1)).xyz.toVar()
                const tMax = min(sceneDist, params.maxDistM).toVar()

                const jitter = interleavedGradientNoise(screenCoordinate.xy.add(frameJitter)).toVar()
                const L = u.lightningDir
                const cosStorm = dot(rd, L)
                const stormPhase = phase(cosStorm).toVar()
                const stormPower = params.stormGlow.add(u.lightning.mul(params.flashGain))
                const stormLight = stormColor.mul(stormPower).toVar()
                const floorLight = stormColor
                    .mul(MIN_INSCATTER)
                    .mul(params.ambient)
                    .add(stormColor.mul(u.lightning).mul(params.flashAmbient))
                    .toVar()
                // How fast the ceiling projection of the sample moves along the ray, per meter.
                const slope = L.xz.div(max(L.y, 0.05))
                const rate = abs(rd.xz.sub(slope.mul(rd.y))).toVar()

                const scatter = vec3(0).toVar()
                const trans = float(1).toVar()
                const stepsF = float(params.steps)

                Loop({ start: int(0), end: params.steps, type: 'int', condition: '<' }, ({ i }) => {
                    // Steps grow with distance (s^1.5): fine near the eye, where a step covers many pixels.
                    const s0 = float(i).div(stepsF)
                    const s1 = float(i).add(1).div(stepsF)
                    const t0 = tMax.mul(s0).mul(sqrt(s0))
                    const t1 = tMax.mul(s1).mul(sqrt(s1))
                    const ds = t1.sub(t0)
                    const pos = ro.add(rd.mul(t0.add(ds.mul(jitter))))

                    const wisps = wispsAt(pos).toVar()
                    const sigma = densityAt(pos, wisps)
                    // A super-linear response: the pools of air near a lamp glow, while the spill of eighty
                    // lamps summed over a 170 m ray stays a faint wash and not a wall of sodium orange. The
                    // low tier leans on it harder, because it has no analytic halos (below).
                    const grid = sampleLamps(pos)
                    // Capped, so the air beside a lamp never outshines the wall the lamp lights.
                    const shaped = min(
                        dot(grid, vec3(0.3, 0.5, 0.2))
                            .mul(params.lampBoost)
                            .add(params.lampFloor),
                        1.5,
                    )
                    const lamps = grid.mul(shaped).mul(params.lampGain)
                    const gobo = stormGobo(pos, rate.mul(ds))
                    // Hotter at the grate than at the water: the rain and haze spend the light on the way down.
                    const shaftHeight = saturate(pos.y.sub(u.waterLevel).div(max(ceilingY.sub(u.waterLevel), 0.1)))
                    const storm = stormLight
                        .mul(gobo)
                        .mul(stormPhase)
                        .mul(mix(0.45, 1.0, shaftHeight))
                    // Albedo 0.92 on the air's own scattering; the rain mist only exists where the rain falls.
                    const source = lamps
                        .add(floorLight)
                        .add(storm)
                        .mul(sigma.mul(0.92))
                        // The mist follows the wisps a little (15%), so a shaft's interior has curtains.
                        .add(storm.mul(params.shaftMist).mul(wisps.mul(0.15).add(0.85)))
                    const stepTrans = exp(sigma.mul(ds).negate())
                    // Energy-conserving integration of a constant source over the step.
                    scatter.addAssign(source.mul(trans).mul(float(1).sub(stepTrans)).div(sigma))
                    trans.mulAssign(stepTrans)
                })

                // Lamp halos in closed form: the in-scatter of a point light along a ray through an even
                // medium is an arctangent (the airlight integral), so every lamp gets a noise-free glow that
                // peaks when the ray passes close to it, which is the forward-scattering look, for a handful
                // of operations per rejected lamp. The grid above carries the wide spill and the occlusion.
                if (haloCount > 0) {
                    const haloLoop = { start: int(0), end: params.haloCount, type: 'int', condition: '<', name: 'hi' }
                    Loop(haloLoop, ({ hi }) => {
                        const posRadius = uHaloPosRadius.element(hi).toVar()
                        const toLamp = posRadius.xyz.sub(ro)
                        const tClosest = dot(toLamp, rd)
                        const perp2 = dot(toLamp, toLamp).sub(tClosest.mul(tClosest))
                        const radius2 = posRadius.w.mul(posRadius.w)
                        If(perp2.lessThan(radius2), () => {
                            const half = sqrt(radius2.sub(perp2))
                            const a = max(tClosest.sub(half), 0)
                            const b = min(tClosest.add(half), tMax)
                            If(b.greaterThan(a), () => {
                                // 0.2 m of softening stands in for the size of the lens.
                                const h = sqrt(perp2.add(0.04))
                                const integral = atan(b.sub(tClosest).div(h))
                                    .sub(atan(a.sub(tClosest).div(h)))
                                    .div(h)
                                const edge = float(1).sub(perp2.div(radius2))
                                const near = ro.add(rd.mul(clamp(tClosest, a, b)))
                                // A lamp at the water line sits in air six times as dense as the haze; taken
                                // at full weight the ground layer turns every marker light into a fog bank.
                                const layer = densityAt(near, null).sub(u.fogDensity).mul(0.3)
                                const sigma = u.fogDensity.add(params.haloHaze).add(layer)
                                const through = exp(u.fogDensity.mul(a).negate())
                                // Standing inside a halo would tint the whole frame: it fades out as the eye
                                // comes within the halo's own radius and the lens bloom takes over.
                                const eyeDist = length(toLamp)
                                const outside = smoothstep(posRadius.w, posRadius.w.mul(2.5), eyeDist)
                                const weight = edge.mul(edge).mul(outside).mul(through).mul(params.haloGain)
                                const glow = integral.mul(sigma).mul(weight)
                                // A lamp that lost its power has no halo either (src/sim/flood.js).
                                const power = lampPowerNode(ctx, posRadius.xyz)
                                scatter.addAssign(uHaloColor.element(hi).rgb.mul(glow).mul(power))
                            })
                        })
                    })
                }

                // Dynamic cone lights: clip the ray to the cone and its range sphere, sample only inside.
                // Loop variables are plain names in the generated code: nested loops need distinct ones, and
                // everything read through the outer index is pinned in a variable before the inner loop.
                Loop({ start: int(0), end: uLightCount, type: 'int', condition: '<', name: 'li' }, ({ li }) => {
                    const posRange = uLightPosRange.element(li).toVar()
                    const dirCos = uLightDirCos.element(li).toVar()
                    const color = uLightColor.element(li).rgb.toVar()
                    const apex = posRange.xyz
                    const range = posRange.w
                    const axis = dirCos.xyz
                    const cosHalf = dirCos.w
                    const c2 = cosHalf.mul(cosHalf)
                    const co = ro.sub(apex)
                    const rdAxis = dot(rd, axis)
                    const coAxis = dot(co, axis)
                    const rdCo = dot(rd, co)
                    const coCo = dot(co, co)
                    // Quadratic of the double cone: g(t) = (h . axis)^2 - cos^2 |h|^2, inside where g > 0.
                    const qa = rdAxis.mul(rdAxis).sub(c2)
                    const qb = rdAxis.mul(coAxis).sub(c2.mul(rdCo)).mul(2)
                    const qc = coAxis.mul(coAxis).sub(c2.mul(coCo))
                    const disc = qb.mul(qb).sub(qa.mul(qc).mul(4))
                    const sphereDisc = rdCo.mul(rdCo).sub(coCo.sub(range.mul(range)))
                    If(disc.greaterThan(0).and(sphereDisc.greaterThan(0)), () => {
                        const safeA = select(abs(qa).lessThan(1e-6), float(1e-6), qa)
                        const root = sqrt(disc)
                        const r1 = qb.negate().sub(root).div(safeA.mul(2))
                        const r2 = qb.negate().add(root).div(safeA.mul(2))
                        const lo = min(r1, r2)
                        const hi = max(r1, r2)
                        // Shallow ray (a < 0): inside between the roots, on whichever nappe that is.
                        // Steep ray (a > 0): inside the forward nappe from the far root on, or up to the near one.
                        const steep = qa.greaterThan(0)
                        const forward = rdAxis.greaterThan(0)
                        const enter = select(steep, select(forward, hi, float(-1e6)), lo)
                        const exit = select(steep, select(forward, float(1e6), lo), hi)
                        const middle = coAxis.add(rdAxis.mul(lo.add(hi).mul(0.5)))
                        const onForwardNappe = steep.or(middle.greaterThan(0))
                        const sphereRoot = sqrt(sphereDisc)
                        const a = max(max(enter, rdCo.negate().sub(sphereRoot)), 0).toVar()
                        const b = min(min(exit, rdCo.negate().add(sphereRoot)), tMax).toVar()
                        If(b.greaterThan(a).and(onForwardNappe), () => {
                            const span = b.sub(a)
                            const dsCone = span.div(coneSamples)
                            const beam = vec3(0).toVar()
                            const coneLoop = { start: int(0), end: int(coneSamples), type: 'int', condition: '<' }
                            Loop({ ...coneLoop, name: 'ci' }, ({ ci }) => {
                                const t = a.add(dsCone.mul(float(ci).add(jitter)))
                                const pos = ro.add(rd.mul(t))
                                const toPos = pos.sub(apex)
                                const d2 = dot(toPos, toPos)
                                const d = sqrt(d2)
                                const w = toPos.div(max(d, 1e-4))
                                const cosAngle = dot(w, axis)
                                // A gradient across most of the cone's width: a narrow edge makes a solid bar.
                                const radial = smoothstep(cosHalf, mix(cosHalf, float(1), 0.85), cosAngle)
                                const fade = saturate(float(1).sub(d2.div(range.mul(range))))
                                const irradiance = radial.mul(fade).mul(fade).div(d2.add(0.35))
                                const sigma = densityAt(pos, null).add(params.beamHaze)
                                // Seen through the haze between the eye and the beam.
                                const through = exp(u.fogDensity.mul(t).negate())
                                beam.addAssign(
                                    irradiance
                                        .mul(sigma)
                                        .mul(through)
                                        .mul(phase(dot(w, rd.negate()))),
                                )
                            })
                            scatter.addAssign(color.mul(beam).mul(dsCone).mul(params.beamGain))
                        })
                    })
                })

                const transOut = max(trans, float(1).sub(params.maxOpacity))
                return vec4(scatter.mul(tint), transOut)
            })()
        }

        /** The cheap path: closed-form height fog, no march. vec4(in-scatter rgb, transmittance). */
        function analyticNode(depthNode) {
            const camWorld = uniform(camera.matrixWorld)
            const projInv = uniform(camera.projectionMatrixInverse)
            return Fn(() => {
                const depth = depthNode.sample(screenUV).r
                const viewPos = getViewPosition(screenUV, depth, projInv)
                const dist = min(length(viewPos), params.maxDistM)
                const rd = camWorld.mul(vec4(viewPos.normalize(), 0)).xyz
                const ro = camWorld.mul(vec4(0, 0, 0, 1)).xyz
                // Optical depth of an exponential layer along a straight ray, in closed form.
                const h0 = max(ro.y.sub(u.waterLevel), 0).div(params.groundHeightM)
                const slope = rd.y.div(params.groundHeightM)
                const k = slope.mul(dist)
                const safeK = select(abs(k).lessThan(1e-3), float(1e-3), k)
                const layer = params.groundDensity.mul(dist).mul(exp(h0.negate()))
                const layerDepth = layer.mul(float(1).sub(exp(safeK.negate())).div(safeK))
                const optical = u.fogDensity.mul(dist).add(layerDepth)
                const trans = max(exp(optical.negate()), float(1).sub(params.maxOpacity))
                const mid = ro.add(rd.mul(dist.mul(0.5)))
                const light = sampleLamps(mid)
                    .mul(params.lampGain)
                    .add(tint.mul(MIN_INSCATTER * 6))
                    .add(stormColor.mul(u.lightning).mul(params.flashAmbient))
                const rgb = light.mul(tint).mul(float(1).sub(trans))
                return mix(vec4(0, 0, 0, 1), vec4(rgb, trans), params.enabled)
            })()
        }

        /**
         * 4x4 depth-aware filter of the march target: the IGN jitter averages out over the footprint, and a tap
         * whose depth does not match this pixel's is rejected, so fog never bleeds across a pillar's edge.
         */
        function resolveNode(fogTex, depthNode) {
            const near = reference('near', 'float', camera)
            const far = reference('far', 'float', camera)
            const viewDepth = (uvNode) => perspectiveDepthToViewZ(depthNode.sample(uvNode).r, near, far).negate()
            return Fn(() => {
                const size = vec2(textureSize(fogTex))
                const texel = vec2(1).div(size)
                const centerDepth = viewDepth(screenUV).toVar()
                const p = screenUV.mul(size).sub(0.5)
                const base = floor(p).toVar()
                const f = p.sub(base).toVar()
                const tolerance = centerDepth.mul(0.035).add(0.12)
                const sum = vec4(0).toVar()
                const weights = float(0).toVar()
                for (let y = -1; y <= 2; y++) {
                    for (let x = -1; x <= 2; x++) {
                        const offset = vec2(x, y)
                        const tapUv = base.add(offset).add(0.5).mul(texel)
                        const delta = offset.sub(f)
                        const spatial = exp(dot(delta, delta).mul(-0.62))
                        const dz = abs(viewDepth(tapUv).sub(centerDepth)).div(tolerance)
                        // The small constant keeps a pixel with no matching tap from going black.
                        const weight = spatial.mul(exp(dz.mul(dz).negate()).add(0.003))
                        sum.addAssign(fogTex.sample(tapUv).mul(weight))
                        weights.addAssign(weight)
                    }
                }
                const fog = sum.div(weights)
                return mix(vec4(0, 0, 0, 1), fog, params.enabled)
            })()
        }

        let lastTarget = null
        let lastDepth = null
        let appliedScale = 0
        const fogScale = Math.min(Math.max(tier.fogScale ?? 0.5, 0.2), 1)
        const bufferSize = new THREE.Vector2()

        /**
         * The march target is fogScale of the SCENE resolution, whatever that is this frame: post renders the
         * scene pass at ctx.renderScale of the canvas and the auto scaler moves it, so the ratio is read off
         * the depth texture and followed here.
         */
        function syncScale() {
            if (!lastTarget || typeof lastTarget.setResolutionScale !== 'function') return
            const depthWidth = lastDepth?.value?.image?.width ?? 0
            const bufferWidth = ctx.renderer.getDrawingBufferSize(bufferSize).x
            const sceneScale = depthWidth > 0 && bufferWidth > 0 ? Math.min(depthWidth / bufferWidth, 1) : 1
            const wanted = Math.max(fogScale * sceneScale, 0.1)
            if (Math.abs(wanted - appliedScale) < 0.01) return
            appliedScale = wanted
            lastTarget.setResolutionScale(wanted)
        }

        /**
         * Called by post once while it builds its chain. Returns a vec4 node: rgb in-scatter, a transmittance;
         * composite as `color.mul(fog.a).add(fog.rgb)`. `depthNode` is the scene pass's depth TextureNode.
         */
        function build({ depthNode }) {
            if (!depthNode || typeof depthNode.sample !== 'function') {
                throw new Error('volumetrics.build needs depthNode: the scene pass depth TextureNode')
            }
            const wantAnalytic = ctx.params.get('fog') === 'analytic' || tier.fogSteps <= 0
            if (wantAnalytic) return analyticNode(depthNode)
            const fogTex = rtt(marchNode(depthNode), null, null, {
                type: THREE.HalfFloatType,
                depthBuffer: false,
                resolutionScale: fogScale,
            })
            lastTarget = fogTex
            lastDepth = depthNode
            appliedScale = fogScale
            return resolveNode(fogTex, depthNode)
        }

        ctx.api.volumetrics = {
            build,
            addLight,
            params,
            maxLights: MAX_LIGHTS,
            /** The raw march target of the last build (TextureNode), for a debug view. */
            get target() {
                return lastTarget
            },
        }

        this.state = { params, frameJitter, writeLights, syncScale, noiseTex, fallbackGrid, seenAa: '' }
    },

    update(ctx) {
        const state = this.state
        if (!state) return
        state.writeLights()
        state.syncScale()
        // Follow post's real anti-aliasing (it can fall back from TRAA to FXAA), checked twice a second. Set on a
        // change only, so a live override of params.temporal survives between changes.
        if (ctx.time.frame % 30 === 0) {
            let aa = 'none'
            try {
                aa = ctx.api.post?.info?.aa ?? 'none'
            } catch {
                aa = state.seenAa // post has no graph yet
            }
            if (aa !== state.seenAa) {
                state.seenAa = aa
                state.params.temporal.value = aa === 'traa' || aa === 'taau' ? 1 : 0
            }
        }
        // 5.588238 is the IGN frame offset that makes consecutive frames' patterns interleave.
        state.frameJitter.value = state.params.temporal.value > 0 ? (ctx.time.frame % 64) * 5.588238 : 0
    },

    setEnabled(on) {
        if (this.state) this.state.params.enabled.value = on ? 1 : 0
    },
}
