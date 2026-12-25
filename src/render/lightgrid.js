// The light grid (NOTES.md D4): the GI cheat. At boot the level is voxelized from ctx.layout, every lamp is
// accumulated into the voxels it can see (inverse square, cone, a DDA ray through the occupancy for soft voxel
// shadows), the result is bounced a few times on a coarse copy of the grid, and it all lands in two 3D textures:
//
//   irradiance  RGBA16F  rgb = light from the lamps and their bounces, in scene units (a white diffuse surface
//                        facing the light reads rgb); a = the storm channel: how much light entering through the
//                        ceiling openings reaches this voxel, multiplied at runtime by the storm radiance uniform
//                        so a lightning flash lifts the whole hall, not only the floor under the grates
//   direction   RGBA8    xyz * 2 - 1 = the irradiance-weighted dominant direction toward the light; its length is
//                        how directional the light is here (1 = one lamp, 0 = bounce light from everywhere)
//
// Everything in the bake is typed arrays and plain loops: no per-voxel allocation, and the event loop gets a turn
// between slices so the boot screen keeps painting.

import { float, texture3D, uniform, vec3 } from 'three/tsl'
import * as THREE from 'three/webgpu'

import { lampPowerNode } from '../sim/flood.js'

/**
 * Scene units: a white surface 3 m from a sodium lamp of layout intensity 1 reads 1.0 (NOTES.md "Light units").
 * "Reads" is luminance: the layout's sodium color (1, 0.32, 0.04) has a luminance of 0.44, so every lamp color is
 * scaled by 1 / 0.44. Taking the red channel as the 1.0 left the hall two stops under and the pools unreadable
 * on wet concrete (albedo about 0.2).
 */
const LAMP_GAIN = 9 / 0.44
/** Softens the inverse square close to a fixture (the lens is not a point), in m². */
const LAMP_SOFT_M2 = 0.35
/** Fraction of a coned lamp's output that spills outside its cone (scatter inside the fixture). */
const CONE_SPILL = 0.035
/** Albedo of the world as the bounces see it: dark wet concrete and black water. */
const BOUNCE_ALBEDO = 0.35
const BOUNCE_COUNT = 3
const BOUNCE_BLUR_PASSES = 5
/** Artistic gain on the bounced light relative to the energy-conserving estimate. */
const BOUNCE_GAIN = 1.15
/** Edge of a coarse bounce cell, in m (the fine voxel size is rounded to an integer fraction of it). */
const COARSE_CELL_M = 3
/** The storm channel treats the lit patch under each ceiling opening as an upward emitter of this albedo. */
const STORM_PATCH_ALBEDO = 0.3
const STORM_RANGE_M = 34
/** Luminance the storm channel is assumed to have when weighing it against lamps for the dominant direction. */
const STORM_NOMINAL = 0.5

const LUMA_R = 0.2126
const LUMA_G = 0.7152
const LUMA_B = 0.0722

const pause = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Voxel edge by tier: the bake is O(lamps x voxels in range), so this is the knob for boot time and memory. */
export function gridVoxelM(tier) {
    if (tier?.gridVoxelM) return tier.gridVoxelM
    if (tier?.level >= 2) return 0.75
    if (tier?.level === 1) return 1
    return 1.5
}

/**
 * Bake the grid on the CPU. Pure data in, typed arrays out; no three.
 *
 * @param {object | null} layout world/layout.js data (null bakes an empty, dimly ambient grid)
 * @param {{ voxelM: number, stormDir: number[] }} options stormDir is the unit vector toward the storm light
 * @returns {Promise<object>} { nx, ny, nz, voxelM, min, max, irr: Float32Array rgba, dir: Float32Array xyz+pad,
 *     occupancy: Uint8Array, ms }
 */
export async function bakeLightGrid(layout, { voxelM, stormDir }) {
    const startMs = performance.now() // boot report only
    const hall = layout?.hall ?? { min: [-42, 0, -84], max: [42, 22, 84], waterLevel: 0.55 }
    const v = voxelM
    // Past the walls by a voxel or two, and far enough along Z to hold the Heart's cavity and the door vestibule.
    const min = [hall.min[0] - 1.5, hall.min[1] - 0.75, hall.min[2] - 6]
    const nx = Math.ceil((hall.max[0] + 1.5 - min[0]) / v)
    const ny = Math.ceil((hall.max[1] + 1.5 - min[1]) / v)
    const nz = Math.ceil((hall.max[2] + 6 - min[2]) / v)
    const max = [min[0] + nx * v, min[1] + ny * v, min[2] + nz * v]
    const n = nx * ny * nz
    const sx = 1
    const sy = nx
    const sz = nx * ny

    // --- Occupancy ---------------------------------------------------------------------------------------------
    const occ = new Uint8Array(n)
    const lo = [0, 0, 0]
    const hi = [0, 0, 0]
    const dims = [nx, ny, nz]

    function markBox(bmin, bmax) {
        // A beam, post or stair tread thinner than half a voxel on two axes would be fattened into a wall of
        // voxels: leave those out, they cast no shadow worth baking.
        let thinAxes = 0
        for (let a = 0; a < 3; a++) if (bmax[a] - bmin[a] < 0.6 * v) thinAxes++
        if (thinAxes >= 2) return
        for (let a = 0; a < 3; a++) {
            // Voxels whose center is inside the box; a slab thinner than a voxel still gets one layer.
            let i0 = Math.ceil((bmin[a] - min[a]) / v - 0.5)
            let i1 = Math.floor((bmax[a] - min[a]) / v - 0.5)
            if (i1 < i0) i0 = i1 = Math.floor(((bmin[a] + bmax[a]) * 0.5 - min[a]) / v)
            lo[a] = Math.max(0, i0)
            hi[a] = Math.min(dims[a] - 1, i1)
            if (hi[a] < lo[a]) return
        }
        for (let z = lo[2]; z <= hi[2]; z++) {
            for (let y = lo[1]; y <= hi[1]; y++) {
                const row = z * sz + y * sy
                for (let x = lo[0]; x <= hi[0]; x++) occ[row + x] = 1
            }
        }
    }

    for (const solid of layout?.solids ?? []) {
        if (solid?.min && solid?.max) markBox(solid.min, solid.max)
    }
    const pmin = [0, 0, 0]
    const pmax = [0, 0, 0]
    for (const pillar of layout?.pillars ?? []) {
        const [px, py, pz] = pillar.pos
        const [wx, wy, wz] = pillar.size
        pmin[0] = px - wx / 2
        pmin[1] = py
        pmin[2] = pz - wz / 2
        pmax[0] = px + wx / 2
        pmax[1] = py + wy
        pmax[2] = pz + wz / 2
        markBox(pmin, pmax)
    }

    // --- Direct light ------------------------------------------------------------------------------------------
    const irr = new Float32Array(n * 4) // r, g, b, storm
    const dir = new Float32Array(n * 4) // sum of luminance * direction (xyz), sum of luminance (w)

    // Amanatides-Woo walk from a voxel center toward a lamp, in voxel units. The last `skip` voxels before the
    // lamp are not tested, so a fixture bolted to a pillar is not shadowed by the voxel it sits in.
    function visible(px, py, pz, lx, ly, lz, skip) {
        const dx = lx - px
        const dy = ly - py
        const dz = lz - pz
        const len = Math.sqrt(dx * dx + dy * dy + dz * dz)
        const tEnd = len - skip
        if (tEnd <= 0) return true
        let ix = Math.floor(px)
        let iy = Math.floor(py)
        let iz = Math.floor(pz)
        const stepX = dx > 0 ? 1 : -1
        const stepY = dy > 0 ? 1 : -1
        const stepZ = dz > 0 ? 1 : -1
        const tDeltaX = dx !== 0 ? Math.abs(len / dx) : Infinity
        const tDeltaY = dy !== 0 ? Math.abs(len / dy) : Infinity
        const tDeltaZ = dz !== 0 ? Math.abs(len / dz) : Infinity
        let tMaxX = dx !== 0 ? (dx > 0 ? ix + 1 - px : px - ix) * tDeltaX : Infinity
        let tMaxY = dy !== 0 ? (dy > 0 ? iy + 1 - py : py - iy) * tDeltaY : Infinity
        let tMaxZ = dz !== 0 ? (dz > 0 ? iz + 1 - pz : pz - iz) * tDeltaZ : Infinity
        for (;;) {
            if (tMaxX < tMaxY && tMaxX < tMaxZ) {
                if (tMaxX >= tEnd) return true
                ix += stepX
                if (ix < 0 || ix >= nx) return true
                tMaxX += tDeltaX
            } else if (tMaxY < tMaxZ) {
                if (tMaxY >= tEnd) return true
                iy += stepY
                if (iy < 0 || iy >= ny) return true
                tMaxY += tDeltaY
            } else {
                if (tMaxZ >= tEnd) return true
                iz += stepZ
                if (iz < 0 || iz >= nz) return true
                tMaxZ += tDeltaZ
            }
            if (occ[iz * sz + iy * sy + ix] === 1) return false
        }
    }

    function solidAt(gx, gy, gz) {
        const ix = Math.floor(gx)
        const iy = Math.floor(gy)
        const iz = Math.floor(gz)
        if (ix < 0 || iy < 0 || iz < 0 || ix >= nx || iy >= ny || iz >= nz) return false
        return occ[iz * sz + iy * sy + ix] === 1
    }

    /**
     * One emitter into the grid. `channel` 0 adds color to rgb; 3 adds a scalar to the storm channel.
     * `lambert` makes it a flat patch facing `ddir` (cosine emission) and not a lamp with a cone.
     */
    function accumulate(pos, ddir, color, gain, rangeM, coneDeg, softM2, channel, lambert) {
        const lx = (pos[0] - min[0]) / v
        const ly = (pos[1] - min[1]) / v
        const lz = (pos[2] - min[2]) / v
        // Shadow rays aim at the fixture, unless the voxel it sits in is solid (a lamp bolted 0.45 m off a
        // pillar on a coarse grid): then they aim a little further along its beam, at the first open voxel.
        let tx = lx
        let ty = ly
        let tz = lz
        // A fixture inside an occupied voxel (a strip under a 0.4 m deck that fills one voxel layer, a lamp on a
        // bracket) emits from the nearest free voxel on the side its beam points to, and the occupied layer is
        // a wall toward the other side: blockAxis and blockSign say which half space gets nothing.
        let blockAxis = -1
        let blockSign = 0
        let blockPlane = 0
        if (solidAt(lx, ly, lz)) {
            let best = Infinity
            for (let side = 0; side < 6; side++) {
                const axis = side >> 1
                const sign = side & 1 ? 1 : -1
                const along = ddir[axis] * sign
                if (along < -0.3) continue
                const at = axis === 0 ? lx : axis === 1 ? ly : lz
                const cell = Math.floor(at)
                for (let step = 1; step <= 3; step++) {
                    const gx = axis === 0 ? cell + sign * step + 0.5 : lx
                    const gy = axis === 1 ? cell + sign * step + 0.5 : ly
                    const gz = axis === 2 ? cell + sign * step + 0.5 : lz
                    if (solidAt(gx, gy, gz)) continue
                    // Distance from the fixture to the free voxel's near face, less a bonus for facing it.
                    const face = sign > 0 ? cell + step : cell - step + 1
                    const score = Math.abs(face - at) - 0.5 * along
                    if (score < best) {
                        best = score
                        blockAxis = axis
                        blockSign = sign
                        blockPlane = face
                    }
                    break
                }
            }
            if (blockAxis === 0) tx = blockPlane + 0.3 * blockSign
            else if (blockAxis === 1) ty = blockPlane + 0.3 * blockSign
            else if (blockAxis === 2) tz = blockPlane + 0.3 * blockSign
        }
        for (let push = 0; push < 8 && solidAt(tx, ty, tz); push++) {
            tx += (ddir[0] * 0.3) / v
            ty += (ddir[1] * 0.3) / v
            tz += (ddir[2] * 0.3) / v
        }
        const r = rangeM / v
        const r2 = r * r
        const x0 = Math.max(0, Math.floor(lx - r))
        const x1 = Math.min(nx - 1, Math.ceil(lx + r))
        const y0 = Math.max(0, Math.floor(ly - r))
        const y1 = Math.min(ny - 1, Math.ceil(ly + r))
        const z0 = Math.max(0, Math.floor(lz - r))
        const z1 = Math.min(nz - 1, Math.ceil(lz + r))
        const half = ((coneDeg || 0) * Math.PI) / 360
        const coned = !lambert && coneDeg > 0 && coneDeg < 300
        const cosInner = Math.cos(half * 0.55)
        const cosOuter = Math.cos(Math.min(Math.PI, half * 1.12))
        const luma = channel === 3 ? STORM_NOMINAL : LUMA_R * color[0] + LUMA_G * color[1] + LUMA_B * color[2]
        const soft = softM2 / (v * v)
        const scale = gain / (v * v) // distances below are in voxels
        const cutoff = 0.0015 / Math.max(luma, 0.05)
        for (let z = z0; z <= z1; z++) {
            const cz = z + 0.5
            const dz = cz - lz
            for (let y = y0; y <= y1; y++) {
                const cy = y + 0.5
                const dy = cy - ly
                const row = z * sz + y * sy
                const dyz2 = dy * dy + dz * dz
                if (dyz2 > r2) continue
                for (let x = x0; x <= x1; x++) {
                    const i = row + x
                    if (occ[i] === 1) continue
                    const cx = x + 0.5
                    if (blockAxis >= 0) {
                        const c = blockAxis === 0 ? cx : blockAxis === 1 ? cy : cz
                        if ((c - blockPlane) * blockSign < 0) continue
                    }
                    const dx = cx - lx
                    const d2 = dx * dx + dyz2
                    if (d2 > r2) continue
                    const d = Math.sqrt(d2) + 1e-6
                    const cosA = (dx * ddir[0] + dy * ddir[1] + dz * ddir[2]) / d
                    let shape = 1
                    if (lambert) {
                        if (cosA <= 0.02) continue
                        shape = cosA
                    } else if (coned) {
                        let s = (cosA - cosOuter) / (cosInner - cosOuter)
                        s = s < 0 ? 0 : s > 1 ? 1 : s
                        shape = CONE_SPILL + (1 - CONE_SPILL) * s * s * (3 - 2 * s)
                    }
                    const w = 1 - (d2 / r2) * (d2 / r2)
                    const e = (scale * shape * w * w) / (d2 + soft)
                    if (e < cutoff) continue
                    if (!visible(cx, cy, cz, tx, ty, tz, 0.7)) continue
                    const o = i * 4
                    if (channel === 3) irr[o + 3] += e
                    else {
                        irr[o] += color[0] * e
                        irr[o + 1] += color[1] * e
                        irr[o + 2] += color[2] * e
                    }
                    const l = e * luma
                    dir[o] -= (dx / d) * l
                    dir[o + 1] -= (dy / d) * l
                    dir[o + 2] -= (dz / d) * l
                    dir[o + 3] += l
                }
            }
        }
    }

    let sliceMs = performance.now()
    const lamps = layout?.lamps ?? []
    for (const lamp of lamps) {
        if (!lamp?.pos || !lamp.color) continue
        // Flickering and pulsing lamps are baked at their time average.
        const duty = (1 - 0.4 * (lamp.flicker ?? 0)) * (lamp.pulse ? 0.75 : 1)
        const gain = (lamp.intensity ?? 1) * LAMP_GAIN * duty
        accumulate(
            lamp.pos,
            lamp.dir ?? [0, -1, 0],
            lamp.color,
            gain,
            lamp.range ?? 12,
            lamp.cone ?? 0,
            LAMP_SOFT_M2,
            0,
        )
        if (performance.now() - sliceMs > 24) {
            await pause()
            sliceMs = performance.now()
        }
    }

    // Storm light comes down through each ceiling opening along -stormDir and lights a patch of floor (or water).
    // That patch is what the rest of the hall sees, so the storm channel is a cosine emitter sitting on it.
    const waterY = hall.waterLevel ?? 0.55
    const up = [0, 1, 0]
    const white = [1, 1, 1]
    const patch = [0, 0, 0]
    for (const grate of layout?.grates ?? []) {
        if (!grate?.min || !grate.max) continue
        const top = grate.y ?? hall.max[1]
        const drop = (top - waterY) / Math.max(stormDir[1], 0.2)
        patch[0] = (grate.min[0] + grate.max[0]) / 2 - stormDir[0] * drop
        patch[1] = waterY + 0.4
        patch[2] = (grate.min[1] + grate.max[1]) / 2 - stormDir[2] * drop
        const areaM2 = (grate.max[0] - grate.min[0]) * (grate.max[1] - grate.min[1])
        const gain = (STORM_PATCH_ALBEDO * areaM2) / Math.PI
        accumulate(patch, up, white, gain, STORM_RANGE_M, 0, areaM2 / 4, 3, true)
        await pause()
    }

    // --- Bounces on a coarse grid ---------------------------------------------------------------------------------
    const f = Math.max(1, Math.round(COARSE_CELL_M / v))
    const mx = Math.ceil(nx / f)
    const my = Math.ceil(ny / f)
    const mz = Math.ceil(nz / f)
    const m = mx * my * mz
    const open = new Float32Array(m) // fraction of the cell that is air: how much bounce light it passes on
    const source = new Float32Array(m * 4)
    for (let z = 0; z < nz; z++) {
        const kz = Math.floor(z / f)
        for (let y = 0; y < ny; y++) {
            const ky = Math.floor(y / f)
            for (let x = 0; x < nx; x++) {
                const i = z * sz + y * sy + x
                if (occ[i] === 1) continue
                const k = (kz * my + ky) * mx + Math.floor(x / f)
                open[k] += 1
                const o = i * 4
                const q = k * 4
                source[q] += irr[o]
                source[q + 1] += irr[o + 1]
                source[q + 2] += irr[o + 2]
                source[q + 3] += irr[o + 3]
            }
        }
    }
    const cellVoxels = f * f * f
    for (let k = 0; k < m; k++) {
        const count = open[k]
        if (count > 0) for (let c = 0; c < 4; c++) source[k * 4 + c] /= count
        open[k] = Math.min(1, count / cellVoxels)
    }

    const bounce = new Float32Array(m * 4)
    let a = new Float32Array(m * 4)
    let b = new Float32Array(m * 4)
    a.set(source)
    const cx = 1
    const cy = mx
    const cz = mx * my
    for (let pass = 0; pass < BOUNCE_COUNT; pass++) {
        for (let k = 0; k < m * 4; k++) a[k] *= BOUNCE_ALBEDO
        for (let blur = 0; blur < BOUNCE_BLUR_PASSES; blur++) {
            for (let z = 0; z < mz; z++) {
                for (let y = 0; y < my; y++) {
                    for (let x = 0; x < mx; x++) {
                        const k = (z * my + y) * mx + x
                        const wx0 = x > 0 ? open[k - cx] : 0
                        const wx1 = x < mx - 1 ? open[k + cx] : 0
                        const wy0 = y > 0 ? open[k - cy] : 0
                        const wy1 = y < my - 1 ? open[k + cy] : 0
                        const wz0 = z > 0 ? open[k - cz] : 0
                        const wz1 = z < mz - 1 ? open[k + cz] : 0
                        // Light spreads sideways more readily than it climbs: most of it leaves a floor.
                        const total = 1.5 + wx0 + wx1 + wy0 + wy1 + wz0 + wz1
                        const q = k * 4
                        for (let c = 0; c < 4; c++) {
                            let s = a[q + c] * 1.5
                            if (wx0 > 0) s += a[q - 4 + c] * wx0
                            if (wx1 > 0) s += a[q + 4 + c] * wx1
                            if (wy0 > 0) s += a[q - cy * 4 + c] * wy0
                            if (wy1 > 0) s += a[q + cy * 4 + c] * wy1
                            if (wz0 > 0) s += a[q - cz * 4 + c] * wz0
                            if (wz1 > 0) s += a[q + cz * 4 + c] * wz1
                            b[q + c] = open[k] > 0 ? s / total : 0
                        }
                    }
                }
            }
            const swap = a
            a = b
            b = swap
        }
        for (let k = 0; k < m * 4; k++) bounce[k] += a[k]
    }
    await pause()

    // Add the bounce to the fine grid, trilinear from the coarse cells, plus the zone's faint ambient floor.
    const hallZone = (layout?.zones ?? []).find((zone) => zone?.name === 'hall')
    const ambient = hallZone?.ambient ?? (layout ? [0.012, 0.016, 0.022] : [0.14, 0.16, 0.2])
    for (let z = 0; z < nz; z++) {
        const gz = Math.min(Math.max((z + 0.5) / f - 0.5, 0), mz - 1)
        const z0 = Math.min(Math.floor(gz), mz - 2 < 0 ? 0 : mz - 2)
        const tz = mz > 1 ? gz - z0 : 0
        const zb = mz > 1 ? cz : 0
        for (let y = 0; y < ny; y++) {
            const gy = Math.min(Math.max((y + 0.5) / f - 0.5, 0), my - 1)
            const y0 = Math.min(Math.floor(gy), my - 2 < 0 ? 0 : my - 2)
            const ty = my > 1 ? gy - y0 : 0
            const yb = my > 1 ? cy : 0
            for (let x = 0; x < nx; x++) {
                const i = z * sz + y * sy + x
                if (occ[i] === 1) continue
                const gx = Math.min(Math.max((x + 0.5) / f - 0.5, 0), mx - 1)
                const x0 = Math.min(Math.floor(gx), mx - 2 < 0 ? 0 : mx - 2)
                const tx = mx > 1 ? gx - x0 : 0
                const xb = mx > 1 ? 4 : 0
                const k = ((z0 * my + y0) * mx + x0) * 4
                const o = i * 4
                for (let c = 0; c < 4; c++) {
                    const c00 = bounce[k + c] * (1 - tx) + bounce[k + xb + c] * tx
                    const c10 = bounce[k + yb * 4 + c] * (1 - tx) + bounce[k + yb * 4 + xb + c] * tx
                    const c01 = bounce[k + zb * 4 + c] * (1 - tx) + bounce[k + zb * 4 + xb + c] * tx
                    const c11 = bounce[k + (zb + yb) * 4 + c] * (1 - tx) + bounce[k + (zb + yb) * 4 + xb + c] * tx
                    const value = (c00 * (1 - ty) + c10 * ty) * (1 - tz) + (c01 * (1 - ty) + c11 * ty) * tz
                    irr[o + c] += value * BOUNCE_GAIN + (c < 3 ? ambient[c] : 0)
                }
            }
        }
        if (performance.now() - sliceMs > 24) {
            await pause()
            sliceMs = performance.now()
        }
    }

    // --- Smooth, then bleed into the solids ---------------------------------------------------------------------
    // One relaxation pass among open voxels rounds off the stair steps of the binary shadow test. Then two passes
    // copy the light into the first voxels inside every solid, so a trilinear tap at a surface never blends with
    // the black inside a wall.
    const tmpIrr = new Float32Array(n * 4)
    const tmpDir = new Float32Array(n * 4)
    const state = new Uint8Array(n) // 1 = holds light (open, or filled by an earlier bleed pass), 2 = filled now
    for (let i = 0; i < n; i++) state[i] = occ[i] === 1 ? 0 : 1

    function relax(fill) {
        for (let z = 0; z < nz; z++) {
            for (let y = 0; y < ny; y++) {
                for (let x = 0; x < nx; x++) {
                    const i = z * sz + y * sy + x
                    const o = i * 4
                    const mine = state[i] === 1
                    if (mine === fill) {
                        if (mine) {
                            for (let c = 0; c < 4; c++) {
                                tmpIrr[o + c] = irr[o + c]
                                tmpDir[o + c] = dir[o + c]
                            }
                        }
                        continue
                    }
                    let weight = fill ? 0 : 2
                    let r = 0
                    let g = 0
                    let bl = 0
                    let s = 0
                    let dx = 0
                    let dy = 0
                    let dz = 0
                    if (!fill) {
                        r = irr[o] * 2
                        g = irr[o + 1] * 2
                        bl = irr[o + 2] * 2
                        s = irr[o + 3] * 2
                        dx = dir[o] * 2
                        dy = dir[o + 1] * 2
                        dz = dir[o + 2] * 2
                    }
                    for (let side = 0; side < 6; side++) {
                        let j = -1
                        if (side === 0) j = x > 0 ? i - sx : -1
                        else if (side === 1) j = x < nx - 1 ? i + sx : -1
                        else if (side === 2) j = y > 0 ? i - sy : -1
                        else if (side === 3) j = y < ny - 1 ? i + sy : -1
                        else if (side === 4) j = z > 0 ? i - sz : -1
                        else j = z < nz - 1 ? i + sz : -1
                        if (j < 0 || state[j] !== 1) continue
                        const q = j * 4
                        r += irr[q]
                        g += irr[q + 1]
                        bl += irr[q + 2]
                        s += irr[q + 3]
                        dx += dir[q]
                        dy += dir[q + 1]
                        dz += dir[q + 2]
                        weight += 1
                    }
                    if (weight === 0) continue
                    const inv = 1 / weight
                    tmpIrr[o] = r * inv
                    tmpIrr[o + 1] = g * inv
                    tmpIrr[o + 2] = bl * inv
                    tmpIrr[o + 3] = s * inv
                    tmpDir[o] = dx * inv
                    tmpDir[o + 1] = dy * inv
                    tmpDir[o + 2] = dz * inv
                    if (fill) state[i] = 2
                }
            }
        }
        irr.set(tmpIrr)
        dir.set(tmpDir)
        if (fill) for (let i = 0; i < n; i++) if (state[i] === 2) state[i] = 1
    }

    relax(false)
    await pause()
    relax(true)
    await pause()
    relax(true)

    // The direction was carried as a luminance-weighted sum of the direct light. Dividing by the total luminance
    // (bounces included) makes its length the directionality: 1 under one lamp, near 0 in bounce light.
    for (let i = 0; i < n; i++) {
        const o = i * 4
        const total = LUMA_R * irr[o] + LUMA_G * irr[o + 1] + LUMA_B * irr[o + 2] + STORM_NOMINAL * irr[o + 3] + 1e-5
        dir[o] /= total
        dir[o + 1] /= total
        dir[o + 2] /= total
    }

    return { nx, ny, nz, voxelM: v, min, max, irr, dir, occupancy: occ, ms: performance.now() - startMs }
}

/**
 * Bake the grid for ctx.layout and wrap it for the GPU and for gameplay.
 *
 * @returns {Promise<object>} what the shading feature publishes as ctx.api.lightgrid, plus `uniforms`
 *     ({ storm: vec3 radiance the storm channel is multiplied by, gain: float master gain }) and `stats`
 */
export async function createLightGrid(ctx) {
    const stormDir = ctx.u.lightningDir.value.toArray()
    const baked = await bakeLightGrid(ctx.layout, { voxelM: gridVoxelM(ctx.tier), stormDir })
    const { nx, ny, nz, irr, dir, min, max, voxelM } = baked
    const n = nx * ny * nz

    // Half floats: three linear-filters RGBA16F on both backends without the float32-filterable feature.
    const irrHalf = new Uint16Array(n * 4)
    for (let i = 0; i < n * 4; i++) irrHalf[i] = THREE.DataUtils.toHalfFloat(Math.min(irr[i], 60000))
    const dirBytes = new Uint8Array(n * 4)
    for (let i = 0; i < n; i++) {
        const o = i * 4
        let x = dir[o]
        let y = dir[o + 1]
        let z = dir[o + 2]
        const length = Math.hypot(x, y, z)
        if (length > 1) {
            x /= length
            y /= length
            z /= length
        }
        dirBytes[o] = Math.round((x * 0.5 + 0.5) * 255)
        dirBytes[o + 1] = Math.round((y * 0.5 + 0.5) * 255)
        dirBytes[o + 2] = Math.round((z * 0.5 + 0.5) * 255)
        dirBytes[o + 3] = 255
    }

    const make = (name, data, type) => {
        const tex = new THREE.Data3DTexture(data, nx, ny, nz)
        tex.name = name
        tex.format = THREE.RGBAFormat
        tex.type = type
        tex.minFilter = tex.magFilter = THREE.LinearFilter
        tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping
        tex.generateMipmaps = false
        tex.colorSpace = THREE.NoColorSpace
        tex.needsUpdate = true
        return tex
    }
    const irradianceTex = make('lightgrid-irradiance', irrHalf, THREE.HalfFloatType)
    const directionTex = make('lightgrid-direction', dirBytes, THREE.UnsignedByteType)

    const uMin = uniform(new THREE.Vector3(min[0], min[1], min[2])).setName('uGridMin')
    const uInvSize = uniform(
        new THREE.Vector3(1 / (max[0] - min[0]), 1 / (max[1] - min[1]), 1 / (max[2] - min[2])),
    ).setName('uGridInvSize')
    const uStorm = uniform(new THREE.Vector3(0.2, 0.3, 0.5)).setName('uGridStorm')
    const uGain = uniform(1).setName('uGridGain')
    // Sample a little off the surface, along its normal: the voxel in front of a wall, not the wall.
    const biasM = voxelM * 0.6

    const toUvw = (posW) => posW.sub(uMin).mul(uInvSize)
    // Level 0 on purpose: there are no mips, and an explicit level is legal inside loops and in the vertex stage.
    // The lamps are baked, but their power is not: the flood model says which of them still burn at this place
    // (src/sim/flood.js), so a row can go dark without a second texture. The storm channel is daylight's own.
    const tapIrradiance = (uvw, posW) => {
        const texel = texture3D(irradianceTex, uvw).level(0)
        return texel.rgb.mul(lampPowerNode(ctx, posW)).add(uStorm.mul(texel.a)).mul(uGain)
    }

    const scratch = [0, 0, 0]

    return {
        /**
         * Irradiance and dominant light direction at a world position. Pass the surface normal to lift the tap
         * out of the wall. `irradiance` is in scene units (what a white surface facing the light reads);
         * `dir` is the world-space direction toward the light, its length the directionality in 0..1.
         */
        sample(posW, nrmW) {
            const uvw = toUvw(nrmW ? posW.add(vec3(nrmW).mul(biasM)) : posW)
            return {
                irradiance: tapIrradiance(uvw, posW),
                dir: texture3D(directionTex, uvw).level(0).xyz.mul(2).sub(1),
            }
        },
        /** Isotropic irradiance for the fog march and for particles: one tap, legal inside a Loop. */
        sampleFog(posW) {
            return tapIrradiance(toUvw(posW), posW)
        },
        /**
         * The lamp light at a point, on the CPU (trilinear, storm channel left out). Returns a shared scratch
         * array: read it before the next call, do not keep it.
         */
        cpuSample(x, y, z) {
            const gx = Math.min(Math.max((x - min[0]) / voxelM - 0.5, 0), nx - 1.001)
            const gy = Math.min(Math.max((y - min[1]) / voxelM - 0.5, 0), ny - 1.001)
            const gz = Math.min(Math.max((z - min[2]) / voxelM - 0.5, 0), nz - 1.001)
            const x0 = Math.floor(gx)
            const y0 = Math.floor(gy)
            const z0 = Math.floor(gz)
            const tx = gx - x0
            const ty = gy - y0
            const tz = gz - z0
            const base = ((z0 * ny + y0) * nx + x0) * 4
            const dy = nx * 4
            const dz = nx * ny * 4
            for (let c = 0; c < 3; c++) {
                const k = base + c
                const c00 = irr[k] * (1 - tx) + irr[k + 4] * tx
                const c10 = irr[k + dy] * (1 - tx) + irr[k + dy + 4] * tx
                const c01 = irr[k + dz] * (1 - tx) + irr[k + dz + 4] * tx
                const c11 = irr[k + dz + dy] * (1 - tx) + irr[k + dz + dy + 4] * tx
                scratch[c] = (c00 * (1 - ty) + c10 * ty) * (1 - tz) + (c01 * (1 - ty) + c11 * ty) * tz
            }
            return scratch
        },
        bounds: { min, max, voxelM, size: [nx, ny, nz] },
        textures: { irradiance: irradianceTex, direction: directionTex },
        uniforms: { storm: uStorm, gain: uGain, min: uMin, invSize: uInvSize },
        biasM: float(biasM),
        stats: { voxels: n, bakeMs: Math.round(baked.ms), bytes: n * 12 },
    }
}
