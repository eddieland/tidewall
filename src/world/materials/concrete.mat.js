// The concrete family: the hero material of the hall (40 pillars 22 m tall, walls, ceiling, floor).
//
// How it is put together (and what it costs):
//   1. A 2.4 m "pour panel" tile baked once: 16 board marks 0.15 m wide with wood grain, board steps and grout
//      fins, tie-rod holes on a 0.6 x 1.2 m grid with rust weeps under them, the cold joint along the panel edge
//      with honeycombing above it, bug holes. One RGBA tile: height, roughness, albedo, rust mask.
//   2. A 0.53 m micro tile: grit, pores, sand speckle. It carries the close-up; its mips fade it out by distance.
//   3. Both sampled triplanar in world space (3 + 3 samples). Each 2.4 m lift shifts the panel sideways by whole
//      tie spacings, so the holes stay in line while the boards never repeat floor to floor.
//   4. A 64^3 tiling noise volume sampled twice (blotches, and stretched 16:1 for drips): it needs no projection,
//      so the big stains run around corners without a seam. From it come damp patches, drip streaks,
//      efflorescence under the cold joints, hairline cracks (an iso-line of the noise: crisp at any distance)
//      and the ragged edges of the tide marks at layout.hall.stainLevels. Per-pour tint is one integer hash.
//
// Per pixel: 8 texture samples on ultra and high (6 tile + 2 volume), 5 on low (no micro tile), plus about 150
// ALU ops for the masks. No per-pixel procedural noise: everything high-frequency is mipmapped, so nothing
// shimmers down the 168 m hall.
//
// Height goes to ctx.api.surface the way render/shading.js reads it: 0..1 with 0.5 the mean face, and bumpScale
// the meters that range spans. Wetness also belongs to the surface (spec.wet says how much of the hall's damp
// each pixel takes: drips, soaked bases and damp blotches take all of it, sound concrete a third). With the
// skeleton's default surface, which ignores both, this file applies its own bump and wet response.

import {
    Fn,
    abs,
    dFdx,
    dFdy,
    exp,
    faceDirection,
    float,
    floor,
    fract,
    fwidth,
    max,
    min,
    mix,
    mx_cell_noise_float,
    normalLocal,
    normalViewGeometry,
    normalWorldGeometry,
    positionLocal,
    positionView,
    positionWorld,
    smoothstep,
    texture,
    texture3D,
    vec2,
    vec3,
    vec4,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

import { bakeTile, tileCell, tileFbm, tileNoise, tileRidged, tileWorley } from './bake.js'

const PANEL_M = 2.4 // one pour lift, and the width of one formwork panel
const PLANKS = 16 // boards across a panel: 0.15 m each
const TIE_U_M = 0.6 // tie-rod grid
const TIE_V_M = 1.2
const MICRO_M = 0.53
const FLOOR_M = 1.7
const HEIGHT_UNIT_M = 0.01 // the tiles store height in centimeters
const HEIGHT_RANGE_M = 0.03 // spec.height 0..1 spans this much relief

/** 1 below `lo`, 0 above `hi` (smoothstep with its edges reversed is undefined in WGSL). */
const falloff = (lo, hi, x) => smoothstep(lo, hi, x).oneMinus()

// ---------------------------------------------------------------------------------------------------------------
// Baked tiles
// ---------------------------------------------------------------------------------------------------------------

/** The pour panel. uv.x runs across the boards, uv.y up the wall. RGBA = height (cm), roughness, albedo, rust. */
function panelTile(uv) {
    const u = uv.x
    const v = uv.y

    // Boards. Each of the 16 strips is two boards butted at its own height.
    const plankX = fract(u.mul(PLANKS)).toVar()
    const strip = tileCell(uv, [PLANKS, 1], 11).toVar()
    const buttV = v.add(strip.mul(0.83)).toVar()
    const board = tileCell(vec2(u, buttV), [PLANKS, 2], 23).toVar()
    const board2 = tileCell(vec2(u, buttV), [PLANKS, 2], 57).toVar()
    const buttF = fract(buttV.mul(2))
    const buttM = min(buttF, buttF.oneMinus()).mul(PANEL_M / 2)
    const buttLine = smoothstep(0.0015, 0.0045, buttM).oneMinus().toVar()

    const edgeM = min(plankX, plankX.oneMinus())
        .mul(PANEL_M / PLANKS)
        .toVar()
    const finBreak = tileNoise(uv, [PLANKS * 2, 14], 5).toVar()
    const jointLine = smoothstep(0.0012, 0.0042, edgeM).oneMinus().toVar()
    const fin = jointLine.mul(smoothstep(0.25, 0.6, finBreak)).toVar()

    // Wood grain printed into the face: long ridges along the board, wandering sideways, different per board.
    const wander = tileNoise(uv, [4, 6], 71).sub(0.5).mul(0.006)
    const grainUv = vec2(u.add(board.mul(0.371)).add(wander), v.add(board2.mul(0.5)))
    const grain = tileRidged(grainUv, [112, 3], 2, 5, 0.55).toVar()
    const grainFine = tileFbm(grainUv, [256, 6], 2, 9).toVar()
    const cup = plankX.sub(0.5).mul(2).pow(2).mul(board2.sub(0.5))

    // Tie-rod holes: a cone recess with a chipped rim, on the regular grid.
    const tieUv = vec2(
        fract(u.mul(PANEL_M / TIE_U_M))
            .sub(0.5)
            .mul(TIE_U_M),
        fract(v.mul(PANEL_M / TIE_V_M))
            .sub(0.5)
            .mul(TIE_V_M),
    ).toVar()
    const tieD = tieUv.length().toVar()
    const hole = smoothstep(0.012, 0.024, tieD).oneMinus().toVar()
    const dish = smoothstep(0.02, 0.042, tieD).oneMinus().toVar()
    const rim = smoothstep(0.036, 0.042, tieD)
        .mul(smoothstep(0.044, 0.058, tieD).oneMinus())
        .toVar()

    // The cold joint along the panel edge: a meandering groove, the lift above standing proud of it.
    const lineV = fract(v.add(tileNoise(uv, [7, 1], 40).sub(0.5).mul(0.011))).toVar()
    const lineM = min(lineV, lineV.oneMinus()).mul(PANEL_M).toVar()
    const groove = smoothstep(0.0015, 0.007, lineM).oneMinus().toVar()
    const aboveM = lineV.mul(PANEL_M)
    const lip = smoothstep(0.0, 0.16, aboveM).oneMinus().toVar()

    // Honeycombing: exposed aggregate where the pour did not consolidate, mostly just above the joint.
    const patch = tileFbm(uv, [5, 2], 3, 91).toVar()
    const honeyBand = falloff(0.04, 0.26, aboveM).mul(smoothstep(0.56, 0.66, patch))
    const honeyStray = smoothstep(0.74, 0.8, tileFbm(uv, 3, 4, 133))
    const honeyArea = max(honeyBand, honeyStray).toVar()
    const stones = tileWorley(uv, 128, 17).toVar()
    const honeyPit = smoothstep(0.1, 0.5, stones.x).oneMinus().mul(stones.z.mul(0.7).add(0.3)).mul(honeyArea).toVar()

    // Bug holes: air voids trapped against the form, sparse, a few millimeters across.
    const voids = tileWorley(uv, 60, 29).toVar()
    const bug = smoothstep(0.03, voids.y.mul(0.1).add(0.05), voids.x)
        .oneMinus()
        .mul(smoothstep(0.9, 0.93, voids.z))
        .toVar()

    // Height in centimeters; 0 is the mean formed face.
    const heightCm = board
        .sub(0.5)
        .mul(0.26) // board to board steps, about 1.3 mm either way
        .add(cup.mul(0.1))
        .add(grain.sub(0.45).mul(0.13).mul(board2.mul(0.8).add(0.6)))
        .add(grainFine.sub(0.5).mul(0.05))
        .add(fin.mul(0.12))
        .sub(buttLine.mul(0.1))
        .sub(hole.mul(1.0))
        .sub(dish.mul(0.25))
        .add(rim.mul(0.04))
        .sub(groove.mul(0.22))
        .add(lip.mul(0.16))
        .sub(honeyPit.mul(0.16))
        .sub(bug.mul(0.2))

    const roughness = float(0.84)
        .sub(board.sub(0.5).mul(0.14))
        .sub(grain.sub(0.45).mul(0.1))
        .add(honeyPit.mul(0.1))
        .add(lip.mul(0.03))
        .clamp(0.4, 1)

    const albedo = float(1)
        .add(board.sub(0.5).mul(0.2))
        .add(strip.sub(0.5).mul(0.06))
        .add(grain.sub(0.45).mul(0.16))
        .sub(jointLine.mul(0.2))
        .add(fin.mul(0.1))
        .sub(buttLine.mul(0.22))
        .sub(hole.mul(0.7))
        .sub(dish.mul(0.12))
        .add(rim.mul(0.08))
        .sub(groove.mul(0.4))
        .add(lip.mul(0.06))
        .sub(honeyPit.mul(0.45))
        .sub(honeyArea.mul(0.08))
        .sub(bug.mul(0.5))
        .clamp(0.08, 1.4)

    // Rust weeping from the tie: a ring round the hole and a streak below it that widens as it runs.
    const below = tieUv.y.negate()
    const streakNoise = tileFbm(uv, [160, 3], 2, 201)
    const width = below.max(0).mul(0.05).add(0.012)
    const streak = exp(tieUv.x.div(width).pow(2).negate())
        .mul(exp(below.max(0).mul(-4.6)))
        .mul(smoothstep(-0.012, 0.03, below))
        .mul(streakNoise.mul(0.9).add(0.45))
    const ring = falloff(0.03, 0.075, tieD).mul(0.5)
    const rust = max(streak, ring).mul(hole.oneMinus()).clamp(0, 1)

    return vec4(heightCm, roughness, albedo, rust)
}

/** Grit, pores and speckle. RGBA = height (cm), roughness offset (signed), albedo multiplier, mottling 0..1. */
function microTile(uv) {
    const grit = tileFbm(uv, 40, 3, 3, 0.6).toVar()
    const pores = tileWorley(uv, 36, 9).toVar()
    const pit = smoothstep(0.04, 0.15, pores.x)
        .oneMinus()
        .mul(smoothstep(0.78, 0.84, pores.z))
        .toVar()
    const sand = tileNoise(uv, 128, 77)
    const mottle = tileFbm(uv, 5, 4, 31).toVar()
    const heightCm = grit.sub(0.5).mul(0.09).sub(pit.mul(0.12))
    const roughness = grit.sub(0.5).mul(0.14).add(pit.mul(0.1))
    const albedo = float(1).add(sand.sub(0.5).mul(0.1)).add(mottle.sub(0.5).mul(0.16)).sub(pit.mul(0.35))
    return vec4(heightCm, roughness, albedo, mottle)
}

/** The slab: float marks, scattered grit and small stones, hollows where silt settles. RGBA as the panel. */
function floorTile(uv) {
    const swirl = tileFbm(uv.add(tileFbm(uv, 3, 2, 7).mul(0.12)), [3, 9], 3, 41).toVar()
    const low = tileFbm(uv, 4, 4, 63).toVar()
    const pebbles = tileWorley(uv, 26, 77).toVar()
    const stone = smoothstep(0.1, pebbles.z.mul(0.14).add(0.12), pebbles.x)
        .oneMinus()
        .mul(smoothstep(0.62, 0.66, pebbles.z))
        .toVar()
    const grit = tileWorley(uv, 70, 5).toVar()
    const speck = smoothstep(0.08, 0.2, grit.x)
        .oneMinus()
        .mul(smoothstep(0.7, 0.74, grit.z))
        .toVar()
    const craze = smoothstep(0.0, 0.035, tileWorley(uv, 9, 311, 0.9).w)
        .oneMinus()
        .mul(smoothstep(0.5, 0.7, low))
    const heightCm = swirl
        .sub(0.5)
        .mul(0.12)
        .add(low.sub(0.5).mul(0.4))
        .add(stone.mul(0.22))
        .add(speck.mul(0.06))
        .sub(craze.mul(0.08))
    const roughness = float(0.7).add(swirl.sub(0.5).mul(0.2)).add(stone.mul(0.15)).add(speck.mul(0.1)).clamp(0.3, 1)
    const albedo = float(1)
        .add(swirl.sub(0.5).mul(0.14))
        .add(stone.mul(pebbles.z.sub(0.8).mul(1.6)))
        .sub(speck.mul(0.3))
        .sub(craze.mul(0.25))
    const hollow = falloff(0.36, 0.58, low)
    return vec4(heightCm, roughness, albedo, hollow)
}

// ---------------------------------------------------------------------------------------------------------------
// The noise volume: four unrelated tiling fBm fields in one RGBA8 3D texture, made on the CPU from the seeded rng.
// ---------------------------------------------------------------------------------------------------------------

function makeNoiseVolume(ctx, size) {
    const rand = ctx.rng(0x7c0c)
    const voxels = size * size * size
    const data = new Uint8Array(voxels * 4)
    const field = new Float32Array(voxels)
    const i0 = new Int32Array(size)
    const i1 = new Int32Array(size)
    const w = new Float32Array(size)
    // [base cells per side, octaves] per channel: blotches, streak source, crack field, slow mask.
    const channels = [
        [3, 4],
        [4, 4],
        [4, 3],
        [2, 3],
    ]
    for (let c = 0; c < 4; c++) {
        field.fill(0)
        let amp = 1
        let total = 0
        let cells = channels[c][0]
        for (let o = 0; o < channels[c][1]; o++) {
            const lattice = new Float32Array(cells * cells * cells)
            for (let i = 0; i < lattice.length; i++) lattice[i] = rand()
            for (let x = 0; x < size; x++) {
                const p = (x / size) * cells
                const cell = Math.floor(p)
                const f = p - cell
                i0[x] = cell % cells
                i1[x] = (cell + 1) % cells
                w[x] = f * f * (3 - 2 * f)
            }
            for (let z = 0, at = 0; z < size; z++) {
                const z0 = i0[z] * cells * cells
                const z1 = i1[z] * cells * cells
                const wz = w[z]
                for (let y = 0; y < size; y++) {
                    const y0 = i0[y] * cells
                    const y1 = i1[y] * cells
                    const wy = w[y]
                    for (let x = 0; x < size; x++, at++) {
                        const x0 = i0[x]
                        const x1 = i1[x]
                        const wx = w[x]
                        const a = lattice[z0 + y0 + x0] * (1 - wx) + lattice[z0 + y0 + x1] * wx
                        const b = lattice[z0 + y1 + x0] * (1 - wx) + lattice[z0 + y1 + x1] * wx
                        const cc = lattice[z1 + y0 + x0] * (1 - wx) + lattice[z1 + y0 + x1] * wx
                        const d = lattice[z1 + y1 + x0] * (1 - wx) + lattice[z1 + y1 + x1] * wx
                        field[at] += amp * ((a * (1 - wy) + b * wy) * (1 - wz) + (cc * (1 - wy) + d * wy) * wz)
                    }
                }
            }
            total += amp
            amp *= 0.5
            cells *= 2
        }
        // Stretch to the full 8-bit range: fBm of value noise bunches round 0.5.
        let lo = Infinity
        let hi = -Infinity
        for (let i = 0; i < voxels; i++) {
            const value = field[i] / total
            if (value < lo) lo = value
            if (value > hi) hi = value
        }
        const scale = 255 / Math.max(1e-6, hi - lo)
        for (let i = 0; i < voxels; i++) data[i * 4 + c] = Math.round((field[i] / total - lo) * scale)
    }
    const volume = new THREE.Data3DTexture(data, size, size, size)
    volume.name = 'concrete-noise-volume'
    volume.format = THREE.RGBAFormat
    volume.type = THREE.UnsignedByteType
    volume.minFilter = volume.magFilter = THREE.LinearFilter
    volume.wrapS = volume.wrapT = volume.wrapR = THREE.RepeatWrapping
    volume.colorSpace = THREE.NoColorSpace
    volume.needsUpdate = true
    return volume
}

// ---------------------------------------------------------------------------------------------------------------
// The per-pixel graph
// ---------------------------------------------------------------------------------------------------------------

/** View-space normal from a height in meters (three's perturbNormalArb in real units). Fallback path only. */
const bumpFromHeight = Fn(([heightM]) => {
    const sx = positionView.dFdx()
    const sy = positionView.dFdy()
    const n = normalViewGeometry.normalize()
    const r1 = sy.cross(n)
    const r2 = n.cross(sx)
    const det = sx.dot(r1).mul(faceDirection)
    const grad = det.sign().mul(heightM.dFdx().mul(r1).add(heightM.dFdy().mul(r2)))
    return det.abs().mul(n).sub(grad).normalize()
})

/** Pillar grid pitch from the level data, so each pillar gets its own pour tint; day joints on the walls. */
function pourCells(layout) {
    const pitch = (axis, fallback) => {
        const values = [...new Set((layout?.pillars ?? []).map((p) => p?.pos?.[axis]).filter(Number.isFinite))]
        values.sort((a, b) => a - b)
        if (values.length < 2) return { step: fallback, origin: 0 }
        const step = values[1] - values[0]
        return step > 1 ? { step, origin: values[0] - step / 2 } : { step: fallback, origin: 0 }
    }
    return { x: pitch(0, 14), z: pitch(2, 21) }
}

/**
 * Build the color, roughness, height and wetness nodes of one concrete variant.
 *
 * @param {object} ctx
 * @param {object} tiles  { panel, micro, floor, volume } textures
 * @param {object} o      relief (1 = normal board marks), wetAll (0..1 soaked everywhere), floor (slab variant),
 *                        local (map in object space, no level-wide staining: for debris and movers), tone (rgb)
 */
function concreteNodes(ctx, tiles, o) {
    const low = (ctx.tier?.level ?? 1) === 0
    const p = (o.local ? positionLocal : positionWorld).toVar()
    const n = (o.local ? normalLocal : normalWorldGeometry).toVar()
    const dpdx = dFdx(p).toVar()
    const dpdy = dFdy(p).toVar()

    // Triplanar weights, sharpened so a chamfer shows two patterns for only a few degrees.
    const an = abs(n)
    const w6 = an.pow(6)
    const w = w6.div(w6.x.add(w6.y).add(w6.z).max(1e-5)).toVar()
    const wall = w.y.oneMinus().toVar()

    // The noise volume, twice: blotches, and stretched tall for anything that runs down a wall.
    const blot = texture3D(tiles.volume, p.mul(vec3(1 / 19, 1 / 23, 1 / 19))).toVar()
    const run = texture3D(tiles.volume, p.mul(vec3(1 / 2.9, 1 / 41, 1 / 2.9)).add(vec3(0.37, 0.11, 0.73))).toVar()

    // The pour a pixel belongs to: one pillar (or one wall bay), one 2.4 m lift.
    const cells = pourCells(ctx.layout)
    const cellX = floor(p.x.sub(cells.x.origin).div(cells.x.step)).toVar()
    const cellZ = floor(p.z.sub(cells.z.origin).div(cells.z.step)).toVar()
    const lift = floor(p.y.div(PANEL_M)).toVar()

    let heightM
    let roughness
    let albedo
    let rustMask = float(0)
    let mottle = blot.g
    let hollow = float(0)

    if (o.floor) {
        // A slab is seen from above: one projection. Saw-cut control joints every two panels give the scale.
        const fl = texture(tiles.floor, p.xz.div(FLOOR_M)).toVar()
        const mi = low ? vec4(0, 0, 1, 0.5) : texture(tiles.micro, p.xz.div(MICRO_M).add(vec2(0.31, 0.67))).toVar()
        const cut = fract(p.xz.div(PANEL_M * 2))
            .sub(0.5)
            .abs()
            .mul(PANEL_M * 2)
        const cutLine = smoothstep(0.004, 0.011, min(cut.x, cut.y)).oneMinus().mul(w.y).toVar()
        heightM = fl.r.add(mi.r).sub(cutLine.mul(0.5)).mul(HEIGHT_UNIT_M)
        roughness = fl.g.add(mi.g)
        albedo = fl.b.mul(mi.b).mul(cutLine.mul(0.55).oneMinus())
        hollow = fl.a
        mottle = mi.a
    } else {
        // Each lift of each pour slides its panel sideways by whole tie spacings: holes stay in line, boards
        // never repeat floor to floor or pillar to pillar. The uv jump sits on the cold joint (or a day joint),
        // and explicit gradients keep the mip choice clean across it.
        const liftRand = mx_cell_noise_float(vec3(lift.add(0.5), cellX.add(7.5), cellZ.add(3.5)))
        const slide = o.local ? float(0) : floor(liftRand.mul(4)).mul(TIE_U_M)
        const uvX = vec2(p.z.add(slide), p.y).div(PANEL_M)
        const uvZ = vec2(p.x.add(slide).add(TIE_U_M * 2), p.y).div(PANEL_M)
        const uvY = p.xz.div(PANEL_M)
        const gx = dpdx.div(PANEL_M)
        const gy = dpdy.div(PANEL_M)
        const panel = texture(tiles.panel, uvX)
            .grad(gx.zy, gy.zy)
            .mul(w.x)
            .add(texture(tiles.panel, uvY).grad(gx.xz, gy.xz).mul(w.y))
            .add(texture(tiles.panel, uvZ).grad(gx.xy, gy.xy).mul(w.z))
            .toVar()
        let micro = vec4(0, 0, 1, 0.5)
        if (!low) {
            micro = texture(tiles.micro, p.zy.div(MICRO_M))
                .mul(w.x)
                .add(texture(tiles.micro, p.xz.div(MICRO_M)).mul(w.y))
                .add(texture(tiles.micro, p.xy.div(MICRO_M)).mul(w.z))
                .toVar()
        }
        heightM = panel.r.mul(o.relief).add(micro.r).mul(HEIGHT_UNIT_M)
        roughness = panel.g.add(micro.g)
        albedo = mix(float(1), panel.b, Math.min(1.5, 0.75 + o.relief * 0.25)).mul(micro.b)
        rustMask = panel.a
        mottle = micro.a
    }

    let color = vec3(o.tone[0], o.tone[1], o.tone[2]).mul(albedo)
    let wet = float(o.wetAll)

    if (o.local) {
        // Debris and movers: no level-wide story, only a little blotching so chunks do not match.
        color = color.mul(blot.r.sub(0.5).mul(0.25).add(1))
    } else {
        const y = p.y
        // Per-pour tint: every lift of every pillar (and every wall bay) was a different truck of concrete.
        const pour = vec3(cellX.add(0.5), o.floor ? float(0.5) : lift.add(0.5), cellZ.add(0.5))
        const pourA = mx_cell_noise_float(pour)
        const pourB = mx_cell_noise_float(pour.add(vec3(31, 17, 5)))
        color = color.mul(
            pourA
                .sub(0.5)
                .mul(o.floor ? 0.08 : 0.2)
                .add(1),
        )
        color = color.mul(mix(vec3(1.035, 1.0, 0.95), vec3(0.96, 1.0, 1.045), pourB))

        // Large damp blotches and general grime, heavier toward the bottom of the hall.
        const grime = falloff(0, 16, y)
        const damp = smoothstep(0.52, 0.7, blot.r.mul(0.72).add(run.g.mul(0.28)).add(grime.mul(0.1))).toVar()
        color = color.mul(damp.mul(0.22).oneMinus()).mul(grime.mul(0.16).oneMinus())
        color = color.mul(blot.a.sub(0.5).mul(0.18).add(1))

        // Drips: dark wet runs down the walls where the ceiling leaks, fading with distance so they never alias.
        const far = falloff(50, 120, positionView.z.negate())
        const drip = smoothstep(0.6, 0.78, run.g)
            .mul(smoothstep(0.38, 0.6, blot.g))
            .mul(wall)
            .mul(far)
            .toVar()
        color = color.mul(drip.mul(0.34).oneMinus())

        // Efflorescence: lime washed out of the cold joints, white runs hanging below each one.
        const belowJointM = fract(y.div(PANEL_M)).oneMinus().mul(PANEL_M)
        const lime = smoothstep(0.55, 0.8, run.r)
            .mul(exp(belowJointM.mul(-1.5)))
            .mul(smoothstep(0.42, 0.62, blot.a))
            .mul(wall)
            .mul(far)
            .mul(o.floor ? 0 : 1)
            .toVar()
        color = mix(color, vec3(0.5, 0.49, 0.455), lime.mul(0.6))

        // Rust weeping from the ties, only in the bays where the steel was left in.
        const rust = rustMask.mul(smoothstep(0.52, 0.72, blot.a.add(run.a.sub(0.5).mul(0.5)))).toVar()
        color = mix(color, vec3(0.2, 0.075, 0.028), rust.mul(0.8))

        // Hairline cracks: the 127.5/255 iso-line of the noise (never a stored value, so never a plateau).
        const crackField = blot.b.sub(127.5 / 255).abs()
        const crackPx = fwidth(blot.b).max(1e-5)
        const crackWidth = max(float(0.0009), crackPx.mul(0.75))
        const crack = smoothstep(crackWidth.mul(0.35), crackWidth, crackField)
            .oneMinus()
            .mul(float(0.0009).div(crackPx).clamp(0, 1))
            .mul(smoothstep(0.56, 0.68, run.a.mul(0.35).add(blot.r.mul(0.65))))
            .toVar()
        const seep = falloff(0.0, 0.02, crackField)
            .mul(smoothstep(0.56, 0.68, blot.r))
            .mul(0.14)
        color = color.mul(crack.mul(0.7).oneMinus()).mul(seep.oneMinus())
        heightM = heightM.sub(crack.mul(0.0012))

        // Tide marks: the ragged levels the water has stood at. Darker below each, a scum line, salt under it.
        const ragged = blot.r.sub(0.5).mul(0.3).add(run.b.sub(0.5).mul(0.16)).toVar()
        const levels = Array.isArray(ctx.layout?.hall?.stainLevels) ? ctx.layout.hall.stainLevels : [1.5, 6, 14]
        const shades = [0.24, 0.17, 0.12]
        levels.slice(0, 3).forEach((level, i) => {
            // Standing water is dead level: the line barely wanders, its strength varies instead.
            const d = y.add(ragged.mul(0.14)).sub(level)
            const under = falloff(-0.06, 0.06, d)
            const scum = exp(d.div(0.05).pow(2).negate())
            const salt = smoothstep(-0.7, -0.03, d).mul(under).mul(run.r.mul(0.7).add(0.3))
            const hold = blot.a.mul(0.7).add(0.5).mul(wall)
            color = color.mul(under.mul(shades[i] ?? 0.08).oneMinus()).mul(scum.mul(0.38).mul(hold).oneMinus())
            color = mix(color, vec3(0.44, 0.43, 0.4), salt.mul(0.3).mul(wall))
        })

        // The waterline now: soaked concrete wicking up from the water, and algae holding on in the splash zone.
        const waterY = ctx.u?.waterLevel ?? float(ctx.layout?.hall?.waterLevel ?? 0.55)
        const above = y.sub(waterY).add(ragged.mul(1.2)).toVar()
        const soak = falloff(0.12, 1.0, above).toVar()
        const algae = falloff(0.02, 0.8, above.add(run.g.sub(0.5).mul(0.5)))
            .mul(smoothstep(0.25, 0.7, mottle.mul(0.2).add(blot.g.mul(0.45)).add(run.r.mul(0.35))))
            .toVar()
        color = mix(color, color.mul(vec3(0.34, 0.46, 0.22)).add(vec3(0.005, 0.01, 0.003)), algae.mul(0.8).mul(wall))
        color = color.mul(soak.mul(0.18).oneMinus())

        // Silt on anything that faces up: fine brown mud in the hollows, thicker where the water stands.
        if (o.floor) {
            const silt = smoothstep(0.25, 0.8, hollow.mul(0.6).add(blot.r.mul(0.35)).add(run.g.mul(0.25))).toVar()
            color = mix(color, vec3(0.105, 0.088, 0.066).mul(mottle.mul(0.5).add(0.75)), silt.mul(0.85))
            roughness = mix(roughness, float(0.55), silt.mul(0.8))
            heightM = mix(heightM, heightM.mul(0.25), silt)
        }

        wet = max(wet, max(soak, max(drip, damp.mul(0.45))))
        roughness = roughness.add(lime.mul(0.12)).add(rust.mul(0.08)).sub(algae.mul(0.3).mul(wall))
    }

    return { color, roughness: roughness.clamp(0.08, 1), heightM, wet: wet.clamp(0, 1) }
}

/** One finished material from ctx.api.surface, with bump and wetness applied here if the surface ignored them. */
function makeConcrete(ctx, tiles, name, o) {
    const nodes = concreteNodes(ctx, tiles, o)
    const spec = {
        name,
        color: nodes.color,
        roughness: nodes.roughness,
        metalness: 0,
        height: nodes.heightM.div(HEIGHT_RANGE_M).add(0.5).clamp(0, 1),
        bumpScale: HEIGHT_RANGE_M,
        // Sound concrete takes a third of the hall's damp; drips, blotches and the soaked base take all of it.
        wet: mix(float(o.dryShare), float(1), nodes.wet),
    }
    if (o.local) spec.space = 'local'
    const material = ctx.api.surface(spec)
    if (!material.normalNode) {
        // The skeleton's default surface: no height, no wetness. Do both here so the family still reads.
        const wet = nodes.wet.toVar()
        material.colorNode = nodes.color.mul(mix(float(1), float(0.6), wet))
        material.roughnessNode = mix(nodes.roughness, nodes.roughness.mul(0.42).add(0.06), wet)
        material.normalNode = bumpFromHeight(nodes.heightM)
    }
    material.name = name
    return material
}

export function register(ctx, add) {
    const tiles = {
        panel: bakeTile(ctx, 'concrete-panel', 1024, panelTile, { fallback: [0, 0.85, 1, 0] }),
        micro: bakeTile(ctx, 'concrete-micro', 512, microTile, { fallback: [0, 0, 1, 0.5] }),
        floor: bakeTile(ctx, 'concrete-floor', 512, floorTile, { fallback: [0, 0.7, 1, 0.5] }),
        volume: makeNoiseVolume(ctx, 64),
    }
    const base = { relief: 1, wetAll: 0, dryShare: 0.3, floor: false, local: false, tone: [0.36, 0.352, 0.335] }
    const variants = {
        concrete: base,
        'concrete-wet': { ...base, wetAll: 0.85, dryShare: 1 },
        // Stronger board marks for the pillars and feature walls.
        'concrete-board': { ...base, relief: 2.1, tone: [0.37, 0.36, 0.34] },
        // The slab: smoother, silted, mostly under water.
        'concrete-floor': { ...base, floor: true, dryShare: 1, tone: [0.28, 0.272, 0.255] },
        // Object space, no level-wide staining: rubble, chips and anything that moves.
        'concrete-debris': { ...base, local: true, dryShare: 0.6 },
    }
    for (const [name, options] of Object.entries(variants)) {
        // One variant failing to build must not cost the others.
        try {
            add(name, makeConcrete(ctx, tiles, name, options))
        } catch (error) {
            console.error(`[materials] ${name} failed`, error)
            ctx.toast?.(`Material ${name} failed to build: using a stand-in.`, 'warn')
        }
    }
}
