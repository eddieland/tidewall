// Assembles the Pillar Hall from the layout data (world/layout.js) with the kit (world/kit.js, world/kit-props.js),
// the materials registry and GPU instancing.
//
// Draw-call plan (the hall is one room, so merging beats culling):
//   solids      one merged static mesh per material, shadow casting           about 7 draws
//   pillars     one instanced batch with the kit's LODs                       1 batch
//   lamps       body batch + lens batch per kind, plus the flickering tubes   about 12 batches
//   pipes       merged per material; railings and cables one mesh each        about 4 draws
//   props       one batch per kind; signs are one merged mesh of quads        about 11 batches
//   Heart, lift a handful of separate meshes because they move or break       about 9 draws
//   clutter     six batches for about twelve thousand instances               6 batches
//
// Every kit call goes through a helper that falls back to a plain primitive of the right size, so a missing or
// throwing kit function costs detail, never the frame.

import { vec3 } from 'three/tsl'
import * as THREE from 'three/webgpu'

import { createColliders } from './colliders.js'
import { groundAt, pillarBox, pointBlocked, PROP_SIZE } from './layout.js'

const Y_AXIS = new THREE.Vector3(0, 1, 0)
const ONE = new THREE.Vector3(1, 1, 1)
const tmpM = new THREE.Matrix4()
const tmpM2 = new THREE.Matrix4()
const tmpQ = new THREE.Quaternion()
const tmpQ2 = new THREE.Quaternion()
const tmpE = new THREE.Euler()
const tmpP = new THREE.Vector3()
const tmpS = new THREE.Vector3()
const tmpA = new THREE.Vector3()
const tmpB = new THREE.Vector3()
const tmpC = new THREE.Vector3()

// ---------------------------------------------------------------------------------------------------------------
// Geometry helpers

/** Materials read baked cavity from `color` and may read `uv`; a geometry without them must not turn black. */
function ensureAttrs(geo) {
    if (!geo.attributes.normal) geo.computeVertexNormals()
    const count = geo.attributes.position.count
    if (!geo.attributes.uv) geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2))
    if (!geo.attributes.color) {
        geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(count * 3).fill(1), 3))
    }
    return geo
}

function copyAttr(attr, size, target, offset, count) {
    if (attr && !attr.isInterleavedBufferAttribute && attr.itemSize === size && attr.array instanceof Float32Array) {
        target.set(attr.array.subarray(0, count * size), offset * size)
        return
    }
    if (!attr) return
    for (let i = 0; i < count; i++) {
        const o = (offset + i) * size
        target[o] = attr.getX(i)
        target[o + 1] = attr.getY(i)
        if (size > 2) target[o + 2] = attr.itemSize > 2 ? attr.getZ(i) : 0
    }
}

/** Merge world-space geometries into one indexed geometry with position, normal, uv and color. */
function mergeGeos(list) {
    let vertexCount = 0
    let indexCount = 0
    for (const geo of list) {
        if (!geo.attributes.normal) geo.computeVertexNormals()
        vertexCount += geo.attributes.position.count
        indexCount += geo.index ? geo.index.count : geo.attributes.position.count
    }
    const position = new Float32Array(vertexCount * 3)
    const normal = new Float32Array(vertexCount * 3)
    const uv = new Float32Array(vertexCount * 2)
    const color = new Float32Array(vertexCount * 3).fill(1)
    const index = new Uint32Array(indexCount)
    let v = 0
    let i = 0
    for (const geo of list) {
        const count = geo.attributes.position.count
        copyAttr(geo.attributes.position, 3, position, v, count)
        copyAttr(geo.attributes.normal, 3, normal, v, count)
        copyAttr(geo.attributes.uv, 2, uv, v, count)
        copyAttr(geo.attributes.color, 3, color, v, count)
        if (geo.index) {
            const src = geo.index.array
            for (let k = 0; k < geo.index.count; k++) index[i++] = src[k] + v
        } else {
            for (let k = 0; k < count; k++) index[i++] = v + k
        }
        v += count
    }
    const merged = new THREE.BufferGeometry()
    merged.setAttribute('position', new THREE.BufferAttribute(position, 3))
    merged.setAttribute('normal', new THREE.BufferAttribute(normal, 3))
    merged.setAttribute('uv', new THREE.BufferAttribute(uv, 2))
    merged.setAttribute('color', new THREE.BufferAttribute(color, 3))
    merged.setIndex(new THREE.BufferAttribute(index, 1))
    merged.computeBoundingBox()
    merged.computeBoundingSphere()
    return merged
}

function boxGeo(sx, sy, sz, cx = 0, cy = 0, cz = 0) {
    return new THREE.BoxGeometry(sx, sy, sz).translate(cx, cy, cz)
}

/** A cylinder from a to b (Vector3). */
function segGeo(a, b, radius, sides = 10, open = true) {
    tmpC.subVectors(b, a)
    const length = Math.max(tmpC.length(), 1e-4)
    const geo = new THREE.CylinderGeometry(radius, radius, length, sides, 1, open)
    tmpQ.setFromUnitVectors(Y_AXIS, tmpC.multiplyScalar(1 / length))
    tmpP.addVectors(a, b).multiplyScalar(0.5)
    return geo.applyMatrix4(tmpM.compose(tmpP, tmpQ, ONE))
}

const v3 = (p) => new THREE.Vector3(p[0], p[1], p[2])
const geoRadius = (geo) => {
    if (!geo.boundingSphere) geo.computeBoundingSphere()
    return geo.boundingSphere.radius + geo.boundingSphere.center.length()
}
/** Each LOD is a draw: keep the nearest and the farthest, and a single one for a handful of instances. */
const capLods = (lods, matrices) =>
    lods.length < 2 || matrices.length < 12 * 16 ? lods.slice(0, 1) : [lods[0], lods[lods.length - 1]]
const isGeo = (g) => g != null && g.isBufferGeometry === true && g.attributes?.position?.count > 0
const lodList = (value) => {
    const lods = (Array.isArray(value) ? value : (value?.lods ?? (isGeo(value) ? [value] : []))).filter(isGeo)
    return lods.length > 0 ? lods : null
}

// ---------------------------------------------------------------------------------------------------------------
// Fallback primitives, used only where the kit has nothing

function fallbackPillar(size, capital, capitalH) {
    const [sx, sy, sz] = size
    const shaft = boxGeo(sx, sy - capitalH, sz, 0, (sy - capitalH) / 2, 0)
    const cap = new THREE.BoxGeometry(sx, capitalH, sz, 1, 1, 1)
    const p = cap.attributes.position
    for (let i = 0; i < p.count; i++) {
        if (p.getY(i) > 0)
            p.setXYZ(i, p.getX(i) * (1 + (2 * capital) / sx), p.getY(i), p.getZ(i) * (1 + (2 * capital) / sz))
    }
    cap.translate(0, sy - capitalH / 2, 0)
    cap.computeVertexNormals()
    return mergeGeos([shaft, cap])
}

function fallbackGrate(w, d) {
    const parts = []
    const bars = Math.max(2, Math.round(w / 0.45))
    for (let i = 0; i <= bars; i++) parts.push(boxGeo(0.07, 0.22, d, -w / 2 + (w * i) / bars, 0, 0))
    const ties = Math.max(2, Math.round(d / 2))
    for (let i = 0; i <= ties; i++) parts.push(boxGeo(w, 0.3, 0.16, 0, -0.02, -d / 2 + (d * i) / ties))
    return mergeGeos(parts)
}

/** Local frame for every fallback lamp: -Y is the beam, +Z points away from the mount, X is the long axis. */
function fallbackLamp(kind) {
    if (kind === 'sodium') {
        const body = mergeGeos([boxGeo(0.38, 0.16, 0.3, 0, 0.02, 0), boxGeo(0.07, 0.07, 0.5, 0, 0.08, -0.3)])
        return { body, lens: boxGeo(0.3, 0.035, 0.22, 0, -0.07, 0) }
    }
    if (kind === 'cyan')
        return { body: boxGeo(1.3, 0.07, 0.1, 0, 0.03, 0), lens: boxGeo(1.2, 0.035, 0.06, 0, -0.02, 0) }
    if (kind === 'tube') {
        const tube = new THREE.CylinderGeometry(0.022, 0.022, 1.2, 8).rotateZ(Math.PI / 2).translate(0, -0.04, 0)
        return { body: boxGeo(1.32, 0.05, 0.16, 0, 0.02, 0), lens: tube }
    }
    const r = kind === 'beacon' ? 0.2 : 0.13
    return {
        body: new THREE.CylinderGeometry(r * 1.25, r * 1.4, 0.1, 12).translate(0, 0.05, 0),
        lens: new THREE.SphereGeometry(r, 12, 8, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2),
    }
}

function fallbackPipe(points, radius) {
    const parts = []
    const sides = radius > 0.3 ? 16 : radius > 0.08 ? 10 : 6
    for (let i = 0; i + 1 < points.length; i++) {
        const a = v3(points[i])
        const b = v3(points[i + 1])
        parts.push(segGeo(a, b, radius, sides))
        if (i > 0) parts.push(new THREE.SphereGeometry(radius * 1.02, sides, 8).translate(a.x, a.y, a.z))
        if (radius < 0.1) continue
        const length = a.distanceTo(b)
        const flanges = Math.floor(length / 7)
        for (let k = 1; k <= flanges; k++) {
            const mid = a.clone().lerp(b, k / (flanges + 1))
            const half = b
                .clone()
                .sub(a)
                .normalize()
                .multiplyScalar(0.05 + radius * 0.08)
            parts.push(segGeo(mid.clone().sub(half), mid.clone().add(half), radius * 1.22, sides, false))
        }
    }
    return mergeGeos(parts)
}

function fallbackRailing(points, height) {
    const parts = []
    const up = new THREE.Vector3(0, height, 0)
    const mid = new THREE.Vector3(0, height * 0.52, 0)
    for (let i = 0; i + 1 < points.length; i++) {
        const a = v3(points[i])
        const b = v3(points[i + 1])
        parts.push(segGeo(a.clone().add(up), b.clone().add(up), 0.028, 6))
        parts.push(segGeo(a.clone().add(mid), b.clone().add(mid), 0.02, 6))
        const posts = Math.max(1, Math.ceil(a.distanceTo(b) / 1.6))
        for (let k = i === 0 ? 0 : 1; k <= posts; k++) {
            const foot = a.clone().lerp(b, k / posts)
            parts.push(segGeo(foot, foot.clone().add(up), 0.025, 6))
        }
    }
    return mergeGeos(parts)
}

function fallbackCable(a, b, sag) {
    const points = []
    for (let i = 0; i <= 10; i++) {
        const t = i / 10
        const p = v3(a).lerp(v3(b), t)
        p.y -= sag * 4 * t * (1 - t)
        points.push(p)
    }
    return new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 20, 0.028, 5, false)
}

const PROP_MAT = {
    crate: 'wood',
    barrel: 'metal-painted',
    cone: 'hazard',
    spool: 'wood',
    tarp: 'rubber',
    'glass-panel': 'glass',
    gauge: 'metal-galv',
    'lamp-hanging': 'metal-painted',
    rubble: 'concrete',
    boat: 'metal-painted',
    sign: 'sign',
}
// Mounted props are positioned by their center; the rest stand on their base.
const MOUNTED = new Set(['sign', 'gauge', 'lamp-hanging'])
const SOLID_PROPS = new Set(['crate', 'barrel', 'spool', 'boat', 'glass-panel'])

function fallbackProp(kind) {
    const [sx, sy, sz] = PROP_SIZE[kind] ?? [0.5, 0.5, 0.5]
    if (kind === 'barrel') return new THREE.CylinderGeometry(sx / 2, sx / 2, sy, 14).translate(0, sy / 2, 0)
    if (kind === 'cone') return new THREE.ConeGeometry(sx / 2, sy, 10).translate(0, sy / 2, 0)
    if (kind === 'spool') {
        const r = sx / 2
        return mergeGeos([
            new THREE.CylinderGeometry(r, r, 0.07, 18).translate(0, 0.035, 0),
            new THREE.CylinderGeometry(r * 0.45, r * 0.45, sy - 0.14, 14).translate(0, sy / 2, 0),
            new THREE.CylinderGeometry(r, r, 0.07, 18).translate(0, sy - 0.035, 0),
        ])
    }
    if (kind === 'gauge') return new THREE.CylinderGeometry(sx / 2, sx / 2, sz, 16).rotateX(Math.PI / 2)
    if (kind === 'rubble') {
        const geo = new THREE.IcosahedronGeometry(sx / 2, 1).scale(1, (sy / sx) * 1.4, 1)
        return geo.translate(0, sy * 0.15, 0)
    }
    if (kind === 'lamp-hanging') {
        return new THREE.CylinderGeometry(sx * 0.2, sx / 2, sy * 0.6, 12, 1, true).translate(0, sy * 0.1, 0)
    }
    if (kind === 'boat') {
        const hull = new THREE.BoxGeometry(sx, sy, sz, 1, 1, 4)
        const p = hull.attributes.position
        for (let i = 0; i < p.count; i++) {
            const taper = 1 - 0.75 * Math.max(0, p.getZ(i) / (sz / 2)) ** 2
            p.setX(i, p.getX(i) * taper * (p.getY(i) < 0 ? 0.6 : 1))
        }
        hull.computeVertexNormals()
        return hull.translate(0, sy / 2, 0)
    }
    if (MOUNTED.has(kind)) return boxGeo(sx, sy, sz)
    return boxGeo(sx, sy, sz, 0, sy / 2, 0)
}

function fallbackHeart(radius, depth) {
    const shape = new THREE.Shape()
    shape.moveTo(-radius, -radius)
    shape.lineTo(radius, -radius)
    shape.lineTo(radius, radius)
    shape.lineTo(-radius, radius)
    shape.closePath()
    const hole = new THREE.Path()
    hole.absarc(0, 0, radius * 0.88, 0, Math.PI * 2, true)
    shape.holes.push(hole)
    const collar = new THREE.ExtrudeGeometry(shape, { depth: 1.6, bevelEnabled: false, curveSegments: 48 })
    collar.translate(0, 0, -1.8)
    const lip = new THREE.TorusGeometry(radius * 0.9, 0.45, 10, 64).translate(0, 0, 0.1)
    const inner = new THREE.CylinderGeometry(radius * 0.9, radius * 0.9, depth - 1.8, 48, 1, true)
    inner.rotateX(Math.PI / 2).translate(0, 0, -1.8 - (depth - 1.8) / 2)
    // Seen from inside the hall the bore is the inside of that cylinder.
    inner.index.array.reverse()
    inner.computeVertexNormals()
    const ring = mergeGeos([collar, lip, inner])

    const blades = []
    for (let i = 0; i < 9; i++) {
        const blade = boxGeo(1.5, radius * 0.74, 0.16, 0, radius * 0.48, 0)
        blade.rotateY(0.5).rotateZ((i / 9) * Math.PI * 2)
        blades.push(blade)
    }
    const vanes = mergeGeos(blades).translate(0, 0, -depth * 0.72)
    const hub = mergeGeos([
        new THREE.CylinderGeometry(1.5, 1.9, 1.6, 24).rotateX(Math.PI / 2),
        new THREE.ConeGeometry(1.5, 1.6, 24).rotateX(Math.PI / 2).translate(0, 0, 1.6),
    ]).translate(0, 0, -depth * 0.72)
    return { ring, vanes, hub, core: new THREE.IcosahedronGeometry(1, 2) }
}

function fallbackLift(size) {
    const [sx, sy, sz] = size
    const parts = []
    const h = 2.3
    for (const x of [-1, 1]) {
        for (const z of [-1, 1])
            parts.push(boxGeo(0.1, h, 0.1, (x * (sx - 0.1)) / 2, sy / 2 + h / 2, (z * (sz - 0.1)) / 2))
    }
    for (const y of [0.55, 1.1]) {
        parts.push(boxGeo(sx, 0.06, 0.06, 0, sy / 2 + y, -(sz - 0.1) / 2))
        parts.push(boxGeo(sx, 0.06, 0.06, 0, sy / 2 + y, (sz - 0.1) / 2))
        parts.push(boxGeo(0.06, 0.06, sz, (sx - 0.1) / 2, sy / 2 + y, 0))
    }
    parts.push(
        boxGeo(sx, 0.1, 0.1, 0, sy / 2 + h, -(sz - 0.1) / 2),
        boxGeo(sx, 0.1, 0.1, 0, sy / 2 + h, (sz - 0.1) / 2),
    )
    return { platform: boxGeo(sx, sy, sz), frame: mergeGeos(parts) }
}

// ---------------------------------------------------------------------------------------------------------------
// Materials: the registry when it is there, a plain surface of about the right look when it is not

const FALLBACK_LOOK = {
    concrete: [0x7d807c, 0.85, 0],
    'concrete-wet': [0x4a4e4f, 0.4, 0],
    'concrete-board': [0x868a86, 0.8, 0],
    'concrete-floor': [0x3f4344, 0.5, 0],
    'metal-painted': [0x3d5560, 0.5, 0.6],
    'metal-rust': [0x5a3a26, 0.75, 0.5],
    'metal-galv': [0x8c9499, 0.4, 0.9],
    grating: [0x2c3134, 0.5, 0.8],
    hazard: [0xc9a013, 0.6, 0.1],
    glass: [0x9fc4c8, 0.06, 0],
    rubber: [0x151617, 0.7, 0],
    wood: [0x6b5236, 0.8, 0],
    sign: [0xd8d4c0, 0.6, 0],
}
const LAMP_GLOW = {
    'lamp-sodium': [1.0, 0.32, 0.04],
    'lamp-cyan': [0.05, 0.75, 0.85],
    'lamp-tube': [0.75, 1.0, 0.92],
    'lamp-tube-flicker': [0.75, 1.0, 0.92],
    'lamp-red': [1.0, 0.03, 0.01],
    'lamp-beacon': [1.0, 0.43, 0.02],
}

function createMaterials(ctx) {
    const cache = new Map()
    const fallback = (name) => {
        const glow = LAMP_GLOW[name]
        if (glow) {
            const k = 30
            return ctx.api.surface({
                name: `world-${name}`,
                color: 0x0c0c0c,
                roughness: 0.3,
                emissive: vec3(glow[0] * k, glow[1] * k, glow[2] * k),
            })
        }
        const [color, roughness, metalness] = FALLBACK_LOOK[name] ?? [0x777777, 0.8, 0]
        const spec = { name: `world-${name}`, color, roughness, metalness }
        if (name === 'glass') Object.assign(spec, { transparent: true, opacity: 0.28 })
        return ctx.api.surface(spec)
    }
    return (name) => {
        try {
            const found = ctx.api.materials?.get?.(name)
            if (found?.isMaterial) return found
        } catch {
            // fall through to the local look
        }
        if (!cache.has(name)) cache.set(name, fallback(name))
        return cache.get(name)
    }
}

const SURFACE_KIND = (mat) =>
    mat?.startsWith('concrete')
        ? 'concrete'
        : mat === 'wood'
          ? 'wood'
          : mat === 'glass'
            ? 'glass'
            : mat === 'rubber'
              ? 'rubber'
              : mat
                ? 'metal'
                : 'solid'

// ---------------------------------------------------------------------------------------------------------------
// Clutter placement (deterministic)

/** Smooth value noise in 0..1 from a seeded lattice: where the flotsam rafts gather. */
function makeNoise(rng) {
    const N = 64
    const grid = new Float32Array(N * N)
    for (let i = 0; i < grid.length; i++) grid[i] = rng()
    const at = (x, z) => grid[(((z % N) + N) % N) * N + (((x % N) + N) % N)]
    return (x, z) => {
        const x0 = Math.floor(x)
        const z0 = Math.floor(z)
        const fx = x - x0
        const fz = z - z0
        const ux = fx * fx * (3 - 2 * fx)
        const uz = fz * fz * (3 - 2 * fz)
        const a = at(x0, z0) + (at(x0 + 1, z0) - at(x0, z0)) * ux
        const b = at(x0, z0 + 1) + (at(x0 + 1, z0 + 1) - at(x0, z0 + 1)) * ux
        return a + (b - a) * uz
    }
}

function scatterClutter(ctx, layout, density) {
    const clutter = layout.clutter
    const lists = { plank: [], board: [], bottle: [], leaf: [], chipA: [], chipB: [] }
    if (!clutter?.regions) return lists
    const rng = ctx.rng(clutter.seed ?? 1)
    const noise = makeNoise(rng)
    const water = layout.hall?.waterLevel ?? 0.55
    const pillars = layout.pillars ?? []
    const heroX = layout.heart?.pos?.[0] ?? 7

    const put = (list, x, y, z, yaw, pitch, roll, sx, sy, sz) => {
        tmpQ.setFromEuler(tmpE.set(pitch, yaw, roll, 'YXZ'))
        tmpM.compose(tmpP.set(x, y, z), tmpQ, tmpS.set(sx, sy, sz))
        for (let i = 0; i < 16; i++) list.push(tmpM.elements[i])
    }
    const floater = (x, z, alongX, lift) => {
        const pick = rng()
        const yaw = alongX ? (rng() - 0.5) * 1.1 : rng() * Math.PI * 2
        const tilt = (rng() - 0.5) * 0.1
        if (pick < 0.45) {
            const s = 0.6 + rng() * 0.9
            put(lists.plank, x, water - 0.004 + lift, z, yaw, tilt, tilt * 0.6, s, 1, 0.8 + rng() * 0.6)
        } else if (pick < 0.7) {
            const s = 0.35 + rng() * 0.75
            put(lists.board, x, water + 0.004 + lift, z, yaw, tilt * 0.5, tilt, s, 1, 0.5 + rng() * 0.7)
        } else {
            const s = 0.8 + rng() * 0.6
            put(lists.bottle, x, water + 0.012 + lift, z, yaw, 0, Math.PI / 2 + tilt, s, s, s)
        }
    }
    const chip = (x, y, z, s) => {
        const list = rng() < 0.55 ? lists.chipA : lists.chipB
        put(
            list,
            x,
            y,
            z,
            rng() * 6.283,
            rng() * 6.283,
            rng() * 6.283,
            s,
            s * (0.55 + rng() * 0.5),
            s * (0.7 + rng() * 0.6),
        )
    }

    // Requested counts per region, then scaled so no kind exceeds its budget.
    const asked = { flotsam: 0, leaves: 0, rubble: 0, drift: 0 }
    const area = (r) => (r.max[0] - r.min[0]) * (r.max[2] - r.min[2])
    for (const r of clutter.regions) asked[r.kind] = (asked[r.kind] ?? 0) + area(r) * r.density
    const fit = {}
    for (const kind of Object.keys(asked)) {
        const budget = clutter.counts?.[kind] ?? asked[kind]
        fit[kind] = density * Math.min(1, asked[kind] > 0 ? budget / asked[kind] : 1)
    }

    for (const r of clutter.regions) {
        const count = Math.round(area(r) * r.density * (fit[r.kind] ?? density))
        const w = r.max[0] - r.min[0]
        const d = r.max[2] - r.min[2]
        const wide = area(r) > 4000
        for (let n = 0; n < count; n++) {
            let x = r.min[0] + rng() * w
            let z = r.min[2] + rng() * d
            if (r.kind === 'flotsam') {
                // Rafts and clear water: keep a point with a chance that follows the noise, retry a few times.
                for (let tries = 0; tries < 8; tries++) {
                    const m = noise(x * 0.07 + 11, z * 0.07 + 5) * 0.7 + noise(x * 0.31, z * 0.31) * 0.3
                    if (rng() < Math.max(0.006, (m - 0.5) * 5)) break
                    x = r.min[0] + rng() * w
                    z = r.min[2] + rng() * d
                }
                if (pointBlocked([x, water + 0.02, z])) continue
                floater(x, z, false, 0)
            } else if (r.kind === 'drift') {
                if (pointBlocked([x, water + 0.02, z])) continue
                // Packed against the obstacle, so pieces ride up on each other and line up with it.
                if (rng() < 0.2) put(lists.leaf, x, water + 0.01, z, rng() * 6.283, 0, 0, 1.4, 1, 1.4)
                else floater(x, z, w > d * 1.5, rng() * rng() * 0.07)
            } else if (r.kind === 'leaves') {
                // Thickest under the middle of the opening.
                x = r.min[0] + (rng() + rng()) * 0.5 * w
                z = r.min[2] + (rng() + rng()) * 0.5 * d
                let y = water + 0.006
                if (pointBlocked([x, water + 0.02, z])) {
                    const top = groundAt(x, z, 3)
                    if (top === null || top > 3) continue
                    y = top + 0.008
                }
                const s = 0.7 + rng() * 1.1
                put(
                    lists.leaf,
                    x,
                    y + rng() * 0.004,
                    z,
                    rng() * 6.283,
                    (rng() - 0.5) * 0.3,
                    (rng() - 0.5) * 0.3,
                    s,
                    1,
                    s,
                )
            } else {
                let s = 0.5 + rng() * rng() * 2.2
                let y = 0
                if (wide && pillars.length > 0 && rng() < 0.7) {
                    // Spalled concrete collects at the foot of a pillar or a wall, heaped toward the face.
                    if (rng() < 0.8) {
                        const b = pillarBox(pillars[Math.floor(rng() * pillars.length)])
                        const out = 0.05 + rng() * rng() * 1.3
                        const side = Math.floor(rng() * 4)
                        const u = rng()
                        if (side < 2) {
                            x = side === 0 ? b.min[0] - out : b.max[0] + out
                            z = b.min[2] + u * (b.max[2] - b.min[2])
                        } else {
                            z = side === 2 ? b.min[2] - out : b.max[2] + out
                            x = b.min[0] + u * (b.max[0] - b.min[0])
                        }
                        s = 0.7 + (1 - Math.min(1, out / 1.3)) * rng() * 3.2
                        y = Math.max(0, 0.45 - out * 0.5) * rng()
                    } else {
                        const out = 0.1 + rng() * rng() * 1.6
                        x = rng() < 0.5 ? r.min[0] + out : r.max[0] - out
                        s = 0.8 + rng() * 2.6
                        y = Math.max(0, 0.4 - out * 0.3) * rng()
                    }
                } else if (!wide) {
                    x = r.min[0] + (rng() + rng()) * 0.5 * w
                    z = r.min[2] + (rng() + rng()) * 0.5 * d
                    s = 0.6 + rng() * rng() * 3.4
                    y = rng() * 0.25
                }
                // The walking line of the hero aisle stays clear of anything you could trip on.
                if (Math.abs(x - heroX) < 1.5 && s > 1.1) s = 0.5 + rng() * 0.5
                y += 0.07 * s
                if (pointBlocked([x, y, z])) continue
                chip(x, y, z, s)
            }
        }
    }
    return lists
}

function clutterGeometry(rng) {
    const rough = (geo, amount) => {
        // Welded so shared corners move together and the chip stays closed; then faceted normals.
        const p = geo.attributes.position
        const seen = new Map()
        for (let i = 0; i < p.count; i++) {
            const key = `${p.getX(i).toFixed(3)},${p.getY(i).toFixed(3)},${p.getZ(i).toFixed(3)}`
            if (!seen.has(key)) seen.set(key, 1 + (rng() - 0.5) * amount)
            const k = seen.get(key)
            p.setXYZ(i, p.getX(i) * k, p.getY(i) * k, p.getZ(i) * k)
        }
        geo.computeVertexNormals()
        return geo
    }
    const leaf = new THREE.BufferGeometry()
    leaf.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([-0.06, 0, 0, 0, 0.004, 0.028, 0.07, 0, 0, 0, 0.004, -0.028]), 3),
    )
    leaf.setIndex([0, 1, 2, 0, 2, 3])
    leaf.computeVertexNormals()
    return {
        plank: boxGeo(1.7, 0.045, 0.17),
        board: boxGeo(0.95, 0.035, 0.6),
        bottle: new THREE.CylinderGeometry(0.045, 0.05, 0.26, 7),
        leaf,
        chipA: rough(new THREE.IcosahedronGeometry(0.17, 0), 0.7),
        chipB: rough(new THREE.DodecahedronGeometry(0.15, 0), 0.6),
    }
}

// ---------------------------------------------------------------------------------------------------------------

async function loadKit(ctx) {
    // import.meta.glob resolves to an empty object for a missing file, where import() would break the dev server.
    const found = import.meta.glob('./kit*.js')
    const out = { kit: {}, props: {}, notes: [] }
    for (const [file, maker, slot] of [
        ['./kit.js', 'makeKit', 'kit'],
        ['./kit-props.js', 'makeProps', 'props'],
    ]) {
        try {
            const module = found[file] ? await found[file]() : null
            if (typeof module?.[maker] === 'function') out[slot] = (await module[maker](ctx)) ?? {}
            else out.notes.push(`${file} has no ${maker}()`)
        } catch (error) {
            out.notes.push(`${file}: ${error instanceof Error ? error.message : String(error)}`)
        }
    }
    return out
}

const state = { root: null, vanes: null, spin: 0.22 }

export const feature = {
    id: 'world',
    label: 'World: the Pillar Hall',
    describe: 'The hall assembled from layout data: merged solids, instanced pillars, lamps, props and clutter',

    async init(ctx) {
        const layout = ctx.layout
        if (!layout?.solids) throw new Error('world/layout.js is missing: nothing to build')

        const { kit, props: kitProps, notes } = await loadKit(ctx)
        const mat = createMaterials(ctx)
        const fallbacks = new Map()
        /** Run a kit call; on a missing function, a throw or an unusable result, count it and use the fallback. */
        const viaKit = (label, call, valid, fallback) => {
            try {
                const result = call()
                if (result != null && valid(result)) return result
            } catch {
                // counted below
            }
            fallbacks.set(label, (fallbacks.get(label) ?? 0) + 1)
            return fallback()
        }

        const root = new THREE.Group()
        root.name = 'hall'
        state.root = root
        const boxes = []
        const stats = { draws: 0, triangles: 0, instances: 0, batches: 0 }

        const addMesh = (name, geometry, material, { cast = true, receive = true, parent = root } = {}) => {
            const mesh = new THREE.Mesh(ensureAttrs(geometry), material)
            mesh.name = name
            mesh.castShadow = cast
            mesh.receiveShadow = receive
            parent.add(mesh)
            stats.draws++
            stats.triangles += (geometry.index ? geometry.index.count : geometry.attributes.position.count) / 3
            return mesh
        }
        const addBatch = (name, lods, material, matrices, { cast = true, radius, parent = root, ...more } = {}) => {
            const count = Math.floor(matrices.length / 16)
            if (count === 0) return null
            for (const geo of lods) ensureAttrs(geo)
            const data = matrices instanceof Float32Array ? matrices : Float32Array.from(matrices)
            const batch = ctx.api.instancing.createBatch({
                name,
                lods,
                material,
                matrices: data,
                radius: radius ?? geoRadius(lods[0]),
                castShadow: cast,
                ...more,
            })
            if (!batch.name) batch.name = name
            if (!cast) batch.traverse((o) => (o.castShadow = false))
            parent.add(batch)
            stats.batches++
            stats.draws += lods.length
            stats.instances += count
            const tris = lods[0].index ? lods[0].index.count / 3 : lods[0].attributes.position.count / 3
            stats.triangles += tris * count
            return batch
        }
        const matrixAt = (list, pos, yaw, pitch, scale) => {
            tmpQ.setFromEuler(tmpE.set(pitch, yaw, 0, 'YXZ'))
            tmpM.compose(tmpP.set(pos[0], pos[1], pos[2]), tmpQ, tmpS.setScalar(scale))
            for (let i = 0; i < 16; i++) list.push(tmpM.elements[i])
        }

        // --- Solids: merged per material ----------------------------------------------------------------------
        const dynamic = { gate: null, props: {}, tarps: [], cores: [] }
        const byMat = new Map()
        const solidGeo = (solid) =>
            viaKit(
                'solid',
                () => kit.solid(solid),
                isGeo,
                () => {
                    const [x0, y0, z0] = solid.min
                    const [x1, y1, z1] = solid.max
                    return boxGeo(x1 - x0, y1 - y0, z1 - z0, (x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2)
                },
            )
        for (const solid of layout.solids) {
            if (!solid?.min || !solid?.max) continue
            const box = {
                id: solid.id,
                min: solid.min,
                max: solid.max,
                kind: SURFACE_KIND(solid.mat),
                solidKind: solid.kind,
                ref: solid,
            }
            boxes.push(box)
            if (solid.dynamic) {
                // Its own mesh so the set piece can move or remove it; the collider is switched by id.
                const mesh = addMesh(`hall-${solid.id}`, solidGeo(solid), mat(solid.mat))
                dynamic[solid.dynamic] = mesh
                continue
            }
            if (!byMat.has(solid.mat)) byMat.set(solid.mat, [])
            byMat.get(solid.mat).push(solidGeo(solid))
        }
        // Dressing: a locked steel door is a slab in its frame. Openings and the lift gate stay open.
        for (const door of layout.doors ?? []) {
            if (door.kind !== 'locked') continue
            const [x0, y0, z0] = door.min
            const [x1, y1, z1] = door.max
            const thinX = x1 - x0 < z1 - z0
            const list = byMat.get('metal-painted') ?? byMat.set('metal-painted', []).get('metal-painted')
            list.push(boxGeo(x1 - x0, y1 - y0, z1 - z0, (x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2))
            // Frame and a mid rail, proud of the leaf toward the room.
            const n = door.normal ?? [0, 0, 1]
            const cx = (x0 + x1) / 2 + n[0] * 0.06
            const cz = (z0 + z1) / 2 + n[2] * 0.06
            const w = thinX ? z1 - z0 : x1 - x0
            const h = y1 - y0
            for (const [du, dv, su, sv] of [
                [-w / 2 - 0.06, 0, 0.12, h + 0.24],
                [w / 2 + 0.06, 0, 0.12, h + 0.24],
                [0, h / 2 + 0.06, w + 0.24, 0.12],
                [0, 0, w, 0.08],
            ]) {
                list.push(
                    thinX
                        ? boxGeo(0.12, sv, su, cx, (y0 + y1) / 2 + dv, cz + du)
                        : boxGeo(su, sv, 0.12, cx + du, (y0 + y1) / 2 + dv, cz),
                )
            }
        }
        for (const [name, list] of byMat) addMesh(`hall-solids-${name}`, mergeGeos(list), mat(name))

        // --- Pillars: two instanced batches (two relief variants, each also used turned end for end) ----------
        const pillars = layout.pillars ?? []
        if (pillars.length > 0) {
            const first = pillars[0]
            const capital = pillars.reduce((sum, p) => sum + (p.capital ?? 1.4), 0) / pillars.length
            const sets = new Map()
            for (const p of pillars) {
                const variant = (p.variant ?? 0) < 2 ? 0 : 2
                if (!sets.has(variant)) sets.set(variant, [])
                matrixAt(sets.get(variant), p.pos, (p.variant ?? 0) % 2 === 1 ? Math.PI : 0, 0, 1)
                const b = pillarBox(p)
                boxes.push({ id: p.id, min: b.min, max: b.max, kind: 'concrete', solidKind: 'pillar', ref: p })
            }
            for (const [variant, matrices] of sets) {
                const spec = { size: first.size, capital, capitalH: first.capitalH ?? 3.2, variant }
                const built = viaKit(
                    'pillar',
                    () => kit.pillar(spec),
                    (r) => lodList(r) !== null,
                    () => ({ lods: [fallbackPillar(spec.size, spec.capital, spec.capitalH)] }),
                )
                // Three LODs are three draws: the kit's fourth (a 256 triangle slab) saves nothing worth a draw.
                const lods = lodList(built).slice(0, 3)
                const more =
                    built.lodDistancesM?.length >= lods.length - 1
                        ? { lodDistances: built.lodDistancesM.slice(0, lods.length - 1) }
                        : {}
                // compact: a 59k triangle LOD 0 must cost vertex work only where it is on screen. The concrete
                // material does not hash instanceIndex, which is the one thing the compact path forbids.
                addBatch(`hall-pillars-${variant}`, lods, mat('concrete-board'), matrices, {
                    radius: built.radius ?? 12.5,
                    compact: true,
                    ...more,
                })
            }
        }

        // --- Ceiling grates -----------------------------------------------------------------------------------
        {
            const parts = []
            for (const g of layout.grates ?? []) {
                if (g.kind !== 'grate') continue // the lift shaft stays open: the platform rises through it
                const w = g.max[0] - g.min[0]
                const d = g.max[1] - g.min[1]
                const geo = viaKit(
                    'gratePanel',
                    () => kit.gratePanel({ size: [w, d] }),
                    isGeo,
                    () => fallbackGrate(w, d),
                ).clone()
                parts.push(geo.translate((g.min[0] + g.max[0]) / 2, (g.y ?? 22) + 0.22, (g.min[1] + g.max[1]) / 2))
            }
            if (parts.length > 0) addMesh('hall-grates', mergeGeos(parts), mat('metal-rust'))
        }

        // --- Lamps: body and lens batches per kind ------------------------------------------------------------
        const lamps = layout.lamps ?? []
        const lampPositions = lamps.map((l) => v3(l.pos))
        const kitHasProps = typeof kitProps.prop === 'function'
        {
            const hung = new Set((layout.props ?? []).filter((p) => p.lamp).map((p) => p.lamp))
            const lampKit = new Map()
            const fixture = (kind) => {
                if (!lampKit.has(kind)) {
                    lampKit.set(
                        kind,
                        viaKit(
                            'lamp',
                            () => kitProps.lamp(kind),
                            (r) => lodList(r.body) !== null && lodList(r.lens) !== null,
                            () => ({ ...fallbackLamp(kind), fallback: true }),
                        ),
                    )
                }
                return lampKit.get(kind)
            }
            const lenses = new Map()
            const bodies = new Map()
            const bulbs = []
            for (const l of lamps) {
                if (hung.has(l.id)) {
                    // The hanging-lamp prop is the fixture. The kit's pendant brings its own globe.
                    if (!kitHasProps) matrixAt(bulbs, [l.pos[0], l.pos[1] - 0.04, l.pos[2]], 0, 0, 1)
                    continue
                }
                const lensMat = l.kind === 'tube' && (l.flicker ?? 0) >= 0.35 ? 'lamp-tube-flicker' : `lamp-${l.kind}`
                if (!lenses.has(lensMat)) lenses.set(lensMat, { kind: l.kind, list: [] })
                if (!bodies.has(l.kind)) bodies.set(l.kind, [])
                const level = Math.hypot(l.dir[0], l.dir[2]) < 1e-4
                if (!fixture(l.kind).fallback) {
                    // Kit fixtures carry their own tilt and mount: yaw only (kit-props.js "Local frames"). A batten
                    // with a straight-down beam has no yaw of its own: along X, or along the gallery on the east side.
                    const yaw = level ? (l.pos[0] > 30 ? Math.PI / 2 : 0) : Math.atan2(l.dir[0], l.dir[2])
                    tmpM2.makeRotationY(yaw).setPosition(l.pos[0], l.pos[1], l.pos[2])
                } else {
                    // Fallback fixtures: -Y along the beam, +Z along its horizontal part, X the long axis.
                    const up = tmpA.set(-l.dir[0], -l.dir[1], -l.dir[2]).normalize()
                    const out = tmpB.set(l.dir[0], 0, l.dir[2])
                    if (level) out.set(l.pos[0] > 30 ? -1 : 0, 0, l.pos[0] > 30 ? 0 : 1)
                    out.addScaledVector(up, -out.dot(up))
                    // A beam that is level (wall beacons) has no horizontal part left: use world up instead.
                    if (out.lengthSq() < 1e-6) out.set(0, 1, 0).addScaledVector(up, -up.y)
                    out.normalize()
                    tmpM2.makeBasis(tmpC.crossVectors(up, out), up, out).setPosition(l.pos[0], l.pos[1], l.pos[2])
                }
                for (let i = 0; i < 16; i++) {
                    lenses.get(lensMat).list.push(tmpM2.elements[i])
                    bodies.get(l.kind).push(tmpM2.elements[i])
                }
            }
            // The lens is a few triangles: one LOD. The housing keeps its nearest and farthest LOD.
            for (const [lensMat, { kind, list }] of lenses) {
                addBatch(`hall-${lensMat}-lens`, lodList(fixture(kind).lens).slice(0, 1), mat(lensMat), list, {
                    cast: false,
                })
            }
            for (const [kind, list] of bodies) {
                const built = fixture(kind)
                const lods = capLods(lodList(built.body), list)
                addBatch(`hall-lamp-${kind}-body`, lods, mat(built.body.mat ?? 'metal-painted'), list, { cast: false })
            }
            if (bulbs.length > 0) {
                const bulb = new THREE.SphereGeometry(0.075, 10, 8)
                addBatch('hall-lamp-bulbs', [bulb], mat('lamp-sodium'), bulbs, { cast: false })
            }
        }

        // --- Pipes, railings, cables: merged per material -----------------------------------------------------
        {
            const pipesByMat = new Map()
            for (const p of layout.pipes ?? []) {
                const geo = viaKit(
                    'pipeRun',
                    () => kitProps.pipeRun(p.points, p.radius),
                    isGeo,
                    () => fallbackPipe(p.points, p.radius),
                )
                const name = p.mat ?? 'metal-painted'
                if (!pipesByMat.has(name)) pipesByMat.set(name, [])
                pipesByMat.get(name).push(geo)
                // Only the mains are worth a collider: one box per axis-aligned leg.
                if (p.radius < 0.4) continue
                for (let i = 0; i + 1 < p.points.length; i++) {
                    const a = p.points[i]
                    const b = p.points[i + 1]
                    const straight = (a[0] === b[0]) + (a[1] === b[1]) + (a[2] === b[2]) >= 2
                    if (!straight) continue
                    boxes.push({
                        id: `${p.id}-${i}`,
                        min: [0, 1, 2].map((k) => Math.min(a[k], b[k]) - p.radius),
                        max: [0, 1, 2].map((k) => Math.max(a[k], b[k]) + p.radius),
                        kind: 'metal',
                        solidKind: 'pipe',
                        ref: p,
                    })
                }
            }
            for (const [name, list] of pipesByMat) addMesh(`hall-pipes-${name}`, mergeGeos(list), mat(name))

            const rails = (layout.rails ?? []).map((r) =>
                viaKit(
                    'railing',
                    () => kitProps.railing(r.points, r.height),
                    isGeo,
                    () => fallbackRailing(r.points, r.height),
                ),
            )
            // Painted, not galvanized: bright zinc in the foreground of the entry shot pulls the eye off the aisle.
            if (rails.length > 0) addMesh('hall-railings', mergeGeos(rails), mat('metal-painted'), { cast: false })
            // Rails stop the player but not a ray: a thin box per level leg, flagged so a raycast can skip it.
            for (const r of layout.rails ?? []) {
                for (let i = 0; i + 1 < r.points.length; i++) {
                    const a = r.points[i]
                    const b = r.points[i + 1]
                    if (a[1] !== b[1]) continue
                    boxes.push({
                        id: `${r.id}-${i}`,
                        min: [Math.min(a[0], b[0]) - 0.04, a[1], Math.min(a[2], b[2]) - 0.04],
                        max: [Math.max(a[0], b[0]) + 0.04, a[1] + r.height, Math.max(a[2], b[2]) + 0.04],
                        kind: 'metal',
                        solidKind: 'rail',
                        ref: r,
                    })
                }
            }

            const cables = (layout.cables ?? []).map((c) =>
                viaKit(
                    'cable',
                    () => kitProps.cable(c.a, c.b, c.sag),
                    isGeo,
                    () => fallbackCable(c.a, c.b, c.sag),
                ),
            )
            if (cables.length > 0) addMesh('hall-cables', mergeGeos(cables), mat('rubber'), { cast: false })
        }

        // --- Props: one batch per kind and variant, signs as one mesh of quads ---------------------------------
        {
            // Variants cost a draw each, so only the kinds that repeat side by side get more than one.
            const variantOf = (p, n) => {
                if (p.kind === 'tarp') return p.drape ?? 'over'
                if (p.kind === 'barrel') return p.explosive ? 1 : 0
                if (p.kind === 'crate' || p.kind === 'rubble') return n % 2
                return 0
            }
            const groups = new Map()
            const signs = []
            const seen = {}
            for (const p of layout.props ?? []) {
                if (p.kind === 'sign') {
                    signs.push(p)
                    continue
                }
                seen[p.kind] = (seen[p.kind] ?? 0) + 1
                const variant = variantOf(p, seen[p.kind])
                const key = `${p.kind}:${variant}`
                if (!groups.has(key)) groups.set(key, { kind: p.kind, variant, list: [], items: [] })
                const group = groups.get(key)
                matrixAt(group.list, p.pos, p.rotY ?? 0, p.tilt ?? 0, p.scale ?? 1)
                group.items.push(p)
                if (p.cloth) dynamic.tarps.push(p)
                if (!SOLID_PROPS.has(p.kind)) continue
                const size = PROP_SIZE[p.kind]
                const s = p.scale ?? 1
                const cos = Math.abs(Math.cos(p.rotY ?? 0))
                const sin = Math.abs(Math.sin(p.rotY ?? 0))
                const hx = ((size[0] * cos + size[2] * sin) * s) / 2
                const hz = ((size[0] * sin + size[2] * cos) * s) / 2
                boxes.push({
                    id: p.id,
                    min: [p.pos[0] - hx, p.pos[1], p.pos[2] - hz],
                    max: [p.pos[0] + hx, p.pos[1] + size[1] * s, p.pos[2] + hz],
                    kind:
                        p.kind === 'crate' || p.kind === 'spool'
                            ? 'wood'
                            : p.kind === 'glass-panel'
                              ? 'glass'
                              : 'metal',
                    solidKind: 'prop',
                    ref: p,
                })
            }
            const SHADOWED = new Set(['crate', 'barrel', 'spool', 'boat', 'tarp', 'rubble'])
            for (const [key, group] of groups) {
                const { kind, variant } = group
                const built = viaKit(
                    `prop:${kind}`,
                    () => kitProps.prop(kind, variant),
                    (r) => lodList(r) !== null,
                    () => ({ lods: [fallbackProp(kind)], mat: PROP_MAT[kind] }),
                )
                const material = built.mat?.isMaterial ? built.mat : mat(built.mat ?? PROP_MAT[kind] ?? 'metal-painted')
                const name = `hall-prop-${kind}-${variant}`
                const opts = { cast: SHADOWED.has(kind), radius: built.radius }
                const batch = addBatch(name, capLods(lodList(built), group.list), material, group.list, opts)
                const parts = {}
                for (const part of built.parts ?? []) {
                    const lods = lodList(part)
                    if (!lods) continue
                    parts[part.name] = addBatch(`${name}-${part.name}`, lods.slice(0, 1), mat(part.mat), group.list, {
                        cast: false,
                        radius: built.radius,
                    })
                }
                // What the destruct and cloth features need to find an instance again: instance i of `batch` (and
                // of every part batch) is items[i]; `built` is the kit's own description (pane, grid, pin...).
                dynamic.props[key] = { kind, variant, batch, parts, items: group.items, built }
            }

            if (signs.length > 0) {
                // One merged mesh of quads, each 0.6 m * scale tall and as wide as its artwork, with its uv moved
                // into its cell of the sign atlas (materials/misc.mat.js). Plates get the kit's steel backing;
                // stencils are paint on the wall and get none.
                const cellOf = ctx.api.materials?.signCell
                const built = viaKit(
                    'prop:sign',
                    () => kitProps.prop('sign', 0),
                    (r) => lodList(r) !== null,
                    () => ({ lods: [new THREE.PlaneGeometry(PROP_SIZE.sign[0], PROP_SIZE.sign[1])], mat: 'sign' }),
                )
                const parts = []
                const backs = []
                for (const p of signs) {
                    let cell = null
                    try {
                        cell = typeof cellOf === 'function' ? cellOf(p.text, p.style) : null
                    } catch {
                        cell = null
                    }
                    const rect = cell?.uv?.length === 4 && cell.uv.every(Number.isFinite) ? cell.uv : [0, 0, 1, 1]
                    const aspect = cell?.aspect > 0 ? cell.aspect : PROP_SIZE.sign[0] / PROP_SIZE.sign[1]
                    const h = PROP_SIZE.sign[1] * (p.scale ?? 1)
                    const quad = new THREE.PlaneGeometry(h * aspect, h)
                    const uv = quad.attributes.uv
                    for (let i = 0; i < uv.count; i++) {
                        uv.setXY(
                            i,
                            rect[0] + (rect[2] - rect[0]) * uv.getX(i),
                            rect[1] + (rect[3] - rect[1]) * uv.getY(i),
                        )
                    }
                    tmpQ.setFromAxisAngle(Y_AXIS, p.rotY ?? 0)
                    tmpP.set(p.pos[0], p.pos[1], p.pos[2])
                    parts.push(quad.applyMatrix4(tmpM.compose(tmpP, tmpQ, ONE)))
                    if (p.style === 'stencil') continue
                    // The backing is built 1.2 m by 0.6 m: stretch it to this plate, a hair behind the face.
                    tmpS.set((h * aspect) / PROP_SIZE.sign[0], h / PROP_SIZE.sign[1], 1)
                    tmpP.addScaledVector(tmpA.set(0, 0, -0.01).applyQuaternion(tmpQ), 1)
                    tmpM.compose(tmpP, tmpQ, tmpS)
                    for (let i = 0; i < 16; i++) backs.push(tmpM.elements[i])
                }
                addMesh('hall-signs', mergeGeos(parts), mat(built.mat ?? 'sign'), { cast: false })
                for (const part of built.parts ?? []) {
                    const lods = lodList(part)
                    if (lods)
                        addBatch(`hall-sign-${part.name}`, capLods(lods, backs), mat(part.mat), backs, { cast: false })
                }
                dynamic.signs = signs
            }
        }

        // --- The Heart ----------------------------------------------------------------------------------------
        let heartApi = null
        if (layout.heart) {
            const h = layout.heart
            const group = new THREE.Group()
            group.name = 'heart'
            group.position.set(h.pos[0], h.pos[1], h.pos[2])
            root.add(group)
            const built = viaKit(
                'heart',
                () => kit.heart({ radius: h.radius, depth: h.depth, coreRadius: h.coreRadius ?? 1.1 }),
                (r) => isGeo(r.ring) && isGeo(r.vanes) && isGeo(r.hub) && isGeo(r.core),
                () => ({ ...fallbackHeart(h.radius, h.depth), fallback: true }),
            )
            const ring = addMesh('heart-ring', built.ring, mat('metal-rust'), { parent: group })
            // The vanes turn, and a static shadow map cannot follow them.
            const vanes = addMesh('heart-vanes', built.vanes, mat('metal-rust'), { parent: group, cast: false })
            const hub = addMesh('heart-hub', built.hub, mat('metal-painted'), { parent: group, cast: false })
            const coreMat = mat('lamp-red')
            const coreSize = h.coreRadius ?? 1
            // The glow of each core is its own mesh (it is shot out one by one); the cages are one static mesh
            // that stays behind as wreckage.
            const glowGeo = isGeo(built.coreGlow) ? built.coreGlow : built.core
            const cages = []
            const cores = (h.cores ?? []).map((c, i) => {
                const core = addMesh(`heart-core-${i + 1}`, glowGeo, coreMat, { parent: group, cast: false })
                core.position.set(c[0] - h.pos[0], c[1] - h.pos[1], c[2] - h.pos[2])
                // The kit builds a core at its real radius; the fallback is a unit ball.
                if (built.fallback) core.scale.setScalar(coreSize)
                if (isGeo(built.coreCage))
                    cages.push(built.coreCage.clone().translate(core.position.x, core.position.y, core.position.z))
                boxes.push({
                    id: `heart-core-${i + 1}`,
                    min: [c[0] - coreSize, c[1] - coreSize, c[2] - coreSize],
                    max: [c[0] + coreSize, c[1] + coreSize, c[2] + coreSize],
                    kind: 'core',
                    solidKind: 'core',
                    ref: { core: i, mesh: core },
                })
                return core
            })
            if (cages.length > 0)
                addMesh('heart-core-cages', mergeGeos(cages), mat('metal-rust'), { parent: group, cast: false })
            state.vanes = vanes
            dynamic.cores = cores
            dynamic.heartVanes = vanes
            heartApi = { group, ring, vanes, hub, cores, pos: v3(h.pos), setSpin: (radPerS) => (state.spin = radPerS) }
        }

        // --- The lift -----------------------------------------------------------------------------------------
        let liftApi = null
        if (layout.lift) {
            const l = layout.lift
            const group = new THREE.Group()
            group.name = 'lift'
            group.position.set(l.pos[0], l.pos[1], l.pos[2])
            root.add(group)
            const built = viaKit(
                'lift',
                () => kit.lift({ size: l.size }),
                (r) => isGeo(r.platform) && isGeo(r.frame),
                () => fallbackLift(l.size),
            )
            const platform = addMesh('lift-platform', built.platform, mat('metal-rust'), { parent: group })
            const frame = addMesh('lift-frame', built.frame, mat('hazard'), { parent: group, cast: false })
            const half = [l.size[0] / 2, l.size[1] / 2, l.size[2] / 2]
            const box = {
                id: l.id ?? 'lift',
                min: [l.pos[0] - half[0], l.pos[1] - half[1], l.pos[2] - half[2]],
                max: [l.pos[0] + half[0], l.pos[1] + half[1], l.pos[2] + half[2]],
                kind: 'metal',
                solidKind: 'deck',
                dynamic: true,
                ref: l,
            }
            boxes.push(box)
            // The cage: four walls that ride with the deck and are solid only while it moves (setCage), so nobody
            // steps off a moving lift. Three of them stand where the frame has rails; the fourth closes the
            // boarding side.
            const CAGE_M = 2.6
            let cageUpToY = 0
            const wall = 0.12
            const cage = [
                [-half[0], -half[2], -half[0] + wall, half[2]],
                [half[0] - wall, -half[2], half[0], half[2]],
                [-half[0], -half[2], half[0], -half[2] + wall],
                [-half[0], half[2] - wall, half[0], half[2]],
            ].map(([x0, z0, x1, z1], i) => {
                const side = {
                    id: `${l.id ?? 'lift'}-cage-${i + 1}`,
                    min: [l.pos[0] + x0, l.pos[1] + half[1], l.pos[2] + z0],
                    max: [l.pos[0] + x1, l.pos[1] + half[1] + CAGE_M, l.pos[2] + z1],
                    kind: 'metal',
                    solidKind: 'frame',
                    dynamic: true,
                    enabled: false,
                    ref: l,
                }
                boxes.push(side)
                return side
            })
            dynamic.lift = group
            liftApi = {
                group,
                platform,
                frame,
                box,
                cage,
                /** Move the deck so its top is at `topY`; the colliders follow. */
                setTopY(topY) {
                    group.position.y = topY - half[1]
                    box.min[1] = topY - l.size[1]
                    box.max[1] = topY
                    for (let i = 0; i < cage.length; i++) {
                        cage[i].min[1] = topY
                        cage[i].max[1] = Math.max(topY + CAGE_M, cageUpToY)
                    }
                },
                /**
                 * Close (or open) the cage around the deck. `upToY` makes it at least that high in the world, for
                 * someone afloat over a deck the water has covered: the deck comes up under them, and until it
                 * does they must not drift out.
                 */
                setCage(on, upToY = 0) {
                    cageUpToY = on === true && Number.isFinite(upToY) ? upToY : 0
                    for (let i = 0; i < cage.length; i++) {
                        cage[i].enabled = on === true
                        cage[i].max[1] = Math.max(cage[i].min[1] + CAGE_M, cageUpToY)
                    }
                },
            }
        }

        // --- Clutter ------------------------------------------------------------------------------------------
        {
            const density = ctx.tier.clutterScale ?? [0.25, 0.55, 1][ctx.tier.level] ?? 0.25
            const lists = scatterClutter(ctx, layout, density)
            const geo = clutterGeometry(ctx.rng((layout.clutter?.seed ?? 1) ^ 0x51))
            const surface = (name, color, roughness, extra) => {
                try {
                    return ctx.api.surface({ name: `hall-${name}`, color, roughness, ...extra })
                } catch {
                    return mat('wood')
                }
            }
            const looks = {
                plank: mat('wood'),
                board: surface('flotsam-board', 0x5d5848, 0.7),
                bottle: surface('flotsam-bottle', 0x3d5a45, 0.25),
                leaf: surface('litter-leaf', 0x2b2414, 0.7, { side: THREE.DoubleSide }),
                chipA: mat('concrete-debris'),
                chipB: mat('concrete-debris'),
            }
            // Past these distances (meters, stretched by the tier's LOD bias) a piece is smaller than a pixel or
            // two and only shimmers: the GPU cull drops it.
            const far = { plank: 110, board: 110, bottle: 60, leaf: 45, chipA: 90, chipB: 90 }
            const lodBias = ctx.tier.lodBias ?? 1
            // The kit's scatter pieces where it has them, scaled to the size the placement was written for and
            // (for planks) turned so the long axis is X.
            const fromKit = {
                plank: ['plank', 0],
                leaf: ['leaf', 0],
                chipA: ['rubble-chunk', 0],
                chipB: ['rubble-chunk', 3],
            }
            const reach = { plank: 1.5, board: 1.4, bottle: 1.4, leaf: 1.8, chipA: 4, chipB: 4 }
            for (const key of Object.keys(lists)) {
                let lods = [geo[key]]
                const want = fromKit[key]
                if (want && kitHasProps) {
                    try {
                        const built = kitProps.prop(want[0], want[1])
                        const kitLods = built?.kind === want[0] ? lodList(built) : null
                        if (kitLods) {
                            const k = geoRadius(geo[key]) / geoRadius(kitLods[0])
                            kitLods[0].computeBoundingBox()
                            const box = kitLods[0].boundingBox
                            const turn = key === 'plank' && box.max.z - box.min.z > box.max.x - box.min.x
                            lods = kitLods.map((g) => {
                                const copy = g.clone().scale(k, k, k)
                                return turn ? copy.rotateY(Math.PI / 2) : copy
                            })
                        }
                    } catch {
                        // keep the local piece
                    }
                }
                const radius = geoRadius(lods[0]) * reach[key]
                addBatch(`hall-clutter-${key}`, capLods(lods, lists[key]), looks[key], lists[key], {
                    cast: false,
                    radius,
                    farDistance: far[key] * lodBias,
                    compact: key === 'chipA' || key === 'chipB',
                })
            }
        }

        ctx.scene.add(root)

        const colliders = createColliders(boxes)
        ctx.api.colliders = colliders
        ctx.api.world = {
            root,
            lampPositions,
            lamps,
            heart: heartApi,
            lift: liftApi,
            dynamic,
            stats,
            /** kit functions that fell back to a primitive: label -> how many times */
            fallbacks,
            /** The kit instances the hall was built with, for features that need the same shapes (destruct, cloth) */
            kit: { ...kit, ...kitProps },
        }

        const used = [...fallbacks].map(([label, n]) => `${label} x${n}`).join(', ')
        ctx.api.world.summary =
            `[world] ${stats.draws} draws (${stats.batches} batches), ${Math.round(stats.triangles / 1000)}k triangles ` +
            `at LOD 0, ${stats.instances} instances, ${boxes.length} colliders` +
            (used ? `; kit fallbacks: ${used}` : '') +
            (notes.length > 0 ? `; ${notes.join('; ')}` : '')
        console.info(ctx.api.world.summary)
        // A kit function that fell back is worth a line in the HUD while the team is still landing modules.
        if (used && ctx.params.get('dev')) ctx.toast(ctx.api.world.summary, 'info')

        try {
            ctx.api.shadows?.refresh?.()
        } catch {
            // the shading feature reports its own failures
        }
    },

    update(ctx, dt) {
        if (state.vanes) state.vanes.rotation.z += state.spin * dt
    },

    setEnabled(on) {
        if (state.root) state.root.visible = on
    },
}
