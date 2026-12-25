// The storm sky, the lightning director and the sky environment (feature 'sky').
//
// Sky: two cloud decks on a curved dome, drawn by one far sphere after the opaque world (so indoors it shades
// only the pixels seen through a grate). Each deck is a domain-warped lookup into one small noise tile baked on
// the CPU at load: a slow, thick upper deck that the hidden moon lights from behind (thin cloud is bright), and a
// fast, ragged lower scud that stays almost black, so the two read as layers and not as noise. A flash lights
// the upper deck from inside around the strike, and the scud turns into hard silhouettes for a few frames.
//
// Lightning: a deterministic schedule that is a pure function of ctx.time.t (a capture that starts at t = 30
// lands in the same strike as a play session that reached it). It drives ctx.u.lightning and emits 'lightning'.
// ctx.u.lightningDir is never written here (NOTES.md): the strike only wanders a little around it in the sky.
//
// Flash safety (research/art-direction.md 4.5, after WCAG 2.3.1): every rise is ramped over at least 30 ms; a
// strike has at most two deep pulses (the stroke and one re-strike); its other pulses are shoulders that stall
// the decay and never lift the envelope by more than 8 percent of the peak; two strikes never start within one
// second of each other. "Reduce flashes" (prefers-reduced-motion, ?flashes=reduced or setReducedFlashes) keeps
// one pulse at half amplitude.
//
// Environment: a PMREM baked from a tiny scene holding the same sky plus a stand-in for the hall (a cold opening
// overhead, a few sodium pools, black water) blended by setIndoor, so wet metal has something to reflect.
// A flash scales scene.environmentIntensity; the PMREM is re-baked only when dawn, storm or indoor move.

import {
    Fn,
    abs,
    cameraFar,
    cameraPosition,
    dot,
    exp,
    float,
    max,
    mix,
    positionGeometry,
    pow,
    smoothstep,
    texture,
    uniform,
    vec2,
    vec3,
    vec4,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

// ---------------------------------------------------------------------------------------------------------
// Lightning schedule

const MAX_STRIKES = 512
const MANUAL = MAX_STRIKES // one extra slot for ctx.api.sky.strike()
const MAX_PULSES = 4
const MIN_RISE_S = 0.03 // flash safety: no rise faster than this
const SHOULDER_LIFT = 0.08 // a shoulder pulse may lift the envelope by this fraction of the strike's power
const MIN_STRIKE_SPACING_S = 1.0
const FIRST_STRIKE_S = 9.5 // the t = 0 and t = 6 capture shots stay clear of a flash, even with many frames
const HERO_STRIKE_S = 29.86 // 'hall-lightning': strong for t in [29.9, 30.3] (src/world/shots.js)
const DOME_CURVE = 0.12 // the cloud plane bends down to meet the horizon: p = dir.xz / (dir.y + DOME_CURVE)
const THUNDER_NEAR_M = 350
const THUNDER_FAR_M = 2900

export function createSchedule(ctx) {
    const slots = MAX_STRIKES + 1
    const start = new Float64Array(slots)
    const power = new Float32Array(slots)
    const durationS = new Float32Array(slots)
    const pulseCount = new Uint8Array(slots)
    const mainPulse = new Uint8Array(slots)
    const offsetS = new Float32Array(slots * MAX_PULSES)
    const amp = new Float32Array(slots * MAX_PULSES)
    const riseS = new Float32Array(slots * MAX_PULSES)
    const tauS = new Float32Array(slots * MAX_PULSES)
    const planeX = new Float32Array(slots)
    const planeZ = new Float32Array(slots)
    const dirX = new Float32Array(slots)
    const dirY = new Float32Array(slots)
    const dirZ = new Float32Array(slots)
    const distanceM = new Float32Array(slots)

    const rng = ctx.rng(0x57ee1)
    const manualRng = ctx.rng(0xb017)
    const storm = ctx.u.lightningDir.value
    const homeX = storm.x / (storm.y + DOME_CURVE)
    const homeZ = storm.z / (storm.y + DOME_CURVE)

    function pulseAt(slot, j, tau) {
        const k = slot * MAX_PULSES + j
        const x = tau - offsetS[k]
        if (x <= 0) return 0
        if (x < riseS[k]) {
            const s = x / riseS[k]
            return amp[k] * s * s * (3 - 2 * s)
        }
        return amp[k] * Math.exp(-(x - riseS[k]) / tauS[k])
    }

    /** Envelope of one strike, tau seconds after its start. `reduced` keeps the main pulse at half amplitude. */
    function envelope(slot, tau, reduced) {
        const dur = durationS[slot]
        if (tau <= 0 || tau >= dur) return 0
        let value = 0
        if (reduced) value = 0.5 * pulseAt(slot, mainPulse[slot], tau)
        else for (let j = 0; j < pulseCount[slot]; j++) value = Math.max(value, pulseAt(slot, j, tau))
        const fade = Math.min(1, (dur - tau) / 0.15)
        return value * fade * fade * (3 - 2 * fade)
    }

    function setPulse(slot, j, offset, amplitude, rise, tau) {
        const k = slot * MAX_PULSES + j
        offsetS[k] = offset
        amp[k] = amplitude
        riseS[k] = Math.max(MIN_RISE_S, rise)
        tauS[k] = tau
    }

    /** Pulse j as a shoulder: it stalls the decay of pulses 0..j-1 and lifts it by at most SHOULDER_LIFT. */
    function setShoulder(slot, j, offset, tau) {
        const count = pulseCount[slot]
        pulseCount[slot] = j
        durationS[slot] = 10 // open while the shoulder is fitted against the envelope so far
        const under = envelope(slot, offset + MIN_RISE_S, false)
        pulseCount[slot] = count
        setPulse(slot, j, offset, under + SHOULDER_LIFT * power[slot], MIN_RISE_S, tau)
    }

    /** Where in the sky the strike sits: a short walk from the constant storm direction, and the unit vector. */
    function place(slot, r, strikePower) {
        const angle = r() * Math.PI * 2
        const reach = 0.12 + 0.3 * r()
        planeX[slot] = homeX + Math.cos(angle) * reach
        planeZ[slot] = homeZ + Math.sin(angle) * reach
        // Invert p = dir.xz / (dir.y + DOME_CURVE) for the unit direction.
        const s2 = planeX[slot] * planeX[slot] + planeZ[slot] * planeZ[slot]
        const a = s2 + 1
        const b = 2 * DOME_CURVE * s2
        const c = DOME_CURVE * DOME_CURVE * s2 - 1
        const y = (-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a)
        dirX[slot] = planeX[slot] * (y + DOME_CURVE)
        dirY[slot] = y
        dirZ[slot] = planeZ[slot] * (y + DOME_CURVE)
        // Louder strikes are the near ones: thunder follows at 2.9 s per km (art-direction.md section 5).
        const near = Math.min(1, Math.max(0, (strikePower - 0.6) / 0.7))
        distanceM[slot] = THUNDER_FAR_M + (THUNDER_NEAR_M - THUNDER_FAR_M) * near + 250 * r()
    }

    /** A random strike: the stroke, one re-strike, then up to two shoulders that stall the decay. */
    function fill(slot, startS, strikePower, r) {
        start[slot] = startS
        power[slot] = strikePower
        const count = 2 + Math.min(2, Math.floor(r() * 3))
        pulseCount[slot] = count
        // Either the first stroke is the big one, or a weaker leader comes first.
        const leaderFirst = r() < 0.45
        setPulse(slot, 0, 0, strikePower * (leaderFirst ? 0.45 + 0.25 * r() : 1), 0.03 + 0.015 * r(), 0.05 + 0.04 * r())
        let at = 0.11 + 0.09 * r()
        setPulse(slot, 1, at, strikePower * (leaderFirst ? 1 : 0.5 + 0.35 * r()), 0.03 + 0.01 * r(), 0.06 + 0.06 * r())
        mainPulse[slot] = leaderFirst ? 1 : 0
        for (let j = 2; j < count; j++) {
            at += 0.07 + 0.05 * r()
            setShoulder(slot, j, at, 0.05 + 0.04 * r())
        }
        const last = slot * MAX_PULSES + count - 1
        durationS[slot] = Math.min(0.62, Math.max(0.3, offsetS[last] + riseS[last] + 2.6 * tauS[last]))
        place(slot, r, strikePower)
    }

    // The schedule. Two early strikes, the hero strike of the 'hall-lightning' shot, then one every 7 to 16 s.
    fill(0, FIRST_STRIKE_S + 2 * rng(), 0.75 + 0.3 * rng(), rng)
    fill(1, 19 + 2.5 * rng(), 0.7 + 0.4 * rng(), rng)
    // The hero: a leader at 29.90, the main stroke at 30.04 and two shoulders. A long continuing current holds
    // it above 0.5 from 29.9 to 30.3, which is longer than a random strike lasts.
    start[2] = HERO_STRIKE_S
    power[2] = 1.3
    pulseCount[2] = 4
    mainPulse[2] = 1
    setPulse(2, 0, 0, 0.9, 0.04, 0.2)
    setPulse(2, 1, 0.14, 1.3, 0.04, 0.3)
    setShoulder(2, 2, 0.3, 0.3)
    setShoulder(2, 3, 0.42, 0.32)
    durationS[2] = 0.95
    place(2, rng, 1.3)
    distanceM[2] = 300
    for (let i = 3; i < MAX_STRIKES; i++) {
        const u = rng()
        fill(i, start[i - 1] + 7 + 9 * rng(), 0.6 + 0.7 * u * u, rng)
    }
    start[MANUAL] = -1e9
    durationS[MANUAL] = 0
    const periodS = start[MAX_STRIKES - 1] + 12

    let cursor = 0
    /** Index of the last scheduled strike that started at or before local time t. -1 before the first. */
    function seek(t) {
        while (cursor + 1 < MAX_STRIKES && start[cursor + 1] <= t) cursor++
        while (cursor > 0 && start[cursor] > t) cursor--
        return start[cursor] <= t ? cursor : -1
    }

    return {
        start,
        power,
        durationS,
        planeX,
        planeZ,
        dirX,
        dirY,
        dirZ,
        distanceM,
        periodS,
        envelope,
        seek,
        /** Queue a manual strike no closer than one second to the strike before it. Returns its start time. */
        strike(strikePower, tLocal) {
            const i = seek(tLocal)
            let at = tLocal
            if (i >= 0) at = Math.max(at, start[i] + MIN_STRIKE_SPACING_S)
            at = Math.max(at, start[MANUAL] + MIN_STRIKE_SPACING_S)
            fill(MANUAL, at, Math.min(1.5, Math.max(0.2, strikePower)), manualRng)
            return at
        },
        /** A scheduled strike that would start within a second of the manual one gives way to it. */
        suppressed: (i) => Math.abs(start[i] - start[MANUAL]) < MIN_STRIKE_SPACING_S,
    }
}

// ---------------------------------------------------------------------------------------------------------
// Noise tile

/** Tileable gradient-noise fbm in [0, 1], `period` lattice cells across the tile at the first octave. */
function fbmChannel(out, channel, size, rng, period, octaves, ridged) {
    const field = new Float32Array(size * size)
    let amplitude = 1
    let cells = period
    for (let o = 0; o < octaves && cells <= size / 2; o++) {
        const gx = new Float32Array(cells * cells)
        const gy = new Float32Array(cells * cells)
        for (let i = 0; i < gx.length; i++) {
            const a = rng() * Math.PI * 2
            gx[i] = Math.cos(a)
            gy[i] = Math.sin(a)
        }
        const scale = cells / size
        for (let y = 0; y < size; y++) {
            const fy = y * scale
            const y0 = Math.floor(fy)
            const ty = fy - y0
            const y1 = (y0 + 1) % cells
            const wy = ty * ty * ty * (ty * (ty * 6 - 15) + 10)
            for (let x = 0; x < size; x++) {
                const fx = x * scale
                const x0 = Math.floor(fx)
                const tx = fx - x0
                const x1 = (x0 + 1) % cells
                const wx = tx * tx * tx * (tx * (tx * 6 - 15) + 10)
                const i00 = y0 * cells + x0
                const i10 = y0 * cells + x1
                const i01 = y1 * cells + x0
                const i11 = y1 * cells + x1
                const n00 = gx[i00] * tx + gy[i00] * ty
                const n10 = gx[i10] * (tx - 1) + gy[i10] * ty
                const n01 = gx[i01] * tx + gy[i01] * (ty - 1)
                const n11 = gx[i11] * (tx - 1) + gy[i11] * (ty - 1)
                const top = n00 + (n10 - n00) * wx
                const bottom = n01 + (n11 - n01) * wx
                const n = top + (bottom - top) * wy
                field[y * size + x] += amplitude * (ridged ? 0.5 - Math.abs(n) * 1.6 : n)
            }
        }
        amplitude *= 0.52
        cells *= 2
    }
    let lo = Infinity
    let hi = -Infinity
    for (let i = 0; i < field.length; i++) {
        if (field[i] < lo) lo = field[i]
        if (field[i] > hi) hi = field[i]
    }
    const k = 255 / (hi - lo)
    for (let i = 0; i < field.length; i++) out[i * 4 + channel] = Math.round((field[i] - lo) * k)
}

/** r: billowing base shape · g: ridged wisps · b: slow warp field · a: fine erosion. Mipmapped, repeating. */
function bakeNoiseTile(ctx, size) {
    const data = new Uint8Array(size * size * 4)
    const rng = ctx.rng(0xc10d5)
    fbmChannel(data, 0, size, rng, 4, 6, false)
    fbmChannel(data, 1, size, rng, 8, 5, true)
    fbmChannel(data, 2, size, rng, 3, 4, false)
    fbmChannel(data, 3, size, rng, 16, 4, false)
    const tile = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType)
    tile.name = 'sky-noise-tile'
    tile.wrapS = tile.wrapT = THREE.RepeatWrapping
    tile.magFilter = THREE.LinearFilter
    tile.minFilter = THREE.LinearMipmapLinearFilter
    tile.generateMipmaps = true
    tile.colorSpace = THREE.NoColorSpace
    tile.needsUpdate = true
    return tile
}

// ---------------------------------------------------------------------------------------------------------
// Sky shading

const WIND = new THREE.Vector2(-0.81, -0.59) // the way the decks travel; the rain leans the same way
const MOON_DIR = new THREE.Vector3(-0.42, 0.58, -0.7).normalize()
const MOON_FLAT = new THREE.Vector2(MOON_DIR.x, MOON_DIR.z).normalize()
const CITY_DIR = new THREE.Vector2(0.62, -0.78) // the port's sodium glow under the cloud, far behind the Heart
const DAWN_DIR = new THREE.Vector3(-0.42, 0.075, 0.9).normalize() // where the cloud breaks in the last act

function buildSky(ctx, tile, u) {
    const noise = (uv) => texture(tile, uv)

    /**
     * Sky radiance (scene-linear, pre-exposure) for a unit direction. `flash` is the lightning envelope: the
     * dome passes ctx.u.lightning, the environment bake passes 0 and scales the whole PMREM instead.
     */
    const skyColor = Fn(([dir, flash]) => {
        const up = dir.y
        const p = dir.xz.div(max(up, 0).add(DOME_CURVE))
        const wind = vec2(WIND.x, WIND.y)
        const t = ctx.u.time.mul(u.storm.mul(0.55).add(0.45))
        const dawn = u.dawn
        const calm = u.storm.oneMinus()

        // Upper deck: slow and thick. Thin places are bright (the moon is behind it), thick places are dark,
        // and a second lookup a step toward the moon gives the billows a lit side.
        const uvU = p.mul(0.085).add(wind.mul(t.mul(0.0042)))
        const warpU = noise(uvU.mul(0.47).add(vec2(0.31, 0.17))).bg.sub(0.5)
        const atU = uvU.add(warpU.mul(0.14))
        const baseU = noise(atU)
        const fineU = noise(
            uvU
                .mul(3.7)
                .add(wind.mul(t.mul(0.009)))
                .add(warpU.mul(0.06)),
        ).a
        const shapeU = baseU.r.mul(0.8).add(fineU.mul(0.2))
        const thickU = smoothstep(0.22, 0.78, shapeU)
        const thinU = thickU.oneMinus()
        const towardMoon = vec2(MOON_FLAT.x, MOON_FLAT.y).mul(0.03)
        const litU = noise(atU.add(towardMoon)).r.sub(baseU.r).mul(-5).add(0.5).saturate()

        // Lower scud: fast, ragged, nearly black. It moves at eight times the deck's speed, which is the
        // parallax. Its second lookup steps toward the strike (toward the sun at dawn): the side of each shred
        // that faces the light catches it and the far side stays black.
        const uvL = p
            .mul(0.17)
            .add(wind.mul(t.mul(0.034)))
            .add(vec2(0.53, 0.21))
        const warpL = noise(uvL.mul(0.61).sub(wind.mul(t.mul(0.005)))).bg.sub(0.5)
        const atL = uvL.add(warpL.mul(0.2))
        const baseL = noise(atL).r
        const fineL = noise(
            uvL
                .mul(3.1)
                .add(wind.mul(t.mul(0.055)))
                .add(warpL.mul(0.1)),
        ).g
        const shapeL = baseL.mul(0.82).add(fineL.mul(0.18))
        const coverL = mix(float(0.43), float(0.6), calm).add(dawn.mul(0.08))
        const scud = smoothstep(coverL, coverL.add(0.26), shapeL)
        const scudEdge = scud.mul(scud.oneMinus()).mul(4)
        const fromStrike = p.sub(u.flashPos)
        const towardLight = mix(fromStrike.negate(), vec2(DAWN_DIR.x, DAWN_DIR.z).mul(6), dawn)
        const stepL = towardLight.div(max(towardLight.length(), 1e-3)).mul(0.045)
        const litL = baseL
            .sub(noise(atL.add(stepL)).r)
            .mul(3.5)
            .add(0.3)
            .saturate()

        // Night: a moon that never breaks through, only a glow in the thin cloud around where it must be.
        const moon = max(dot(dir, vec3(MOON_DIR.x, MOON_DIR.y, MOON_DIR.z)), 0)
        const moonGlow = pow(moon, 5).mul(0.55).add(pow(moon, 48).mul(1.6))
        const deckNight = vec3(0.031, 0.046, 0.07)
            .mul(thinU.mul(thinU).mul(2.2).add(0.4))
            .mul(litU.mul(0.9).add(0.55))
            .add(vec3(0.085, 0.105, 0.125).mul(moonGlow).mul(thinU.mul(thinU).mul(0.9).add(0.1)))

        // The flash: light from inside the deck around the strike, a violet fringe further out, and a faint
        // lift everywhere. Thick cloud holds the light back, so the cells show as soft dark cores.
        const r2 = dot(fromStrike, fromStrike)
        const through = exp(thickU.mul(-1.9))
        const cells = baseU.g.mul(0.5).add(0.75)
        const core = exp(r2.mul(-9)).mul(6)
        const bloom = exp(r2.mul(-1.5)).mul(0.7)
        const veil = exp(r2.mul(-0.1)).mul(0.2)
        const flashCore = vec3(0.79, 0.85, 1.0).mul(core.add(bloom).mul(cells).mul(through.mul(0.8).add(0.2)))
        const flashVeil = vec3(0.6, 0.56, 1.0).mul(veil.mul(through.mul(0.6).add(0.4)))
        // Sheet lightning far off in the deck: silent, dim, slow, and nothing to do with the key light.
        const fromFlicker = p.sub(u.flicker.xy)
        const flicker = exp(dot(fromFlicker, fromFlicker).mul(-1.4)).mul(u.flicker.z).mul(through.mul(0.85).add(0.15))
        const deckFlash = flashCore
            .add(flashVeil)
            .add(vec3(0.7, 0.8, 1.0).mul(0.02))
            .mul(flash)
            .add(vec3(0.66, 0.7, 1.0).mul(flicker))

        // Dawn: the deck thins toward the break and lights rose-gold from below; behind it a clear sky.
        const sunDir = vec3(DAWN_DIR.x, DAWN_DIR.y, DAWN_DIR.z)
        const sun = max(dot(dir, sunDir), 0)
        const sunWide = pow(sun, 3)
        const sunNear = pow(sun, 14)
        const zenithBlue = vec3(0.045, 0.09, 0.2).mul(1.5)
        const clearSky = mix(vec3(1.0, 0.46, 0.25).mul(1.1), zenithBlue, smoothstep(-0.05, 0.45, up))
            .add(vec3(1.0, 0.36, 0.18).mul(sunNear.mul(1.3).add(pow(sun, 180).mul(6))))
            .mul(dawn)
        const deckDawn = mix(vec3(0.045, 0.065, 0.115), vec3(0.13, 0.16, 0.24), thinU).add(
            vec3(1.0, 0.4, 0.22).mul(sunWide.mul(0.55).add(sunNear.mul(1.1)).mul(through.mul(0.9).add(0.1))),
        )
        const breakU = smoothstep(0.3, 0.62, shapeU.add(sunWide.mul(-0.42)).add(dawn.mul(-0.18)).add(0.32))
        const coverU = mix(float(1), breakU, smoothstep(0, 0.7, dawn))
        const deck = mix(deckNight, deckDawn, dawn).add(deckFlash)
        const upper = mix(clearSky, deck, coverU)

        // The scud in front: black at night, slate with a warm rim at dawn, a hard silhouette in a flash.
        const scudLit = litL.mul(litL)
        const scudFacing = scudLit.mul(bloom.mul(0.5).add(core.mul(0.12)).add(0.04))
        const scudNight = vec3(0.007, 0.01, 0.015)
            .mul(litU.mul(0.5).add(0.75))
            .add(
                vec3(0.62, 0.7, 1.0)
                    .mul(flash)
                    .mul(scudFacing.add(core.add(bloom).mul(0.05)).add(0.01)),
            )
        const scudDawn = vec3(0.05, 0.06, 0.1).add(vec3(1.0, 0.4, 0.22).mul(sunWide.mul(0.9).mul(scudLit).add(0.02)))
        const scudColor = mix(scudNight, scudDawn, dawn)
        const scudAlpha = scud.mul(mix(float(0.94), float(0.8), dawn))
        const clouds = mix(upper, scudColor, scudAlpha).add(upper.mul(scudEdge).mul(0.12))

        // Horizon: rain haze, the port's glow on one side, the dawn band on another. Below it, black sea.
        const flat = dir.xz.div(max(dir.xz.length(), 1e-4))
        const city = pow(max(dot(flat, vec2(CITY_DIR.x, CITY_DIR.y)), 0), 3)
        const hazeNight = vec3(0.02, 0.028, 0.038)
            .add(vec3(0.06, 0.034, 0.012).mul(city))
            .add(vec3(0.7, 0.8, 1.0).mul(flash).mul(veil.mul(0.5).add(0.06)))
        const hazeDawn = vec3(0.14, 0.17, 0.25).add(vec3(1.0, 0.42, 0.22).mul(sunWide.mul(0.8).add(sunNear.mul(1.3))))
        // Rain curtains: slanted bands that only change with bearing, hung between the viewer and the horizon.
        const curtain = noise(flat.mul(1.3).add(vec2(up.mul(0.5), t.mul(0.004)))).r
        const haze = mix(hazeNight, hazeDawn, dawn).mul(curtain.mul(1.1).add(0.45))
        const lift = smoothstep(0.0, mix(float(0.26), float(0.16), dawn), up)
        const above = mix(haze, clouds, lift)
        const sea = mix(vec3(0.004, 0.006, 0.009), vec3(0.05, 0.06, 0.09), dawn).add(haze.mul(0.12))
        return mix(above, sea, smoothstep(0.0, -0.12, up))
    })

    /**
     * A stand-in for the hall as a reflection probe: black concrete, a cold opening overhead, sodium pools at
     * lamp height on four sides, their streaks in black water. Not the real room; enough for a wet highlight.
     */
    const hallProbe = Fn(([dir]) => {
        const up = dir.y
        const p = dir.xz.div(max(abs(up), 0.05))
        const opening = smoothstep(0.42, 0.3, max(abs(p.x.sub(0.1)), abs(p.y.add(0.15)))).mul(smoothstep(0.2, 0.5, up))
        const lamps = float(0).toVar()
        for (const [x, y, z] of [
            [0.9, 0.2, -0.38],
            [-0.76, 0.16, -0.62],
            [-0.84, 0.24, 0.48],
            [0.55, 0.14, 0.82],
        ]) {
            const lampDir = new THREE.Vector3(x, y, z).normalize()
            // The lamp, and its reflection in the water as a second, stretched lobe below the horizon.
            const mirrored = vec3(dir.x, abs(up.add(0.02)), dir.z).normalize()
            const lobe = pow(max(dot(mirrored, vec3(lampDir.x, lampDir.y, lampDir.z)), 0), 90)
            lamps.addAssign(lobe.mul(up.greaterThan(-0.02).select(1, 0.35)))
        }
        const walls = vec3(0.012, 0.014, 0.017).mul(smoothstep(-0.6, 0.4, up).mul(0.8).add(0.2))
        return walls.add(vec3(0.5, 0.62, 0.8).mul(opening).mul(0.5)).add(vec3(1.0, 0.56, 0.16).mul(lamps).mul(2.6))
    })

    const dirNode = positionGeometry.normalize()
    return {
        domeColor: skyColor(dirNode, ctx.u.lightning),
        envColor: mix(skyColor(dirNode, float(0)), hallProbe(dirNode), u.indoor),
    }
}

function domeMaterial(name, colorNode) {
    const material = new THREE.NodeMaterial()
    material.name = name
    material.side = THREE.BackSide
    material.depthWrite = false // sky pixels keep depth 1, as with a scene background
    material.fog = false
    material.lights = false
    // Centered on whichever camera draws it and just inside its far plane, so it works for the player, a
    // reflection camera and the PMREM cube camera alike.
    material.positionNode = positionGeometry.mul(cameraFar.mul(0.97)).add(cameraPosition)
    material.colorNode = vec4(colorNode, 1)
    return material
}

// ---------------------------------------------------------------------------------------------------------

const ENV_OUTDOOR = 1.0
const ENV_INDOOR = 0.3
const ENV_DARK = 0.03 // of the indoor environment, what is left in a hall whose lamps are out
const ENV_FLASH_GAIN = 5 // outdoors the PMREM is baked dark and a flash scales it instead of re-baking
const ENV_REBAKE_EVERY = [20, 8, 6] // frames between re-bakes while dawn/storm/indoor move, by tier level

const state = {
    schedule: null,
    dome: null,
    u: null,
    enabled: true,
    reduced: false,
    lastEmitted: -1,
    lastManualStart: -1e9,
    payload: { power: 0, dir: new THREE.Vector3(), distanceM: 0, t: 0 },
    pmrem: null,
    envTarget: null,
    envScene: null,
    envDirty: false,
    envBakedFrame: -1e9,
    envFailed: false,
}

const FLICKER_WINDOW_S = 3.1
const hash01 = (n) => {
    const x = Math.sin(n * 127.1 + 311.7) * 43758.5453
    return x - Math.floor(x)
}

/**
 * Distant sheet lightning: at most one soft double glow per 3.1 s window, low in the sky, a pure function of t.
 * It ramps over 90 ms or more and lights a small dim patch, well under the flash thresholds.
 */
function updateFlicker(t, gain) {
    const k = Math.floor(t / FLICKER_WINDOW_S)
    const flicker = state.u.flicker.value
    let intensity = 0
    if (gain > 0 && hash01(k) < 0.72) {
        const tau = t - k * FLICKER_WINDOW_S - hash01(k + 0.31) * (FLICKER_WINDOW_S - 0.8)
        if (tau > 0 && tau < 0.75) {
            const a = Math.sin(Math.PI * Math.min(1, tau / 0.36))
            const b = Math.sin(Math.PI * Math.min(1, Math.max(0, tau - 0.3) / 0.45))
            intensity = (a * a + 0.6 * b * b) * (0.25 + 0.5 * hash01(k + 0.77)) * gain
            const angle = hash01(k + 0.13) * Math.PI * 2
            const reach = 1.8 + 2.6 * hash01(k + 0.57)
            flicker.x = Math.cos(angle) * reach
            flicker.y = Math.sin(angle) * reach
        }
    }
    flicker.z = state.enabled ? intensity : 0
}

function bakeEnvironment(ctx) {
    if (!state.pmrem || state.envFailed) return
    try {
        const options = {}
        if (state.envTarget) options.renderTarget = state.envTarget
        const first = state.envTarget === null
        state.envTarget = state.pmrem.fromScene(state.envScene, 0, 0.1, 100, options)
        state.envDirty = false
        // The boot bake does not count against the rate limit: a setIndoor right after boot applies at once.
        state.envBakedFrame = first ? -1e9 : ctx.time.frame
    } catch (error) {
        // Wet metal falls back to the light grid alone; the frame is unaffected.
        state.envFailed = true
        console.info('[sky] environment bake failed; continuing without one', error)
        ctx.toast('Sky reflections are off: the environment bake failed.', 'info')
    }
}

function applyEnvironmentIntensity(ctx, flash) {
    const indoor = state.u.indoor.value
    const base = ENV_OUTDOOR + (ENV_INDOOR - ENV_OUTDOOR) * indoor
    // Indoors the stand-in is mostly sodium lamps, which a flash must not brighten: there the flash reaches
    // surfaces through the key light and the light grid, and the environment stays as it is.
    // ... and it goes out with them: where the flood model says the lamps are dead (src/sim/flood.js), a wet
    // slab must not go on mirroring a lit hall.
    const eye = ctx.camera.position
    const power = ctx.flood?.lampPowerAt?.(eye.x, eye.z) ?? 1
    const lamps = 1 - indoor * (1 - Math.max(ENV_DARK, Math.min(1, power)))
    ctx.scene.environmentIntensity = state.enabled ? base * lamps * (1 + ENV_FLASH_GAIN * (1 - indoor) * flash) : 0
}

export const feature = {
    id: 'sky',
    label: 'Storm sky and lightning',
    describe: 'Layered typhoon cloud decks, a deterministic lightning director, and the sky the wet metal reflects',

    async init(ctx) {
        const u = {
            dawn: uniform(0).setName('uSkyDawn'),
            storm: uniform(1).setName('uSkyStorm'),
            indoor: uniform(1).setName('uSkyIndoor'),
            flashPos: uniform(new THREE.Vector2()).setName('uSkyFlashPos'),
            flicker: uniform(new THREE.Vector3()).setName('uSkyFlicker'), // plane x, plane z, intensity
        }
        state.u = u
        state.enabled = true
        state.lastEmitted = -1
        state.envFailed = false
        state.envTarget = null
        state.reduced =
            ctx.params.get('flashes') === 'reduced' ||
            (ctx.params.get('flashes') !== 'full' &&
                typeof matchMedia === 'function' &&
                matchMedia('(prefers-reduced-motion: reduce)').matches)

        const schedule = createSchedule(ctx)
        state.schedule = schedule
        u.flashPos.value.set(schedule.planeX[2], schedule.planeZ[2])

        const tile = bakeNoiseTile(ctx, ctx.tier.level > 0 ? 512 : 256)
        const sky = buildSky(ctx, tile, u)

        // A coarse ball is enough: the direction is taken per pixel and the camera sits at its center.
        const geometry = new THREE.IcosahedronGeometry(1, 2)
        const dome = new THREE.Mesh(geometry, domeMaterial('sky-dome-material', sky.domeColor))
        dome.name = 'sky-dome'
        dome.frustumCulled = false
        dome.castShadow = false
        dome.receiveShadow = false
        dome.renderOrder = 1000 // after the opaque world: only the sky pixels that survive the depth test shade
        ctx.scene.add(dome)
        state.dome = dome

        // The environment: the same sky (no flash) blended with the hall stand-in, prefiltered once.
        try {
            const envScene = new THREE.Scene()
            envScene.name = 'sky-env-scene'
            const envDome = new THREE.Mesh(geometry, domeMaterial('sky-env-material', sky.envColor))
            envDome.name = 'sky-env-dome'
            envDome.frustumCulled = false
            envScene.add(envDome)
            state.envScene = envScene
            state.pmrem = new THREE.PMREMGenerator(ctx.renderer)
            bakeEnvironment(ctx)
            if (state.envTarget) {
                state.envTarget.texture.name = 'sky-environment'
                ctx.scene.environment = state.envTarget.texture
            }
        } catch (error) {
            state.envFailed = true
            console.info('[sky] no environment map', error)
        }
        applyEnvironmentIntensity(ctx, 0)

        const clamp01 = (x) => Math.min(1, Math.max(0, Number(x) || 0))
        const markEnv = () => {
            state.envDirty = true
        }
        ctx.api.sky = {
            /** Force a strike now (or one second after the strike before it). power: 0.2 to 1.5, 1 is a big one. */
            strike(power = 1) {
                const tLocal = ctx.time.t % schedule.periodS
                state.lastManualStart = schedule.strike(power, tLocal)
            },
            /** 0 = the storm at night, 1 = the rose-gold break in the cloud. */
            setDawn(x) {
                const value = clamp01(x)
                if (value !== u.dawn.value) markEnv()
                u.dawn.value = value
            },
            /** 1 = typhoon. Lower slows and opens the scud; below about 0.3 the scheduled strikes stop. */
            setStorm(x) {
                const value = clamp01(x)
                if (value !== u.storm.value) markEnv()
                u.storm.value = value
            },
            /** 1 = inside the station (reflections come from the hall stand-in, kept low), 0 = under the sky. */
            setIndoor(x) {
                const value = clamp01(x)
                if (value !== u.indoor.value) markEnv()
                u.indoor.value = value
            },
            /** Seconds until the next strike starts (scheduled or queued by strike()). */
            nextStrikeIn() {
                const tLocal = ctx.time.t % schedule.periodS
                const i = schedule.seek(tLocal)
                let next = i + 1 < MAX_STRIKES ? schedule.start[i + 1] - tLocal : schedule.periodS - tLocal
                const manual = schedule.start[MANUAL] - tLocal
                if (manual > 0 && manual < next) next = manual
                return next
            },
            setReducedFlashes(on) {
                state.reduced = Boolean(on)
            },
            /** The PMREM texture (or null), for a material that wants it as its own envNode. */
            get environment() {
                return state.envTarget ? state.envTarget.texture : null
            },
            /** Unit vector toward the dawn break, for whoever places the last act's sun light. Read only. */
            dawnDir: DAWN_DIR,
            uniforms: u,
        }

        this.update(ctx, 0)
    },

    update(ctx) {
        const schedule = state.schedule
        if (!schedule) return
        const tLocal = ctx.time.t % schedule.periodS
        const stormGate = Math.min(1, Math.max(0, (state.u.storm.value - 0.1) / 0.4))

        // The scheduled strike (if one is live and has not given way to a manual strike) and the manual one.
        let slot = -1
        let flash = 0
        const i = schedule.seek(tLocal)
        if (i >= 0 && stormGate > 0 && !schedule.suppressed(i)) {
            const tau = tLocal - schedule.start[i]
            if (tau < schedule.durationS[i]) {
                slot = i
                flash = schedule.envelope(i, tau, state.reduced) * stormGate
            }
        }
        const manualTau = tLocal - schedule.start[MANUAL]
        if (manualTau >= 0 && manualTau < schedule.durationS[MANUAL]) {
            const manualFlash = schedule.envelope(MANUAL, manualTau, state.reduced)
            if (slot < 0 || manualFlash >= flash) {
                slot = MANUAL
                flash = manualFlash
            }
        }

        if (slot >= 0) {
            state.u.flashPos.value.set(schedule.planeX[slot], schedule.planeZ[slot])
            // One event per strike, at its first pulse. A manual strike is identified by its start time.
            const key = slot === MANUAL ? -2 - schedule.start[MANUAL] : slot
            if (key !== state.lastEmitted) {
                state.lastEmitted = key
                const payload = state.payload
                payload.power = schedule.power[slot] * (slot === MANUAL ? 1 : stormGate) * (state.reduced ? 0.5 : 1)
                payload.dir.set(schedule.dirX[slot], schedule.dirY[slot], schedule.dirZ[slot])
                payload.distanceM = schedule.distanceM[slot]
                payload.t = ctx.time.t
                ctx.events.emit('lightning', payload)
            }
        }

        updateFlicker(ctx.time.t, stormGate * (1 - state.u.dawn.value))
        ctx.u.lightning.value = state.enabled ? flash : 0
        applyEnvironmentIntensity(ctx, flash)

        if (state.envDirty && state.enabled) {
            const every = ENV_REBAKE_EVERY[ctx.tier.level] ?? ENV_REBAKE_EVERY[0]
            if (ctx.time.frame - state.envBakedFrame >= every) bakeEnvironment(ctx)
        }
    },

    setEnabled(on) {
        state.enabled = on
        if (state.dome) state.dome.visible = on
    },
}
