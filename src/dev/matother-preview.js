// Dev harness for the non-concrete materials (?dev=matother-preview): a rack with one bay per material, a panel
// and a sphere in each, lamps as instanced lenses so the per-instance flicker shows, and a wall of signs. It
// registers the four family files itself, so it works whether or not the materials registry is loaded.
//
//   node tools/capture.mjs --shot default --only shading --tier ultra --size 640x360 --out captures/dev/matother \
//       --query "dev=matother-preview"
//   &mfocus=metal-painted   put that bay in front of the camera        &mdist=1.2   camera distance in meters
//   &mdark=1                kill the key light: lamps and lit signs only
//
// The default shot looks from (0, 7, 80) down -Z, so the rack stands at z = 80 - mdist. Not part of the game.

import * as THREE from 'three/webgpu'

import { register as registerEmissive } from '../world/materials/emissive.mat.js'
import { register as registerGlass } from '../world/materials/glass.mat.js'
import { register as registerMetal } from '../world/materials/metal.mat.js'
import { register as registerMisc, signCell } from '../world/materials/misc.mat.js'

const BAYS = [
    ['metal-painted', 'metal-rust', 'metal-galv', 'hazard', 'rubber', 'glass', 'wood'],
    ['lamp-sodium', 'lamp-cyan', 'lamp-tube', 'lamp-tube-flicker', 'lamp-red', 'lamp-beacon', 'grating'],
]
const SIGNS = [
    ['TW-9', 'stencil', 1.3],
    ['C4', 'stencil', 1],
    ['SUMP 4', 'stencil', 1],
    ['DEPTH 0.6 M', 'plate', 1],
    ['NO ENTRY ABOVE 1.0 M', 'plate', 1],
    ['KEEP CLEAR OF GATE', 'plate', 1],
    ['VALVE ROOM 2', 'plate', 1],
    ['< LIFT 2', 'arrow', 1],
    ['EXIT >', 'lit', 1],
    ['0', 'staff', 1.667],
]
const PITCH_M = 1.05
const EYE = [0, 7, 80]

/** A dim storm-blue sky with one warm patch, so metals have something to mirror when no feature set one. */
function previewEnvironment() {
    const w = 64
    const h = 32
    const data = new Uint16Array(w * h * 4)
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const up = 1 - y / (h - 1)
            const warm = Math.exp(-(((x / w - 0.3) * 6) ** 2) - ((up - 0.62) * 7) ** 2) * 2.4
            const sky = 0.02 + 0.2 * up * up
            const i = (y * w + x) * 4
            data[i] = THREE.DataUtils.toHalfFloat(sky * 0.7 + warm)
            data[i + 1] = THREE.DataUtils.toHalfFloat(sky * 0.85 + warm * 0.62)
            data[i + 2] = THREE.DataUtils.toHalfFloat(sky * 1.1 + warm * 0.3)
            data[i + 3] = THREE.DataUtils.toHalfFloat(1)
        }
    }
    const map = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.HalfFloatType)
    map.name = 'matother-preview-environment'
    map.mapping = THREE.EquirectangularReflectionMapping
    map.minFilter = THREE.LinearFilter
    map.magFilter = THREE.LinearFilter
    map.needsUpdate = true
    return map
}

export const feature = {
    id: 'dev:matother-preview',
    label: 'Material rack',
    describe: 'Preview harness: one bay per non-concrete material, lamps and signs',

    async init(ctx) {
        const materials = new Map()
        const add = (name, material) => {
            materials.set(name, material)
            return material
        }
        for (const register of [registerMetal, registerGlass, registerEmissive, registerMisc]) register(ctx, add)

        const distance = Number.parseFloat(ctx.params.get('mdist') ?? '') || 3.3
        const focus = ctx.params.get('mfocus')
        const dark = ctx.params.get('mdark') === '1'

        const rack = new THREE.Group()
        rack.name = 'matother-rack'
        ctx.scene.add(rack)
        ctx.scene.background = new THREE.Color(0x030507)
        if (!ctx.scene.environment) ctx.scene.environment = previewEnvironment()
        ctx.scene.environmentIntensity = 0.6

        const mesh = (name, geometry, material, x, y, z) => {
            const object = new THREE.Mesh(geometry, material)
            object.name = name
            object.position.set(x, y, z)
            object.frustumCulled = false
            rack.add(object)
            return object
        }
        const instanced = (name, geometry, material, offsets) => {
            const object = new THREE.InstancedMesh(geometry, material, offsets.length)
            object.name = name
            object.frustumCulled = false
            const matrix = new THREE.Matrix4()
            for (let i = 0; i < offsets.length; i++) {
                matrix.makeTranslation(offsets[i][0], offsets[i][1], offsets[i][2])
                object.setMatrixAt(i, matrix)
            }
            rack.add(object)
            return object
        }

        const backdrop = ctx.api.surface({ name: 'matother-backdrop', color: 0x4a4d4e, roughness: 0.92, metalness: 0 })
        mesh('matother-wall', new THREE.PlaneGeometry(14, 7), backdrop, 0, 0, -0.5)

        const panel = new THREE.BoxGeometry(0.66, 0.66, 0.05)
        const ball = new THREE.SphereGeometry(0.17, 40, 24)
        const dome = new THREE.SphereGeometry(0.13, 32, 20)
        const tube = new THREE.CylinderGeometry(0.019, 0.019, 0.8, 16, 1).rotateZ(Math.PI / 2)
        const centers = new Map()

        for (let r = 0; r < BAYS.length; r++) {
            for (let c = 0; c < BAYS[r].length; c++) {
                const name = BAYS[r][c]
                const material = materials.get(name)
                const x = (c - (BAYS[r].length - 1) / 2) * PITCH_M
                const y = 1.0 - r * 1.05
                centers.set(name, [x, y])
                if (name.startsWith('lamp-tube')) {
                    // Three tubes: with the flicker material each is at a different point of dying.
                    instanced(`matother-${name}`, tube, material, [
                        [x, y + 0.26, 0],
                        [x, y, 0],
                        [x, y - 0.26, 0],
                    ])
                    mesh(
                        `matother-${name}-tray`,
                        new THREE.BoxGeometry(0.9, 0.86, 0.04),
                        materials.get('metal-painted'),
                        x,
                        y,
                        -0.07,
                    )
                } else if (name.startsWith('lamp-')) {
                    instanced(`matother-${name}`, dome, material, [
                        [x - 0.24, y + 0.12, 0],
                        [x + 0.24, y - 0.12, 0],
                    ])
                    mesh(
                        `matother-${name}-plate`,
                        new THREE.BoxGeometry(0.9, 0.7, 0.04),
                        materials.get('metal-rust'),
                        x,
                        y,
                        -0.16,
                    )
                } else if (name === 'grating') {
                    // One deck seen from above at a walking angle, one overhead, a lamp under each to see through to.
                    const deck = new THREE.BoxGeometry(0.9, 0.04, 0.9)
                    mesh('matother-grating-low', deck, material, x, y - 0.5, 0.25)
                    mesh('matother-grating-high', deck, material, x, y + 0.38, 0.25)
                    mesh('matother-grating-glow', dome, materials.get('lamp-cyan'), x, y - 0.8, 0.2).scale.setScalar(
                        0.5,
                    )
                    mesh('matother-grating-under', panel, materials.get('hazard'), x, y - 0.95, 0.25).rotation.x =
                        -Math.PI / 2
                    mesh('matother-grating-side', new THREE.BoxGeometry(0.5, 0.5, 0.04), material, x, y - 0.05, -0.2)
                    centers.set('grating-deck', [x, y - 0.5, 0.25])
                } else if (name === 'wood') {
                    const crate = new THREE.BoxGeometry(0.9, 0.9, 0.9).translate(0, 0.45, 0)
                    const box = mesh('matother-wood-crate', crate, material, x, y - 0.4, -0.05)
                    box.rotation.y = 0.55
                    box.scale.setScalar(0.78)
                } else if (name === 'glass') {
                    // Something to see through the pane: a dial and a small lamp.
                    mesh(
                        'matother-glass-dial',
                        new THREE.CylinderGeometry(0.2, 0.2, 0.04, 28).rotateX(Math.PI / 2),
                        materials.get('metal-galv'),
                        x - 0.08,
                        y + 0.08,
                        -0.3,
                    )
                    mesh(
                        'matother-glass-bulb',
                        dome,
                        materials.get('lamp-sodium'),
                        x + 0.22,
                        y - 0.2,
                        -0.3,
                    ).scale.setScalar(0.35)
                    const pane = mesh('matother-glass-pane', new THREE.BoxGeometry(0.8, 0.8, 0.02), material, x, y, 0)
                    pane.rotation.y = -0.5
                    pane.renderOrder = 2
                } else {
                    mesh(`matother-${name}-panel`, panel, material, x - 0.08, y + 0.05, -0.1).rotation.y = 0.35
                    mesh(`matother-${name}-ball`, ball, material, x + 0.22, y - 0.2, 0.2)
                }
            }
        }

        // The sign wall: the same quads the world builder makes from signCell().
        {
            const parts = []
            let x = -3.4
            const y = -1.45
            for (const [text, style, scale] of SIGNS) {
                const cell = signCell(ctx, text, style)
                const h = 0.6 * scale * 0.9
                const w = h * cell.aspect
                const quad = new THREE.PlaneGeometry(w, h)
                const [u0, v0, u1, v1] = cell.uv
                const uvs = quad.attributes.uv
                for (let i = 0; i < uvs.count; i++)
                    uvs.setXY(i, u0 + (u1 - u0) * uvs.getX(i), v0 + (v1 - v0) * uvs.getY(i))
                quad.translate(x + w / 2, y + (style === 'staff' ? 0.15 : 0), -0.46)
                centers.set(`sign-${text}`, [x + w / 2, y])
                parts.push(quad)
                x += w + 0.1
            }
            // Merge by hand: positions, normals and uvs of a list of quads.
            const merged = new THREE.BufferGeometry()
            const count = parts.length * 6
            const position = new Float32Array(count * 3)
            const normal = new Float32Array(count * 3)
            const uvOut = new Float32Array(count * 2)
            let v = 0
            for (const part of parts) {
                const flat = part.toNonIndexed()
                position.set(flat.attributes.position.array, v * 3)
                normal.set(flat.attributes.normal.array, v * 3)
                uvOut.set(flat.attributes.uv.array, v * 2)
                v += 6
            }
            merged.setAttribute('position', new THREE.BufferAttribute(position, 3))
            merged.setAttribute('normal', new THREE.BufferAttribute(normal, 3))
            merged.setAttribute('uv', new THREE.BufferAttribute(uvOut, 2))
            mesh('matother-signs', merged, materials.get('sign'), 0, 0, 0)
            centers.set('sign', [0, y])
        }

        // Frame the rack, or one bay of it, for the default shot.
        const center = centers.get(focus) ?? [0, -0.25]
        rack.position.set(EYE[0] - center[0], EYE[1] - 0.04 - center[1], EYE[2] - distance)
        if (ctx.params.get('mview') === 'down' && ctx.shot) {
            // Stand on nothing and look steeply down through the low grating deck (&mdist= is the height above it).
            // The capture pins the camera to ctx.shot every frame, so the shot itself is re-aimed.
            const deck = centers.get('grating-deck')
            rack.position.set(EYE[0] - deck[0], EYE[1] - distance - deck[1], EYE[2] - 0.55 * distance - deck[2])
            ctx.shot.pos = [EYE[0], EYE[1], EYE[2]]
            ctx.shot.look = [EYE[0], EYE[1] - distance, EYE[2] - 0.55 * distance]
        }

        // Preview lights, created here at init and never touched again: a warm key from the upper left and a
        // cool kicker from the right, in the contract's units (white diffuse at 3 m from the key reads about 1).
        const key = new THREE.PointLight(0xffe2c4, dark ? 0 : 70, 0, 2)
        key.name = 'matother-key-light'
        key.position.set(EYE[0] - 1.6, EYE[1] + 2.4, EYE[2] - distance + 4.2)
        const kicker = new THREE.PointLight(0x8fb8ff, dark ? 0 : 12, 0, 2)
        kicker.name = 'matother-kicker-light'
        kicker.position.set(EYE[0] + 3.2, EYE[1] - 0.6, EYE[2] - distance + 2.2)
        // The real shading feature lights surfaces from its own fixed set and ignores the scene's light list, so
        // the same two lights are also requested from its pool (a no-op when shading is absent).
        if (!dark) {
            // Pool intensities are in the contract's units (1 = a sodium work lamp), not candela.
            ctx.api.lights?.flash?.(key.position, 0xffe2c4, 1.6, 1e9)
            ctx.api.lights?.flash?.(kicker.position, 0x8fb8ff, 0.3, 1e9)
        }
        ctx.scene.add(key, kicker)
        ctx.scene.traverse((object) => {
            // The stub shading rig is daylight; this is a night rack.
            if (object.isDirectionalLight) object.intensity = dark ? 0 : 0.25
            else if (object.isHemisphereLight) object.intensity = dark ? 0.02 : 0.12
        })
    },
}
