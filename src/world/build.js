// STUB: replaced by its owner in a later phase
//
// A gray-box blockout of the Pillar Hall from ctx.layout: floor, ceiling, pillars, solids and lamp markers, all
// through ctx.api.surface and ctx.api.instancing.createBatch so the real shading and instancing features are
// exercised as soon as they land.

import * as THREE from 'three/webgpu'

import { readVec3 } from '../core/context.js'
import { createColliders } from './colliders.js'
import { unitBox } from './kit.js'

// Used only while world/layout.js does not exist; the numbers repeat the contract in NOTES.md.
function fallbackLayout() {
    const pillars = []
    for (const x of [-28, -14, 0, 14, 28]) {
        for (let row = 0; row < 8; row++) pillars.push({ pos: [x, 11, -73.5 + row * 21], size: [2.2, 22, 7] })
    }
    const lamps = pillars.filter((_, i) => i % 3 === 0).map((p) => ({ pos: [p.pos[0] + 1.4, 5, p.pos[2]] }))
    return { hall: { min: [-42, 0, -84], max: [42, 22, 84] }, pillars, solids: [], lamps }
}

const a = new THREE.Vector3()
const b = new THREE.Vector3()
const lo = new THREE.Vector3()
const hi = new THREE.Vector3()
const one = new THREE.Vector3(1, 1, 1)
const thin = new THREE.Vector3(0.01, 0.01, 0.01)
const noTurn = new THREE.Quaternion()
const matrix = new THREE.Matrix4()

/** Instance matrices for unit boxes given as { center, size } pairs written by `each(i, center, size)`. */
function boxMatrices(count, each) {
    const out = new Float32Array(count * 16)
    for (let i = 0; i < count; i++) {
        each(i, a, b)
        matrix.compose(a, noTurn, b).toArray(out, i * 16)
    }
    return out
}

export const feature = {
    id: 'world',
    label: 'World',
    describe: 'The level geometry built from the layout data; the stub is a gray-box blockout',

    async init(ctx) {
        const layout = ctx.layout ?? fallbackLayout()
        if (!ctx.layout) ctx.toast('world/layout.js is missing: showing the built-in blockout.', 'warn')

        const root = new THREE.Group()
        root.name = 'world-blockout'
        const box = unitBox()
        const boxes = []
        const addBox = (min, max, kind) => boxes.push({ min: min.toArray(), max: max.toArray(), kind })
        const addCenteredBox = (center, size, kind) =>
            addBox(lo.copy(center).addScaledVector(size, -0.5), hi.copy(center).addScaledVector(size, 0.5), kind)

        const hallMin = readVec3(layout.hall?.min ?? [-42, 0, -84], new THREE.Vector3())
        const hallMax = readVec3(layout.hall?.max ?? [42, 22, 84], new THREE.Vector3())
        const hallSize = hallMax.clone().sub(hallMin)
        const hallMid = hallMin.clone().add(hallMax).multiplyScalar(0.5)

        const concrete = ctx.api.surface({ name: 'blockout-concrete', color: 0x8b8f8c, roughness: 0.85 })
        // The real layout brings its own shell (floor, ceiling with grate openings) as solids.
        const solids = (layout.solids ?? []).filter((solid) => solid?.min && solid?.max)
        const hasKind = (kind) => solids.some((solid) => solid.kind === kind)
        const slabs = [
            ['world-floor', 'floor', hallMin.y - 0.5, 0x4a4f50],
            ['world-ceiling', 'ceiling', hallMax.y + 0.5, 0x6d716f],
        ]
        for (const [name, kind, y, color] of slabs) {
            if (hasKind(kind)) continue
            const slab = new THREE.Mesh(box, ctx.api.surface({ name, color, roughness: 0.9 }))
            slab.name = name
            slab.position.set(hallMid.x, y, hallMid.z)
            slab.scale.set(hallSize.x, 1, hallSize.z)
            slab.receiveShadow = true
            root.add(slab)
            addBox(lo.set(hallMin.x, y - 0.5, hallMin.z), hi.set(hallMax.x, y + 0.5, hallMax.z), 'concrete')
        }

        const pillars = layout.pillars ?? []
        if (pillars.length > 0) {
            const matrices = boxMatrices(pillars.length, (i, center, size) => {
                readVec3(pillars[i].pos, center)
                readVec3(pillars[i].size, size)
                // A position on the floor is a base, not a center: stand the box on it.
                if (center.y < size.y * 0.25) center.y += size.y * 0.5
                addCenteredBox(center, size, 'concrete')
            })
            root.add(
                ctx.api.instancing.createBatch({
                    name: 'world-pillars',
                    lods: [box],
                    material: concrete,
                    matrices,
                    radius: 12,
                }),
            )
        }

        if (solids.length > 0) {
            const matrices = boxMatrices(solids.length, (i, center, size) => {
                readVec3(solids[i].min, lo)
                readVec3(solids[i].max, hi)
                addBox(lo, hi, solids[i].kind ?? 'solid')
                center.addVectors(lo, hi).multiplyScalar(0.5)
                size.subVectors(hi, lo).max(thin)
            })
            root.add(
                ctx.api.instancing.createBatch({
                    name: 'world-solids',
                    lods: [box],
                    material: ctx.api.surface({ name: 'blockout-solid', color: 0x70787c, roughness: 0.7 }),
                    matrices,
                    radius: 10,
                }),
            )
        }

        const lamps = layout.lamps ?? []
        if (lamps.length > 0) {
            const bulb = new THREE.SphereGeometry(0.18, 12, 8)
            const glow = ctx.api.surface({ name: 'blockout-lamp', color: 0x221a10, emissive: 0xffb347, roughness: 0.4 })
            glow.emissiveIntensity = 6
            const matrices = new Float32Array(lamps.length * 16)
            for (let i = 0; i < lamps.length; i++) {
                matrix.compose(readVec3(lamps[i].pos, a), noTurn, one).toArray(matrices, i * 16)
            }
            const batch = ctx.api.instancing.createBatch({
                name: 'world-lamps',
                lods: [bulb],
                material: glow,
                matrices,
                radius: 0.2,
            })
            batch.castShadow = false
            root.add(batch)
        }

        ctx.scene.add(root)
        ctx.api.colliders = createColliders(boxes)
    },
}
