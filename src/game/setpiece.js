// The set piece: what the outfall looks like when it gives way, on every tier.
//
// The director (src/game/director.js) decides when; the water (src/sim/water.js) is the bore itself, a step in
// the surface that every tier draws. This file adds what a step alone does not have:
//
//   the jet      water thrown out of the pump's mouth, for as long as the sea keeps coming: sprites on ballistic arcs
//   the spray    tufts thrown up along the lip of the bore, across the whole hall
//   the wreck    the pump's vanes and hub are gone from the frame the outfall bursts; on compute tiers they leave
//                as debris and splash bursts from ctx.api.particles
//   the veil     a page-level tint while the eye is under water (ctx.api.setpiece.under, 0..1, for the sound too)
//
// The sprites are stateless: where each one is, is a function of its seed, ctx.u.time and the bore uniform, worked
// out in the vertex shader. No buffers to step, no compute, so the phone tier and WebGL 2 draw the same thing with
// fewer of them. One draw call, off until the burst.
//
// Light: the jet comes out of the dark end of the hall, so the sprites take the light grid where lamps still burn,
// the storm in a flash, and the player's own lamp, approximated here as a cone around the view direction (sprites
// are unlit materials: the real spot light does not reach them).

import {
    cameraPosition,
    cameraViewMatrix,
    cos,
    cross,
    float,
    fract,
    instancedArray,
    length,
    max,
    normalize,
    positionGeometry,
    pow,
    select,
    sin,
    smoothstep,
    uniform,
    uv,
    varying,
    vec3,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

import { BORE_CURVE } from '../sim/flood.js'

/** Sprites by tier level (0 = phone and low). Fill rate is what they cost, so few and soft. */
const JET_COUNT = [40, 72, 110]
const SPRAY_COUNT = [56, 110, 170]
const PHONE_SCALE = 0.7
const JET_FULL_S = 9 // the jet runs at full strength this long, then eases as the hall fills
const JET_EASE_S = 14
const WARM_FRAMES = 240 // sim steps the sprites are drawn for before the burst, dead, to have their pipeline built
const VEIL_COLOR = 'radial-gradient(ellipse at 50% 35%, rgba(22,64,66,0.78), rgba(3,14,18,0.96))'

let S = null

export const feature = {
    id: 'setpiece',
    label: 'The Surge',
    describe: 'The outfall bursting: the jet out of the pump, spray on the bore, the wreck, the view under water',

    async init(ctx) {
        const layout = ctx.layout
        const heart = layout?.heart
        const hall = layout?.hall
        if (!heart || !hall) return
        const level = ctx.tier?.level ?? 0
        const scale = ctx.tier?.name === 'phone' ? PHONE_SCALE : 1
        const jetCount = Math.round(JET_COUNT[level] * scale)
        const sprayCount = Math.round(SPRAY_COUNT[level] * scale)
        const count = jetCount + sprayCount
        const rng = ctx.rng(0x5e7b1e)

        // seed: x, y = across the mouth (jet) or x across the hall (spray); z = phase; w = 1 for the jet
        // aux: x = speed, y = size, z = period (s), w = lift
        const seedData = new Float32Array(count * 4)
        const auxData = new Float32Array(count * 4)
        for (let i = 0; i < count; i++) {
            const o = i * 4
            if (i < jetCount) {
                const a = rng() * Math.PI * 2
                const r = Math.sqrt(rng()) * 0.72
                seedData[o] = Math.cos(a) * r
                seedData[o + 1] = Math.sin(a) * r * 0.8 - 0.22 // more of it from the lower half
                // Many start at once: the first second is the punch, the rest keeps it pouring.
                seedData[o + 2] = rng() * rng()
                seedData[o + 3] = 1
                auxData[o] = 9 + rng() * 9
                auxData[o + 1] = 1.5 + rng() * 2.2
                auxData[o + 2] = 1.7 + rng() * 1.1
                auxData[o + 3] = 0.5 + rng() * 4.5
            } else {
                seedData[o] = rng()
                seedData[o + 1] = rng()
                seedData[o + 2] = rng()
                seedData[o + 3] = 0
                auxData[o] = 0.5 + rng() * 0.6
                auxData[o + 1] = 0.8 + rng() * 1.5
                auxData[o + 2] = 0.9 + rng() * 0.9
                auxData[o + 3] = 0.6 + rng() * 1.6
            }
        }

        const u = ctx.u
        const uBurst = uniform(-1) // seconds since the outfall gave way; below zero: not yet
        const uJet = uniform(0) // strength of the jet, 0..1
        const material = new THREE.MeshBasicNodeMaterial()
        material.name = 'setpiece-spray'
        material.transparent = true
        material.depthWrite = false
        material.side = THREE.DoubleSide
        material.fog = false
        material.blending = THREE.CustomBlending
        material.blendEquation = THREE.AddEquation
        material.blendSrc = THREE.OneFactor
        material.blendDst = THREE.OneMinusSrcAlphaFactor
        material.blendSrcAlpha = THREE.OneFactor
        material.blendDstAlpha = THREE.OneMinusSrcAlphaFactor
        {
            const seed = instancedArray(seedData, 'vec4').toAttribute()
            const aux = instancedArray(auxData, 'vec4').toAttribute()
            const isJet = seed.w.greaterThan(0.5)
            const time = u.time

            // The jet: out of the mouth along +Z, falling.
            const period = aux.z
            const since = uBurst.sub(seed.z.mul(period))
            const age = fract(since.div(period)).mul(period)
            const mouth = vec3(
                seed.x.mul(heart.radius).add(heart.pos[0]),
                seed.y.mul(heart.radius).add(heart.pos[1]),
                heart.pos[2] + 1.5,
            )
            const fall = age.mul(age).mul(-4.9)
            const jetPos = vec3(
                mouth.x.add(seed.x.mul(3.2).mul(age)),
                mouth.y.add(aux.w.mul(age)).add(fall),
                mouth.z.add(aux.x.mul(age)),
            )
            const jetLife = smoothstep(0, 0.12, age)
                .mul(smoothstep(period, period.mul(0.55), age))
                .mul(select(since.greaterThan(0), float(1), float(0)))
                .mul(uJet)
            const jetSize = aux.y.mul(age.mul(0.9).add(0.7))

            // The spray: tufts thrown up along the lip of the bore, each on its own short arc.
            const bore = u.bore
            const x = seed.x.mul(hall.max[0] - hall.min[0]).add(hall.min[0])
            const dx = x.sub(heart.pos[0])
            const front = bore.x.sub(dx.mul(dx).mul(BORE_CURVE))
            const cycle = fract(time.mul(aux.x).add(seed.z))
            const arc = sin(cycle.mul(Math.PI))
            const sprayPos = vec3(
                x.add(sin(seed.y.mul(40).add(time.mul(0.7))).mul(0.6)),
                u.waterLevel
                    .add(bore.y.mul(0.55))
                    .add(bore.z.mul(0.7))
                    .add(arc.mul(aux.w))
                    .add(cycle.mul(0.4)),
                front.sub(0.9).sub(cycle.mul(seed.y.mul(2.2).add(0.6))),
            )
            const sprayLife = arc.mul(bore.w).mul(smoothstep(0.1, 0.9, bore.z))
            const spraySize = aux.y.mul(cycle.mul(0.7).add(0.6))

            const center = select(isJet, jetPos, sprayPos)
            const life = select(isJet, jetLife, sprayLife)
            const size = select(isJet, jetSize, spraySize)

            const toCam = cameraPosition.sub(center)
            const dist = length(toCam)
            const viewDir = toCam.div(max(dist, 1e-4))
            const right = normalize(cross(vec3(0, 1, 0), viewDir).add(vec3(1e-5, 0, 0)))
            const up = cross(viewDir, right)
            const corner = positionGeometry.xy
            // Spin each sprite a little, so a row of them is not a row of the same blob.
            const spin = seed.z.mul(6.283).add(age.mul(0.6))
            const cs = cos(spin)
            const sn = sin(spin)
            const cx = corner.x.mul(cs).sub(corner.y.mul(sn))
            const cy = corner.x.mul(sn).add(corner.y.mul(cs))
            material.positionNode = center.add(right.mul(cx).mul(size)).add(up.mul(cy).mul(size))

            // Light: the grid where lamps still burn, the storm, the player's lamp as a cone about the view axis.
            const sampleFog = ctx.api.lightgrid?.sampleFog
            let grid = vec3(0.02, 0.022, 0.026)
            if (typeof sampleFog === 'function') {
                try {
                    grid = vec3(sampleFog(center))
                } catch {
                    // the flat ambient above
                }
            }
            const forward = vec3(
                cameraViewMatrix[0].z.negate(),
                cameraViewMatrix[1].z.negate(),
                cameraViewMatrix[2].z.negate(),
            )
            const inBeam = smoothstep(0.9, 0.985, viewDir.negate().dot(forward))
            const lamp = vec3(0.8, 0.9, 1)
                .mul(u.flashlight)
                .mul(inBeam)
                .mul(float(7).div(max(dist, 3)))
            const storm = vec3(0.55, 0.68, 0.9).mul(u.lightning.mul(0.8).add(0.012))
            const light = varying(grid.mul(2.2).add(storm).add(lamp), 'vSprayLight')
            // Gone before the camera is inside one: never a hard card in the face.
            const fade = varying(life.mul(smoothstep(0.8, 3.5, dist)), 'vSprayFade')
            const wobble = varying(seed.z.mul(31), 'vSprayWobble')

            const st = uv().sub(0.5).mul(2)
            const d = length(st)
            const lump = sin(st.x.mul(5.3).add(wobble)).mul(sin(st.y.mul(4.1).sub(wobble.mul(1.7)))).mul(0.22)
            const falloff = pow(float(1).sub(d.add(lump)).saturate(), 1.5)
            const alpha = falloff.mul(fade)
            material.colorNode = light.mul(vec3(0.7, 0.76, 0.78)).mul(alpha)
            material.opacityNode = alpha.mul(0.5)
        }
        const quad = new THREE.PlaneGeometry(2, 2)
        quad.name = 'setpiece-spray-quad'
        const mesh = new THREE.Mesh(quad, material)
        mesh.name = 'setpiece-spray'
        mesh.count = count
        mesh.frustumCulled = false
        mesh.castShadow = false
        mesh.receiveShadow = false
        mesh.renderOrder = 19
        mesh.matrixAutoUpdate = false
        // Drawn (with nothing to show: every sprite is dead before the burst) through the first frames, so that
        // its pipeline is built while the title card is up and not on the frame the outfall gives way.
        mesh.visible = true
        const group = new THREE.Group()
        group.name = 'setpiece'
        group.add(mesh)
        ctx.scene.add(group)

        // --- The veil: under water the page goes green-black. Not in a capture: a still is of the canvas. ---
        let veil = null
        if (!ctx.capture && typeof document !== 'undefined') {
            veil = document.createElement('div')
            veil.id = 'tw-veil'
            veil.style.cssText = `position:fixed;inset:0;pointer-events:none;display:none;opacity:0;background:${VEIL_COLOR}`
            // Straight after the canvas: over the picture, under the HUD, the pause panel and the thumbs.
            const view = ctx.renderer?.domElement
            if (view?.parentNode) view.after(veil)
            else document.body.appendChild(veil)
        }

        const s = {
            ctx,
            group,
            mesh,
            uBurst,
            uJet,
            burstAt: -1,
            warm: true,
            burst: null,
            under: 0,
            veil,
            veilShown: -1,
            heartPos: new THREE.Vector3(heart.pos[0], heart.pos[1], heart.pos[2] + 2),
            lowPos: new THREE.Vector3(heart.pos[0], 2, heart.pos[2] + 3),
            out: new THREE.Vector3(0, 0.25, 1).normalize(),
        }
        S = s

        const DEBRIS = { speed: 17, spread: 0.55, life: 5, size: 0.3, radius: 5 }
        const SPLASH = { speed: 15, spread: 0.7, life: 2.2, radius: 5 }
        const burst = (already) => {
            s.burstAt = ctx.time.t - already
            mesh.visible = true
            const world = ctx.api.world?.heart
            if (world?.vanes) world.vanes.visible = false
            if (world?.hub) world.hub.visible = false
            if (already > 0.5) return
            try {
                ctx.api.particles?.burst?.('debris', s.heartPos, s.out, 220, DEBRIS)
                ctx.api.particles?.burst?.('splash', s.heartPos, s.out, 320, SPLASH)
                ctx.api.particles?.burst?.('splash', s.lowPos, s.out, 260, SPLASH)
            } catch {
                // particles are their own feature
            }
            ctx.events.emit('splash', { pos: s.lowPos, power: 2.5 })
        }
        s.burst = burst

        ctx.api.setpiece = {
            /** 0..1: how far the eye is under water. */
            get under() {
                return s.under
            },
            get burstAt() {
                return s.burstAt
            },
            group,
            sprites: count,
        }
    },

    update(ctx, dt) {
        const s = S
        if (!s) return
        // Asked every frame and not heard as an event: a posed still starts in the middle of it.
        if (s.burstAt < 0) {
            const already = ctx.api.director?.sinceBurst ?? -1
            if (already >= 0) s.burst(already)
            else if (s.warm && ctx.time.frame > WARM_FRAMES) {
                s.warm = false
                s.mesh.visible = false
            }
        }
        if (s.burstAt >= 0) {
            const since = ctx.time.t - s.burstAt
            s.uBurst.value = since
            const ease = Math.min(1, Math.max(0, (since - JET_FULL_S) / JET_EASE_S))
            s.uJet.value = 1 - 0.9 * ease * ease * (3 - 2 * ease)
            // Once the bore has left and the jet is a trickle under the surface there is nothing left to draw.
            const heartY = ctx.layout.heart.pos[1]
            const drowned = ctx.u.waterLevel.value > heartY + 2
            if (drowned && ctx.u.bore.value.w < 0.5) s.mesh.visible = false
        }

        // Under water: by how far the eye is below the surface where it is.
        const eye = ctx.api.player?.eye ?? ctx.camera.position
        const surface = ctx.flood?.levelAt?.(eye.x, eye.z) ?? -Infinity
        // ... and for the moment the bore has them, whatever the swim physics has made of the eye height.
        const held = ctx.api.director?.caught === true ? 1 : 0
        const target = Math.max(held, Math.min(1, Math.max(0, (surface - eye.y + 0.06) / 0.22)))
        const rate = target > s.under ? 14 : 5
        s.under += (target - s.under) * (1 - Math.exp(-rate * dt))
        if (s.under < 0.004) s.under = 0
        if (s.veil) {
            const shown = Math.round(s.under * 50) / 50
            if (shown !== s.veilShown) {
                if (shown === 0 || s.veilShown <= 0) s.veil.style.display = shown === 0 ? 'none' : 'block'
                s.veilShown = shown
                s.veil.style.opacity = String(shown)
            }
        }
    },
}
