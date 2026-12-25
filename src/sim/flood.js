// The flood, as one small model that every feature reads the same way: where the water stands, where the bore
// is, and which lamps still have power. The director (src/game/director.js) writes it; nothing here has a clock.
//
// The state is three shared uniforms, so a shader and the CPU agree on it in the same frame:
//
//   ctx.u.waterLevel   meters: the standing water ahead of the bore, and everywhere when there is none
//   ctx.u.bore         vec4: x = z of the front on the hero aisle (it travels toward +Z, the entry end),
//                      y = how much higher the water stands behind it, z = height of the crest over that,
//                      w = 1 while the bore is in the hall, 0 otherwise (then x, y and z mean nothing)
//   ctx.u.blackout     vec4: x = lamps at a z below this are dead, y = meters the edge is soft over,
//                      z = radius around the lift inside which the lamps never die (0 = no such place),
//                      w = power of the lamps that still burn (1 = full, a brownout is less)
//
// The front is a parabola in plan: it leads on the hero aisle, where the water comes from, and lags toward the
// side walls. Behind it the level steps up over BORE_RAMP_M with a crest on the lip.
//
// A feature that has no ctx.u.bore (an older context in a test) reads still water: every function tolerates it.

import { exp, float, max, sin, smoothstep, vec2 } from 'three/tsl'

/** The front lags by this many meters for each square meter off the hero aisle: 9 m at the side walls. */
export const BORE_CURVE = 0.012
/** Length of the face, toe to lip. */
export const BORE_RAMP_M = 2.6
/** The crest stands this far behind the toe, and dies away over this length behind that. */
export const BORE_CREST_AT_M = 1.7
export const BORE_CREST_TAIL_M = 4.5

const axisOf = (ctx) => ctx.layout?.heart?.pos?.[0] ?? 0
const smooth01 = (x) => {
    const t = Math.min(1, Math.max(0, x))
    return t * t * (3 - 2 * t)
}

/** z of the bore's front at this x, or -Infinity when there is no bore. */
export function boreFrontZ(ctx, x) {
    const bore = ctx.u?.bore?.value
    if (!bore || bore.w < 0.5) return -Infinity
    const dx = x - axisOf(ctx)
    return bore.x - BORE_CURVE * dx * dx
}

/** Meters behind the front (negative ahead of it). -Infinity when there is no bore. */
export function boreBehindM(ctx, x, z) {
    return boreFrontZ(ctx, x) - z
}

/** Where the water surface is at (x, z), in meters: the standing level, and the bore where it has passed. */
export function waterLevelAt(ctx, x, z) {
    const level = ctx.u?.waterLevel?.value ?? ctx.layout?.hall?.waterLevel ?? 0.55
    const bore = ctx.u?.bore?.value
    if (!bore || bore.w < 0.5) return level
    const s = boreBehindM(ctx, x, z)
    if (!(s > 0)) return level
    const crest = smooth01(s / BORE_CREST_AT_M) * Math.exp(-Math.max(s - BORE_CREST_AT_M, 0) / BORE_CREST_TAIL_M)
    return level + bore.y * smooth01(s / BORE_RAMP_M) + bore.z * crest
}

/** 0..1: how much power the lamps at (x, z) have left. */
export function lampPowerAt(ctx, x, z) {
    const k = ctx.u?.blackout?.value
    if (!k) return 1
    const alive = smooth01((z - (k.x - k.y)) / Math.max(2 * k.y, 1e-3))
    let keep = 0
    const lift = ctx.layout?.lift?.pos
    if (lift && k.z > 0.01) keep = Math.min(1, Math.max(0, 2 - (2 * Math.hypot(x - lift[0], z - lift[2])) / k.z))
    return Math.max(alive, keep) * k.w
}

/**
 * The bore at a world position, as TSL nodes: { behind, rise, face, crest }.
 *   behind  meters behind the front (negative ahead of it)
 *   rise    meters the surface stands over ctx.u.waterLevel here, lumps included
 *   face    0..1 up the face, 1 everywhere behind it        crest   0..1, the lip
 * All of them are zero when there is no bore.
 */
export function boreNodes(ctx, wx, wz) {
    const bore = ctx.u.bore
    const dx = float(wx).sub(axisOf(ctx))
    const behind = bore.x.sub(dx.mul(dx).mul(BORE_CURVE)).sub(wz)
    const face = smoothstep(0, BORE_RAMP_M, behind).mul(bore.w)
    const crest = smoothstep(0, BORE_CREST_AT_M, behind)
        .mul(exp(max(behind.sub(BORE_CREST_AT_M), 0).div(-BORE_CREST_TAIL_M)))
        .mul(bore.w)
    // The lip is never level: two beats along the front, so it reads as heaving water and not as a moving step.
    const t = ctx.u.time
    const lumps = sin(float(wx).mul(0.55).add(t.mul(2.1)))
        .add(sin(float(wx).mul(1.27).sub(t.mul(3.4))).mul(0.6))
        .mul(0.22)
        .add(1)
    const rise = face.mul(bore.y).add(crest.mul(bore.z).mul(lumps))
    return { behind, rise, face, crest }
}

/** 0..1 as a TSL node: the power the lamps have left at a world position (see ctx.u.blackout). */
export function lampPowerNode(ctx, posW) {
    const k = ctx.u.blackout
    const z = posW.z
    const alive = smoothstep(k.x.sub(k.y), k.x.add(k.y), z)
    const lift = ctx.layout?.lift?.pos
    if (!lift) return alive.mul(k.w)
    const d = posW.xz.sub(vec2(lift[0], lift[2])).length()
    const keep = float(2)
        .sub(d.mul(2).div(max(k.z, 0.001)))
        .saturate()
    return max(alive, keep).mul(k.w)
}
