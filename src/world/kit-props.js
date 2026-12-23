// Prop and fixture geometry (NOTES.md "Kit"): makeProps(ctx) -> { lamp, pipeRun, railing, cable, prop }.
//
// Everything here is built once at load from a seed, on the CPU, into plain BufferGeometry. Nothing runs per frame.
//
// Attributes on every geometry
//   position, normal, uv (meters unless said otherwise) and `color`, which is NOT a color:
//     color.r  baked cavity / ambient occlusion, 1 = open, about 0.35 = deep crevice
//     color.g  accent mask: 1 where the part is a second material inside the same mesh (steel strap on a wood
//              crate, rubber foot on a cone, wound cable on a spool, needle and ticks on a gauge dial), else 0
//     color.b  per-part variation in 0..1 (each plank, each board, each chunk), for tint or roughness jitter
//
// Local frames
//   Standing props (crate, barrel, cone, spool, rubble, boat, glass-panel): origin at the bottom center, +Y up.
//   Mounted props (sign, gauge): origin at the center, the face looks down +Z (layout rotY = 0 faces +Z).
//   lamp-hanging: origin at the light (the globe center); the hook eye is at y = +0.25, where the cable ends.
//   tarp: see TARP below (origin is the top-center of what it is draped over, or the rail it hangs on).
//   Lamps: origin at the light (the lens center, the layout's `pos`). Only yaw is applied by the world builder:
//   rotation.y = lampYaw(dir), which turns local +Z to the horizontal part of the layout's `dir`. Each fixture
//   already carries its own tilt and reaches back to its mounting surface (see `mount` on the result).
//
// Results
//   prop(kind, variant) -> { lods, radius, mat, parts, tris, ... }. `lods`/`mat` is the main body, as in the
//   contract. `parts` (often empty) lists pieces that need a different material and share the same transform:
//   [{ name, lods, mat }], for example the glass of a gauge or of a glass-panel, the globe of a hanging lamp.
//   A variant beyond the number of variants wraps around, and results are cached, so calling prop('crate', i)
//   per instance returns shared geometry.

import * as THREE from 'three/webgpu'

const TAU = Math.PI * 2
const _v = new THREE.Vector3()
const _p = new THREE.Vector3()
const _s = new THREE.Vector3()
const _q = new THREE.Quaternion()
const _e = new THREE.Euler()
const _m = new THREE.Matrix4()
const Y_AXIS = new THREE.Vector3(0, 1, 0)

// ---------------------------------------------------------------------------------------------------------------
// Mesh builder: indexed triangles with a transform stack. Vertices that are shared shade smooth, vertices that
// are duplicated make a crease; normals are area weighted, so a chamfer between two big faces reads as a
// highlight line and the big faces stay flat.

class Builder {
    constructor() {
        this.pos = []
        this.uvs = []
        this.col = []
        this.idx = []
        this.m = new THREE.Matrix4()
        this.stack = []
        this.flip = false
        this.ao = 1
        this.mask = 0
        this.tint = 0.5
    }

    /** Push translate * rotate(XYZ euler) * scale on top of the current transform. */
    push(px = 0, py = 0, pz = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = sx, sz = sx) {
        this.stack.push(this.m.clone())
        _q.setFromEuler(_e.set(rx, ry, rz))
        this.m.multiply(_m.compose(_p.set(px, py, pz), _q, _s.set(sx, sy, sz)))
        this.flip = this.m.determinant() < 0
        return this
    }

    /** Push a frame at `pos` whose +Y points along `dir` (unit). */
    pushAlong(pos, dir) {
        this.stack.push(this.m.clone())
        _q.setFromUnitVectors(Y_AXIS, dir)
        this.m.multiply(_m.compose(_p.copy(pos), _q, _s.set(1, 1, 1)))
        this.flip = this.m.determinant() < 0
        return this
    }

    pop() {
        this.m.copy(this.stack.pop())
        this.flip = this.m.determinant() < 0
        return this
    }

    v(x, y, z, u = 0, w = 0, ao = this.ao) {
        _v.set(x, y, z).applyMatrix4(this.m)
        this.pos.push(_v.x, _v.y, _v.z)
        this.uvs.push(u, w)
        this.col.push(ao, this.mask, this.tint)
        return this.pos.length / 3 - 1
    }

    tri(a, b, c) {
        if (this.flip) this.idx.push(a, c, b)
        else this.idx.push(a, b, c)
    }

    quad(a, b, c, d) {
        this.tri(a, b, c)
        this.tri(a, c, d)
    }

    get vertexCount() {
        return this.pos.length / 3
    }

    /** Move vertices from index `from` on: fn(x, y, z, out) writes the new position into out[0..2]. */
    deform(from, fn) {
        const out = [0, 0, 0]
        for (let i = from * 3; i < this.pos.length; i += 3) {
            fn(this.pos[i], this.pos[i + 1], this.pos[i + 2], out)
            this.pos[i] = out[0]
            this.pos[i + 1] = out[1]
            this.pos[i + 2] = out[2]
        }
    }

    build(name) {
        const count = this.pos.length / 3
        const position = new Float32Array(this.pos)
        const normal = new Float32Array(count * 3)
        const idx = this.idx
        for (let t = 0; t < idx.length; t += 3) {
            const a = idx[t] * 3
            const b = idx[t + 1] * 3
            const c = idx[t + 2] * 3
            const e1x = position[b] - position[a]
            const e1y = position[b + 1] - position[a + 1]
            const e1z = position[b + 2] - position[a + 2]
            const e2x = position[c] - position[a]
            const e2y = position[c + 1] - position[a + 1]
            const e2z = position[c + 2] - position[a + 2]
            const nx = e1y * e2z - e1z * e2y
            const ny = e1z * e2x - e1x * e2z
            const nz = e1x * e2y - e1y * e2x
            for (const k of [a, b, c]) {
                normal[k] += nx
                normal[k + 1] += ny
                normal[k + 2] += nz
            }
        }
        for (let i = 0; i < normal.length; i += 3) {
            const l = Math.hypot(normal[i], normal[i + 1], normal[i + 2])
            if (l > 1e-12) {
                normal[i] /= l
                normal[i + 1] /= l
                normal[i + 2] /= l
            } else normal[i + 1] = 1
        }
        const geometry = new THREE.BufferGeometry()
        geometry.name = name
        geometry.setAttribute('position', new THREE.BufferAttribute(position, 3))
        geometry.setAttribute('normal', new THREE.BufferAttribute(normal, 3))
        geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(this.uvs), 2))
        geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(this.col), 3))
        geometry.setIndex(new THREE.BufferAttribute(count > 65535 ? new Uint32Array(idx) : new Uint16Array(idx), 1))
        geometry.computeBoundingBox()
        geometry.computeBoundingSphere()
        return geometry
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Primitives. All of them append to a Builder under its current transform.

/** A box centered on the origin. `bevel` chamfers every edge (44 triangles); 0 gives hard edges (12). */
function box(g, w, h, d, bevel = 0, aoBottom = g.ao, aoTop = g.ao) {
    const half = [w / 2, h / 2, d / 2]
    const b = Math.min(bevel, half[0] * 0.49, half[1] * 0.49, half[2] * 0.49)
    const local = []
    const vid = []
    for (let c = 0; c < 8; c++) {
        const sign = [c & 1 ? 1 : -1, c & 2 ? 1 : -1, c & 4 ? 1 : -1]
        vid.push([])
        for (let a = 0; a < 3; a++) {
            const q = [0, 0, 0]
            for (let k = 0; k < 3; k++) q[k] = sign[k] * (half[k] - (k === a ? 0 : b))
            const ao = sign[1] > 0 ? aoTop : aoBottom
            const u = a === 0 ? q[2] : q[0]
            const w2 = a === 1 ? q[2] : q[1]
            vid[c].push(g.v(q[0], q[1], q[2], u, w2, ao))
            local[vid[c][a]] = q
        }
    }
    // Wind every polygon so its normal points away from the center.
    const out = (i0, i1, i2) => {
        const A = local[i0]
        const B = local[i1]
        const C = local[i2]
        const nx = (B[1] - A[1]) * (C[2] - A[2]) - (B[2] - A[2]) * (C[1] - A[1])
        const ny = (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2])
        const nz = (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0])
        const dot = nx * (A[0] + B[0] + C[0]) + ny * (A[1] + B[1] + C[1]) + nz * (A[2] + B[2] + C[2])
        if (dot >= 0) g.tri(i0, i1, i2)
        else g.tri(i0, i2, i1)
    }
    const bit = [1, 2, 4]
    for (let a = 0; a < 3; a++) {
        const b1 = bit[(a + 1) % 3]
        const b2 = bit[(a + 2) % 3]
        for (const base of [0, bit[a]]) {
            const q0 = vid[base][a]
            const q1 = vid[base | b1][a]
            const q2 = vid[base | b1 | b2][a]
            const q3 = vid[base | b2][a]
            out(q0, q1, q2)
            out(q0, q2, q3)
        }
    }
    if (b <= 0) return
    for (let e = 0; e < 3; e++) {
        const a1 = (e + 1) % 3
        const a2 = (e + 2) % 3
        for (const s1 of [0, bit[a1]]) {
            for (const s2 of [0, bit[a2]]) {
                const c0 = s1 | s2
                const c1 = c0 | bit[e]
                out(vid[c0][a1], vid[c1][a1], vid[c1][a2])
                out(vid[c0][a1], vid[c1][a2], vid[c0][a2])
            }
        }
    }
    for (let c = 0; c < 8; c++) out(vid[c][0], vid[c][1], vid[c][2])
}

/**
 * Revolve a profile about +Y. Profile points are [radius, y, ao = g.ao, crease = 0], traced counter-clockwise in
 * the (radius, y) plane (out along the bottom, up the outside, in along the top) so faces point outward.
 */
function lathe(g, profile, segs, arc = TAU) {
    const closed = arc > TAU - 1e-6
    const cols = closed ? segs : segs + 1
    let vLen = 0
    let prev = -1
    let prevR = 0
    const ring = (r, y, ao) => {
        const start = g.vertexCount
        for (let j = 0; j < cols; j++) {
            const a = (j / segs) * arc
            g.v(Math.cos(a) * r, y, Math.sin(a) * r, j / segs, vLen, ao)
        }
        return start
    }
    for (let k = 0; k < profile.length; k++) {
        const [r, y, ao = g.ao, crease = 0] = profile[k]
        if (k > 0) vLen += Math.hypot(r - profile[k - 1][0], y - profile[k - 1][1])
        const cur = ring(r, y, ao)
        if (prev >= 0) {
            for (let j = 0; j < segs; j++) {
                const j1 = closed ? (j + 1) % segs : j + 1
                const a = prev + j
                const b = cur + j
                const c = cur + j1
                const d = prev + j1
                if (prevR < 1e-9 && r < 1e-9) continue
                if (prevR < 1e-9) g.tri(a, b, c)
                else if (r < 1e-9) g.tri(a, b, d)
                else g.quad(a, b, c, d)
            }
        }
        prev = crease ? ring(r, y, ao) : cur
        prevR = r
    }
}

/**
 * Sweep a circle along a polyline of Vector3. opts: { capA, capB, closed, radii: [per point], ao: [per point] }.
 * Frames are parallel transported, so a bend does not twist the tube.
 */
function tube(g, pts, radius, radial, opts = {}) {
    const n = pts.length
    if (n < 2) return
    const closed = opts.closed === true
    const t = new THREE.Vector3()
    const nrm = new THREE.Vector3()
    const bin = new THREE.Vector3()
    const rings = []
    let vLen = 0
    for (let i = 0; i < n; i++) {
        const a = pts[closed ? (i - 1 + n) % n : Math.max(i - 1, 0)]
        const b = pts[closed ? (i + 1) % n : Math.min(i + 1, n - 1)]
        t.subVectors(b, a).normalize()
        if (i === 0) {
            if (opts.up) nrm.copy(opts.up)
            else nrm.set(Math.abs(t.y) < 0.9 ? 0 : 1, Math.abs(t.y) < 0.9 ? 1 : 0, 0)
        }
        nrm.addScaledVector(t, -nrm.dot(t)).normalize()
        bin.crossVectors(t, nrm)
        if (i > 0) vLen += pts[i].distanceTo(pts[i - 1])
        const r = opts.radii ? opts.radii[i] : radius
        const ao = opts.ao ? opts.ao[i] : g.ao
        const start = g.vertexCount
        for (let j = 0; j < radial; j++) {
            const a2 = (j / radial) * TAU
            const cx = Math.cos(a2) * r
            const sx = Math.sin(a2) * r
            g.v(
                pts[i].x + nrm.x * cx + bin.x * sx,
                pts[i].y + nrm.y * cx + bin.y * sx,
                pts[i].z + nrm.z * cx + bin.z * sx,
                (j / radial) * TAU * r,
                vLen,
                ao,
            )
        }
        rings.push(start)
    }
    const last = closed ? n : n - 1
    for (let i = 0; i < last; i++) {
        const r0 = rings[i]
        const r1 = rings[(i + 1) % n]
        for (let j = 0; j < radial; j++) {
            const j1 = (j + 1) % radial
            g.quad(r0 + j, r0 + j1, r1 + j1, r1 + j)
        }
    }
    if (closed) return
    for (const end of [0, 1]) {
        if (!(end === 0 ? opts.capA : opts.capB)) continue
        const p = pts[end === 0 ? 0 : n - 1]
        const src = rings[end === 0 ? 0 : n - 1]
        const center = g.v(p.x, p.y, p.z, 0, 0)
        const rim = g.vertexCount
        for (let j = 0; j < radial; j++) {
            const k = (src + j) * 3
            // Already transformed: copy raw.
            g.pos.push(g.pos[k], g.pos[k + 1], g.pos[k + 2])
            g.uvs.push(0, 0)
            g.col.push(g.ao, g.mask, g.tint)
        }
        for (let j = 0; j < radial; j++) {
            const j1 = (j + 1) % radial
            if (end === 0) g.tri(center, rim + j1, rim + j)
            else g.tri(center, rim + j, rim + j1)
        }
    }
}

/** A torus-like hoop of round bar in the XZ plane at height y. */
function hoop(g, r, y, barR, segs, radial) {
    const pts = []
    for (let i = 0; i < segs; i++) {
        const a = (i / segs) * TAU
        pts.push(new THREE.Vector3(Math.cos(a) * r, y, Math.sin(a) * r))
    }
    tube(g, pts, barR, radial, { closed: true, up: Y_AXIS })
}

/** Extrude a convex polygon [[x, y]...] (counter-clockwise seen from +Z) from z0 to z1, hard side edges. */
function extrude(g, poly, z0, z1, capBack = true, capFront = true) {
    const n = poly.length
    for (let i = 0; i < n; i++) {
        const [x0, y0] = poly[i]
        const [x1, y1] = poly[(i + 1) % n]
        const a = g.v(x0, y0, z0, 0, z0)
        const b = g.v(x1, y1, z0, Math.hypot(x1 - x0, y1 - y0), z0)
        const c = g.v(x1, y1, z1, Math.hypot(x1 - x0, y1 - y0), z1)
        const d = g.v(x0, y0, z1, 0, z1)
        g.quad(a, b, c, d)
    }
    for (const front of [false, true]) {
        if (!(front ? capFront : capBack)) continue
        const z = front ? z1 : z0
        const start = g.vertexCount
        for (const [x, y] of poly) g.v(x, y, z, x, y)
        for (let i = 1; i < n - 1; i++) {
            if (front) g.tri(start, start + i, start + i + 1)
            else g.tri(start, start + i + 1, start + i)
        }
    }
}

/** Quads between rows of points [[x, y, z, ao?]...]; the normal is (along the row) x (row to row). */
function loft(g, rows, invert = false, uvScale = 1) {
    const starts = []
    for (let i = 0; i < rows.length; i++) {
        starts.push(g.vertexCount)
        const row = rows[i]
        for (let j = 0; j < row.length; j++) {
            const q = row[j]
            g.v(q[0], q[1], q[2], (j / (row.length - 1)) * uvScale, (i / (rows.length - 1)) * uvScale, q[3] ?? g.ao)
        }
    }
    for (let i = 0; i < rows.length - 1; i++) {
        for (let j = 0; j < rows[i].length - 1; j++) {
            const a = starts[i] + j
            const b = starts[i] + j + 1
            const c = starts[i + 1] + j + 1
            const d = starts[i + 1] + j
            if (invert) g.quad(a, d, c, b)
            else g.quad(a, b, c, d)
        }
    }
    return starts
}

/** A hex bolt head standing on the XZ plane at the current origin, +Y out of the surface. */
function bolt(g, r, h, segs = 6) {
    lathe(
        g,
        [
            [r, 0, 0.45],
            [r, h * 0.7, 0.9],
            [r * 0.72, h, 1],
            [0, h, 1],
        ],
        segs,
    )
}

/** A polyline with every corner rounded to `bendR` (less where the legs are short). */
function filletPath(points, bendR, steps) {
    const P = points.map((q) => (q.isVector3 ? q.clone() : new THREE.Vector3(q[0], q[1], q[2])))
    const pts = [P[0].clone()]
    const straights = []
    const elbows = []
    let from = P[0].clone()
    const d0 = new THREE.Vector3()
    const d1 = new THREE.Vector3()
    const n0 = new THREE.Vector3()
    for (let i = 1; i < P.length - 1; i++) {
        d0.subVectors(P[i], P[i - 1])
        d1.subVectors(P[i + 1], P[i])
        const l0 = d0.length()
        const l1 = d1.length()
        d0.divideScalar(l0 || 1)
        d1.divideScalar(l1 || 1)
        const cos = THREE.MathUtils.clamp(d0.dot(d1), -1, 1)
        const theta = Math.acos(cos)
        if (theta < 0.02) continue
        let tan = bendR * Math.tan(theta / 2)
        const maxTan = Math.min(l0, l1) * 0.45
        let R = bendR
        if (tan > maxTan) {
            tan = maxTan
            R = tan / Math.tan(theta / 2)
        }
        const A = P[i].clone().addScaledVector(d0, -tan)
        n0.copy(d1).addScaledVector(d0, -cos).normalize()
        const center = A.clone().addScaledVector(n0, R)
        straights.push({ a: from.clone(), b: A.clone() })
        pts.push(A.clone())
        const firstIndex = pts.length - 1
        for (let s = 1; s <= steps; s++) {
            const phi = (s / steps) * theta
            pts.push(
                center
                    .clone()
                    .addScaledVector(n0, -R * Math.cos(phi))
                    .addScaledVector(d0, R * Math.sin(phi)),
            )
        }
        elbows.push({
            a: A.clone(),
            dirA: d0.clone(),
            b: pts[pts.length - 1].clone(),
            dirB: d1.clone(),
            first: firstIndex,
        })
        from = pts[pts.length - 1].clone()
    }
    const end = P[P.length - 1].clone()
    straights.push({ a: from.clone(), b: end.clone() })
    pts.push(end)
    return { pts, straights, elbows }
}

// A tiny local generator, used when ctx.rng is missing (a unit test or a preview without the skeleton).
function fallbackRng(seed) {
    let a = 0
    for (let i = 0; i < seed.length; i++) a = (Math.imul(a, 31) + seed.charCodeAt(i)) >>> 0
    return () => {
        a = (a + 0x6d2b79f5) | 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

const triCount = (geometry) => (geometry.index ? geometry.index.count : geometry.attributes.position.count) / 3

// ---------------------------------------------------------------------------------------------------------------
// Props

const CRATE_M = 0.9

function buildCrate(g, rng, detail) {
    const S = CRATE_M
    const H = S / 2
    if (detail >= 2) {
        g.push(0, H, 0)
        g.tint = rng()
        box(g, S, S, S, 0.02, 0.6, 1)
        g.pop()
        return
    }
    const braceFaces = Math.floor(rng() * 4)
    // The dark core behind the gaps between the planks.
    g.push(0, H, 0)
    g.ao = 0.3
    box(g, S - 0.075, S - 0.075, S - 0.075)
    g.ao = 1
    // Face frames: local x right, y up, z out of the face.
    const faces = [
        [0, 0, 0],
        [0, Math.PI / 2, 0],
        [0, Math.PI, 0],
        [0, -Math.PI / 2, 0],
        [-Math.PI / 2, 0, 0],
        [Math.PI / 2, 0, 0],
    ]
    const batten = 0.085
    const proud = 0.028
    for (let f = 0; f < 6; f++) {
        const side = f < 4
        g.push(0, 0, 0, faces[f][0], faces[f][1], faces[f][2])
        const planks = detail === 0 ? 5 : 1
        const span = S - 0.03
        for (let i = 0; i < planks; i++) {
            const pw = span / planks
            g.tint = rng()
            const sink = detail === 0 ? rng() * 0.006 : 0
            g.push(-span / 2 + pw * (i + 0.5), 0, H - proud - 0.011 - sink)
            box(g, pw - (detail === 0 ? 0.006 : 0), span, 0.022, 0, f === 5 ? 0.5 : 0.62, 0.8)
            g.pop()
        }
        // Perimeter battens, proud of the planks.
        const bev = detail === 0 ? 0.006 : 0
        const zB = H - proud / 2
        for (const s of [-1, 1]) {
            g.tint = rng()
            g.push(0, s * (H - batten / 2), zB)
            box(g, S, batten, proud, bev, 0.85, 1)
            g.pop()
            g.tint = rng()
            g.push(s * (H - batten / 2), 0, zB)
            box(g, batten, S - 2 * batten, proud, bev, 0.85, 1)
            g.pop()
        }
        if (side && (f + braceFaces) % 2 === 0) {
            const inner = S - 2 * batten
            g.tint = rng()
            g.push(0, 0, zB - 0.002, 0, 0, ((f + braceFaces) % 4 < 2 ? 1 : -1) * (Math.PI / 4))
            box(g, inner * Math.SQRT2 - batten, batten * 0.9, proud - 0.004, bev, 0.85, 1)
            g.pop()
        }
        // Steel corner plates with a nail head each.
        if (detail === 0 && f !== 5) {
            g.mask = 1
            g.tint = rng()
            for (const sx of [-1, 1]) {
                for (const sy of [-1, 1]) {
                    g.push(sx * (H - 0.06), sy * (H - 0.06), H + 0.002)
                    box(g, 0.118, 0.118, 0.004, 0, 0.8, 0.95)
                    g.push(sx * -0.02, sy * -0.02, 0.002, Math.PI / 2, 0, 0)
                    bolt(g, 0.012, 0.006)
                    g.pop()
                    g.pop()
                }
            }
            g.mask = 0
        }
        g.pop()
    }
    g.pop()
}

const BARREL_R = 0.3
const BARREL_H = 0.9

function buildBarrel(g, rng, detail) {
    const R = BARREL_R
    const H = BARREL_H
    g.tint = rng()
    if (detail >= 2) {
        lathe(
            g,
            [
                [0, 0, 0.5],
                [R, 0, 0.5, 1],
                [R, H, 1, 1],
                [0, H, 0.9],
            ],
            8,
        )
        return
    }
    const w = R - 0.012
    const rib = (y) => [
        [w, y - 0.03, 0.75],
        [R + 0.006, y - 0.012, 1],
        [R + 0.006, y + 0.012, 1],
        [w, y + 0.03, 0.75],
    ]
    const profile =
        detail === 0
            ? [
                  [0, 0.014, 0.4],
                  [R - 0.03, 0.014, 0.4],
                  [R - 0.018, 0, 0.5, 1],
                  [R, 0, 0.6],
                  [R, 0.028, 0.9, 1],
                  [w, 0.04, 0.7],
                  ...rib(H * 0.335),
                  ...rib(H * 0.665),
                  [w, H - 0.04, 0.75],
                  [R, H - 0.028, 0.95, 1],
                  [R, H, 1],
                  [R - 0.016, H, 1, 1],
                  [R - 0.028, H - 0.018, 0.55],
                  [0, H - 0.018, 0.75],
              ]
            : [
                  [0, 0, 0.5],
                  [R, 0, 0.6, 1],
                  [w, 0.04, 0.8],
                  ...rib(H * 0.335),
                  ...rib(H * 0.665),
                  [w, H - 0.04, 0.8],
                  [R, H, 1, 1],
                  [R - 0.02, H - 0.018, 0.6],
                  [0, H - 0.018, 0.75],
              ]
    const from = g.vertexCount
    lathe(g, profile, detail === 0 ? 28 : 14)
    // Dents: this drum has been dropped off a truck more than once.
    const dents = []
    const dentRng = rng
    const count = 1 + Math.floor(dentRng() * 3)
    for (let i = 0; i < count; i++) {
        dents.push([dentRng() * TAU, 0.15 + dentRng() * 0.6, 0.02 + dentRng() * 0.035, 0.1 + dentRng() * 0.12])
    }
    g.deform(from, (x, y, z, out) => {
        const r = Math.hypot(x, z)
        let pull = 0
        if (r > R * 0.9) {
            const a = Math.atan2(z, x)
            for (const [da, dy, depth, size] of dents) {
                let d = Math.abs(a - da)
                if (d > Math.PI) d = TAU - d
                const dist2 = (d * R) ** 2 + (y - dy) ** 2
                pull += depth * Math.exp(-dist2 / (size * size))
            }
        }
        const k = r > 1e-6 ? (r - pull) / r : 1
        out[0] = x * k
        out[1] = y
        out[2] = z * k
    })
    if (detail === 0) {
        g.mask = 1
        for (const [bx, bz, br] of [
            [0.17, 0.02, 0.036],
            [-0.14, -0.1, 0.02],
        ]) {
            g.push(bx, H - 0.018, bz)
            lathe(
                g,
                [
                    [br, 0, 0.5],
                    [br, 0.014, 0.9, 1],
                    [br * 0.6, 0.02, 1],
                    [0, 0.02, 1],
                ],
                10,
            )
            g.pop()
        }
        g.mask = 0
    }
}

function buildCone(g, rng, detail) {
    const tint = rng()
    // The foot: a square slab with clipped corners. Accent with variation 0: black rubber.
    g.mask = 1
    g.tint = 0
    const f = 0.2
    const c = 0.045
    const foot = [
        [-f + c, -f],
        [f - c, -f],
        [f, -f + c],
        [f, f - c],
        [f - c, f],
        [-f + c, f],
        [-f, f - c],
        [-f, -f + c],
    ]
    g.push(0, 0, 0, -Math.PI / 2, 0, 0)
    g.ao = 0.7
    extrude(g, foot, 0, 0.028)
    g.ao = 1
    g.pop()
    g.mask = 0
    g.tint = tint
    const segs = detail === 0 ? 20 : detail === 1 ? 10 : 6
    const y0 = 0.028
    const r0 = 0.14
    const r1 = 0.032
    const top = 0.7
    const rAt = (y) => r0 + (r1 - r0) * ((y - y0) / (top - 0.02 - y0))
    const profile = [
        [r0 + 0.018, y0, 0.55],
        [r0 + 0.012, y0 + 0.022, 0.75],
        [r0, y0 + 0.03, 0.7],
    ]
    if (detail < 3) {
        // Two reflective collars, a few millimeters proud (accent: white band). The profile is cut into runs so
        // the mask can change between them.
        const collars = [
            [0.33, 0.46],
            [0.52, 0.59],
        ]
        let run = profile
        for (const [a, b] of collars) {
            run.push([rAt(a), a, 0.85])
            lathe(g, run, segs)
            // Accent with variation 1: the white reflective band.
            g.mask = 1
            g.tint = 1
            lathe(
                g,
                [
                    [rAt(a), a, 0.85],
                    [rAt(a) + 0.005, a + 0.004, 1],
                    [rAt(b) + 0.005, b - 0.004, 1],
                    [rAt(b), b, 0.85],
                ],
                segs,
            )
            g.mask = 0
            g.tint = tint
            run = [[rAt(b), b, 0.85]]
        }
        run.push([r1, top - 0.02, 1], [r1 - 0.006, top, 1], [0, top, 1])
        lathe(g, run, segs)
    } else {
        profile.push([r1, top - 0.02, 1], [0, top, 1])
        lathe(g, profile, segs)
    }
}

function buildSpool(g, rng, detail) {
    // A wooden cable drum lying on one flange: 1.3 m across, 0.8 m tall.
    const R = 0.65
    const H = 0.8
    const T = 0.055
    const core = 0.27
    const boards = 7
    const flange = (y0) => {
        if (detail >= 1) {
            g.tint = rng()
            lathe(
                g,
                [
                    [0.06, y0, 0.5],
                    [R, y0, 0.7, 1],
                    [R, y0 + T, 1, 1],
                    [0.06, y0 + T, 0.8],
                ],
                detail === 1 ? 20 : 10,
            )
            return
        }
        // Boards side by side, each cut to the circle, each a hair off its neighbors.
        const steps = 4
        for (let i = 0; i < boards; i++) {
            const xa = -R + (2 * R * i) / boards + 0.003
            const xb = -R + (2 * R * (i + 1)) / boards - 0.003
            const arcA = []
            const arcB = []
            for (let s = 0; s <= steps; s++) {
                const x = xa + ((xb - xa) * s) / steps
                const z = Math.sqrt(Math.max(R * R - x * x, 0.0004))
                arcA.push([x, z])
                arcB.push([x, -z])
            }
            // Counter-clockwise seen from +Z of the extrude frame (which is +Y after the push below).
            const poly = [...arcB, ...arcA.reverse()]
            g.tint = rng()
            const lift = (rng() - 0.5) * 0.006
            g.push(0, y0 + lift, 0, Math.PI / 2, 0, 0)
            // After rotating +Z to -Y... extrude from -T to 0 and flip so the slab occupies [y0, y0 + T].
            extrude(g, poly, -T, 0)
            g.pop()
        }
    }
    flange(0)
    flange(H - T)
    // Core drum and the cable wound on it.
    g.tint = rng()
    const y0 = T
    const y1 = H - T
    lathe(
        g,
        [
            [core, y0, 0.4],
            [core, y1, 0.4],
        ],
        detail === 0 ? 20 : 10,
    )
    if (detail < 2) {
        g.mask = 1
        const turns = detail === 0 ? 11 : 5
        const wound = y0 + (y1 - y0) * 0.62
        const cr = (wound - y0) / turns / 2
        const profile = [[core + 0.06, y0, 0.35]]
        for (let i = 0; i < turns; i++) {
            const cy = y0 + cr * (2 * i + 1)
            profile.push([core + 0.06 + cr * 0.9, cy - cr * 0.6, 0.6], [core + 0.06 + cr * 1.25, cy, 1])
            profile.push([core + 0.06 + cr * 0.9, cy + cr * 0.6, 0.6], [core + 0.06, cy + cr, 0.35])
        }
        profile.push([core, wound, 0.4])
        lathe(g, profile, detail === 0 ? 24 : 12)
        if (detail === 0) {
            // The loose end, trailing off the drum and over the lower flange.
            const tail = [
                new THREE.Vector3(core + 0.1, wound - 0.03, 0),
                new THREE.Vector3(core + 0.16, wound - 0.1, 0.12),
                new THREE.Vector3(core + 0.22, T + 0.06, 0.26),
                new THREE.Vector3(core + 0.3, T + 0.03, 0.34),
                new THREE.Vector3(core + 0.42, T + 0.025, 0.3),
                new THREE.Vector3(R + 0.02, T + 0.02, 0.22),
                new THREE.Vector3(R + 0.1, -0.0 + 0.03, 0.2),
            ]
            const curve = new THREE.CatmullRomCurve3(tail)
            tube(g, curve.getPoints(18), cr * 0.95, 6, { capB: true })
        }
        g.mask = 0
    }
    if (detail === 0) {
        // Arbor plate and tie-rod nuts on the top flange (accent: steel).
        g.mask = 1
        g.push(0, H, 0)
        lathe(
            g,
            [
                [0.045, 0.0, 0.4],
                [0.045, 0.008, 0.6, 1],
                [0.12, 0.008, 1, 1],
                [0.12, 0, 0.7],
            ],
            12,
        )
        for (let i = 0; i < 4; i++) {
            const a = (i / 4) * TAU + 0.4
            g.push(Math.cos(a) * 0.36, 0, Math.sin(a) * 0.36)
            bolt(g, 0.022, 0.016)
            g.pop()
        }
        g.pop()
        g.mask = 0
    }
}

// An angular chunk of broken concrete: a slab (a box) with its corners and edges knocked off by random planes.
// It is a true convex polytope, so every face is flat and every edge is crisp. The same planes serve every LOD:
// LOD0 uses all of them (about 40 to 70 triangles), LOD1 the first three (about 25), LOD2 is the bare slab (12).
function chunkShape(rng) {
    // Half of the chunks are slabs (thin in y), the rest are blocks.
    const slab = rng() < 0.55
    const size = [0.7 + rng() * 0.3, slab ? 0.16 + rng() * 0.16 : 0.4 + rng() * 0.35, 0.55 + rng() * 0.4]
    const planes = []
    const count = 6 + Math.floor(rng() * 3)
    for (let i = 0; i < count; i++) {
        const y = (rng() * 2 - 1) * (slab ? 0.55 : 0.9)
        const a = rng() * TAU
        const k = Math.sqrt(1 - y * y)
        const n = [Math.cos(a) * k, y, Math.sin(a) * k]
        const support = (Math.abs(n[0]) * size[0] + Math.abs(n[1]) * size[1] + Math.abs(n[2]) * size[2]) / 2
        planes.push([n[0], n[1], n[2], support * (0.52 + rng() * 0.33)])
    }
    return { size, planes }
}

function clipFaces(faces, nx, ny, nz, d) {
    const out = []
    const cap = []
    for (const poly of faces) {
        const res = []
        for (let i = 0; i < poly.length; i++) {
            const a = poly[i]
            const b = poly[(i + 1) % poly.length]
            const da = a[0] * nx + a[1] * ny + a[2] * nz - d
            const db = b[0] * nx + b[1] * ny + b[2] * nz - d
            if (da <= 0) res.push(a)
            if ((da < 0 && db > 0) || (da > 0 && db < 0)) {
                const t = da / (da - db)
                const q = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
                res.push(q)
                cap.push(q)
            }
        }
        if (res.length >= 3) out.push(res)
    }
    if (cap.length >= 3) {
        // Order the cut points around the plane normal to make the new face.
        const c = [0, 0, 0]
        for (const q of cap) for (let k = 0; k < 3; k++) c[k] += q[k] / cap.length
        const ref = Math.abs(ny) < 0.9 ? [0, 1, 0] : [1, 0, 0]
        const u = [ref[1] * nz - ref[2] * ny, ref[2] * nx - ref[0] * nz, ref[0] * ny - ref[1] * nx]
        const ul = Math.hypot(u[0], u[1], u[2])
        for (let k = 0; k < 3; k++) u[k] /= ul
        const v = [ny * u[2] - nz * u[1], nz * u[0] - nx * u[2], nx * u[1] - ny * u[0]]
        const angle = (q) =>
            Math.atan2(
                (q[0] - c[0]) * v[0] + (q[1] - c[1]) * v[1] + (q[2] - c[2]) * v[2],
                (q[0] - c[0]) * u[0] + (q[1] - c[1]) * u[1] + (q[2] - c[2]) * u[2],
            )
        const sorted = cap.map((q) => [angle(q), q]).sort((p0, p1) => p0[0] - p1[0])
        const face = []
        for (const [, q] of sorted) {
            const last = face[face.length - 1]
            if (last && Math.hypot(q[0] - last[0], q[1] - last[1], q[2] - last[2]) < 1e-5) continue
            face.push(q)
        }
        if (face.length >= 3) out.push(face)
    }
    return out
}

/** One chunk, its longest side about `size` meters, flat shaded, resting on y = 0 of the current frame. */
function buildChunk(g, shape, size, detail) {
    const [w, h, d] = shape.size
    const x = w / 2
    const y = h / 2
    const z = d / 2
    let faces = [
        [
            [x, -y, -z],
            [x, y, -z],
            [x, y, z],
            [x, -y, z],
        ],
        [
            [-x, -y, z],
            [-x, y, z],
            [-x, y, -z],
            [-x, -y, -z],
        ],
        [
            [-x, y, -z],
            [-x, y, z],
            [x, y, z],
            [x, y, -z],
        ],
        [
            [-x, -y, z],
            [-x, -y, -z],
            [x, -y, -z],
            [x, -y, z],
        ],
        [
            [-x, -y, z],
            [x, -y, z],
            [x, y, z],
            [-x, y, z],
        ],
        [
            [x, -y, -z],
            [-x, -y, -z],
            [-x, y, -z],
            [x, y, -z],
        ],
    ]
    const used = detail === 0 ? shape.planes.length : detail === 1 ? 3 : 0
    for (let i = 0; i < used; i++) {
        const [nx, ny, nz, dist] = shape.planes[i]
        faces = clipFaces(faces, nx, ny, nz, dist)
    }
    let minY = Infinity
    let maxY = -Infinity
    for (const poly of faces) {
        for (const q of poly) {
            minY = Math.min(minY, q[1])
            maxY = Math.max(maxY, q[1])
        }
    }
    const span = Math.max(maxY - minY, 1e-4)
    for (const poly of faces) {
        const ids = []
        for (const q of poly) {
            // Darker toward the bottom, where a chunk sits in its own shadow and in the wet.
            const k = (q[1] - minY) / span
            ids.push(g.v(q[0] * size, (q[1] - minY) * size, q[2] * size, q[0] * size, q[2] * size, 0.5 + 0.5 * k))
        }
        for (let i = 1; i < ids.length - 1; i++) g.tri(ids[0], ids[i], ids[i + 1])
    }
}

function buildRubblePile(g, rng, detail) {
    // A spall pile about 2.0 x 0.6 x 2.0: big slabs in the middle, crumbs at the edge, rebar still in two of them.
    const count = detail === 0 ? 16 : detail === 1 ? 10 : 5
    const rebar = []
    for (let i = 0; i < 16; i++) {
        const shape = chunkShape(rng)
        const u = rng()
        const a = rng() * TAU
        const big = i < 4
        const dist = big ? u * 0.35 : 0.25 + Math.sqrt(u) * 0.7
        const size = big ? 0.6 + rng() * 0.45 : 0.14 + rng() * 0.3
        const x = Math.cos(a) * dist
        const z = Math.sin(a) * dist
        const y = big ? 0 : Math.max(0, 0.22 - dist * 0.3) * rng()
        const lean = big ? 0.9 : 1.6
        const rot = [(rng() - 0.5) * lean, rng() * TAU, (rng() - 0.5) * lean]
        const tint = rng()
        if (i < 2) rebar.push({ x, y: y + size * 0.25, z, a: rng() * TAU, len: 0.35 + rng() * 0.3, bend: rng() - 0.5 })
        if (i >= count) continue
        g.tint = tint
        g.push(x, y, z, rot[0], rot[1], rot[2])
        buildChunk(g, shape, size, detail === 0 ? 0 : detail === 1 ? (big ? 1 : 2) : 2)
        g.pop()
    }
    if (detail === 0) {
        g.mask = 1
        g.ao = 0.8
        for (const r of rebar) {
            const dx = Math.cos(r.a)
            const dz = Math.sin(r.a)
            const pts = [
                new THREE.Vector3(r.x, r.y, r.z),
                new THREE.Vector3(r.x + dx * r.len * 0.5, r.y + 0.16, r.z + dz * r.len * 0.5),
                new THREE.Vector3(r.x + dx * r.len * 0.85, r.y + 0.3 + r.bend * 0.1, r.z + dz * r.len * 0.85),
                new THREE.Vector3(
                    r.x + dx * r.len + dz * r.bend * 0.2,
                    r.y + 0.36,
                    r.z + dz * r.len - dx * r.bend * 0.2,
                ),
            ]
            tube(g, new THREE.CatmullRomCurve3(pts).getPoints(8), 0.011, 5, { capB: true })
        }
        g.ao = 1
        g.mask = 0
    }
}

function buildBoat(g, rng, detail) {
    // A 4.6 m aluminum maintenance skiff: flat run aft, raked bow, three thwarts, a dead outboard on the transom.
    const L = 4.6
    const stations = detail === 0 ? 14 : 8
    const BW = 0.85
    const breadth = (t) => (t < 0.5 ? 1 - 0.1 * (1 - t / 0.5) ** 2 : 1 - 0.93 * ((t - 0.5) / 0.5) ** 2.3) * BW
    const sheer = (t) => 0.56 + 0.14 * t * t
    const keel = (t) => (t < 0.55 ? 0 : 0.5 * ((t - 0.55) / 0.45) ** 2)
    const section = (t, inset) => {
        const bw = Math.max(breadth(t) - inset, 0.012)
        const k = keel(t) + inset * 0.9
        const sh = sheer(t)
        const z = -L / 2 + t * L - (t > 0.99 ? inset : 0) + (t < 0.01 ? inset : 0)
        const vee = 0.05 + 0.14 * t
        const chineY = Math.min(k + vee, sh - 0.05)
        const half = [
            [0, k],
            [bw * 0.45, k + vee * 0.35],
            [bw * 0.8, chineY],
            [bw * 0.93, chineY + (sh - chineY) * 0.4],
            [bw, sh],
        ]
        const row = []
        const aoBase = inset > 0 ? 0.45 : 0.75
        for (let i = half.length - 1; i >= 0; i--) row.push([-half[i][0], half[i][1], z, i < 3 ? aoBase : 1])
        for (let i = 1; i < half.length; i++) row.push([half[i][0], half[i][1], z, i < 3 ? aoBase : 1])
        return row
    }
    const outer = []
    const inner = []
    const wall = 0.03
    for (let i = 0; i < stations; i++) {
        const t = i / (stations - 1)
        outer.push(section(t, 0))
        inner.push(section(t, wall))
    }
    g.tint = rng()
    loft(g, outer, false, 4)
    loft(g, inner, true, 4)
    // Gunwale cap, transom and stem close the shell.
    const cols = outer[0].length
    for (const side of [0, cols - 1]) {
        const rows = []
        for (let i = 0; i < stations; i++) {
            const o = outer[i][side]
            const n = inner[i][side]
            rows.push([
                [o[0], o[1], o[2], 1],
                [n[0], n[1] + 0.0, n[2], 0.9],
            ])
        }
        loft(g, rows, side === 0, 1)
    }
    const fan = (row, facingMinusZ) => {
        const start = g.vertexCount
        for (const q of row) g.v(q[0], q[1], q[2], q[0], q[1], q[3])
        for (let j = 1; j < row.length - 1; j++) {
            if (facingMinusZ) g.tri(start, start + j + 1, start + j)
            else g.tri(start, start + j, start + j + 1)
        }
    }
    fan(outer[0], true)
    fan(inner[0], false)
    fan(outer[stations - 1], false)
    fan(inner[stations - 1], true)
    {
        const o = outer[0]
        const n = inner[0]
        // Transom top edge.
        const a = g.v(o[0][0], o[0][1], o[0][2])
        const b = g.v(o[cols - 1][0], o[cols - 1][1], o[cols - 1][2])
        const c = g.v(n[cols - 1][0], n[cols - 1][1], n[cols - 1][2])
        const d = g.v(n[0][0], n[0][1], n[0][2])
        g.quad(a, d, c, b)
    }
    // Rub rail around the sheer.
    if (detail === 0) {
        const rail = []
        for (let i = 0; i < stations; i++)
            rail.push(new THREE.Vector3(-outer[i][0][0] * -1, outer[i][0][1], outer[i][0][2]))
        for (let i = stations - 2; i >= 0; i--) {
            rail.push(new THREE.Vector3(outer[i][cols - 1][0], outer[i][cols - 1][1], outer[i][cols - 1][2]))
        }
        for (const q of rail) q.x *= 1.012
        g.ao = 0.9
        tube(g, rail, 0.022, 6, { capA: true, capB: true })
        g.ao = 1
    }
    // Thwarts (bench seats) and a floor panel.
    g.tint = rng()
    const thwarts = detail === 0 ? [0.14, 0.42, 0.68] : [0.14, 0.42]
    for (const t of thwarts) {
        const z = -L / 2 + t * L
        const w = (breadth(t) * 0.95 - wall) * 2
        g.push(0, sheer(t) - 0.17, z)
        box(g, w, 0.035, 0.26, detail === 0 ? 0.008 : 0, 0.5, 0.95)
        g.pop()
        if (detail === 0) {
            g.push(0, (sheer(t) - 0.17) / 2 + 0.01, z)
            box(g, 0.03, sheer(t) - 0.2, 0.2, 0, 0.4, 0.7)
            g.pop()
        }
    }
    if (detail === 0) {
        // Ribs: bent flat bar across the bottom between the thwarts.
        for (const t of [0.28, 0.55, 0.8]) {
            const row = section(t, wall)
            const pts = row.map((q) => new THREE.Vector3(q[0] * 0.985, q[1] + 0.012, q[2]))
            g.ao = 0.55
            tube(g, pts, 0.016, 4)
            g.ao = 1
        }
        // Bow eye and a mooring line gone slack over the side.
        g.mask = 1
        g.push(0, sheer(1) - 0.06, L / 2 - 0.02, 0, 0, Math.PI / 2)
        hoop(g, 0.04, 0, 0.008, 10, 5)
        g.pop()
        const rope = new THREE.CatmullRomCurve3([
            new THREE.Vector3(0, sheer(1) - 0.06, L / 2 - 0.0),
            new THREE.Vector3(0.1, sheer(1) - 0.2, L / 2 + 0.1),
            new THREE.Vector3(0.3, 0.35, L / 2 - 0.1),
            new THREE.Vector3(0.62, 0.2, L / 2 - 0.5),
            new THREE.Vector3(0.95, 0.06, L / 2 - 1.0),
            new THREE.Vector3(1.0, 0.02, L / 2 - 1.6),
        ])
        tube(g, rope.getPoints(20), 0.012, 5, { capB: true })
        g.mask = 0
    }
    // The outboard: cowl, leg, skeg, tiller. Accent mask so the material can make it darker than the hull.
    g.mask = 1
    g.tint = rng()
    const tz = -L / 2
    const ty = sheer(0)
    g.push(0, ty + 0.2, tz - 0.14, 0.12, 0, 0)
    box(g, 0.26, 0.3, 0.4, detail === 0 ? 0.05 : 0, 0.7, 1)
    g.pop()
    g.push(0, ty - 0.2, tz - 0.13, 0.12, 0, 0)
    box(g, 0.085, 0.62, 0.15, detail === 0 ? 0.02 : 0, 0.5, 0.8)
    g.pop()
    if (detail === 0) {
        g.push(0, ty - 0.5, tz - 0.2, 0.12, 0, 0)
        box(g, 0.02, 0.2, 0.3, 0.008, 0.5, 0.7)
        g.pop()
        g.push(0, ty - 0.5, tz - 0.22, Math.PI / 2 + 0.12, 0, 0)
        lathe(
            g,
            [
                [0, -0.12, 0.6],
                [0.04, -0.09, 0.7],
                [0.045, 0.06, 0.7],
                [0, 0.14, 0.9],
            ],
            8,
        )
        g.pop()
        // Clamp bracket over the transom and the tiller arm.
        g.push(0, ty + 0.0, tz - 0.01)
        box(g, 0.2, 0.16, 0.1, 0.01, 0.6, 0.9)
        g.pop()
        tube(
            g,
            [
                new THREE.Vector3(0.04, ty + 0.22, tz + 0.04),
                new THREE.Vector3(0.1, ty + 0.24, tz + 0.3),
                new THREE.Vector3(0.12, ty + 0.22, tz + 0.62),
            ],
            0.018,
            6,
            { capB: true, radii: [0.016, 0.016, 0.024] },
        )
    }
    g.mask = 0
}

const SIGN_W = 1.2
const SIGN_H = 0.6

function buildSignFace(g) {
    // The printed face only: uv runs 0..1 across it (u right, v up) for the signage atlas.
    const w = SIGN_W / 2
    const h = SIGN_H / 2
    const r = 0.04
    const pts = []
    const corner = (cx, cy, a0) => {
        for (let s = 0; s <= 3; s++) {
            const a = a0 + (s / 3) * (Math.PI / 2)
            pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r])
        }
    }
    corner(w - r, h - r, 0)
    corner(-w + r, h - r, Math.PI / 2)
    corner(-w + r, -h + r, Math.PI)
    corner(w - r, -h + r, Math.PI * 1.5)
    const center = g.v(0, 0, 0.0085, 0.5, 0.5)
    const start = g.vertexCount
    for (const [x, y] of pts) g.v(x, y, 0.0085, x / SIGN_W + 0.5, y / SIGN_H + 0.5, 0.92)
    for (let i = 0; i < pts.length; i++) g.tri(center, start + i, start + ((i + 1) % pts.length))
}

function buildSignBack(g, rng, detail) {
    // Pressed steel plate with a rolled lip, four fixings and two stand-off channels to the wall (wall at z = -0.03).
    const w = SIGN_W / 2 + 0.012
    const h = SIGN_H / 2 + 0.012
    g.tint = rng()
    // Front at z = +0.004: 4.5 mm behind the printed face, enough depth separation at the far end of the hall.
    g.push(0, 0, -0.003)
    box(g, w * 2, h * 2, 0.014, 0.005, 0.8, 1)
    g.pop()
    for (const sx of [-1, 1]) {
        g.push(sx * (w - 0.2), 0, -0.016)
        box(g, 0.05, h * 2 - 0.06, 0.028, 0, 0.45, 0.45)
        g.pop()
    }
    if (detail === 0) {
        for (const sx of [-1, 1]) {
            for (const sy of [-1, 1]) {
                g.push(sx * (w - 0.05), sy * (h - 0.05), 0.004, Math.PI / 2, 0, 0)
                bolt(g, 0.014, 0.008)
                g.pop()
            }
        }
    }
}

const GAUGE_R = 0.2

function buildGaugeBody(g, rng, detail) {
    // Built about +Y, then turned so +Y becomes +Z (the face). Wall is at z = -0.06.
    const R = GAUGE_R
    const segs = detail === 0 ? 28 : 14
    g.tint = rng()
    g.push(0, 0, 0, Math.PI / 2, 0, 0)
    lathe(
        g,
        [
            [R * 0.62, -0.06, 0.5],
            [R * 0.62, -0.035, 0.5, 1],
            [R * 0.9, -0.035, 0.6, 1],
            [R * 0.9, 0.03, 0.9],
            [R, 0.036, 1],
            [R, 0.052, 1],
            [R * 0.96, 0.06, 1, 1],
            [R * 0.86, 0.06, 0.9, 1],
            [R * 0.84, 0.03, 0.5, 1],
        ],
        segs,
    )
    // The dial plate (white enamel: variation 1 so a material can tell it from the can).
    g.tint = 1
    const dialY = 0.03
    const c = g.v(0, dialY, 0, 0.5, 0.5, 1)
    const start = g.vertexCount
    for (let j = 0; j < segs; j++) {
        const a = (j / segs) * TAU
        // uv 0..1 across the dial, u to the right when seen from the front.
        g.v(
            Math.cos(a) * R * 0.84,
            dialY,
            Math.sin(a) * R * 0.84,
            0.5 + Math.cos(a) * 0.5,
            0.5 - Math.sin(a) * 0.5,
            0.6,
        )
    }
    for (let j = 0; j < segs; j++) g.tri(c, start + ((j + 1) % segs), start + j)
    g.pop()
    // Ticks, the red zone, the needle and its boss: raised geometry so the dial reads without a texture.
    g.mask = 1
    g.tint = 0
    const sweep = 1.5 * Math.PI
    const ticks = detail === 0 ? 13 : 7
    for (let i = 0; i < ticks; i++) {
        const a = Math.PI * 1.25 - (i / (ticks - 1)) * sweep
        const major = detail !== 0 || i % 2 === 0
        const len = major ? 0.038 : 0.022
        const rr = R * 0.78 - len / 2
        // Variation above 0.9 marks the danger arc (the last quarter of the scale).
        g.tint = i >= ticks * 0.75 ? 0.95 : 0
        g.push(Math.cos(a) * rr, Math.sin(a) * rr, 0.031, 0, 0, a)
        box(g, len, major ? 0.011 : 0.006, 0.002)
        g.pop()
    }
    g.tint = 0
    const needle = Math.PI * 1.25 - (0.15 + rng() * 0.8) * sweep
    g.push(0, 0, 0.036, 0, 0, needle)
    extrude(
        g,
        [
            [-0.04, -0.01],
            [R * 0.72, -0.0025],
            [R * 0.72, 0.0025],
            [-0.04, 0.01],
        ],
        -0.0012,
        0.0012,
    )
    g.pop()
    g.push(0, 0, 0.034, Math.PI / 2, 0, 0)
    lathe(
        g,
        [
            [0.016, 0, 0.6],
            [0.016, 0.006, 1],
            [0, 0.008, 1],
        ],
        10,
    )
    g.pop()
    // Stem and union nut below, to the pipe it reads.
    g.tint = 0.5
    g.push(0, -R * 0.9, -0.005)
    g.push(0, 0, 0, Math.PI, 0, 0)
    lathe(
        g,
        [
            [0.022, 0, 0.5],
            [0.022, 0.05, 0.8],
        ],
        8,
    )
    g.push(0, 0.05, 0)
    bolt(g, 0.036, 0.04)
    g.pop()
    lathe(
        g,
        [
            [0.016, 0.09, 0.6],
            [0.016, 0.16, 0.8],
        ],
        8,
    )
    g.pop()
    g.pop()
    g.mask = 0
    if (detail === 0) {
        // Wall flange lugs.
        g.tint = 0.5
        for (let i = 0; i < 3; i++) {
            const a = (i / 3) * TAU + Math.PI / 2
            g.push(Math.cos(a) * R * 0.98, Math.sin(a) * R * 0.98, -0.052, 0, 0, a)
            box(g, 0.07, 0.06, 0.012, 0.003, 0.6, 0.9)
            g.push(0.012, 0, 0.006, Math.PI / 2, 0, 0)
            bolt(g, 0.012, 0.008)
            g.pop()
            g.pop()
        }
    }
}

function buildGaugeGlass(g, detail) {
    // A shallow dome over the dial, rim at z = 0.056.
    const R = GAUGE_R * 0.86
    g.push(0, 0, 0, Math.PI / 2, 0, 0)
    lathe(
        g,
        [
            [R, 0.056],
            [R * 0.7, 0.064],
            [R * 0.35, 0.068],
            [0, 0.069],
        ],
        detail === 0 ? 24 : 12,
    )
    g.pop()
}

const PANEL_W = 1.2
const PANEL_H = 1.8
const PANE = { w: PANEL_W - 0.11, h: PANEL_H - 0.2, t: 0.008, center: [0, 0.1 + (PANEL_H - 0.2) / 2 + 0.045, 0] }

function buildPanelFrame(g, rng, detail) {
    // A free-standing screen: steel channel frame on two bolted feet, glazing beads around the pane.
    const fw = 0.055
    const fd = 0.04
    const bev = detail === 0 ? 0.005 : 0
    const y0 = 0.1
    const y1 = PANEL_H
    g.tint = rng()
    for (const sx of [-1, 1]) {
        g.push(sx * (PANEL_W / 2 - fw / 2), (y1 + 0.012) / 2, 0)
        box(g, fw, y1 - 0.012, fd, bev, 0.6, 1)
        g.pop()
        // Foot plate with a gusset each side.
        g.push(sx * (PANEL_W / 2 - fw / 2), 0.006, 0)
        box(g, 0.14, 0.012, 0.34, detail === 0 ? 0.003 : 0, 0.55, 0.8)
        g.pop()
        if (detail === 0) {
            for (const sz of [-1, 1]) {
                g.push(sx * (PANEL_W / 2 - fw / 2), 0.012, sz * 0.12)
                bolt(g, 0.014, 0.01)
                g.pop()
                g.push(sx * (PANEL_W / 2 - fw / 2), 0.075, sz * 0.065, sz * -0.75, 0, 0)
                box(g, 0.008, 0.17, 0.05, 0, 0.5, 0.8)
                g.pop()
            }
        }
    }
    for (const y of [y0 + fw / 2, y1 - fw / 2]) {
        g.push(0, y, 0)
        box(g, PANEL_W - 2 * fw, fw, fd, bev, 0.7, 1)
        g.pop()
    }
    if (detail === 0) {
        // Glazing beads: thin strips holding the pane, both sides.
        g.ao = 0.7
        const bw = 0.012
        const ix = PANEL_W / 2 - fw
        for (const sz of [-1, 1]) {
            for (const sx of [-1, 1]) {
                g.push(sx * (ix - bw / 2), (y0 + y1) / 2, sz * 0.011)
                box(g, bw, y1 - y0 - 2 * fw, 0.012)
                g.pop()
            }
            for (const y of [y0 + fw + bw / 2, y1 - fw - bw / 2]) {
                g.push(0, y, sz * 0.011)
                box(g, 2 * ix - 2 * bw, bw, 0.012)
                g.pop()
            }
        }
        g.ao = 1
    }
}

function buildPanelPane(g) {
    // A thin slab: both faces and the edges, uv 0..1 across the pane (the destruct module re-cuts it by uv).
    const w = PANE.w / 2
    const h = PANE.h / 2
    const t = PANE.t / 2
    g.push(PANE.center[0], PANE.center[1], PANE.center[2])
    for (const s of [1, -1]) {
        const a = g.v(-w, -h, s * t, 0, 0)
        const b = g.v(w, -h, s * t, 1, 0)
        const c = g.v(w, h, s * t, 1, 1)
        const d = g.v(-w, h, s * t, 0, 1)
        if (s > 0) g.quad(a, b, c, d)
        else g.quad(a, d, c, b)
    }
    g.pop()
}

function buildPendantBody(g, rng, detail) {
    // An enamel shade on a chain: hook eye at y = +0.25, the globe center (the light) at the origin.
    const segs = detail === 0 ? 20 : 10
    g.tint = rng()
    // Shade: outside, rolled rim, then the pale inside.
    lathe(
        g,
        [
            [0.03, 0.115, 0.8],
            [0.045, 0.1, 0.9],
            [0.06, 0.07, 1],
            [0.12, 0.03, 1],
            [0.168, -0.005, 1],
            [0.175, -0.012, 1],
            [0.17, -0.018, 0.9, 1],
            [0.115, 0.02, 0.6],
            [0.055, 0.06, 0.4],
            [0.03, 0.085, 0.35],
        ],
        segs,
    )
    // Lamp holder and cap.
    lathe(
        g,
        [
            [0.032, 0.02, 0.4],
            [0.032, 0.115, 0.7, 1],
            [0.026, 0.135, 0.9],
            [0.012, 0.142, 1],
            [0, 0.142, 1],
        ],
        Math.max(8, segs / 2),
    )
    g.mask = 1
    if (detail === 0) {
        // Chain: four links, alternate ones turned a quarter.
        for (let i = 0; i < 4; i++) {
            g.push(0, 0.155 + i * 0.024, 0, Math.PI / 2, i % 2 ? Math.PI / 2 : 0, 0, 1, 1.5, 1)
            hoop(g, 0.0105, 0, 0.0032, 8, 4)
            g.pop()
        }
        // Hook eye.
        g.push(0, 0.25 - 0.012, 0, Math.PI / 2, 0, 0)
        hoop(g, 0.014, 0, 0.004, 10, 5)
        g.pop()
        // Wire guard under the globe.
        for (let i = 0; i < 4; i++) {
            const a = (i / 4) * Math.PI
            const pts = []
            for (let s = 0; s <= 8; s++) {
                const ph = (s / 8) * Math.PI
                const x = -Math.cos(ph) * 0.085
                pts.push(new THREE.Vector3(Math.cos(a) * x, -0.022 - Math.sin(ph) * 0.095, Math.sin(a) * x))
            }
            tube(g, pts, 0.003, 4)
        }
        hoop(g, 0.085, -0.022, 0.0035, 16, 4)
    } else {
        tube(g, [new THREE.Vector3(0, 0.142, 0), new THREE.Vector3(0, 0.25, 0)], 0.006, 4)
    }
    g.mask = 0
}

function buildPendantGlobe(g, detail) {
    // A pear-shaped glass globe, neck up into the holder.
    const segs = detail === 0 ? 16 : 8
    lathe(
        g,
        [
            [0, -0.098],
            [0.03, -0.092],
            [0.055, -0.07],
            [0.066, -0.04],
            [0.06, -0.01],
            [0.042, 0.015],
            [0.03, 0.03],
        ],
        segs,
    )
}

// TARP. A square sheet on a regular grid so the cloth sim can adopt it directly:
//   TARP_GRID x TARP_GRID vertices, row-major (index = iz * TARP_GRID + ix), uv = (ix, iz) / (TARP_GRID - 1),
//   rest size TARP_M x TARP_M, so the rest length between neighbors is TARP_M / (TARP_GRID - 1) = 81.25 mm.
// LOD0 is the sim grid; LOD1 and LOD2 take every 2nd and 4th vertex of the same shape (for distant, unsimulated
// tarps). Drapes: 'over' (thrown over a stack: origin at the top center of the stack), 'hang' (over a rail that
// runs along local X: origin on the rail) and 'flat' (the rest pose, in the XZ plane).
export const TARP_GRID = 33
export const TARP_M = 2.6
// Half extents (x, z) of the block top an 'over' tarp is modeled on: one crate, with the layout's 1.2 scale.
const TARP_OVER_BOX = [0.42, 0.42]

function tarpPosition(drape, rng, u, w, seedA, seedB, out) {
    const x = (u - 0.5) * TARP_M
    const z = (w - 0.5) * TARP_M
    if (drape === 'flat') {
        out[0] = x
        out[1] = 0
        out[2] = z
        out[3] = 1
        return
    }
    if (drape === 'hang') {
        // Thrown over a rail along X. The split wanders along the rail (so the hem is not ruled) and the pleats
        // grow downward, taking up width as they deepen.
        const split = 0.38 + 0.035 * Math.sin(x * 1.3 + seedA) + 0.02 * Math.sin(x * 3.1 + seedB) + 0.012 * x
        const sArc = (w - split) * TARP_M
        const side = sArc < 0 ? -1 : 1
        const down = Math.abs(sArc)
        const railR = 0.03
        // Around the rail: a quarter turn of arc, then straight down.
        const turn = Math.min(down / railR, Math.PI / 2)
        const straight = Math.max(down - (railR * Math.PI) / 2, 0)
        const grow = Math.min(straight / 0.7, 1)
        const pleat =
            Math.sin(x * 6.3 + seedA + side * 0.7) * 0.6 +
            Math.sin(x * 13.1 + seedB) * 0.25 +
            Math.sin(x * 2.4 + seedB + straight * 1.5) * 0.45
        out[0] = x * (1 - 0.1 * grow) + Math.sin(x * 6.3 + seedA + side * 0.7 + 1.57) * 0.025 * grow
        out[1] = railR * Math.cos(turn) - straight * (1 - 0.02 * grow)
        out[2] = side * (railR * Math.sin(turn) + (0.025 + (pleat * 0.5 + 0.65) * 0.11) * grow + straight * 0.035)
        out[3] = 0.62 + 0.38 * Math.min(1, Math.max(0, 0.5 + 0.5 * pleat * side)) * grow + 0.38 * (1 - grow)
        return
    }
    // 'over': thrown over a block whose top is TARP_OVER_BOX (half extents). What overhangs turns over the edge
    // on a small radius and falls; the spare cloth at the corners gathers into cone folds.
    const bx = TARP_OVER_BOX[0]
    const bz = TARP_OVER_BOX[1]
    const ox = Math.max(Math.abs(x) - bx, 0)
    const oz = Math.max(Math.abs(z) - bz, 0)
    const over = Math.hypot(ox, oz)
    const sag = Math.sin(x * 3.1 + seedA) * Math.sin(z * 2.7 + seedB) * 0.012
    if (over < 1e-6) {
        out[0] = x
        out[1] = 0.012 + sag
        out[2] = z
        out[3] = 1
        return
    }
    const nx = ox / over
    const nz = oz / over
    const corner = (2 * ox * oz) / (over * over)
    const ang = Math.atan2(z, x)
    const along = Math.max(-bx, Math.min(bx, x)) * 1.0 - Math.max(-bz, Math.min(bz, z))
    const fold = Math.sin(ang * 10 + seedA) * 0.55 * corner + Math.sin(along * 7.5 + seedB) * 0.6 * (1 - corner * 0.5)
    const rb = 0.045
    const turn = Math.min(over / rb, Math.PI / 2)
    const straight = Math.max(over - (rb * Math.PI) / 2, 0)
    const grow = Math.min(straight / 0.35, 1)
    const flare = rb * Math.sin(turn) + (0.035 + (0.065 + 0.08 * corner) * (0.6 + fold)) * grow + straight * 0.07
    out[0] = Math.sign(x) * (Math.min(Math.abs(x), bx) + nx * flare)
    out[1] = 0.012 + sag * (1 - grow) - rb * (1 - Math.cos(turn)) - straight * (1 - 0.05 * grow * (0.5 + 0.5 * fold))
    out[2] = Math.sign(z) * (Math.min(Math.abs(z), bz) + nz * flare)
    out[3] = 0.55 + 0.45 * Math.min(1, Math.max(0, 0.5 + 0.5 * fold)) * grow + 0.45 * (1 - grow)
}

function buildTarp(g, rng, drape, step) {
    const seedA = rng() * TAU
    const seedB = rng() * TAU
    const n = (TARP_GRID - 1) / step + 1
    const out = [0, 0, 0, 1]
    g.tint = rng()
    for (let iz = 0; iz < n; iz++) {
        for (let ix = 0; ix < n; ix++) {
            const u = ix / (n - 1)
            const w = iz / (n - 1)
            tarpPosition(drape, rng, u, w, seedA, seedB, out)
            g.v(out[0], out[1], out[2], u, w, out[3])
        }
    }
    for (let iz = 0; iz < n - 1; iz++) {
        for (let ix = 0; ix < n - 1; ix++) {
            const a = iz * n + ix
            // Wound so the normal is +Y for the flat sheet (z rows forward, x columns right).
            g.quad(a, a + n, a + n + 1, a + 1)
        }
    }
}

// Small things for scattering by the thousand.
function buildPlank(g, rng, detail) {
    // A broken board, 0.9 m, one end splintered.
    const L = 0.6 + rng() * 0.5
    const w = 0.09 + rng() * 0.05
    g.tint = rng()
    if (detail >= 1) {
        g.push(0, 0.011, 0)
        box(g, w, 0.022, L, 0, 0.6, 1)
        g.pop()
        return
    }
    const cut = L / 2 - 0.08 - rng() * 0.1
    const poly = [
        [-L / 2, -w / 2],
        [cut, -w / 2],
        [cut + 0.12, -w * 0.2],
        [cut + 0.03, w * 0.05],
        [cut + 0.15, w * 0.3],
        [cut - 0.02, w / 2],
        [-L / 2, w / 2],
    ]
    // Not convex at the splinters, so fan from a point well inside.
    g.push(0, 0, 0, -Math.PI / 2, 0, Math.PI / 2)
    const z0 = 0
    const z1 = 0.022
    for (const [z, front] of [
        [z0, false],
        [z1, true],
    ]) {
        const c = g.v(-L / 4, 0, z, 0, 0, front ? 1 : 0.6)
        const s = g.vertexCount
        for (const [x, y] of poly) g.v(x, y, z, x, y, front ? 1 : 0.6)
        for (let i = 0; i < poly.length; i++) {
            const j = (i + 1) % poly.length
            if (front) g.tri(c, s + i, s + j)
            else g.tri(c, s + j, s + i)
        }
    }
    for (let i = 0; i < poly.length; i++) {
        const [x0, y0] = poly[i]
        const [x1, y1] = poly[(i + 1) % poly.length]
        const a = g.v(x0, y0, z0, 0, 0, 0.6)
        const b = g.v(x1, y1, z0, 0, 0, 0.6)
        const c = g.v(x1, y1, z1, 0, 0, 0.9)
        const d = g.v(x0, y0, z1, 0, 0, 0.9)
        g.quad(a, b, c, d)
    }
    g.pop()
}

function buildLeaf(g, rng) {
    // A wet leaf: a folded diamond, 9 cm, 4 triangles (draw double sided).
    const L = 0.07 + rng() * 0.04
    const w = L * (0.32 + rng() * 0.15)
    const curl = (rng() - 0.3) * 0.03
    g.tint = rng()
    const a = g.v(0, 0.002, -L / 2, 0.5, 0, 0.7)
    const b = g.v(0, 0.002 + curl * 0.3, L / 2, 0.5, 1, 1)
    const l = g.v(-w, 0.004 + Math.abs(curl), 0, 0, 0.5, 1)
    const r = g.v(w, 0.004 + Math.abs(curl) * 0.6, 0, 1, 0.5, 1)
    const m = g.v(0, 0.001, 0, 0.5, 0.5, 0.75)
    g.tri(a, l, m)
    g.tri(l, b, m)
    g.tri(b, r, m)
    g.tri(r, a, m)
}

// ---------------------------------------------------------------------------------------------------------------
// Lamps. See the header for the frame: origin at the lens, +Z away from the mounting surface, yaw only.

const SODIUM_TILT = Math.asin(0.83) // the layout's bracket lamps aim at (0.55 out, -0.83 down)

function buildSodiumBody(g, detail) {
    const segs = detail === 0 ? 24 : detail === 1 ? 12 : 8
    // Head, built about +Y (the beam axis) and tipped so the beam goes out and down.
    g.push(0, 0, 0, Math.PI / 2 + SODIUM_TILT, 0, 0)
    const fins = []
    if (detail === 0) {
        for (let i = 0; i < 4; i++) {
            const y = -0.275 + i * 0.03
            fins.push(
                [0.074, y, 0.5, 1],
                [0.097, y + 0.004, 0.9, 1],
                [0.097, y + 0.012, 0.9, 1],
                [0.074, y + 0.016, 0.5, 1],
            )
        }
    } else fins.push([0.09, -0.27, 0.8], [0.09, -0.165, 0.8])
    lathe(
        g,
        [
            [0, -0.305, 0.8],
            [0.05, -0.305, 0.8],
            [0.07, -0.29, 0.9],
            ...fins,
            [0.078, -0.15, 0.7],
            [0.12, -0.085, 0.95],
            [0.165, -0.018, 1],
            [0.182, -0.004, 1],
            [0.182, 0.03, 1, 1],
            [0.168, 0.03, 0.9, 1],
            [0.162, -0.006, 0.45],
        ],
        segs,
    )
    if (detail === 0) {
        // Wire cage: two hoops and six ribs to a center boss.
        g.mask = 1
        hoop(g, 0.176, 0.036, 0.0045, 24, 4)
        hoop(g, 0.1, 0.082, 0.004, 16, 4)
        for (let i = 0; i < 6; i++) {
            const a = (i / 6) * TAU
            const pts = []
            for (let s = 0; s <= 5; s++) {
                const k = s / 5
                const r = 0.176 * (1 - k) + 0.012 * k
                const y = 0.036 + Math.sin(k * Math.PI * 0.5) * 0.058
                pts.push(new THREE.Vector3(Math.cos(a) * r, y, Math.sin(a) * r))
            }
            tube(g, pts, 0.004, 4)
        }
        g.push(0, 0.088, 0)
        bolt(g, 0.016, 0.012, 8)
        g.pop()
        g.mask = 0
    }
    g.pop()
    // Yoke and bracket in the lamp frame. The head's axis runs up and back from the lens.
    const ax = new THREE.Vector3(0, Math.sin(SODIUM_TILT), -Math.cos(SODIUM_TILT))
    const pivot = ax.clone().multiplyScalar(0.12)
    const barR = 0.014
    const rad = detail === 0 ? 6 : 4
    g.tint = 0.3
    const wallZ = -0.45
    const yokeY = pivot.y + 0.2
    const yokeZ = -0.33
    const yoke = filletPath(
        [
            [-0.215, pivot.y, pivot.z],
            [-0.215, yokeY, yokeZ],
            [0.215, yokeY, yokeZ],
            [0.215, pivot.y, pivot.z],
        ],
        0.05,
        detail === 0 ? 4 : 2,
    ).pts
    tube(g, yoke, barR, rad, { capA: true, capB: true })
    for (const sx of [-1, 1]) {
        // Pivot knobs through the housing sides.
        g.push(sx * 0.19, pivot.y, pivot.z, 0, 0, sx * -Math.PI * 0.5)
        lathe(
            g,
            [
                [0.012, -0.11, 0.5],
                [0.012, 0.02, 0.7, 1],
                [0.03, 0.02, 0.8, 1],
                [0.03, 0.04, 1, 1],
                [0, 0.04, 1],
            ],
            8,
        )
        g.pop()
    }
    // Arm to the wall, a knee brace under it, the wall plate with its fixings and a junction box on top.
    tube(g, [new THREE.Vector3(0, yokeY, yokeZ + 0.01), new THREE.Vector3(0, yokeY, wallZ + 0.01)], 0.02, rad + 2)
    tube(
        g,
        [new THREE.Vector3(0, yokeY - 0.01, yokeZ + 0.02), new THREE.Vector3(0, yokeY - 0.2, wallZ + 0.012)],
        0.011,
        rad,
    )
    g.push(0, yokeY - 0.07, wallZ + 0.007)
    box(g, 0.15, 0.36, 0.014, detail === 0 ? 0.004 : 0, 0.6, 0.9)
    g.pop()
    g.push(0, yokeY + 0.17, wallZ + 0.045)
    box(g, 0.13, 0.13, 0.09, detail === 0 ? 0.01 : 0, 0.7, 1)
    g.pop()
    if (detail === 0) {
        for (const [bx, by] of [
            [-0.05, 0.07],
            [0.05, 0.07],
            [-0.05, -0.22],
            [0.05, -0.22],
        ]) {
            g.push(bx, yokeY + by, wallZ + 0.014, Math.PI / 2, 0, 0)
            bolt(g, 0.012, 0.009)
            g.pop()
        }
        // Flex whip from the junction box into the back of the head.
        const back = ax.clone().multiplyScalar(0.305)
        const whip = new THREE.CatmullRomCurve3([
            new THREE.Vector3(0.03, yokeY + 0.12, wallZ + 0.09),
            new THREE.Vector3(0.05, yokeY + 0.16, wallZ + 0.2),
            new THREE.Vector3(0.03, back.y + 0.1, back.z - 0.03),
            new THREE.Vector3(0, back.y, back.z),
        ])
        g.mask = 1
        tube(g, whip.getPoints(12), 0.009, 5)
        g.mask = 0
    }
}

function buildSodiumLens(g, detail) {
    g.push(0, 0, 0, Math.PI / 2 + SODIUM_TILT, 0, 0)
    lathe(
        g,
        [
            [0.163, -0.006],
            [0.12, 0.012],
            [0.06, 0.022],
            [0, 0.025],
        ],
        detail === 0 ? 24 : 12,
    )
    g.pop()
}

function buildStripBody(g, detail) {
    // Cyan emergency strip: a 0.6 m sealed bulkhead bar along X, on a backplate at z = -0.05, lit face tipped down.
    const L = 0.6
    const bev = detail === 0 ? 0.004 : 0
    g.push(0, 0.012, -0.044)
    box(g, L + 0.06, 0.1, 0.012, bev, 0.6, 0.9)
    g.pop()
    g.push(0, 0, 0, 0.29, 0, 0)
    // Channel behind the diffuser.
    g.push(0, 0.0, -0.022)
    box(g, L, 0.062, 0.036, bev, 0.6, 0.9)
    g.pop()
    for (const sx of [-1, 1]) {
        g.push(sx * (L / 2 + 0.012), 0, -0.008)
        box(g, 0.03, 0.074, 0.066, detail === 0 ? 0.008 : 0, 0.7, 1)
        g.pop()
    }
    if (detail === 0) {
        g.mask = 1
        for (const x of [-0.15, 0.15]) {
            // Guard hoops over the diffuser.
            const pts = []
            for (let s = 0; s <= 6; s++) {
                const a = -Math.PI / 2 + (s / 6) * Math.PI
                pts.push(new THREE.Vector3(x, Math.sin(a) * 0.036, -0.004 + Math.cos(a) * 0.04))
            }
            tube(g, pts, 0.0035, 4)
        }
        g.mask = 0
    }
    g.pop()
    if (detail === 0) {
        for (const sx of [-1, 1]) {
            g.push(sx * (L / 2 + 0.012), 0.045, -0.038, Math.PI / 2, 0, 0)
            bolt(g, 0.009, 0.006)
            g.pop()
        }
        // Gland and a short conduit stub going up.
        tube(g, [new THREE.Vector3(L / 2 - 0.06, 0.03, -0.03), new THREE.Vector3(L / 2 - 0.06, 0.13, -0.03)], 0.011, 6)
    }
}

function buildStripLens(g, detail) {
    const L = 0.6
    const segs = detail === 0 ? 8 : 4
    g.push(0, 0, 0, 0.29, 0, 0)
    // A half round diffuser, axis along X, bulging toward +Z.
    const rows = []
    for (const x of [-L / 2, L / 2]) {
        const row = []
        for (let s = 0; s <= segs; s++) {
            const a = -Math.PI / 2 + (s / segs) * Math.PI
            row.push([x, Math.sin(a) * 0.029, -0.004 + Math.cos(a) * 0.034])
        }
        rows.push(row)
    }
    loft(g, rows, true)
    g.pop()
}

function buildTubeBody(g, detail) {
    // Fluorescent batten: 1.25 m tray along X against the ceiling (ceiling at y = +0.07), tube below at the origin.
    const L = 1.25
    const tray = [
        [-0.05, 0.03],
        [0.05, 0.03],
        [0.075, 0.07],
        [-0.075, 0.07],
    ]
    g.ao = 0.9
    g.push(0, 0, 0, 0, Math.PI / 2, 0)
    extrude(g, tray, -L / 2, L / 2)
    g.pop()
    g.ao = 1
    for (const sx of [-1, 1]) {
        // Lamp holders.
        g.push(sx * (L / 2 - 0.035), 0.006, 0)
        box(g, 0.03, 0.066, 0.05, detail === 0 ? 0.006 : 0, 0.7, 1)
        g.pop()
    }
    if (detail === 0) {
        g.mask = 1
        for (const x of [-0.4, 0, 0.4]) {
            // Wire guard loops under the tube.
            const pts = []
            for (let s = 0; s <= 8; s++) {
                const a = Math.PI + (s / 8) * Math.PI
                pts.push(new THREE.Vector3(x, 0.03 + Math.sin(a) * 0.07, Math.cos(a) * 0.048))
            }
            tube(g, pts, 0.003, 4)
        }
        g.mask = 0
        // Ballast cover screws and a conduit entry.
        for (const x of [-0.3, 0.3]) {
            g.push(x, 0.03, 0, Math.PI, 0, 0)
            bolt(g, 0.008, 0.004)
            g.pop()
        }
    }
}

function buildTubeLens(g, detail) {
    const L = 1.25 - 0.1
    g.push(0, 0, 0, 0, 0, Math.PI / 2)
    lathe(
        g,
        [
            [0, -L / 2],
            [0.019, -L / 2, 1, 1],
            [0.019, L / 2, 1, 1],
            [0, L / 2],
        ],
        detail === 0 ? 10 : 6,
    )
    g.pop()
}

function buildBulkheadBody(g, detail) {
    // Red bulkhead: a caged jar on a cast base, facing +Z, wall at z = -0.07.
    const segs = detail === 0 ? 20 : 10
    g.push(0, 0, 0, Math.PI / 2, 0, 0)
    lathe(
        g,
        [
            [0.1, -0.07, 0.5],
            [0.125, -0.07, 0.6],
            [0.125, -0.052, 0.9, 1],
            [0.1, -0.045, 0.8],
            [0.095, -0.02, 0.9],
            [0.085, -0.015, 0.8, 1],
            [0.07, -0.015, 0.4],
        ],
        segs,
    )
    if (detail === 0) {
        g.mask = 1
        hoop(g, 0.09, -0.012, 0.005, 20, 4)
        hoop(g, 0.062, 0.075, 0.004, 14, 4)
        for (let i = 0; i < 4; i++) {
            const a = (i / 4) * TAU + Math.PI / 4
            const pts = []
            for (let s = 0; s <= 5; s++) {
                const k = s / 5
                const r = 0.09 * (1 - k * k) + 0.0 * k
                pts.push(
                    new THREE.Vector3(Math.cos(a) * r, -0.012 + Math.sin(k * Math.PI * 0.5) * 0.125, Math.sin(a) * r),
                )
            }
            tube(g, pts, 0.0042, 4)
        }
        g.mask = 0
        for (let i = 0; i < 3; i++) {
            const a = (i / 3) * TAU
            g.push(Math.cos(a) * 0.112, -0.052, Math.sin(a) * 0.112)
            bolt(g, 0.009, 0.006)
            g.pop()
        }
    }
    g.pop()
    if (detail === 0) {
        tube(g, [new THREE.Vector3(0, 0.1, -0.055), new THREE.Vector3(0, 0.24, -0.055)], 0.011, 6)
    }
}

function buildBulkheadLens(g, detail) {
    const segs = detail === 0 ? 16 : 8
    g.push(0, 0, 0, Math.PI / 2, 0, 0)
    // A ribbed jar: prismatic rings catch the light.
    const profile = [[0.072, -0.015]]
    const rings = detail === 0 ? 4 : 1
    for (let i = 0; i < rings; i++) {
        const y0 = -0.015 + (i / rings) * 0.07
        const y1 = -0.015 + ((i + 1) / rings) * 0.07
        profile.push([0.078, (y0 + y1) / 2], [0.071, y1])
    }
    profile.push([0.055, 0.08], [0.03, 0.097], [0, 0.102])
    lathe(g, profile, segs)
    g.pop()
}

function buildBeaconBody(g, detail) {
    // Amber rotating beacon on a wall bracket: dome up, the wall at z = -0.28.
    const segs = detail === 0 ? 20 : 10
    lathe(
        g,
        [
            [0, -0.17, 0.6],
            [0.09, -0.17, 0.6],
            [0.105, -0.155, 0.8],
            [0.105, -0.1, 0.9, 1],
            [0.095, -0.09, 0.8],
            [0.092, -0.075, 0.5],
        ],
        segs,
    )
    // Cap over the dome.
    lathe(
        g,
        [
            [0.045, 0.118, 0.6],
            [0.06, 0.12, 0.8],
            [0.05, 0.135, 1],
            [0, 0.14, 1],
        ],
        segs,
    )
    if (detail === 0) {
        g.mask = 1
        hoop(g, 0.1, -0.082, 0.005, 20, 4)
        hoop(g, 0.1, 0.02, 0.004, 20, 4)
        for (let i = 0; i < 6; i++) {
            const a = (i / 6) * TAU
            const pts = [
                new THREE.Vector3(Math.cos(a) * 0.1, -0.082, Math.sin(a) * 0.1),
                new THREE.Vector3(Math.cos(a) * 0.1, 0.03, Math.sin(a) * 0.1),
                new THREE.Vector3(Math.cos(a) * 0.088, 0.085, Math.sin(a) * 0.088),
                new THREE.Vector3(Math.cos(a) * 0.055, 0.12, Math.sin(a) * 0.055),
            ]
            tube(g, pts, 0.0042, 4)
        }
        g.mask = 0
    }
    // Bracket: shelf arm, knee brace, wall plate.
    const wallZ = -0.28
    g.push(0, -0.182, (wallZ + 0.06) / 2)
    box(g, 0.07, 0.024, 0.06 - wallZ, detail === 0 ? 0.004 : 0, 0.6, 0.9)
    g.pop()
    tube(g, [new THREE.Vector3(0, -0.19, -0.04), new THREE.Vector3(0, -0.36, wallZ + 0.012)], 0.012, 6)
    g.push(0, -0.25, wallZ + 0.006)
    box(g, 0.12, 0.3, 0.012, detail === 0 ? 0.004 : 0, 0.6, 0.9)
    g.pop()
    if (detail === 0) {
        for (const by of [-0.13, -0.37]) {
            g.push(0, by, wallZ + 0.012, Math.PI / 2, 0, 0)
            bolt(g, 0.012, 0.008)
            g.pop()
        }
    }
}

function buildBeaconLens(g, detail) {
    const segs = detail === 0 ? 16 : 8
    const profile = [[0.09, -0.075]]
    const rings = detail === 0 ? 5 : 1
    for (let i = 0; i < rings; i++) {
        const y0 = -0.075 + (i / rings) * 0.13
        const y1 = -0.075 + ((i + 1) / rings) * 0.13
        profile.push([0.094, (y0 + y1) / 2], [0.088, y1])
    }
    profile.push([0.075, 0.09], [0.05, 0.115], [0, 0.122])
    lathe(g, profile, segs)
}

const LAMPS = {
    sodium: {
        body: buildSodiumBody,
        lens: buildSodiumLens,
        bodyLods: 3,
        mat: 'metal-painted',
        lensMat: 'lamp-sodium',
        mount: 'wall at local z = -0.45; head tilted to aim (0, -0.83, 0.55)',
    },
    cyan: {
        body: buildStripBody,
        lens: buildStripLens,
        bodyLods: 2,
        mat: 'metal-galv',
        lensMat: 'lamp-cyan',
        mount: 'wall at local z = -0.05; 0.6 m bar along local X',
    },
    tube: {
        body: buildTubeBody,
        lens: buildTubeLens,
        bodyLods: 2,
        mat: 'metal-painted',
        lensMat: 'lamp-tube',
        mount: 'ceiling at local y = +0.07; 1.25 m batten along local X',
    },
    red: {
        body: buildBulkheadBody,
        lens: buildBulkheadLens,
        bodyLods: 2,
        mat: 'metal-rust',
        lensMat: 'lamp-red',
        mount: 'wall at local z = -0.07; jar faces +Z',
    },
    beacon: {
        body: buildBeaconBody,
        lens: buildBeaconLens,
        bodyLods: 2,
        mat: 'metal-painted',
        lensMat: 'lamp-beacon',
        mount: 'wall at local z = -0.28; dome up',
    },
}

/** The yaw (radians about +Y) that turns a lamp's local +Z to the horizontal part of a layout `dir`. */
export function lampYaw(dir) {
    const x = Array.isArray(dir) ? dir[0] : dir.x
    const z = Array.isArray(dir) ? dir[2] : dir.z
    return Math.hypot(x, z) < 1e-4 ? 0 : Math.atan2(x, z)
}

// ---------------------------------------------------------------------------------------------------------------
// The kit

const PROP_KINDS = {
    crate: { variants: 4, lods: 3, mat: 'wood' },
    barrel: { variants: 3, lods: 3, mat: 'metal-painted' },
    cone: { variants: 1, lods: 3, mat: 'hazard' },
    spool: { variants: 2, lods: 3, mat: 'wood' },
    rubble: { variants: 4, lods: 3, mat: 'concrete' },
    'rubble-chunk': { variants: 6, lods: 3, mat: 'concrete' },
    plank: { variants: 4, lods: 2, mat: 'wood' },
    leaf: { variants: 3, lods: 1, mat: 'rubber' },
    boat: { variants: 1, lods: 2, mat: 'metal-painted' },
    sign: { variants: 1, lods: 1, mat: 'sign' },
    gauge: { variants: 4, lods: 2, mat: 'metal-painted' },
    'glass-panel': { variants: 1, lods: 2, mat: 'metal-galv' },
    'lamp-hanging': { variants: 1, lods: 2, mat: 'metal-painted' },
    tarp: { variants: 3, lods: 3, mat: 'rubber' },
}
const TARP_DRAPES = ['over', 'hang', 'flat']

export function makeProps(ctx) {
    const rngFor = (seed) => (typeof ctx?.rng === 'function' ? ctx.rng(seed) : fallbackRng(seed))
    const hall = ctx?.layout?.hall ?? { min: [-42, 0, -84], max: [42, 22, 84] }
    // World-space runs (pipes, rails) have no LODs, so the low tier builds them lighter: fewer sides, no bolt heads.
    const tierLevel = ctx?.tier?.level ?? 2
    const cache = new Map()

    /** Build `count` LODs with fn(g, rng, detail); each LOD restarts the same seed so shapes agree. */
    const lodSet = (name, seed, count, fn) => {
        const lods = []
        for (let detail = 0; detail < count; detail++) {
            const g = new Builder()
            fn(g, rngFor(seed), detail)
            lods.push(g.build(`${name}-lod${detail}`))
        }
        return lods
    }

    function prop(kind, variant = 0) {
        const info = PROP_KINDS[kind]
        if (!info) {
            // An unknown kind still returns something drawable: a crate, so a typo is visible and not a crash.
            console.info(`[kit-props] unknown prop kind "${kind}", using a crate`)
            return prop('crate', 0)
        }
        let v = 0
        if (kind === 'tarp') {
            const byName = TARP_DRAPES.indexOf(variant)
            v = byName >= 0 ? byName : Math.abs(Math.floor(Number(variant) || 0)) % info.variants
        } else v = Math.abs(Math.floor(Number(variant) || 0)) % info.variants
        const key = `${kind}:${v}`
        const hit = cache.get(key)
        if (hit) return hit

        const name = `prop-${kind}-v${v}`
        const seed = `kit-props:${kind}:${v}`
        const parts = []
        const extra = {}
        let lods
        if (kind === 'crate') lods = lodSet(name, seed, 3, buildCrate)
        else if (kind === 'barrel') lods = lodSet(name, seed, 3, buildBarrel)
        else if (kind === 'cone') lods = lodSet(name, seed, 3, buildCone)
        else if (kind === 'spool') lods = lodSet(name, seed, 3, buildSpool)
        else if (kind === 'rubble') lods = lodSet(name, seed, 3, buildRubblePile)
        else if (kind === 'rubble-chunk') {
            lods = lodSet(name, seed, 3, (g, rng, detail) => {
                const shape = chunkShape(rng)
                g.tint = rng()
                buildChunk(g, shape, 0.5, detail)
            })
        } else if (kind === 'plank') lods = lodSet(name, seed, 2, buildPlank)
        else if (kind === 'leaf') lods = lodSet(name, seed, 1, buildLeaf)
        else if (kind === 'boat') lods = lodSet(name, seed, 2, buildBoat)
        else if (kind === 'sign') {
            lods = lodSet(name, seed, 1, (g) => buildSignFace(g))
            parts.push({ name: 'backing', mat: 'metal-galv', lods: lodSet(`${name}-backing`, seed, 2, buildSignBack) })
        } else if (kind === 'gauge') {
            lods = lodSet(name, seed, 2, buildGaugeBody)
            parts.push({
                name: 'glass',
                mat: 'glass',
                lods: lodSet(`${name}-glass`, seed, 2, (g, rng, detail) => buildGaugeGlass(g, detail)),
            })
        } else if (kind === 'glass-panel') {
            lods = lodSet(name, seed, 2, buildPanelFrame)
            parts.push({ name: 'pane', mat: 'glass', lods: lodSet(`${name}-pane`, seed, 1, (g) => buildPanelPane(g)) })
            extra.pane = PANE
        } else if (kind === 'lamp-hanging') {
            lods = lodSet(name, seed, 2, buildPendantBody)
            parts.push({
                name: 'lens',
                mat: 'lamp-sodium',
                lods: lodSet(`${name}-lens`, seed, 2, (g, rng, detail) => buildPendantGlobe(g, detail)),
            })
        } else if (kind === 'tarp') {
            const drape = TARP_DRAPES[v]
            lods = lodSet(name, seed, 3, (g, rng, detail) => buildTarp(g, rng, drape, 1 << detail))
            extra.drape = drape
            extra.grid = { nx: TARP_GRID, nz: TARP_GRID, sizeM: TARP_M, restM: TARP_M / (TARP_GRID - 1) }
            // Which rows the cloth sim should pin: the rail row for 'hang', the stack top for 'over'.
            extra.pin = drape === 'hang' ? { row: Math.round(0.38 * (TARP_GRID - 1)) } : { box: TARP_OVER_BOX }
            extra.doubleSided = true
        }
        if (kind === 'leaf') extra.doubleSided = true

        lods[0].computeBoundingSphere()
        const sphere = lods[0].boundingSphere
        const result = {
            kind,
            variant: v,
            variants: info.variants,
            lods,
            // From the local origin, so a sphere at the instance position with this radius holds the prop.
            radius: sphere.center.length() + sphere.radius,
            mat: info.mat,
            parts,
            tris: lods.map(triCount),
            ...extra,
        }
        cache.set(key, result)
        return result
    }

    function lamp(kind) {
        const info = LAMPS[kind] ?? LAMPS.sodium
        const id = LAMPS[kind] ? kind : 'sodium'
        const key = `lamp:${id}`
        const hit = cache.get(key)
        if (hit) return hit
        const bodyLods = []
        for (let detail = 0; detail < info.bodyLods; detail++) {
            const g = new Builder()
            info.body(g, detail)
            bodyLods.push(g.build(`lamp-${id}-body-lod${detail}`))
        }
        const lensLods = []
        for (let detail = 0; detail < 2; detail++) {
            const g = new Builder()
            info.lens(g, detail)
            lensLods.push(g.build(`lamp-${id}-lens-lod${detail}`))
        }
        const sphere = bodyLods[0].boundingSphere
        const result = {
            kind: id,
            body: { lods: bodyLods, mat: info.mat, tris: bodyLods.map(triCount) },
            lens: { lods: lensLods, mat: info.lensMat, tris: lensLods.map(triCount) },
            radius: sphere.center.length() + sphere.radius,
            mount: info.mount,
        }
        cache.set(key, result)
        return result
    }

    /**
     * A pipe swept along a polyline in world space: rounded elbows, bolted flange pairs at every elbow and along
     * the straights, and supports chosen from what is nearby (a cantilever to a hall wall, hangers to the ceiling,
     * or a plain clamp band). opts: { flanges, brackets, seed, bracketEveryM } all optional.
     */
    function pipeRun(points, radius, opts = {}) {
        const g = new Builder()
        const seed = opts.seed ?? `pipe:${points[0]?.join?.(',') ?? 0}:${radius}`
        const rng = rngFor(seed)
        const small = radius < 0.08
        const fine = small ? 6 : radius < 0.3 ? 10 : radius < 0.8 ? 16 : 22
        const radial = tierLevel === 0 ? Math.max(5, Math.round(fine * 0.6)) : fine
        const path = filletPath(points, radius * 2.2, small ? 3 : 7)
        g.tint = rng()
        tube(g, path.pts, radius, radial, { capA: true, capB: true })

        const dir = new THREE.Vector3()
        const pos = new THREE.Vector3()
        const flange = (at, along) => {
            // Two flange discs face to face with a gasket gap and a ring of bolts through both.
            const fr = radius * 1.42
            const ft = Math.max(radius * 0.11, 0.012)
            g.pushAlong(at, along)
            g.tint = rng()
            for (const s of [-1, 1]) {
                const y0 = s > 0 ? 0.004 : -0.004 - ft
                lathe(
                    g,
                    [
                        [radius, y0, 0.5],
                        [fr, y0, 0.55, 1],
                        [fr, y0 + ft, 0.9, 1],
                        [radius, y0 + ft, 0.55],
                    ],
                    radial,
                )
                // Hub taper from the flange to the pipe wall.
                if (s > 0) {
                    lathe(
                        g,
                        [
                            [radius * 1.16, y0 + ft, 0.5],
                            [radius * 1.02, y0 + ft + radius * 0.22, 0.9],
                        ],
                        radial,
                    )
                } else {
                    lathe(
                        g,
                        [
                            [radius * 1.02, y0 - radius * 0.22, 0.9],
                            [radius * 1.16, y0, 0.5],
                        ],
                        radial,
                    )
                }
            }
            if (radius >= 0.2 && tierLevel > 0) {
                const bolts = radius < 0.5 ? 8 : 12
                const br = Math.max(radius * 0.075, 0.016)
                for (let i = 0; i < bolts; i++) {
                    const a = (i / bolts) * TAU
                    const x = Math.cos(a) * radius * 1.24
                    const z = Math.sin(a) * radius * 1.24
                    g.push(x, 0.004 + ft, z)
                    bolt(g, br, br * 0.9)
                    g.pop()
                    g.push(x, -0.004 - ft, z, Math.PI, 0, 0)
                    bolt(g, br, br * 0.9)
                    g.pop()
                }
            }
            g.pop()
        }

        const band = (at, along) => {
            // Clamp band: a strap a little proud of the pipe.
            g.pushAlong(at, along)
            const bw = Math.max(radius * 0.22, 0.02)
            const r1 = radius + Math.max(radius * 0.05, 0.006)
            lathe(
                g,
                [
                    [radius, -bw, 0.5],
                    [r1, -bw * 0.85, 0.9, 1],
                    [r1, bw * 0.85, 0.9, 1],
                    [radius, bw, 0.5],
                ],
                radial,
            )
            g.pop()
        }

        const support = (at, along) => {
            band(at, along)
            if (small) return
            const bar = Math.max(radius * 0.14, 0.03)
            const horizontal = Math.abs(along.y) < 0.5
            // Distance to the nearest hall wall, measured square to the pipe.
            const walls = [
                [hall.min[0] - at.x, 1, 0],
                [hall.max[0] - at.x, 1, 0],
                [hall.min[2] - at.z, 0, 1],
                [hall.max[2] - at.z, 0, 1],
            ]
            let best = null
            for (const [dist, wx, wz] of walls) {
                if (Math.abs(wx * along.x + wz * along.z) > 0.5) continue
                if (!best || Math.abs(dist) < Math.abs(best[0])) best = [dist, wx, wz]
            }
            const reach = radius + 1.6
            if (best && Math.abs(best[0]) < reach && Math.abs(best[0]) > radius * 0.5) {
                // Cantilever: a bar from the wall under (or beside) the pipe, a wall plate and a knee brace.
                const sgn = Math.sign(best[0])
                const wx = best[1] * sgn
                const wz = best[2] * sgn
                const len = Math.abs(best[0])
                const drop = horizontal ? -(radius + bar / 2) : 0
                const yaw = Math.atan2(wx, wz)
                g.push(at.x, at.y + drop, at.z, 0, yaw, 0)
                g.push(0, 0, len / 2 - (horizontal ? radius * 0.6 : -radius * 0.2))
                box(g, bar, bar, len + (horizontal ? radius * 1.2 : -radius * 0.4), bar * 0.12, 0.6, 0.9)
                g.pop()
                g.push(0, horizontal ? -bar * 1.5 : 0, len - bar * 0.2)
                box(g, bar * 3.2, bar * (horizontal ? 5.5 : 3.2), bar * 0.4, 0, 0.6, 0.9)
                g.pop()
                if (horizontal && len > radius * 1.2) {
                    const kz = len * 0.35
                    tube(
                        g,
                        [new THREE.Vector3(0, -bar * 0.4, kz), new THREE.Vector3(0, -bar * 3.6, len - bar * 0.4)],
                        bar * 0.32,
                        5,
                    )
                }
                g.pop()
                return
            }
            const ceiling = hall.max[1]
            if (horizontal && ceiling - at.y < radius + 4.5 && ceiling - at.y > radius) {
                // Trapeze hanger: a channel under the pipe on two threaded rods to the ceiling.
                const yaw = Math.atan2(along.x, along.z)
                const half = radius + bar * 1.2
                g.push(at.x, at.y, at.z, 0, yaw, 0)
                g.push(0, -radius - bar * 0.5, 0)
                box(g, half * 2 + bar * 1.5, bar, bar * 1.4, bar * 0.1, 0.6, 0.9)
                g.pop()
                for (const sx of [-1, 1]) {
                    tube(
                        g,
                        [
                            new THREE.Vector3(sx * half, -radius - bar, 0),
                            new THREE.Vector3(sx * half, ceiling - at.y, 0),
                        ],
                        Math.max(bar * 0.2, 0.008),
                        5,
                    )
                    g.push(sx * half, -radius - bar - bar * 0.2, 0)
                    bolt(g, bar * 0.4, bar * 0.35)
                    g.pop()
                }
                g.pop()
            }
        }

        if (opts.flanges !== false && !small) {
            for (const elbow of path.elbows) {
                flange(elbow.a, elbow.dirA)
                flange(elbow.b, elbow.dirB)
            }
        }
        const every = opts.bracketEveryM ?? (small ? 1.6 : Math.max(3, radius * 6 + 2))
        for (const { a, b } of path.straights) {
            dir.subVectors(b, a)
            const len = dir.length()
            if (len < 1e-3) continue
            dir.divideScalar(len)
            const count = Math.floor(len / every)
            for (let i = 0; i < count; i++) {
                const d = ((i + 0.5) / count) * len
                if (opts.brackets !== false) support(pos.copy(a).addScaledVector(dir, d), dir)
                // A flanged joint between every other pair of supports: pipe comes in lengths.
                if (opts.flanges !== false && !small && i % 2 === 1) {
                    flange(pos.copy(a).addScaledVector(dir, d - (len / count) * 0.5), dir)
                }
            }
        }
        return g.build(opts.name ?? 'pipe-run')
    }

    /**
     * A handrail along a polyline of deck-level points, in world space: square posts on bolted base plates at
     * every corner and at most every 1.5 m, a round top rail and mid rail that follow the slope, and a kick plate
     * on the level runs.
     */
    function railing(points, height = 1.1, opts = {}) {
        const g = new Builder()
        const P = points.map((q) => new THREE.Vector3(q[0], q[1], q[2]))
        const postW = 0.045
        const spacing = opts.postEveryM ?? 1.5
        const lift = (pts, h) => pts.map((q) => new THREE.Vector3(q.x, q.y + h, q.z))
        g.tint = 0.5
        // Rails: swept through lifted copies of the path, corners rounded.
        tube(g, filletPath(lift(P, height), 0.09, 4).pts, 0.024, 8, { capA: true, capB: true })
        tube(g, filletPath(lift(P, height * 0.52), 0.06, 3).pts, 0.017, 6, { capA: true, capB: true })
        const dir = new THREE.Vector3()
        const post = (at) => {
            g.push(at.x, at.y, at.z)
            g.push(0, (height - 0.02) / 2, 0)
            box(g, postW, height - 0.02, postW, tierLevel > 0 ? 0.006 : 0, 0.55, 1)
            g.pop()
            g.push(0, 0.005, 0)
            box(g, 0.13, 0.01, 0.13, 0, 0.5, 0.7)
            g.pop()
            if (opts.bolts !== false && tierLevel > 0) {
                for (const [bx, bz] of [
                    [-1, -1],
                    [1, 1],
                ]) {
                    g.push(bx * 0.045, 0.01, bz * 0.045)
                    bolt(g, 0.011, 0.008)
                    g.pop()
                }
            }
            g.pop()
        }
        for (let i = 0; i < P.length - 1; i++) {
            dir.subVectors(P[i + 1], P[i])
            const len = dir.length()
            if (len < 1e-4) continue
            const flat = Math.hypot(dir.x, dir.z)
            const count = Math.max(1, Math.ceil(len / spacing))
            for (let k = i === 0 ? 0 : 1; k <= count; k++) {
                post(
                    _v
                        .copy(P[i])
                        .addScaledVector(dir, k / count)
                        .clone(),
                )
            }
            // Kick plate on level runs only (a stair has its stringer).
            if (Math.abs(dir.y) < 0.05 * flat && flat > 0.2) {
                const yaw = Math.atan2(dir.x, dir.z)
                g.push((P[i].x + P[i + 1].x) / 2, P[i].y + 0.065, (P[i].z + P[i + 1].z) / 2, 0, yaw, 0)
                g.tint = 0.4
                box(g, 0.006, 0.11, flat - postW, 0, 0.5, 0.9)
                g.tint = 0.5
                g.pop()
            }
        }
        return g.build(opts.name ?? 'railing')
    }

    /** A hanging cable from a to b in world space; `sag` is the drop at mid span in meters. */
    function cable(a, b, sag = 0.5, opts = {}) {
        const g = new Builder()
        const A = new THREE.Vector3(a[0], a[1], a[2])
        const B = new THREE.Vector3(b[0], b[1], b[2])
        const radius = opts.radius ?? 0.028
        const segs = opts.segments ?? Math.max(12, Math.min(40, Math.ceil(A.distanceTo(B) * 1.2)))
        const k = 1.35
        const norm = 1 - Math.cosh(k)
        const pts = []
        for (let i = 0; i <= segs; i++) {
            const t = i / segs
            // A catenary's shape: flatter in the middle and steeper at the ends than a parabola.
            const droop = (Math.cosh(k * (2 * t - 1)) - Math.cosh(k)) / norm
            const q = new THREE.Vector3().lerpVectors(A, B, t)
            q.y -= droop * sag
            pts.push(q)
        }
        g.tint = 0.2
        tube(g, pts, radius, opts.radial ?? 6, { capA: true, capB: true })
        // Strain-relief boots at both ends.
        for (const [p0, p1] of [
            [pts[0], pts[1]],
            [pts[segs], pts[segs - 1]],
        ]) {
            const d = new THREE.Vector3().subVectors(p1, p0).normalize()
            g.pushAlong(p0, d)
            lathe(
                g,
                [
                    [radius * 2.1, 0, 0.5],
                    [radius * 2.1, radius * 2.5, 0.9, 1],
                    [radius * 1.5, radius * 3.2, 0.9],
                    [radius * 1.15, radius * 7, 0.8],
                    [radius, radius * 7.4, 0.7],
                ],
                8,
            )
            g.pop()
        }
        return g.build(opts.name ?? 'cable')
    }

    return {
        lamp,
        pipeRun,
        railing,
        cable,
        prop,
        // Beyond the contract, for the world builder and the cloth sim:
        lampYaw,
        propKinds: Object.keys(PROP_KINDS),
        lampKinds: Object.keys(LAMPS),
        tarp: { grid: TARP_GRID, sizeM: TARP_M, drapes: TARP_DRAPES },
    }
}
