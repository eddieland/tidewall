// Lamp lenses: lamp-sodium, lamp-cyan, lamp-tube, lamp-tube-flicker, lamp-red, lamp-beacon.
//
// Units are scene-linear, pre-exposure (NOTES.md "Light units"): a lens peaks at 30 to 60 in its hot core and
// falls to 2 or 3 units of saturated hue at the rim. Bloom then has a shape to work with (a white-hot middle
// inside a colored ring) and no tone curve can flatten the whole lens to one white disc.
//
// Core and rim come from the facing ratio, so the look holds on any lens geometry the kit hands over, and the
// hot spot follows the eye the way a real diffuser's does. A fine prismatic ribbing in object space gives the
// lens something to read at 2 m and fades out before it can alias.
//
// Animation is a pure function of ctx.u.time and a per-instance seed (hash of instanceIndex, NOTES.md), built by
// lampLevelNode(kind, ctx, seed), which is exported so the light and fog owners can drive the lamp's light with
// the same signal as its lens. Colors match the lamp table in world/layout.js.
//
// Cost: no textures, about 40 ALU ops; the flicker hashes are three integer hashes per pixel. Lenses cover a
// fraction of a percent of the frame, so this is free on every tier.

import {
    cameraPosition,
    exp,
    float,
    floor,
    fract,
    hash,
    instanceIndex,
    mix,
    normalView,
    normalWorld,
    positionGeometry,
    positionViewDirection,
    positionWorld,
    select,
    sin,
    smoothstep,
    step,
    vec2,
    vec3,
} from 'three/tsl'

import { lampPowerNode } from '../../sim/flood.js'
import { makeSurface } from './metal.mat.js'

const TAU = Math.PI * 2

/** Lenses whose hot core holds off-axis (critic round 1: they read as flat stickers seen obliquely). */
const WIDE_PROFILE = new Set(['lamp-sodium', 'lamp-red', 'lamp-beacon'])

/**
 * Lens recipes. `rim` and `core` are linear radiance at the silhouette and facing the eye; `glass` is the unlit
 * lens (what you see when the lamp is off, or between the strikes of a failing tube).
 */
export const LAMPS = {
    'lamp-sodium': { rim: [3.2, 0.72, 0.05], core: [58, 31, 9], glass: [0.09, 0.05, 0.02], level: 'hid' },
    'lamp-cyan': { rim: [0.06, 1.9, 2.6], core: [10, 30, 36], glass: [0.02, 0.07, 0.08], level: 'hid' },
    'lamp-tube': { rim: [1.5, 2.6, 2.2], core: [26, 34, 30], glass: [0.5, 0.52, 0.5], level: 'steady' },
    'lamp-tube-flicker': { rim: [1.5, 2.6, 2.2], core: [26, 34, 30], glass: [0.5, 0.52, 0.5], level: 'failing' },
    'lamp-red': { rim: [2.6, 0.03, 0.01], core: [46, 4.6, 1.8], glass: [0.1, 0.01, 0.008], level: 'heartbeat' },
    'lamp-beacon': { rim: [3.0, 1.0, 0.03], core: [56, 27, 4], glass: [0.12, 0.06, 0.01], level: 'beacon' },
}

/** Rotating beacons turn at this rate with two opposed beams: 1.2 flashes a second (layout `pulse: 1.2`). */
export const BEACON_TURNS_PER_S = 0.6
/** The Heart's red lamps beat together at this rate (layout `pulse: 0.5`). */
export const HEARTBEAT_HZ = 0.5

/** 0..1, constant per instance, safe to read in the fragment stage. */
export function lampSeedNode() {
    return hash(instanceIndex.add(17)).toVarying('vLampSeed')
}

/** The beacon's beam direction in the XZ plane at the current time, as a vec2 node. */
export function beaconDirNode(ctx, seed) {
    const angle = ctx.u.time.mul(TAU * BEACON_TURNS_PER_S).add(seed.mul(TAU))
    return vec2(angle.cos(), angle.sin())
}

/**
 * Brightness multiplier of a lamp of this behavior, as a float node around 1.
 *   'steady'     1
 *   'hid'        discharge lamp shimmer: 3 percent at 2 to 4 Hz, each lamp on its own phase
 *   'failing'    a dying fluorescent: for about a second at a time it either holds, chatters at 30 Hz with
 *                uneven strikes, or sits nearly dark with its electrodes glowing and the odd failed strike
 *   'heartbeat'  lub-dub, the same phase on every lamp, harder as ctx.u.surge rises
 *   'beacon'     1: the sweep is directional and lives in the lens (see beaconDirNode)
 */
export function lampLevelNode(kind, ctx, seed) {
    const t = ctx.u.time
    if (kind === 'hid') {
        return sin(t.mul(seed.mul(2).add(2).mul(TAU)).add(seed.mul(40)))
            .mul(0.03)
            .add(1)
    }
    if (kind === 'failing') {
        const lane = floor(seed.mul(4096))
        // What the tube manages for this window. Windows are 0.6 to 1.1 s and never line up between tubes.
        const windowT = t.mul(seed.mul(0.8).add(0.9)).add(seed.mul(37))
        const slot = floor(windowT)
        const phase = fract(windowT)
        const mode = hash(slot.mul(7).add(lane))
        const tick = floor(t.mul(30))
        const r = hash(tick.mul(13).add(lane.mul(3)).add(slot))
        const r2 = hash(tick.mul(29).add(lane).add(101))
        // Holding: full output, with the strike overshoot as it catches.
        const hold = exp(phase.mul(-9)).mul(0.35).add(1)
        // Chattering: on for 58 percent of the 30 Hz ticks, every strike a different strength.
        const chatter = step(0.42, r).mul(r2.mul(0.7).add(0.5))
        // Nearly dead: a glow, and a failed strike on one tick in twelve, more often as the window runs out.
        const strike = step(float(0.93).sub(phase.mul(phase).mul(0.25)), r).mul(0.85)
        const dead = strike.add(0.04)
        return select(mode.lessThan(0.4), hold, select(mode.lessThan(0.78), chatter, dead))
    }
    if (kind === 'heartbeat') {
        const p = fract(t.mul(HEARTBEAT_HZ))
        const lub = exp(p.sub(0.1).div(0.045).pow2().negate())
        const dub = exp(p.sub(0.3).div(0.07).pow2().negate()).mul(0.65)
        return lub.add(dub).mul(ctx.u.surge.mul(0.6).add(0.85)).add(0.3)
    }
    return float(1)
}

function lens(ctx, name) {
    const recipe = LAMPS[name]
    const seed = lampSeedNode()
    const level = lampLevelNode(recipe.level, ctx, seed).toVar()

    // 1 where the lens faces the eye, 0 at its silhouette. The outer third of the radius stays at the rim's
    // few units of pure hue (which survives any tone curve); inside it the lens climbs steeply to the core.
    // Sodium, red and beacon lenses are mostly seen obliquely from the water, so their profile is wide: any view
    // within about 70 degrees of the lens axis keeps a hot center inside the saturated rim. Peaks are unchanged.
    const facing = positionViewDirection.dot(normalView).abs().saturate()
    const core = WIDE_PROFILE.has(name) ? smoothstep(0.15, 0.8, facing).pow(1.5) : smoothstep(0.5, 0.97, facing).pow(3)

    // Prismatic ribs every 9 mm along the lens's own Y; gone once a rib is under two pixels wide.
    const ribCoord = positionGeometry.y.mul(1 / 0.009)
    const ribFade = smoothstep(0.5, 0.12, ribCoord.fwidth())
    const ribs = sin(ribCoord.mul(TAU)).mul(0.5).add(0.5)
    const diffuser = mix(float(1), ribs.mul(0.42).add(0.72), ribFade)

    let glow = mix(vec3(...recipe.rim), vec3(...recipe.core), core).mul(diffuser)

    if (recipe.level === 'beacon') {
        // The reflector throws two opposed beams round the dome: the glass facing a beam lights up, and when
        // a beam points at the eye the whole lens goes off.
        const beam = beaconDirNode(ctx, seed)
        const side = normalWorld.xz.normalize().dot(beam).abs()
        const eye = cameraPosition.xz.sub(positionWorld.xz).normalize().dot(beam).abs()
        const sweep = side.pow(6).mul(0.55).add(eye.pow(24))
        glow = glow.mul(sweep.mul(1.05).add(0.045))
    } else if (recipe.level === 'failing') {
        // A struggling arc is pinker and its phosphor lags: tint the low end, never drop to pure black.
        const sick = smoothstep(0.6, 0.1, level)
        glow = mix(glow, vec3(22, 12, 10).mul(core.mul(0.6).add(0.4)), sick).mul(level)
    } else {
        glow = glow.mul(level)
    }

    // A lamp without power is dark glass (src/sim/flood.js); the last trace is the hot electrode.
    const power = lampPowerNode(ctx, positionWorld)
    glow = glow.mul(power.mul(power).mul(0.996).add(0.004))

    return makeSurface(ctx, {
        name,
        color: vec3(...recipe.glass),
        roughness: 0.22,
        metalness: 0,
        emissive: glow,
        wet: 0.25,
        space: 'local',
    })
}

export function register(ctx, add) {
    for (const name of Object.keys(LAMPS)) add(name, lens(ctx, name))
}
