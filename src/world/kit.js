// The architectural kit: procedural geometry for the Pillar Hall (NOTES.md "Kit").
//
//   makeKit(ctx) -> { pillar, solid, gratePanel, heart, lift, stats, lodDistancesM }
//
// Everything here is built once at load from numbers; nothing runs per frame. The detail is REAL geometry on
// purpose: the LOD0 pillar carries board bands, pour joints, tie-hole dimples, wave erosion and spalls as
// triangles, so the silhouette and the raking light are right without any parallax trick. Lower LODs sample the
// same relief function on coarser grids, which keeps the silhouette identical within the relief depth.
//
// Conventions: meters, Y up. Geometries are indexed and carry `position`, `normal`, `uv` (meters on the surface)
// and `color` (baked cavity/AO as gray, so it works both as a red-channel mask and as a vertex color multiply).
// Pillars also carry `mask` (x: damage / exposed aggregate 0..1, y: tide-stain band 0..1).

import * as THREE from 'three/webgpu'

import { fbm2, hash3, valueNoise2 } from '../core/rng.js'

const TAU = Math.PI * 2

/** Triangle counts of what the kit has built so far, for the profiler. Pillar counts are per LOD. */
export const kitStats = {
    pillar: [0, 0, 0, 0],
    heart: { ring: 0, vanes: 0, hub: 0, core: 0 },
    gratePanel: 0,
    lift: { platform: 0, frame: 0 },
    solids: 0,
    solidCount: 0,
}

/**
 * Recommended pillar LOD switch distances in meters at lodBias 1 (multiply by ctx.tier.lodBias): LOD0 inside the
 * first, LOD3 beyond the last. Chosen so the geometric error of the coarser LOD is about 2 pixels at native 4K.
 */
export const PILLAR_LOD_DISTANCES_M = [14, 40, 90]

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x)
const lerp = (a, b, t) => a + (b - a) * t
/** 0 at `a`, 1 at `b`, smooth between; works with a > b. */
const smooth = (a, b, x) => {
    const t = clamp01((x - a) / (b - a))
    return t * t * (3 - 2 * t)
}

// ---------------------------------------------------------------------------------------------------------------
// Mesh builder

class Builder {
    constructor() {
        this.pos = []
        this.uvs = []
        this.col = []
        this.idx = []
    }

    v(x, y, z, u = 0, w = 0, ao = 1) {
        const n = this.pos.length / 3
        this.pos.push(x, y, z)
        this.uvs.push(u, w)
        this.col.push(ao, ao, ao)
        return n
    }

    /** Is the triangle abc wound to face the hint direction? */
    faces(a, b, c, hx, hy, hz) {
        const p = this.pos
        const ax = p[a * 3]
        const ay = p[a * 3 + 1]
        const az = p[a * 3 + 2]
        const ux = p[b * 3] - ax
        const uy = p[b * 3 + 1] - ay
        const uz = p[b * 3 + 2] - az
        const vx = p[c * 3] - ax
        const vy = p[c * 3 + 1] - ay
        const vz = p[c * 3 + 2] - az
        return (uy * vz - uz * vy) * hx + (uz * vx - ux * vz) * hy + (ux * vy - uy * vx) * hz >= 0
    }

    /** Triangle over existing vertices, wound to face the hint. */
    tri(a, b, c, hx, hy, hz) {
        if (this.faces(a, b, c, hx, hy, hz)) this.idx.push(a, b, c)
        else this.idx.push(a, c, b)
    }

    /** Quad over existing vertices (in ring order), wound to face the hint. */
    quadIdx(a, b, c, d, hx, hy, hz) {
        // The longer of the two candidate triangles decides, so a degenerate corner cannot flip the quad.
        if (this.faces(a, b, c, hx, hy, hz) || this.faces(a, c, d, hx, hy, hz)) this.idx.push(a, b, c, a, c, d)
        else this.idx.push(a, c, b, a, d, c)
    }

    /** Flat quad with its own four vertices (a hard edge all round). `ao` is a number or four numbers. */
    quad(p0, p1, p2, p3, hx, hy, hz, ao = 1) {
        const ax = Math.abs(hx)
        const ay = Math.abs(hy)
        const az = Math.abs(hz)
        const ua = ay >= ax && ay >= az ? 0 : ax >= az ? 2 : 0
        const va = ay >= ax && ay >= az ? 2 : 1
        const many = typeof ao !== 'number'
        const a = this.v(p0[0], p0[1], p0[2], p0[ua], p0[va], many ? ao[0] : ao)
        const b = this.v(p1[0], p1[1], p1[2], p1[ua], p1[va], many ? ao[1] : ao)
        const c = this.v(p2[0], p2[1], p2[2], p2[ua], p2[va], many ? ao[2] : ao)
        const d = this.v(p3[0], p3[1], p3[2], p3[ua], p3[va], many ? ao[3] : ao)
        this.quadIdx(a, b, c, d, hx, hy, hz)
    }

    /** Axis-aligned box with flat faces. `skip` is a bit mask of faces to leave out: 1 -x, 2 +x, 4 -y, 8 +y... */
    box(x0, y0, z0, x1, y1, z1, ao = 1, skip = 0) {
        const c = [
            [x0, y0, z0],
            [x1, y0, z0],
            [x1, y1, z0],
            [x0, y1, z0],
            [x0, y0, z1],
            [x1, y0, z1],
            [x1, y1, z1],
            [x0, y1, z1],
        ]
        if (!(skip & 1)) this.quad(c[0], c[4], c[7], c[3], -1, 0, 0, ao)
        if (!(skip & 2)) this.quad(c[1], c[2], c[6], c[5], 1, 0, 0, ao)
        if (!(skip & 4)) this.quad(c[0], c[1], c[5], c[4], 0, -1, 0, ao)
        if (!(skip & 8)) this.quad(c[3], c[7], c[6], c[2], 0, 1, 0, ao)
        if (!(skip & 16)) this.quad(c[0], c[3], c[2], c[1], 0, 0, -1, ao)
        if (!(skip & 32)) this.quad(c[4], c[5], c[6], c[7], 0, 0, 1, ao)
    }

    /** A rectangular bar (w wide, h tall in its own frame) between two points; ends capped. */
    beam(p0, p1, w, h, ao = 1) {
        let dx = p1[0] - p0[0]
        let dy = p1[1] - p0[1]
        let dz = p1[2] - p0[2]
        const len = Math.hypot(dx, dy, dz) || 1
        dx /= len
        dy /= len
        dz /= len
        // side = d x up (up is Y unless the bar is vertical), top = side x d
        const vertical = Math.abs(dy) > 0.999
        let sx = vertical ? 1 : -dz
        let sy = 0
        let sz = vertical ? 0 : dx
        const sl = Math.hypot(sx, sy, sz)
        sx /= sl
        sz /= sl
        const tx = sy * dz - sz * dy
        const ty = sz * dx - sx * dz
        const tz = sx * dy - sy * dx
        const hw = w / 2
        const hh = h / 2
        const corner = (p, a, b) => [
            p[0] + sx * hw * a + tx * hh * b,
            p[1] + sy * hw * a + ty * hh * b,
            p[2] + sz * hw * a + tz * hh * b,
        ]
        const a = [corner(p0, -1, -1), corner(p0, 1, -1), corner(p0, 1, 1), corner(p0, -1, 1)]
        const b = [corner(p1, -1, -1), corner(p1, 1, -1), corner(p1, 1, 1), corner(p1, -1, 1)]
        this.quad(a[0], a[1], b[1], b[0], -tx, -ty, -tz, ao)
        this.quad(a[2], a[3], b[3], b[2], tx, ty, tz, ao)
        this.quad(a[1], a[2], b[2], b[1], sx, sy, sz, ao)
        this.quad(a[3], a[0], b[0], b[3], -sx, -sy, -sz, ao)
        this.quad(a[0], a[1], a[2], a[3], -dx, -dy, -dz, ao)
        this.quad(b[0], b[1], b[2], b[3], dx, dy, dz, ao)
    }

    /**
     * A ribbon between two rails of points, sharing vertices along its length (smooth along, hard at its edges).
     * `hints[j]` is the direction the ribbon faces at station j.
     */
    ribbon(railA, railB, hints, ao = 1) {
        let pa = -1
        let pb = -1
        for (let j = 0; j < railA.length; j++) {
            const A = railA[j]
            const B = railB[j]
            const a = this.v(A[0], A[1], A[2], j, 0, ao)
            const b = this.v(B[0], B[1], B[2], j, 1, ao)
            if (j > 0) {
                const h = hints[j]
                this.quadIdx(pa, a, b, pb, h[0], h[1], h[2])
            }
            pa = a
            pb = b
        }
    }

    /**
     * Revolve a profile of [r, z, ao?, hard?] points around the Z axis. Vertices are shared around the arc and
     * along the profile, except at `hard` points, which get a crease. `side` picks which hand of the profile's
     * direction of travel is outside (normal = side * (-dz, dr) in the r,z plane); a `closed` profile works it
     * out from its own winding and can cap the two ends of a partial arc.
     */
    lathe(profile, { segments, a0 = 0, a1 = TAU, side = 1, closed = false, caps = false, cx = 0, cy = 0 }) {
        const full = Math.abs(a1 - a0 - TAU) < 1e-6
        const columns = full ? segments : segments + 1
        const pts = closed ? [...profile, profile[0]] : profile
        if (closed) {
            let area = 0
            for (let i = 0; i < profile.length; i++) {
                const p = profile[i]
                const q = profile[(i + 1) % profile.length]
                area += p[0] * q[1] - q[0] * p[1]
            }
            side = area > 0 ? -1 : 1
        }
        const ring = (p, k) => {
            const first = this.pos.length / 3
            for (let s = 0; s < columns; s++) {
                const a = a0 + ((a1 - a0) * s) / segments
                this.v(cx + p[0] * Math.cos(a), cy + p[0] * Math.sin(a), p[1], s / segments, k, p[2] ?? 1)
            }
            return first
        }
        let prev = ring(pts[0], 0)
        for (let i = 1; i < pts.length; i++) {
            const p = pts[i - 1]
            const q = pts[i]
            const next = ring(q, i)
            const nr = side * -(q[1] - p[1])
            const nz = side * (q[0] - p[0])
            for (let s = 0; s < segments; s++) {
                const s1 = (s + 1) % columns
                const a = a0 + ((a1 - a0) * (s + 0.5)) / segments
                this.quadIdx(prev + s, next + s, next + s1, prev + s1, nr * Math.cos(a), nr * Math.sin(a), nz)
            }
            // A crease: the next strip starts from its own copy of this ring. Closed profiles crease everywhere.
            prev = (q[3] || closed) && i < pts.length - 1 ? ring(q, i) : next
        }
        if (closed && caps && !full) {
            for (const [a, sign] of [
                [a0, -1],
                [a1, 1],
            ]) {
                const first = this.pos.length / 3
                for (const p of profile) {
                    this.v(cx + p[0] * Math.cos(a), cy + p[0] * Math.sin(a), p[1], p[0], p[1], p[2] ?? 1)
                }
                for (let i = 1; i < profile.length - 1; i++) {
                    this.tri(first, first + i, first + i + 1, -Math.sin(a) * sign, Math.cos(a) * sign, 0)
                }
            }
        }
    }

    get triangles() {
        return this.idx.length / 3
    }

    build(name) {
        return finishGeometry(name, this.pos, this.uvs, this.col, this.idx)
    }
}

function finishGeometry(name, pos, uvs, col, idx) {
    const geometry = new THREE.BufferGeometry()
    geometry.name = name
    geometry.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(pos), 3))
    geometry.setAttribute('uv', new THREE.BufferAttribute(Float32Array.from(uvs), 2))
    geometry.setAttribute('color', new THREE.BufferAttribute(Float32Array.from(col), 3))
    const count = pos.length / 3
    geometry.setIndex(new THREE.BufferAttribute(count > 65535 ? Uint32Array.from(idx) : Uint16Array.from(idx), 1))
    geometry.computeVertexNormals()
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()
    geometry.userData.triangles = idx.length / 3
    return geometry
}

// ---------------------------------------------------------------------------------------------------------------
// Pillar

const PLINTH_H = 0.9 // the water (0.55 at rest) laps the plinth
const PLINTH_CHAMFER = 0.15
const PLINTH_OUT = 0.16
const CAP_BAND = 0.3 // the vertical slab edge at the top of the capital
const PLANK_H = 0.317 // target board height; the real one divides the shaft evenly
const PLANKS_PER_LIFT = 8 // a pour joint every eighth board (about 2.5 m)
const JOINT_HALF = 0.035
const JOINT_DEPTH = 0.03
const TIE_R = 0.045
const TIE_DEPTH = 0.032
const TIE_MAX_Y = 9.6 // tie dimples are geometry only where the player can get near them
const ERODE_TOP = 2.7

// What each LOD resolves. colM: regular column spacing; cornerM: half width of the crease at a profile corner;
// gaps: [below this height, the largest row spacing] pairs; capRows: rows around the capital fillet.
const PILLAR_LODS = [
    {
        lod: 0,
        colM: 0.135,
        cornerM: 0.012,
        planks: true,
        joints: true,
        ties: true,
        gaps: [
            [3.2, 0.075],
            [9.6, 0.17],
            [1e9, 0.4],
        ],
        capRows: 14,
    },
    // LOD1 spends its triangles on rows: boards, joints and ties are horizontal features that still read as
    // lines at 14 m, so they stay; what goes is the column density that carried erosion and spalls.
    {
        lod: 1,
        colM: 1.2,
        cornerM: 0.016,
        planks: true,
        joints: true,
        ties: true,
        gaps: [
            [3.2, 0.2],
            [1e9, 0.5],
        ],
        capRows: 9,
    },
    {
        lod: 2,
        colM: 0.9,
        cornerM: 0.03,
        planks: false,
        joints: true,
        ties: false,
        gaps: [
            [3.2, 0.45],
            [1e9, 1.3],
        ],
        capRows: 7,
    },
    { lod: 3, colM: 99, cornerM: 0.04, planks: false, joints: false, ties: false, gaps: [[1e9, 99]], capRows: 4 },
]

/** The plan of the pillar: a slab with cutwater noses (an elongated octagon), and its per-variant damage. */
function pillarPlan(ctx, size, capital, capitalH, variant) {
    const hx = size[0] / 2
    const hz = size[2] / 2
    const H = size[1]
    const cx = Math.min(0.7, hx * 0.64)
    const cz = Math.min(1.25, hz * 0.36)
    const pts = [
        [hx, -hz + cz],
        [hx, hz - cz],
        [hx - cx, hz],
        [-hx + cx, hz],
        [-hx, hz - cz],
        [-hx, -hz + cz],
        [-hx + cx, -hz],
        [hx - cx, -hz],
    ]
    const n = pts.length
    const len = []
    const nrm = []
    const start = []
    let perimeter = 0
    for (let e = 0; e < n; e++) {
        const a = pts[e]
        const b = pts[(e + 1) % n]
        const dx = b[0] - a[0]
        const dz = b[1] - a[1]
        const l = Math.hypot(dx, dz)
        len.push(l)
        nrm.push([dz / l, -dx / l])
        start.push(perimeter)
        perimeter += l
    }
    // Offsetting the plan by o moves each corner along its miter.
    const miter = []
    for (let k = 0; k < n; k++) {
        const a = nrm[(k + n - 1) % n]
        const b = nrm[k]
        const d = 1 + a[0] * b[0] + a[1] * b[1]
        miter.push([(a[0] + b[0]) / d, (a[1] + b[1]) / d])
    }

    const yp0 = PLINTH_H + PLINTH_CHAMFER
    const yc = H - capitalH
    const lifts = Math.max(1, Math.round((yc - yp0) / (PLANK_H * PLANKS_PER_LIFT)))
    const planks = lifts * PLANKS_PER_LIFT
    const ph = (yc - yp0) / planks

    // Tie holes: four to a long face, one on each nose.
    const ties = []
    for (const e of [0, 4]) for (let k = 0; k < 4; k++) ties.push({ e, at: (len[e] * (k + 0.5)) / 4 })
    for (const e of [2, 6]) ties.push({ e, at: len[e] / 2 })

    const rng = ctx.rng(0x9100 + variant * 977)
    const seed = 101 + variant * 31
    // Spalls: most sit in the splash zone, two higher up and larger so coarser rows still catch them.
    const chips = []
    for (let i = 0; i < 7; i++) {
        const high = i >= 5
        chips.push({
            s: rng() * perimeter,
            y: high ? 3.0 + rng() * 3.6 : 0.65 + rng() * 2.1,
            R: high ? 0.3 + rng() * 0.16 : 0.13 + rng() * 0.2,
            depth: 0.03 + rng() * 0.04,
            seed: rng() * 40,
        })
    }
    // Broken corners: knocked off by debris in past floods, low enough to meet at eye level.
    const breaks = []
    const count = 2 + (variant % 2)
    for (let i = 0; i < count; i++) {
        const k = Math.floor(rng() * n)
        breaks.push({
            s: start[k],
            y: 1.25 + rng() * 1.7,
            h: 0.32 + rng() * 0.4,
            w: 0.26 + rng() * 0.14,
            depth: 0.1 + rng() * 0.1,
            seed: rng() * 40,
        })
    }
    return {
        pts,
        len,
        nrm,
        start,
        miter,
        perimeter,
        H,
        yp0,
        yc,
        ph,
        planks,
        lifts,
        capital,
        capitalH,
        ties,
        chips,
        breaks,
        seed,
    }
}

/** How far the plan is pushed out at height y: the plinth, then nothing, then the capital's fillet and slab. */
function pillarOffset(P, y) {
    if (y <= PLINTH_H) return PLINTH_OUT
    if (y < P.yp0) return PLINTH_OUT * (1 - (y - PLINTH_H) / PLINTH_CHAMFER)
    if (y <= P.yc) return 0
    const t = clamp01((y - P.yc) / (P.capitalH - CAP_BAND))
    return P.capital * (1 - Math.sqrt(1 - t * t))
}

const reliefOut = { d: 0, ao: 1, damage: 0 }
const NO_CHIPS = []

/**
 * The relief at arc length s on edge e at height y: displacement along the face normal in meters (negative is
 * into the concrete), cavity AO and a damage mask. One function for every LOD; `spec` only removes what a
 * coarse grid cannot resolve.
 */
function pillarRelief(P, spec, s, e, y) {
    let d = 0
    let cavity = 0
    let damage = 0
    const seed = P.seed

    if (y > P.yp0 && y < P.yc + 1e-3) {
        const fp = (y - P.yp0) / P.ph
        const p = Math.min(P.planks - 1, Math.floor(fp))
        if (spec.planks) {
            // Each board sits a little proud or shy of its neighbors, and boards butt at staggered joints.
            d += (hash3(p, 7, 0, seed) - 0.5) * 0.026
            const segment = Math.floor((s + hash3(p, 3, 0, seed) * 3.6) / 3.6)
            d += (hash3(p, segment, 1, seed) - 0.5) * 0.008
        }
        if (spec.joints) {
            const k = Math.round(fp / PLANKS_PER_LIFT)
            if (k >= 1) {
                const g = 1 - Math.abs(y - (P.yp0 + k * PLANKS_PER_LIFT * P.ph)) / JOINT_HALF
                if (g > 0) {
                    d -= JOINT_DEPTH * g
                    cavity += g
                }
            }
        }
        if (spec.ties && y < TIE_MAX_Y && (p % PLANKS_PER_LIFT === 1 || p % PLANKS_PER_LIFT === 5)) {
            const dy = y - (P.yp0 + (p + 0.5) * P.ph)
            if (Math.abs(dy) < TIE_R) {
                for (const tie of P.ties) {
                    if (tie.e !== e) continue
                    const g = 1 - Math.hypot(s - P.start[e] - tie.at, dy) / TIE_R
                    if (g > 0) {
                        d -= TIE_DEPTH * g
                        cavity += g * 1.3
                    }
                }
            }
        }
    }

    if (spec.lod < 3) {
        if (y < ERODE_TOP) {
            // Wave-worn: patchy loss of the cement skin below the flood line, and a notch cut at the waterline.
            const band = smooth(ERODE_TOP, 0.95, y)
            const n = fbm2(s * 1.15 + seed * 0.37, y * 2.6, 3, seed)
            const patch = Math.max(0, n - 0.38) * 1.7
            const notch = Math.exp(-(((y - 0.7) / 0.11) ** 2))
            d -= band * (0.006 + 0.05 * patch) + 0.028 * notch * (0.4 + 0.9 * n)
            if (spec.lod === 0) d -= band * 0.008 * valueNoise2(s * 11, y * 11, seed + 5)
            damage = Math.max(damage, band * smooth(0.02, 0.3, patch))
            cavity += band * patch * 0.8 + notch * 0.45
        }
        for (const chip of spec.lod === 0 ? P.chips : NO_CHIPS) {
            let ds = s - chip.s
            if (ds > P.perimeter / 2) ds -= P.perimeter
            else if (ds < -P.perimeter / 2) ds += P.perimeter
            const dy = y - chip.y
            const reach = chip.R * 1.3
            if (Math.abs(ds) > reach || Math.abs(dy) > reach) continue
            const r = Math.hypot(ds, dy)
            const inv = r > 1e-6 ? 1 / r : 0
            const edge = chip.R * (0.72 + 0.56 * valueNoise2(ds * inv * 1.6 + chip.seed, dy * inv * 1.6, seed))
            if (r >= edge) continue
            const f = smooth(0, 0.4, 1 - r / edge)
            d -= chip.depth * f * (0.75 + 0.5 * valueNoise2(s * 13, y * 13, seed + 9))
            cavity += f * 0.9
            damage = Math.max(damage, f)
        }
        for (const br of P.breaks) {
            let ds = s - br.s
            if (ds > P.perimeter / 2) ds -= P.perimeter
            else if (ds < -P.perimeter / 2) ds += P.perimeter
            const dy = y - br.y
            if (Math.abs(ds) >= br.w || Math.abs(dy) >= br.h) continue
            const f =
                (1 - (ds / br.w) ** 2) *
                (1 - (dy / br.h) ** 2) *
                (0.65 + 0.7 * valueNoise2(y * 6 + br.seed, s * 6, seed + 3))
            d -= br.depth * f
            cavity += f * 0.45
            damage = Math.max(damage, clamp01(f * 2.2))
        }
    }

    reliefOut.d = d
    reliefOut.ao = 1 - 0.55 * clamp01(cavity)
    reliefOut.damage = damage
    return reliefOut
}

function pillarColumns(P, spec) {
    const columns = []
    for (let e = 0; e < P.len.length; e++) {
        const L = P.len[e]
        const eps = spec.cornerM / L
        const ts = [eps, 1 - eps]
        const marks = []
        if (spec.ties) {
            for (const tie of P.ties) {
                if (tie.e === e) marks.push((tie.at - TIE_R) / L, tie.at / L, (tie.at + TIE_R) / L)
            }
        }
        const n = Math.max(1, Math.round(L / spec.colM))
        for (let k = 1; k < n; k++) {
            const t = k / n
            if (marks.every((m) => Math.abs(m - t) * L > 0.07)) ts.push(t)
        }
        ts.push(...marks)
        ts.sort((a, b) => a - b)
        for (const t of ts) columns.push({ e, t, s: P.start[e] + t * L })
    }
    return columns
}

function pillarRows(P, spec) {
    // { y, hard }: a hard row is a crease (its vertices are doubled), which keeps board steps and joints crisp.
    const ys = [
        { y: 0, hard: false },
        { y: PLINTH_H, hard: spec.lod < 2 },
        { y: P.yp0, hard: spec.lod < 2 },
    ]
    for (let p = 1; p < P.planks; p++) {
        const y = P.yp0 + p * P.ph
        if (p % PLANKS_PER_LIFT === 0) {
            if (spec.joints) {
                ys.push({ y: y - JOINT_HALF, hard: true }, { y, hard: true }, { y: y + JOINT_HALF, hard: true })
            }
        } else if (spec.planks) {
            // Two rows a board-bevel apart: each samples its own board, which makes the step between them.
            ys.push({ y: y - 0.012, hard: true }, { y: y + 0.012, hard: true })
        }
        if (spec.ties && (p % PLANKS_PER_LIFT === 1 || p % PLANKS_PER_LIFT === 5)) {
            const yt = y + 0.5 * P.ph
            if (yt < TIE_MAX_Y) {
                ys.push({ y: yt - TIE_R, hard: false }, { y: yt, hard: false }, { y: yt + TIE_R, hard: false })
            }
        }
    }
    if (spec.joints) ys.push({ y: P.yc - JOINT_HALF, hard: true })
    ys.push({ y: P.yc, hard: spec.joints })
    ys.sort((a, b) => a.y - b.y)

    // Fill what is left so no row gap exceeds this LOD's spacing at that height.
    const rows = []
    for (let i = 0; i < ys.length; i++) {
        const y = ys[i].y
        if (i > 0) {
            const y0 = ys[i - 1].y
            const mid = (y0 + y) / 2
            let gap = 99
            for (const [below, g] of spec.gaps) {
                if (mid < below) {
                    gap = g
                    break
                }
            }
            const n = Math.ceil((y - y0) / gap - 1e-6)
            for (let k = 1; k < n; k++) rows.push({ y: y0 + ((y - y0) * k) / n, hard: false })
        }
        rows.push(ys[i])
    }
    // The capital: a quarter-ellipse fillet sampled by angle, then the slab edge up to the ceiling.
    for (let k = 1; k <= spec.capRows; k++) {
        const y = P.yc + (P.capitalH - CAP_BAND) * Math.sin((k / spec.capRows) * (Math.PI / 2))
        rows.push({ y, hard: k === spec.capRows && spec.lod < 3 })
    }
    rows.push({ y: P.H, hard: false })
    return rows
}

function buildPillarLod(P, spec, name) {
    const columns = pillarColumns(P, spec)
    const rows = pillarRows(P, spec)
    const nc = columns.length
    const nr = rows.length
    const stride = nc + 1 // the first column is repeated at the end so uv does not wrap inside a quad
    // A hard row is written twice: the copy below closes the strip under it, the copy above opens the next.
    const lower = []
    const upper = []
    let vertexRows = 0
    for (let j = 0; j < nr; j++) {
        lower.push(vertexRows)
        if (rows[j].hard && j > 0 && j < nr - 1) vertexRows++
        upper.push(vertexRows)
        vertexRows++
    }
    const count = stride * vertexRows
    const pos = new Float32Array(count * 3)
    const uv = new Float32Array(count * 2)
    const col = new Float32Array(count * 3)
    const mask = new Float32Array(count * 2)
    const n = P.pts.length

    for (let j = 0; j < nr; j++) {
        const y = rows[j].y
        const o = pillarOffset(P, y)
        const capT = clamp01((y - P.yc) / (P.capitalH - CAP_BAND))
        const stain = smooth(ERODE_TOP, 0.7, y)
        for (let i = 0; i <= nc; i++) {
            const c = columns[i % nc]
            const a = P.pts[c.e]
            const b = P.pts[(c.e + 1) % n]
            const ma = P.miter[c.e]
            const mb = P.miter[(c.e + 1) % n]
            const nrm = P.nrm[c.e]
            const r = pillarRelief(P, spec, c.s, c.e, y)
            const x = lerp(a[0] + ma[0] * o, b[0] + mb[0] * o, c.t) + nrm[0] * r.d
            const z = lerp(a[1] + ma[1] * o, b[1] + mb[1] * o, c.t) + nrm[1] * r.d
            // The capital darkens into its junction with the ceiling: a contact shadow the light grid is too
            // coarse to give.
            const ao = r.ao * (1 - 0.38 * capT * capT * capT)
            for (let copy = lower[j]; copy <= upper[j]; copy++) {
                const k = copy * stride + i
                pos[k * 3] = x
                pos[k * 3 + 1] = y
                pos[k * 3 + 2] = z
                uv[k * 2] = i === nc ? P.perimeter + c.s : c.s
                uv[k * 2 + 1] = y
                col[k * 3] = ao
                col[k * 3 + 1] = ao
                col[k * 3 + 2] = ao
                mask[k * 2] = r.damage
                mask[k * 2 + 1] = stain
            }
        }
    }

    const quads = nc * (nr - 1)
    const index = count > 65535 ? new Uint32Array(quads * 6) : new Uint16Array(quads * 6)
    let w = 0
    for (let j = 0; j < nr - 1; j++) {
        for (let i = 0; i < nc; i++) {
            const a = upper[j] * stride + i
            const b = lower[j + 1] * stride + i
            index[w++] = a
            index[w++] = b
            index[w++] = b + 1
            index[w++] = a
            index[w++] = b + 1
            index[w++] = a + 1
        }
    }

    const geometry = new THREE.BufferGeometry()
    geometry.name = name
    geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2))
    geometry.setAttribute('color', new THREE.BufferAttribute(col, 3))
    geometry.setAttribute('mask', new THREE.BufferAttribute(mask, 2))
    geometry.setIndex(new THREE.BufferAttribute(index, 1))
    geometry.computeVertexNormals()
    // The seam column is two vertices at one place: give both the average so the shading does not crease.
    const normal = geometry.getAttribute('normal').array
    for (let j = 0; j < vertexRows; j++) {
        const a = j * stride * 3
        const b = (j * stride + nc) * 3
        const x = normal[a] + normal[b]
        const y = normal[a + 1] + normal[b + 1]
        const z = normal[a + 2] + normal[b + 2]
        const l = Math.hypot(x, y, z) || 1
        normal[a] = normal[b] = x / l
        normal[a + 1] = normal[b + 1] = y / l
        normal[a + 2] = normal[b + 2] = z / l
    }
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()
    geometry.userData.triangles = quads * 2
    return geometry
}

// ---------------------------------------------------------------------------------------------------------------
// Solids

// Chamfer sizes in meters by kind: top edges, vertical edges, bottom edges.
const SOLID_BEVEL = {
    floor: [0, 0, 0],
    ceiling: [0.04, 0.04, 0.05],
    wall: [0.04, 0.04, 0.04],
    frame: [0.03, 0.03, 0.03],
    deck: [0.02, 0.02, 0.02],
    baffle: [0.06, 0.03, 0.03],
    step: [0.025, 0.012, 0.012], // the top chamfer is the nosing
    plinth: [0.12, 0.05, 0.03],
}

const RELIEF_PANELS_WALL = { mode: 'panels', cellH: 3.5, cellV: 2.4, inset: 0.035, depth: 0.03, jitter: 0.012 }
const RELIEF_PANELS_FLOOR = { mode: 'panels', cellH: 7, cellV: 7, inset: 0.03, depth: 0.02, jitter: 0 }
const RELIEF_COFFERS = { mode: 'coffers', cellH: 3.5, cellV: 3.5, margin: 0.25, slope: 0.22, depth: 0.32 }
const RELIEF_PLATE = { mode: 'coffers', cellH: 2, cellV: 2.2, margin: 0.11, slope: 0.04, depth: 0.14 }
const MIN_CELL_M = 0.45

function solidRelief(solid, axis, side, da, db) {
    const lo = Math.min(da, db)
    const hi = Math.max(da, db)
    const metal = /^(metal|hazard|grating)/.test(solid.mat ?? '')
    switch (solid.kind) {
        case 'ceiling':
            // The slab's underside is a waffle of coffers; beams and opening reveals stay plain.
            return axis === 1 && side === 0 && lo >= 3 ? RELIEF_COFFERS : null
        case 'floor':
            return axis === 1 && side === 1 ? RELIEF_PANELS_FLOOR : null
        case 'wall':
            return axis !== 1 && lo >= 1.5 && hi >= 3 ? RELIEF_PANELS_WALL : null
        case 'frame':
            if (axis === 1 || lo < 1.5 || hi < 3) return null
            if (solid.mat === 'grating') return null
            return metal ? (lo >= 3 ? RELIEF_PLATE : null) : RELIEF_PANELS_WALL
        default:
            return null
    }
}

/** Break [a0, a1] at world-aligned multiples of `cell`, never leaving a sliver at either end. */
function gridBreaks(a0, a1, cell) {
    const out = [a0]
    for (let x = Math.ceil((a0 + MIN_CELL_M) / cell) * cell; x < a1 - MIN_CELL_M; x += cell) out.push(x)
    out.push(a1)
    return out
}

/**
 * One face of a solid: the rectangle [a0, a1] x [b0, b1] on the plane at `c` along `axis`, facing `sign`.
 * `depth` in the helpers below is measured into the solid, so relief never leaves the layout's box.
 */
function emitFace(b, axis, sign, c, a0, a1, b0, b1, relief) {
    const U = (axis + 1) % 3
    const V = (axis + 2) % 3
    const h = [0, 0, 0]
    h[axis] = sign
    const at = (a, bb, depth) => {
        const p = [0, 0, 0]
        p[axis] = c - sign * depth
        p[U] = a
        p[V] = bb
        return p
    }
    const flat = (l, r, bo, t) => b.quad(at(l, bo, 0), at(r, bo, 0), at(r, t, 0), at(l, t, 0), h[0], h[1], h[2], 1)
    if (!relief) {
        flat(a0, a1, b0, b1)
        return
    }
    const us = gridBreaks(a0, a1, U === 1 ? relief.cellV : relief.cellH)
    const vs = gridBreaks(b0, b1, V === 1 ? relief.cellV : relief.cellH)
    const nu = us.length - 1
    const nv = vs.length - 1
    for (let i = 0; i < nu; i++) {
        for (let j = 0; j < nv; j++) {
            const L = us[i]
            const R = us[i + 1]
            const B = vs[j]
            const T = vs[j + 1]
            if (relief.mode === 'panels') {
                // A panel a little shy of the face, with V joints to its neighbors. A joint reaches full depth
                // only where two grid lines cross inside the face, so the face's own border stays on the box and
                // the mesh stays closed against the chamfers.
                const g = relief.inset
                const D = relief.depth
                const dL = i > 0 ? D : 0
                const dR = i + 1 < nu ? D : 0
                const dB = j > 0 ? D : 0
                const dT = j + 1 < nv ? D : 0
                const cell = hash3(Math.round(L * 8), Math.round(B * 8), axis * 2 + (sign > 0 ? 1 : 0), 77)
                const off = relief.jitter * cell
                const iLB = at(L + g, B + g, off)
                const iRB = at(R - g, B + g, off)
                const iRT = at(R - g, T - g, off)
                const iLT = at(L + g, T - g, off)
                // Points on the cell's border, an inset in from each corner: there the joint is at full depth.
                const eBL = at(L + g, B, dB)
                const eBR = at(R - g, B, dB)
                const eRB = at(R, B + g, dR)
                const eRT = at(R, T - g, dR)
                const eTR = at(R - g, T, dT)
                const eTL = at(L + g, T, dT)
                const eLT = at(L, T - g, dL)
                const eLB = at(L, B + g, dL)
                const sh = (d) => (d > 0 ? 0.5 : 0.95)
                const hi = 0.92
                b.quad(iLB, iRB, iRT, iLT, h[0], h[1], h[2], 1)
                b.quad(eBL, eBR, iRB, iLB, h[0], h[1], h[2], [sh(dB), sh(dB), hi, hi])
                b.quad(eRB, eRT, iRT, iRB, h[0], h[1], h[2], [sh(dR), sh(dR), hi, hi])
                b.quad(eTR, eTL, iLT, iRT, h[0], h[1], h[2], [sh(dT), sh(dT), hi, hi])
                b.quad(eLT, eLB, iLB, iLT, h[0], h[1], h[2], [sh(dL), sh(dL), hi, hi])
                const cLB = Math.min(dL, dB)
                const cRB = Math.min(dR, dB)
                const cRT = Math.min(dR, dT)
                const cLT = Math.min(dL, dT)
                b.quad(at(L, B, cLB), eBL, iLB, eLB, h[0], h[1], h[2], [sh(cLB), sh(dB), hi, sh(dL)])
                b.quad(at(R, B, cRB), eRB, iRB, eBR, h[0], h[1], h[2], [sh(cRB), sh(dR), hi, sh(dB)])
                b.quad(at(R, T, cRT), eTR, iRT, eRT, h[0], h[1], h[2], [sh(cRT), sh(dT), hi, sh(dR)])
                b.quad(at(L, T, cLT), eLT, iLT, eTL, h[0], h[1], h[2], [sh(cLT), sh(dL), hi, sh(dT)])
            } else {
                // A coffer: a rib frame on the face, sloped sides, a recessed top.
                const m = relief.margin
                if (R - L - 2 * m < 0.9 || T - B - 2 * m < 0.9) {
                    flat(L, R, B, T)
                    continue
                }
                const s = relief.slope
                const D = relief.depth
                const o = [at(L, B, 0), at(R, B, 0), at(R, T, 0), at(L, T, 0)]
                const mo = [at(L + m, B + m, 0), at(R - m, B + m, 0), at(R - m, T - m, 0), at(L + m, T - m, 0)]
                const k = m + s
                const tp = [at(L + k, B + k, D), at(R - k, B + k, D), at(R - k, T - k, D), at(L + k, T - k, D)]
                for (let e = 0; e < 4; e++) {
                    const f = (e + 1) % 4
                    b.quad(o[e], o[f], mo[f], mo[e], h[0], h[1], h[2], 1)
                    b.quad(mo[e], mo[f], tp[f], tp[e], h[0], h[1], h[2], [0.85, 0.85, 0.58, 0.58])
                }
                b.quad(tp[0], tp[1], tp[2], tp[3], h[0], h[1], h[2], [0.58, 0.58, 0.58, 0.58])
            }
        }
    }
}

function buildSolid(solid, hall) {
    const b = new Builder()
    const min = solid.min
    const max = solid.max
    const bevel = SOLID_BEVEL[solid.kind] ?? SOLID_BEVEL.frame
    const limit = Math.min(max[0] - min[0], max[1] - min[1], max[2] - min[2]) * 0.22
    const top = Math.min(bevel[0], limit)
    const vert = Math.min(bevel[1], limit)
    const bottom = Math.min(bevel[2], limit)

    // A face on or beyond the hall's shell, facing out, can never be seen: the camera never leaves the hall.
    // Other zones keep every face until they have a shell of their own.
    const inHall = hall && (solid.zone === undefined || solid.zone === 'hall')
    const vis = [
        [true, true],
        [true, true],
        [true, true],
    ]
    if (inHall) {
        for (let a = 0; a < 3; a++) {
            if (min[a] <= hall.min[a] + 1e-4) vis[a][0] = false
            if (max[a] >= hall.max[a] - 1e-4) vis[a][1] = false
        }
        // The roof slab keeps its top: two triangles that make the ceiling cast the storm light's shadow
        // whichever side the shadow pass draws.
        if (solid.kind === 'ceiling' && max[1] > hall.max[1] + 1e-4) vis[1][1] = true
    }
    // The chamfer on the edge shared by face (p, sp) and face (q, sq); none against a hidden face, so a wall
    // meets the floor without a gap.
    const ebev = (p, sp, q, sq) => {
        if (!vis[p][sp] || !vis[q][sq]) return 0
        const w = 3 - p - q
        if (w === 1) return vert
        return (p === 1 ? sp : sq) === 1 ? top : bottom
    }
    const ext = (a, s) => (s === 1 ? max[a] : min[a])
    const dir = (s) => (s === 1 ? 1 : -1)

    for (let a = 0; a < 3; a++) {
        const U = (a + 1) % 3
        const V = (a + 2) % 3
        for (let s = 0; s < 2; s++) {
            if (!vis[a][s]) continue
            const a0 = min[U] + ebev(a, s, U, 0)
            const a1 = max[U] - ebev(a, s, U, 1)
            const b0 = min[V] + ebev(a, s, V, 0)
            const b1 = max[V] - ebev(a, s, V, 1)
            emitFace(b, a, dir(s), ext(a, s), a0, a1, b0, b1, solidRelief(solid, a, s, a1 - a0, b1 - b0))
        }
    }

    // Chamfer strips along the twelve edges.
    for (let w = 0; w < 3; w++) {
        const p = (w + 1) % 3
        const q = (w + 2) % 3
        for (let sp = 0; sp < 2; sp++) {
            for (let sq = 0; sq < 2; sq++) {
                const e = ebev(p, sp, q, sq)
                if (e === 0) continue
                const point = (onP, sw) => {
                    const v = [0, 0, 0]
                    v[p] = ext(p, sp) - (onP ? 0 : dir(sp) * e)
                    v[q] = ext(q, sq) - (onP ? dir(sq) * e : 0)
                    v[w] = ext(w, sw) - dir(sw) * (onP ? ebev(p, sp, w, sw) : ebev(q, sq, w, sw))
                    return v
                }
                const h = [0, 0, 0]
                h[p] = dir(sp)
                h[q] = dir(sq)
                b.quad(point(true, 0), point(true, 1), point(false, 1), point(false, 0), h[0], h[1], h[2], 0.97)
            }
        }
    }
    // Corner triangles where three chamfers meet.
    for (let sx = 0; sx < 2; sx++) {
        for (let sy = 0; sy < 2; sy++) {
            for (let sz = 0; sz < 2; sz++) {
                const s = [sx, sy, sz]
                if (!vis[0][sx] || !vis[1][sy] || !vis[2][sz]) continue
                const corner = (a) => {
                    const U = (a + 1) % 3
                    const V = (a + 2) % 3
                    const v = [0, 0, 0]
                    v[a] = ext(a, s[a])
                    v[U] = ext(U, s[U]) - dir(s[U]) * ebev(a, s[a], U, s[U])
                    v[V] = ext(V, s[V]) - dir(s[V]) * ebev(a, s[a], V, s[V])
                    return v
                }
                const c0 = corner(0)
                const c1 = corner(1)
                const c2 = corner(2)
                const i0 = b.v(c0[0], c0[1], c0[2], 0, 0, 0.97)
                const i1 = b.v(c1[0], c1[1], c1[2], 1, 0, 0.97)
                const i2 = b.v(c2[0], c2[1], c2[2], 0, 1, 0.97)
                b.tri(i0, i1, i2, dir(sx), dir(sy), dir(sz))
            }
        }
    }
    return b.build(`solid-${solid.id ?? solid.kind}`)
}

// ---------------------------------------------------------------------------------------------------------------
// Grate panel

function buildGrate(w, d) {
    const b = new Builder()
    const hw = w / 2
    const hd = d / 2
    const H = 0.4 // overall depth of the panel; local y runs from -0.2 to 0.2
    const frame = 0.3
    // Perimeter frame.
    b.box(-hw, -H / 2, -hd, hw, H / 2, -hd + frame, 0.9)
    b.box(-hw, -H / 2, hd - frame, hw, H / 2, hd, 0.9)
    b.box(-hw, -H / 2, -hd + frame, -hw + frame, H / 2, hd - frame, 0.9, 16 | 32)
    b.box(hw - frame, -H / 2, -hd + frame, hw, H / 2, hd - frame, 0.9, 16 | 32)
    // Bearer beams across X: I sections (two flanges and a web), deep enough to slice the light shaft.
    const bearers = Math.max(1, Math.round((d - 2 * frame) / 1.55) - 1)
    for (let i = 1; i <= bearers; i++) {
        const z = -hd + frame + ((d - 2 * frame) * i) / (bearers + 1)
        b.box(-hw + frame, -H / 2, z - 0.09, hw - frame, -H / 2 + 0.05, z + 0.09, 0.85, 1 | 2)
        b.box(-hw + frame, -H / 2 + 0.05, z - 0.025, hw - frame, 0.03, z + 0.025, 0.7, 1 | 2 | 4 | 8)
        b.box(-hw + frame, 0.03, z - 0.09, hw - frame, 0.08, z + 0.09, 0.85, 1 | 2)
    }
    // Bars along Z, resting on the bearers.
    const bars = Math.max(2, Math.round((w - 2 * frame) / 0.46))
    for (let i = 1; i < bars; i++) {
        const x = -hw + frame + ((w - 2 * frame) * i) / bars
        b.box(x - 0.04, 0.08, -hd + frame, x + 0.04, H / 2, hd - frame, 0.8, 16 | 32)
    }
    return b.build('grate-panel')
}

// ---------------------------------------------------------------------------------------------------------------
// Heart: the pump portal. Local space, facing +Z, origin on the wall's inner face at the center of the opening.

function buildHeartRing(R, depth) {
    const b = new Builder()
    const k = R / 8
    // The collar: a plate that closes the square opening down to the circle, set back inside the wall.
    {
        const zc = -0.4 * k
        const rc = 7.25 * k
        const half = R + 0.25
        const steps = 96
        const inner = []
        const outer = []
        const hints = []
        for (let s = 0; s <= steps; s++) {
            const a = (s / steps) * TAU
            const cs = Math.cos(a)
            const sn = Math.sin(a)
            const q = half / Math.max(Math.abs(cs), Math.abs(sn))
            inner.push([rc * cs, rc * sn, zc])
            outer.push([q * cs, q * sn, zc])
            hints.push([0, 0, 1])
        }
        b.ribbon(inner, outer, hints, 0.8)
    }
    // The flange: sixteen bolted segments with a joint between each.
    const flange = [
        [6.5, -0.45, 0.6],
        [6.5, 0.3, 0.9],
        [6.72, 0.55, 1],
        [7.5, 0.55, 1],
        [7.8, 0.28, 0.95],
        [7.8, -0.45, 0.7],
    ].map((p) => [p[0] * k, p[1] * k, p[2]])
    const segments = 16
    const gap = 0.012
    for (let i = 0; i < segments; i++) {
        const a0 = (i / segments) * TAU + gap
        const a1 = ((i + 1) / segments) * TAU - gap
        b.lathe(flange, { segments: 6, a0, a1, closed: true, caps: true })
        // Three bolts a segment: hex heads on round washers.
        for (let j = 0; j < 3; j++) {
            const a = lerp(a0, a1, (j + 0.5) / 3)
            const cx = 7.12 * k * Math.cos(a)
            const cy = 7.12 * k * Math.sin(a)
            const head = [
                [0.001, 0.75 * k, 1],
                [0.17 * k, 0.75 * k, 1, 1],
                [0.17 * k, 0.6 * k, 0.8, 1],
                [0.26 * k, 0.6 * k, 0.75, 1],
                [0.26 * k, 0.55 * k, 0.6],
            ]
            b.lathe(head, { segments: 6, cx, cy, a0: a, a1: a + TAU })
        }
    }
    // A raised inner lip ring, unbroken, so the eye has a clean iris edge.
    b.lathe(
        [
            [6.18, -0.5, 0.5],
            [6.18, 0.12, 0.85],
            [6.3, 0.24, 1],
            [6.5, 0.24, 0.9],
            [6.5, -0.5, 0.6],
        ].map((p) => [p[0] * k, p[1] * k, p[2]]),
        { segments: 96, closed: true },
    )
    // The throat: a ribbed tunnel into the dark, closed at the back.
    const back = -(depth - 0.1)
    const throat = [
        [6.18, -0.5, 0.7],
        [6.3, -0.9, 0.6, 1],
        [6.3, -2.2, 0.5, 1],
        [6.02, -2.2, 0.5, 1],
        [6.02, -2.5, 0.45, 1],
        [6.3, -2.5, 0.42, 1],
        [6.3, -4.1, 0.34, 1],
        [6.02, -4.1, 0.34, 1],
        [6.02, -4.4, 0.3, 1],
        [6.3, -4.4, 0.28, 1],
    ].map((p) => [p[0] * k, p[1] * k, p[2], p[3]])
    throat.push([6.3 * k, back, 0.2, 1], [0.001, back, 0.12])
    b.lathe(throat, { segments: 96, side: -1 })
    return b.build('heart-ring')
}

function buildHeartVanes(R) {
    const b = new Builder()
    const k = R / 8
    const blades = 13
    const r0 = 1.45 * k
    const r1 = 6.0 * k
    const stations = 12
    const zc = -1.15 * k
    for (let i = 0; i < blades; i++) {
        const th0 = (i / blades) * TAU
        const rails = [[], [], [], []] // front-leading, front-trailing, back-trailing, back-leading
        const front = []
        const backH = []
        const lead = []
        const trail = []
        for (let j = 0; j <= stations; j++) {
            const u = j / stations
            const r = lerp(r0, r1, u)
            // An iris leaf: swept back along its span, wider and flatter toward the tip.
            const th = th0 + 0.95 * u ** 1.15
            const chord = lerp(1.05, 2.05, u) * k
            const pitch = lerp(0.95, 0.5, u)
            const thick = lerp(0.16, 0.07, u) * k
            const cs = Math.cos(th)
            const sn = Math.sin(th)
            const cp = Math.cos(pitch)
            const sp = Math.sin(pitch)
            const wx = -sn * cp
            const wy = cs * cp
            const wz = sp
            const nx = sn * sp
            const ny = -cs * sp
            const nz = cp
            const px = r * cs
            const py = r * sn
            const pt = (a, c) => [
                px + wx * chord * 0.5 * a + nx * thick * 0.5 * c,
                py + wy * chord * 0.5 * a + ny * thick * 0.5 * c,
                zc + wz * chord * 0.5 * a + nz * thick * 0.5 * c,
            ]
            rails[0].push(pt(1, 1))
            rails[1].push(pt(-1, 1))
            rails[2].push(pt(-1, -1))
            rails[3].push(pt(1, -1))
            front.push([nx, ny, nz])
            backH.push([-nx, -ny, -nz])
            lead.push([wx, wy, wz])
            trail.push([-wx, -wy, -wz])
        }
        b.ribbon(rails[0], rails[1], front, 1)
        b.ribbon(rails[2], rails[3], backH, 0.6)
        b.ribbon(rails[3], rails[0], lead, 0.9)
        b.ribbon(rails[1], rails[2], trail, 0.7)
    }
    // The shroud the tips are welded to.
    b.lathe(
        [
            [5.86, -2.0, 0.6],
            [5.86, -0.3, 0.9],
            [5.98, -0.3, 0.9],
            [5.98, -2.0, 0.6],
        ].map((p) => [p[0] * k, p[1] * k, p[2]]),
        { segments: 72, closed: true },
    )
    return b.build('heart-vanes')
}

function buildHeartHub(R) {
    const b = new Builder()
    const k = R / 8
    // From the pupil socket at the nose, out over the spinner, back along a grooved barrel.
    const profile = [
        [0.001, 1.28, 0.25],
        [0.4, 1.28, 0.3, 1],
        [0.5, 1.5, 0.9, 1],
    ]
    const steps = 10
    for (let i = 1; i <= steps; i++) {
        const a = (i / steps) * (Math.PI / 2)
        profile.push([0.5 + 1.35 * Math.sin(a) ** 1.25, -0.45 + 1.95 * Math.cos(a), 1])
    }
    profile.push(
        [1.85, -0.75, 0.95, 1],
        [1.72, -0.82, 0.6, 1],
        [1.72, -0.98, 0.6, 1],
        [1.85, -1.05, 0.9, 1],
        [1.85, -1.75, 0.8, 1],
        [1.72, -1.82, 0.55, 1],
        [1.72, -1.98, 0.55, 1],
        [1.85, -2.05, 0.7, 1],
        [1.85, -2.6, 0.5],
    )
    b.lathe(
        profile.map((p) => [p[0] * k, p[1] * k, p[2], p[3]]),
        { segments: 48 },
    )
    return b.build('heart-hub')
}

/** A core pod: a glowing sphere in a cage, local to its own center, axis along Z. Radius 1 before scaling. */
function buildCore(radius, glow, cage, name) {
    const b = new Builder()
    const k = radius / 1.1
    if (glow) {
        const profile = []
        const steps = 12
        for (let i = 0; i <= steps; i++) {
            const a = (i / steps) * Math.PI
            profile.push([Math.max(0.001, 0.78 * Math.sin(a)) * k, 0.78 * Math.cos(a) * k, 1])
        }
        b.lathe(profile, { segments: 24 })
    }
    if (cage) {
        const dark = 0.16 // the cage must not glow if a material multiplies emission by the vertex color
        const hoop = (r0, r1, z, half) =>
            b.lathe(
                [
                    [r0 * k, (z - half) * k, dark],
                    [r0 * k, (z + half) * k, dark],
                    [r1 * k, (z + half) * k, dark],
                    [r1 * k, (z - half) * k, dark],
                ],
                { segments: 32, closed: true },
            )
        hoop(0.9, 1.06, 0, 0.1)
        hoop(0.7, 0.84, 0.54, 0.07)
        hoop(0.7, 0.84, -0.54, 0.07)
        for (let i = 0; i < 6; i++) {
            const a = (i / 6) * TAU + 0.26
            const cs = Math.cos(a)
            const sn = Math.sin(a)
            const mid = [0.98 * k * cs, 0.98 * k * sn, 0]
            b.beam([0.77 * k * cs, 0.77 * k * sn, 0.54 * k], mid, 0.09 * k, 0.07 * k, dark)
            b.beam(mid, [0.77 * k * cs, 0.77 * k * sn, -0.54 * k], 0.09 * k, 0.07 * k, dark)
        }
        // The mount that carries the pod off the chamber's back wall.
        b.lathe(
            [
                [0.7 * k, -0.61 * k, dark, 1],
                [0.46 * k, -0.8 * k, dark, 1],
                [0.46 * k, -1.7 * k, dark, 1],
                [0.72 * k, -1.8 * k, dark, 1],
                [0.72 * k, -2.6 * k, dark],
            ],
            { segments: 20 },
        )
    }
    return b.build(name)
}

// ---------------------------------------------------------------------------------------------------------------
// Lift

function buildLiftPlatform(w, t, d) {
    const b = new Builder()
    const slab = { id: 'lift-deck', kind: 'deck', min: [-w / 2, -t / 2, -d / 2], max: [w / 2, t / 2, d / 2] }
    // The deck: a chamfered slab whose top is tread plate in panels.
    buildSolidInto(b, slab, { mode: 'panels', cellH: 1.2, cellV: 1.2, inset: 0.02, depth: 0.012, jitter: 0 })
    // Toe boards on the three closed sides (the west side, -X, is where you board).
    const y0 = t / 2
    const y1 = t / 2 + 0.14
    b.box(-w / 2 + 0.05, y0, -d / 2 + 0.05, w / 2 - 0.05, y1, -d / 2 + 0.11, 0.9, 4)
    b.box(-w / 2 + 0.05, y0, d / 2 - 0.11, w / 2 - 0.05, y1, d / 2 - 0.05, 0.9, 4)
    b.box(w / 2 - 0.11, y0, -d / 2 + 0.11, w / 2 - 0.05, y1, d / 2 - 0.11, 0.9, 4 | 16 | 32)
    return b.build('lift-platform')
}

function buildLiftFrame(w, t, d) {
    const b = new Builder()
    const hw = w / 2 - 0.12
    const hd = d / 2 - 0.12
    const y0 = t / 2
    const top = y0 + 2.6
    const post = 0.14
    for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) b.beam([sx * hw, y0, sz * hd], [sx * hw, top, sz * hd], post, post, 0.9)
    }
    // Top ring and the roof bars under the hoist yoke.
    for (const sz of [-1, 1]) b.beam([-hw, top, sz * hd], [hw, top, sz * hd], 0.12, 0.18, 0.9)
    for (const sx of [-1, 1]) b.beam([sx * hw, top, -hd], [sx * hw, top, hd], 0.12, 0.18, 0.9)
    for (let i = 1; i < 5; i++) {
        const x = lerp(-hw, hw, i / 5)
        b.beam([x, top, -hd], [x, top, hd], 0.06, 0.1, 0.8)
    }
    b.beam([-hw, top + 0.05, -hd], [hw, top + 0.05, hd], 0.1, 0.12, 0.85)
    b.beam([-hw, top + 0.05, hd], [hw, top + 0.05, -hd], 0.1, 0.12, 0.85)
    b.box(-0.45, top + 0.02, -0.45, 0.45, top + 0.5, 0.45, 0.85)
    // Rails and cross braces on the three closed sides.
    const sides = [
        [
            [-hw, -hd],
            [hw, -hd],
        ],
        [
            [hw, -hd],
            [hw, hd],
        ],
        [
            [hw, hd],
            [-hw, hd],
        ],
    ]
    for (const [p, q] of sides) {
        for (const y of [0.55, 1.1]) b.beam([p[0], y0 + y, p[1]], [q[0], y0 + y, q[1]], 0.06, 0.06, 0.9)
        b.beam([p[0], y0 + 1.1, p[1]], [q[0], top, q[1]], 0.05, 0.05, 0.85)
        b.beam([q[0], y0 + 1.1, q[1]], [p[0], top, p[1]], 0.05, 0.05, 0.85)
    }
    return b.build('lift-frame')
}

// ---------------------------------------------------------------------------------------------------------------

/** buildSolid's box, written into an existing builder with an explicit relief for the top face. */
function buildSolidInto(b, solid, topRelief) {
    const min = solid.min
    const max = solid.max
    const e = 0.02
    emitFace(b, 1, 1, max[1], min[2] + e, max[2] - e, min[0] + e, max[0] - e, topRelief)
    emitFace(b, 1, -1, min[1], min[2], max[2], min[0], max[0], null)
    emitFace(b, 0, 1, max[0], min[1], max[1] - e, min[2], max[2], null)
    emitFace(b, 0, -1, min[0], min[1], max[1] - e, min[2], max[2], null)
    emitFace(b, 2, 1, max[2], min[0], max[0], min[1], max[1] - e, null)
    emitFace(b, 2, -1, min[2], min[0], max[0], min[1], max[1] - e, null)
    // The top chamfer ring.
    const y1 = max[1]
    const ring = [
        [min[0], min[2], -1, -1],
        [max[0], min[2], 1, -1],
        [max[0], max[2], 1, 1],
        [min[0], max[2], -1, 1],
    ]
    for (let i = 0; i < 4; i++) {
        const p = ring[i]
        const q = ring[(i + 1) % 4]
        const hx = (p[2] + q[2]) / 2
        const hz = (p[3] + q[3]) / 2
        b.quad(
            [p[0], y1 - e, p[1]],
            [q[0], y1 - e, q[1]],
            [q[0] - q[2] * e, y1, q[1] - q[3] * e],
            [p[0] - p[2] * e, y1, p[1] - p[3] * e],
            hx,
            1,
            hz,
            0.97,
        )
    }
    return b
}

/**
 * The kit. Geometry is cached: asking twice for the same pillar or the same heart returns the same objects, so
 * forty pillars share four sets of LODs and instance cleanly.
 */
export function makeKit(ctx) {
    const hall = ctx?.layout?.hall ?? null
    const pillars = new Map()
    const rngFor = { rng: ctx?.rng ?? ((seed) => fallbackRng(seed)) }

    /**
     * A pillar: { lods: [geo0..geo3], radius, key, triangles }. Local space, base at y = 0, long axis along Z.
     * `capital` is rounded to 0.5 m so the hall's forty pillars share four sets of LODs (one per variant) and
     * fall into four instancing batches: group by the returned `key`. `radius` bounds the pillar from its local
     * origin (the base), not from its center. On the low tier the 59k-triangle LOD0 is never built: lods[0] is
     * LOD1 there, so the array keeps its shape.
     */
    function pillar({ size = [2.2, 22, 7], capital = 1.4, capitalH = 3.2, variant = 0 } = {}) {
        const cap = Math.max(0.5, Math.round(capital * 2) / 2)
        const v = ((variant % 4) + 4) % 4
        const key = `pillar-${size[0]}x${size[1]}x${size[2]}-c${cap}-h${capitalH}-v${v}`
        let made = pillars.get(key)
        if (!made) {
            const finest = ctx?.tier?.level === 0 ? 1 : 0
            const P = pillarPlan(rngFor, size, cap, capitalH, v)
            const built = PILLAR_LODS.map((spec) =>
                spec.lod < finest ? null : buildPillarLod(P, spec, `${key}-lod${spec.lod}`),
            )
            const lods = built.map((geometry) => geometry ?? built[finest])
            const triangles = lods.map((geometry) => geometry.userData.triangles)
            const reach = Math.hypot(size[0] / 2 + cap, size[2] / 2 + cap)
            made = { lods, radius: Math.hypot(size[1], reach), key, triangles, lodDistancesM: PILLAR_LOD_DISTANCES_M }
            pillars.set(key, made)
            kitStats.pillar = triangles
        }
        return made
    }

    /** World-space geometry for one layout solid: chamfers, relief by kind, hidden faces left out. */
    function solid(s) {
        const geometry = buildSolid(s, hall)
        kitStats.solids += geometry.userData.triangles
        kitStats.solidCount++
        return geometry
    }

    /** The bars of a ceiling opening. Local, centered on all three axes; 0.4 m deep (y from -0.2 to 0.2). */
    function gratePanel({ size = [8, 8] } = {}) {
        const geometry = buildGrate(size[0], size[1])
        kitStats.gratePanel = geometry.userData.triangles
        return geometry
    }

    let heartMade = null
    /**
     * The pump portal, local, facing +Z, origin on the wall's inner face at the center of the opening.
     * ring: collar, bolted flange, lip, ribbed throat (static). vanes: thirteen iris blades and their shroud,
     * free to spin about Z. hub: the spinner with its pupil socket. core: one pod (local to its own center,
     * radius coreRadius), also split as coreGlow and coreCage for two materials.
     */
    function heart({ radius = 8, depth = 6, coreRadius = 1.1 } = {}) {
        if (heartMade && heartMade.radius === radius && heartMade.depth === depth) return heartMade
        const made = {
            ring: buildHeartRing(radius, depth),
            vanes: buildHeartVanes(radius),
            hub: buildHeartHub(radius),
            core: buildCore(coreRadius, true, true, 'heart-core'),
            coreGlow: buildCore(coreRadius, true, false, 'heart-core-glow'),
            coreCage: buildCore(coreRadius, false, true, 'heart-core-cage'),
            radius,
            depth,
        }
        kitStats.heart = {
            ring: made.ring.userData.triangles,
            vanes: made.vanes.userData.triangles,
            hub: made.hub.userData.triangles,
            core: made.core.userData.triangles,
        }
        heartMade = made
        return made
    }

    /** The freight lift: { platform, frame }. Local, centered; the deck top is at y = size[1] / 2; open to -X. */
    function lift({ size = [7.1, 0.3, 7.1] } = {}) {
        const made = {
            platform: buildLiftPlatform(size[0], size[1], size[2]),
            frame: buildLiftFrame(size[0], size[1], size[2]),
        }
        kitStats.lift = { platform: made.platform.userData.triangles, frame: made.frame.userData.triangles }
        return made
    }

    return { pillar, solid, gratePanel, heart, lift, stats: kitStats, lodDistancesM: PILLAR_LOD_DISTANCES_M }
}

/** Used only when the kit is built without a ctx (a headless check): the same mulberry32 as core/rng.js. */
function fallbackRng(seed) {
    let a = seed >>> 0
    return () => {
        a = (a + 0x6d2b79f5) | 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}
