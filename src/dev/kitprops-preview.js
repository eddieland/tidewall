// Preview harness for src/world/kit-props.js: every prop, lamp, pipe, rail and cable laid out on a floor under
// plain light, so silhouettes can be judged without the rest of the game.
//
//   node tools/capture.mjs --shot hall-entry --only none --tier ultra --size 640x360 \
//        --out captures/dev/kitprops --suffix -wide --query "dev=kitprops-preview&view=wide"
//
// ?view=  wide | props | props2 | lamps | runs | boat | tarp | small   picks the camera (it rewrites the pose of
//         the shot in memory, since a capture pins the camera to the shot)
// ?lod=   0 | 1 | 2    which LOD to show (clamped to what each piece has)
// ?mats=real           use ctx.api.materials.get(name) where the materials feature is loaded
//
// The stage sits 300 m above the hall so it never collides with the world if both are loaded.

import { attribute, color, float, mix, vec3 } from 'three/tsl'
import * as THREE from 'three/webgpu'

import { lampYaw, makeProps } from '../world/kit-props.js'

const STAGE_Y = 300

// Stand-ins for the NOTES.md material list: [base, accent, roughness, metalness].
const PALETTE = {
    wood: [0x6b5236, 0x7d8388, 0.8, 0],
    'metal-painted': [0x3f5a52, 0x1c1e20, 0.5, 0.6],
    'metal-rust': [0x5a3a26, 0x2a2420, 0.75, 0.7],
    'metal-galv': [0x8a9096, 0x55595e, 0.45, 0.85],
    hazard: [0xd8601a, 0xe8e8e0, 0.6, 0],
    concrete: [0x7c7f7c, 0x5a3626, 0.9, 0],
    rubber: [0x2e4a44, 0x1a1a1a, 0.85, 0],
    glass: [0x9fc4c8, 0x9fc4c8, 0.08, 0],
    sign: [0xd9d4c2, 0x222222, 0.6, 0],
}
const EMISSIVE = {
    'lamp-sodium': 0xffa040,
    'lamp-cyan': 0x30e0ff,
    'lamp-tube': 0xdfeaff,
    'lamp-red': 0xff2010,
    'lamp-beacon': 0xff8a10,
}

const VIEWS = {
    wide: { pos: [0, 4.2, 15], look: [0, 1.2, -3], fov: 55 },
    props: { pos: [-6.2, 1.7, 4.4], look: [-6.6, 0.55, 0], fov: 50 },
    props2: { pos: [2.6, 1.7, 4.2], look: [2.4, 0.5, 0], fov: 50 },
    small: { pos: [8.4, 1.3, 2.6], look: [8.6, 0.25, 0], fov: 45 },
    boat: { pos: [-4.5, 2.2, -1.0], look: [-8.5, 0.4, -5], fov: 50 },
    tarp: { pos: [1.5, 2.0, 0.2], look: [1.2, 1.0, -5], fov: 50 },
    lamps: { pos: [-2.6, 2.0, -5.4], look: [-2.8, 2.7, -9], fov: 50 },
    'lamp-sodium': { pos: [-4.5, 2.4, -7.3], look: [-5.6, 3.1, -8.75], fov: 45 },
    'lamp-row': { pos: [-1.9, 2.0, -7.2], look: [-1.9, 2.35, -9], fov: 50 },
    'lamp-tube': { pos: [0.5, 3.9, -7.3], look: [1.6, 4.8, -8.0], fov: 50 },
    'lamp-cyan': { pos: [-3.0, 1.75, -8.1], look: [-3.4, 2.2, -8.95], fov: 45 },
    'lamp-beacon': { pos: [-1.2, 2.3, -7.9], look: [-0.5, 2.5, -8.75], fov: 45 },
    gauges: { pos: [4.6, 1.7, -7.6], look: [5.0, 1.9, -9], fov: 50 },
    pendant: { pos: [-0.5, 1.9, -3.2], look: [-1.2, 2.2, -4.0], fov: 40 },
    runs: { pos: [7.5, 2.6, -2.5], look: [9, 2.2, -9], fov: 55 },
    wall: { pos: [5.2, 1.8, -6.4], look: [5.2, 1.7, -9], fov: 50 },
}

export const feature = {
    id: 'dev:kitprops-preview',
    label: 'Kit props preview',
    describe: 'Dev harness: every prop and fixture from world/kit-props.js on a lit floor',

    async init(ctx) {
        const props = makeProps(ctx)
        const lodWanted = Math.max(0, Number.parseInt(ctx.params.get('lod') ?? '0', 10) || 0)
        const useReal = ctx.params.get('mats') === 'real'

        const root = new THREE.Group()
        root.name = 'kitprops-stage'
        root.position.set(0, STAGE_Y, 0)

        const ao = attribute('color', 'vec3')
        const cache = new Map()
        const material = (name, doubleSided) => {
            const key = `${name}:${doubleSided ? 2 : 1}`
            if (cache.has(key)) return cache.get(key)
            let m = null
            const real = useReal ? ctx.api.materials?.get?.(name) : null
            if (real) m = real
            else if (EMISSIVE[name]) {
                m = new THREE.MeshStandardNodeMaterial()
                m.colorNode = color(0x111111)
                m.emissiveNode = color(EMISSIVE[name]).mul(6)
                m.roughness = 0.3
            } else {
                const [base, accent, roughness, metalness] = PALETTE[name] ?? PALETTE.concrete
                m = new THREE.MeshStandardNodeMaterial()
                // Variation tints the base a little; the accent mask swaps in the second color; AO multiplies.
                const tinted = color(base).mul(float(0.82).add(ao.z.mul(0.36)))
                const accented =
                    name === 'hazard' ? mix(color(0x141414), color(accent), ao.z) : color(accent).mul(float(0.8))
                m.colorNode = mix(tinted, accented, ao.y).mul(ao.x.mul(ao.x))
                m.roughness = roughness
                m.metalnessNode = name === 'wood' ? ao.y.mul(0.8) : float(metalness)
                if (name === 'glass') {
                    m.transparent = true
                    m.opacity = 0.2
                    m.colorNode = vec3(0.6, 0.78, 0.8)
                }
            }
            if (doubleSided) m.side = THREE.DoubleSide
            m.name = `kitprops-${name}`
            cache.set(key, m)
            return m
        }

        const pick = (lods) => lods[Math.min(lodWanted, lods.length - 1)]
        const mesh = (geometry, mat, name, doubleSided) => {
            const m = new THREE.Mesh(geometry, material(mat, doubleSided))
            m.name = name
            m.castShadow = mat !== 'glass'
            m.receiveShadow = true
            return m
        }
        const place = (kind, variant, x, y, z, rotY = 0, scale = 1, tilt = 0) => {
            const p = props.prop(kind, variant)
            const group = new THREE.Group()
            group.name = `kitprops-${kind}-${variant}`
            group.add(mesh(pick(p.lods), p.mat, `${group.name}-body`, p.doubleSided))
            for (const part of p.parts) group.add(mesh(pick(part.lods), part.mat, `${group.name}-${part.name}`))
            group.position.set(x, y, z)
            group.rotation.set(0, rotY, tilt)
            group.scale.setScalar(scale)
            root.add(group)
            return group
        }
        const placeLamp = (kind, x, y, z, dir) => {
            const l = props.lamp(kind)
            const group = new THREE.Group()
            group.name = `kitprops-lamp-${kind}`
            group.add(mesh(pick(l.body.lods), l.body.mat, `${group.name}-body`))
            const lens = mesh(pick(l.lens.lods), l.lens.mat, `${group.name}-lens`)
            lens.castShadow = false
            group.add(lens)
            group.position.set(x, y, z)
            group.rotation.y = lampYaw(dir)
            root.add(group)
        }

        // Floor and a back wall with a ceiling lip (the mounted things need something to be mounted on).
        const slab = new THREE.BoxGeometry(1, 1, 1)
        const addSlab = (name, sx, sy, sz, x, y, z, tone) => {
            const m = new THREE.MeshStandardNodeMaterial({ color: tone, roughness: 0.92 })
            m.name = `kitprops-${name}`
            const s = new THREE.Mesh(slab, m)
            s.name = `kitprops-${name}`
            s.scale.set(sx, sy, sz)
            s.position.set(x, y, z)
            s.receiveShadow = true
            s.castShadow = name === 'wall'
            root.add(s)
        }
        addSlab('floor', 44, 0.5, 34, 0, -0.25, -2, 0x565a5b)
        addSlab('wall', 30, 5.2, 0.5, 0, 2.6, -9.25, 0x6a6e6e)
        addSlab('soffit', 30, 0.3, 2.2, 0, 5.05, -8.1, 0x626666)

        // Row 1: the instanced crowd.
        place('crate', 0, -9.4, 0, 0, 0.2)
        place('crate', 1, -8.2, 0, 0.2, -0.15, 1.1)
        place('crate', 2, -8.75, 0.92, 0.1, 0.35, 0.9)
        place('crate', 3, -7.0, 0, -0.2, 0.6)
        place('barrel', 0, -5.9, 0, 0.3, 0.4)
        place('barrel', 1, -5.2, 0, -0.1, 2.0)
        place('barrel', 2, -4.5, 0, 0.4, 4.0)
        place('cone', 0, -3.7, 0, 0.6, 0.3)
        place('cone', 0, -3.2, 0, 0.0, 1.0)
        place('spool', 0, -1.6, 0, 0, 0.5)
        place('spool', 1, 0.2, 0.62, 0.2, 0.2, 0.8, Math.PI / 2 - 0.0)
        place('rubble', 0, 2.4, 0, 0, 0)
        place('rubble', 1, 4.6, 0, 0.2, 1.3, 1.3)
        place('rubble', 2, 6.6, 0, -0.2, 2.2, 0.9)
        for (let i = 0; i < 6; i++) place('rubble-chunk', i, 7.8 + (i % 3) * 0.6, 0, 0.6 - Math.floor(i / 3) * 0.7, i)
        for (let i = 0; i < 4; i++) place('plank', i, 9.9 + i * 0.25, 0, 0.3 - i * 0.15, 0.3 + i * 0.5)
        for (let i = 0; i < 9; i++)
            place('leaf', i % 3, 8.0 + (i % 5) * 0.22, 0, -0.9 - Math.floor(i / 5) * 0.2, i * 1.3)

        // Row 2: the one-offs.
        place('boat', 0, -8.5, -0.12, -5, 0.6, 1, 0.16)
        place('glass-panel', 0, -4.4, 0, -4.6, 0.25)
        place('glass-panel', 0, -3.1, 0, -4.9, 0.25)
        // A tarp thrown over a stack, and one over a rail.
        place('crate', 0, 0.75, 0, -5.0, 0.05)
        place('crate', 1, 1.7, 0, -5.05, -0.05)
        place('crate', 2, 1.2, 0.92, -5.0, 0.1)
        place('tarp', 'over', 1.2, 1.84, -5.0, 0.1, 1.2)
        const railPts = [
            [3.6, STAGE_Y, -4.2],
            [3.6, STAGE_Y, -6.0],
            [7.0, STAGE_Y, -6.0],
            [9.5, STAGE_Y + 1.2, -6.0],
        ]
        const rail = mesh(props.railing(railPts, 1.1), 'metal-galv', 'kitprops-railing')
        rail.position.y = -STAGE_Y
        root.add(rail)
        place('tarp', 'hang', 5.3, 1.1 + 0.024, -6.0, 0)
        place('lamp-hanging', 0, -1.2, 2.2, -4.0)
        const drop = mesh(
            props.cable([-3.5, STAGE_Y + 4.9, -8.6], [-1.2, STAGE_Y + 2.45, -4.0], 0.5),
            'rubber',
            'kitprops-cable-a',
        )
        drop.position.y = -STAGE_Y
        root.add(drop)
        const span = mesh(
            props.cable([-1.2, STAGE_Y + 2.45, -4.0], [11, STAGE_Y + 4.6, -8.9], 1.4),
            'rubber',
            'kitprops-cable-b',
        )
        span.position.y = -STAGE_Y
        root.add(span)

        // The wall: lamps, signs, gauges and pipework.
        const wz = -9.0
        placeLamp('sodium', -5.6, 3.0, wz + 0.45, [0, -0.83, 0.55])
        placeLamp('cyan', -3.4, 2.2, wz + 0.05, [0, -0.3, 1])
        placeLamp('red', -1.9, 2.4, wz + 0.07, [0, 0, 1])
        placeLamp('beacon', -0.5, 2.6, wz + 0.28, [0, 0, 1])
        placeLamp('tube', 1.6, 4.9 - 0.07, -8.0, [0, -1, 0])
        place('sign', 0, 3.2, 2.6, wz + 0.03, 0)
        place('gauge', 0, 4.6, 1.75, wz + 0.06, 0)
        place('gauge', 1, 5.15, 1.75, wz + 0.06, 0, 1.3)
        place('gauge', 2, 5.75, 1.75, wz + 0.06, 0)
        // Pipes are built against the hall's walls, so hand the kit a hall that matches this stage.
        const stageProps = makeProps({
            rng: ctx.rng,
            tier: ctx.tier,
            layout: { hall: { min: [-15, STAGE_Y, wz], max: [15, STAGE_Y + 4.9, 20] } },
        })
        const pipes = [
            [
                [
                    [4.2, STAGE_Y + 1.35, wz + 0.2],
                    [7.2, STAGE_Y + 1.35, wz + 0.2],
                ],
                0.06,
                'metal-painted',
            ],
            [
                [
                    [7.4, STAGE_Y, wz + 0.5],
                    [7.4, STAGE_Y + 3.4, wz + 0.5],
                    [13.5, STAGE_Y + 3.4, wz + 0.5],
                ],
                0.3,
                'metal-rust',
            ],
            [
                [
                    [-14, STAGE_Y + 4.1, wz + 2.2],
                    [9.5, STAGE_Y + 4.1, wz + 2.2],
                    [9.5, STAGE_Y + 4.1, wz + 5.5],
                    [9.5, STAGE_Y, wz + 5.5],
                ],
                0.16,
                'metal-painted',
            ],
            [
                [
                    [11.4, STAGE_Y, wz + 1.3],
                    [11.4, STAGE_Y + 2.2, wz + 1.3],
                    [11.4, STAGE_Y + 2.2, wz + 9],
                ],
                0.55,
                'metal-rust',
            ],
            [
                [
                    [-5.52, STAGE_Y + 4.9, wz + 0.08],
                    [-5.52, STAGE_Y + 3.25, wz + 0.08],
                ],
                0.05,
                'metal-painted',
            ],
        ]
        pipes.forEach(([points, radius, mat], i) => {
            const pipe = mesh(stageProps.pipeRun(points, radius), mat, `kitprops-pipe-${i}`)
            pipe.position.y = -STAGE_Y
            // The ceiling run would throw a band of shadow across the lamps on the wall.
            pipe.castShadow = i !== 2
            root.add(pipe)
        })

        // Plain light: a soft sky, one shadowed key from the upper left, a warm kicker from behind.
        const sky = new THREE.HemisphereLight(0xa9b8cc, 0x33302c, 1.1)
        sky.name = 'kitprops-sky'
        root.add(sky)
        const key = new THREE.DirectionalLight(0xfff1dc, 3.2)
        key.name = 'kitprops-key'
        key.position.set(-9, 14, 11)
        key.target.position.set(0, 0, -3)
        key.target.name = 'kitprops-key-target'
        key.castShadow = true
        key.shadow.mapSize.set(2048, 2048)
        const cam = key.shadow.camera
        cam.left = -17
        cam.right = 17
        cam.top = 12
        cam.bottom = -12
        cam.near = 1
        cam.far = 45
        key.shadow.bias = -0.0006
        key.shadow.normalBias = 0.02
        root.add(key, key.target)
        const kicker = new THREE.DirectionalLight(0x8fb4ff, 0.9)
        kicker.name = 'kitprops-kicker'
        kicker.position.set(10, 6, -4)
        kicker.target.position.set(0, 1, -4)
        kicker.target.name = 'kitprops-kicker-target'
        root.add(kicker, kicker.target)

        ctx.scene.add(root)

        const view = VIEWS[ctx.params.get('view') ?? 'wide'] ?? VIEWS.wide
        const pos = [view.pos[0], view.pos[1] + STAGE_Y, view.pos[2]]
        const look = [view.look[0], view.look[1] + STAGE_Y, view.look[2]]
        if (ctx.shot) {
            // A capture re-applies the shot every frame, so the pose is changed on the shot itself (in memory).
            ctx.shot.pos = pos
            ctx.shot.look = look
            ctx.shot.fov = view.fov
        }
        ctx.camera.position.set(pos[0], pos[1], pos[2])
        ctx.camera.lookAt(look[0], look[1], look[2])
        ctx.camera.fov = view.fov
        ctx.camera.updateProjectionMatrix()
    },
}
