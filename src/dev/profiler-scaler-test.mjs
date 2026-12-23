// Node test of the automatic scaler's pure part (src/core/tiers.js) against synthetic frame-time traces.
//
//   node src/dev/profiler-scaler-test.mjs
//
// The machine model: work(scale) = fixedMs + pixelMs * scale^2 (minus what ladder steps saved), shown on a 60 Hz
// display with vsync, so the frame time the scaler sees is the work rounded up to a whole number of refreshes.
// Not a feature module (.mjs, so the ?dev= glob in features.js does not see it).

import assert from 'node:assert/strict'

import {
    createScaler,
    pickTierName,
    SCALER,
    SCALER_SCALE,
    SCALER_STEP,
    scalerLadder,
    scalerStep,
    TIER_ORDER,
    TIERS,
} from '../core/tiers.js'

const REFRESH_MS = 1000 / 60
const BUDGET_MS = 1000 / 60

function lcg(seed) {
    let state = seed >>> 0
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return state / 4294967296
    }
}

/**
 * Run the scaler against a model machine.
 *
 * @param {object} o
 * @param {string} o.tier
 * @param {number} o.seconds
 * @param {(tS: number) => { fixedMs: number, pixelMs: number }} o.machine  cost at scale 1 at time tS
 * @param {boolean} [o.gpuTiming]   feed gpuMs (true) or -1 (false)
 * @param {(tS: number, frame: number) => number} [o.spike]  extra milliseconds on this frame
 * @param {(tS: number) => boolean} [o.hold]
 * @param {number} [o.stepSavesMs]  pixel milliseconds (at scale 1) each ladder step removes
 * @param {number} [o.displayMs]    refresh interval of the display
 * @param {number} [o.budgetMs]     what the tier aims for
 * @param {number} [o.cpuMs]
 */
function run(o) {
    const tier = TIERS[o.tier]
    const s = createScaler({
        scale: tier.renderScale,
        min: tier.renderScaleMin,
        max: tier.renderScaleMax,
        ladder: scalerLadder(tier.name),
    })
    const random = lcg(7)
    const displayMs = o.displayMs ?? REFRESH_MS
    const budgetMs = o.budgetMs ?? BUDGET_MS
    const log = {
        belowDefaultS: 0,
        scaleChanges: 0,
        ups: 0,
        downs: 0,
        steps: [],
        overS: 0,
        lateOverS: 0,
        firstActionS: -1,
        trace: [],
    }
    let tS = 0
    let frame = 0
    while (tS < o.seconds) {
        const m = o.machine(tS)
        const pixelMs = Math.max(0, m.pixelMs - s.step * (o.stepSavesMs ?? 0))
        const workMs = m.fixedMs + pixelMs * s.scale * s.scale + (random() - 0.5) * 0.4
        const spikeMs = o.spike ? o.spike(tS, frame) : 0
        const frameMs = Math.max(1, Math.ceil((workMs + spikeMs) / displayMs - 1e-9)) * displayMs
        const cpuMs = o.cpuMs ?? Math.min(m.fixedMs, 4)
        const gpuMs = o.gpuTiming ? workMs * (o.gpuReports ?? 1) : -1
        const before = s.scale
        const action = scalerStep(s, frameMs, budgetMs, cpuMs, gpuMs, o.hold ? o.hold(tS) : false)
        if (action === SCALER_SCALE) {
            log.scaleChanges++
            if (s.scale > before) log.ups++
            else log.downs++
        }
        if (action === SCALER_STEP) log.steps.push({ tS, id: s.ladder[s.step - 1] })
        if (s.scale < tier.renderScale - 1e-9) log.belowDefaultS += frameMs / 1000
        if (action !== 0 && log.firstActionS < 0) log.firstActionS = tS
        if (frameMs > budgetMs * 1.12) {
            log.overS += frameMs / 1000
            if (tS > o.seconds / 2) log.lateOverS += frameMs / 1000
        }
        assert.ok(s.scale >= s.min - 1e-9 && s.scale <= s.max + 1e-9, `scale ${s.scale} left [${s.min}, ${s.max}]`)
        assert.ok(Math.abs(s.scale * 20 - Math.round(s.scale * 20)) < 1e-6, `scale ${s.scale} is off the 0.05 grid`)
        tS += frameMs / 1000
        frame++
    }
    log.scale = s.scale
    log.state = s
    return log
}

const results = []
function test(name, fn) {
    try {
        const note = fn()
        results.push(`ok    ${name}${note ? `  (${note})` : ''}`)
    } catch (error) {
        results.push(`FAIL  ${name}\n      ${error.message}`)
        process.exitCode = 1
    }
}

const steady = (fixedMs, pixelMs) => () => ({ fixedMs, pixelMs })

test('steady 60 at the tier ceiling: nothing moves', () => {
    const r = run({ tier: 'ultra', seconds: 60, machine: steady(3, 9) })
    assert.equal(r.scaleChanges, 0)
    assert.equal(r.steps.length, 0)
    assert.equal(r.scale, 1)
})

test('steady 60 with headroom and GPU timing: rises to the ceiling, never overshoots', () => {
    const r = run({ tier: 'high', seconds: 90, machine: steady(2, 8), gpuTiming: true })
    assert.equal(r.scale, 1)
    assert.equal(r.downs, 0)
    assert.equal(r.overS, 0)
    return `${r.ups} raises`
})

test('GPU timing shows no headroom: stays put instead of probing', () => {
    // 2 + 26 * 0.49 = 14.7 ms at 0.7; 0.75 would be 16.6 ms, over the 85 % line.
    const r = run({ tier: 'high', seconds: 90, machine: steady(2, 26), gpuTiming: true })
    assert.equal(r.scaleChanges, 0)
    assert.equal(r.scale, 0.7)
})

test('no GPU timing, on a boundary: probes back off instead of pumping', () => {
    // Holds 60 at 0.7 (14.7 ms), misses at 0.75 (16.6 + jitter is over a refresh about half the time).
    const r = run({ tier: 'high', seconds: 300, machine: steady(2, 27) })
    assert.ok(r.scale >= 0.65 && r.scale <= 0.75, `scale ${r.scale}`)
    assert.ok(r.ups <= 8, `${r.ups} raises in 300 s`)
    assert.ok(r.overS < 300 * 0.05, `${r.overS.toFixed(1)} s over budget`)
    return `${r.ups} raises, ${r.overS.toFixed(1)} s over in 300 s`
})

test('steady 30 at scale 1: comes down fast and holds 60 without cutting features', () => {
    const r = run({ tier: 'ultra', seconds: 60, machine: steady(4, 26) })
    assert.ok(r.firstActionS >= SCALER.warmupS, 'acted during warm-up')
    assert.ok(r.firstActionS < SCALER.warmupS + 1.5, `first action at ${r.firstActionS.toFixed(2)} s`)
    assert.equal(r.steps.length, 0)
    assert.ok(r.scale <= 0.7 && r.scale >= 0.6, `scale ${r.scale}`)
    // Without GPU timing a raise is a probe; a failed one costs about half a second, with doubling gaps.
    assert.ok(r.lateOverS < 1.5, `${r.lateOverS.toFixed(1)} s over in the second half`)
    return `scale ${r.scale}, ${r.overS.toFixed(1)} s over in total`
})

test('too heavy for the floor: ladder steps in order, several seconds apart, then holds', () => {
    // 4 + 60 * 0.36 = 25.6 ms at the 0.6 floor; each step saves 8 ms of pixel cost at scale 1.
    const r = run({ tier: 'ultra', seconds: 120, machine: steady(4, 60), stepSavesMs: 8 })
    assert.ok(r.steps.length >= 2, `${r.steps.length} steps`)
    const ladder = scalerLadder('ultra')
    r.steps.forEach((step, i) => assert.equal(step.id, ladder[i]))
    for (let i = 1; i < r.steps.length; i++) {
        assert.ok(r.steps[i].tS - r.steps[i - 1].tS >= SCALER.ladderAfterS, 'steps closer than ladderAfterS')
    }
    assert.ok(r.lateOverS < 3, `${r.lateOverS.toFixed(1)} s over in the second half`)
    return `${r.steps.map((step) => step.id).join(' > ')}, final scale ${r.scale}`
})

test('hopeless machine: the whole ladder is walked once, then nothing', () => {
    const r = run({ tier: 'high', seconds: 120, machine: steady(40, 60), cpuMs: 4 })
    assert.deepEqual(
        r.steps.map((step) => step.id),
        scalerLadder('high'),
    )
    assert.equal(r.scale, TIERS.high.renderScaleMin)
})

test('single spikes on a steady 60: ignored', () => {
    const r = run({
        tier: 'ultra',
        seconds: 120,
        machine: steady(3, 9),
        spike: (tS, frame) => (frame % 120 === 60 ? 90 : 0),
    })
    assert.equal(r.scaleChanges, 0)
    assert.equal(r.steps.length, 0)
})

test('a burst of spikes (a compile storm) on a steady 60: at most one small step, recovered', () => {
    const r = run({
        tier: 'ultra',
        seconds: 120,
        machine: steady(3, 9),
        spike: (tS) => (tS > 30 && tS < 30.4 ? 60 : 0),
    })
    assert.ok(r.downs <= 1, `${r.downs} reductions`)
    assert.equal(r.scale, 1)
    assert.equal(r.steps.length, 0)
})

test('slow drift from 12 ms to 26 ms over a minute: follows it down in small steps', () => {
    const r = run({
        tier: 'ultra',
        seconds: 120,
        machine: (tS) => ({ fixedMs: 3, pixelMs: 9 + 14 * Math.min(1, tS / 60) }),
    })
    assert.ok(r.downs >= 2, `${r.downs} reductions`)
    assert.equal(r.steps.length, 0)
    assert.ok(r.scale >= 0.6 && r.scale <= 0.8, `scale ${r.scale}`)
    assert.ok(r.overS < 120 * 0.08, `${r.overS.toFixed(1)} s over budget`)
    assert.ok(r.lateOverS < 2.5, `${r.lateOverS.toFixed(1)} s over in the second half`)
    return `scale ${r.scale}, ${r.downs} down, ${r.ups} up, ${r.overS.toFixed(1)} s over in 120 s`
})

test('load drops away again: the scale climbs back, slowly', () => {
    const r = run({
        tier: 'ultra',
        seconds: 240,
        machine: (tS) => ({ fixedMs: 3, pixelMs: tS < 30 ? 26 : 9 }),
        gpuTiming: true,
    })
    assert.equal(r.scale, 1)
    assert.ok(r.ups >= 4)
})

test('hold (capture, photo mode): never acts, whatever the frames say', () => {
    const r = run({ tier: 'ultra', seconds: 60, machine: steady(4, 60), hold: () => true })
    assert.equal(r.scaleChanges, 0)
    assert.equal(r.steps.length, 0)
    assert.equal(r.state.reason, 'hold')
})

test('warm-up: slow frames in the first seconds are not acted on', () => {
    const r = run({
        tier: 'ultra',
        seconds: 30,
        machine: (tS) => ({ fixedMs: tS < 3.5 ? 120 : 3, pixelMs: 9 }),
    })
    assert.equal(r.scaleChanges, 0)
    assert.equal(r.steps.length, 0)
})

test('30 Hz display cap with GPU timing: recognized, quality kept but for brief tests', () => {
    const r = run({ tier: 'high', seconds: 600, machine: steady(2, 8), gpuTiming: true, displayMs: 1000 / 30 })
    assert.equal(r.steps.length, 0)
    assert.ok(r.scale >= 0.7, `scale ${r.scale}`)
    assert.equal(r.state.trustGpu, true)
    assert.ok(r.belowDefaultS < 600 * 0.03, `${r.belowDefaultS.toFixed(1)} s below the default scale`)
    return `${r.belowDefaultS.toFixed(1)} s of 600 below the default scale, final ${r.scale}`
})

test('a GPU timer that reports a fifth of the work: caught, then scaled as if there were none', () => {
    const r = run({ tier: 'ultra', seconds: 120, machine: steady(4, 26), gpuTiming: true, gpuReports: 0.2 })
    assert.equal(r.state.trustGpu, false)
    assert.ok(r.scale <= 0.7, `scale ${r.scale}`)
    assert.equal(r.steps.length, 0)
    assert.ok(r.lateOverS < 3, `${r.lateOverS.toFixed(1)} s over in the second half`)
    return `scale ${r.scale}, ${r.overS.toFixed(1)} s over in 120 s`
})

test('CPU bound: resolution is left alone', () => {
    const r = run({ tier: 'high', seconds: 60, machine: steady(24, 6), cpuMs: 24 })
    assert.equal(r.scaleChanges, 0)
    assert.equal(r.steps.length, 0)
    assert.equal(r.state.reason, 'cpu bound')
})

test('slow CPU but a far slower GPU (a software adapter): still scales down', () => {
    const r = run({ tier: 'low', seconds: 30, machine: steady(30, 200), cpuMs: 30 })
    assert.equal(r.scale, TIERS.low.renderScaleMin)
    assert.ok(r.steps.length > 0)
})

test('seconds per frame (software rendering): not mistaken for a pause, walks all the way down', () => {
    const r = run({ tier: 'low', seconds: 240, machine: steady(100, 3000), cpuMs: 100 })
    assert.equal(r.scale, TIERS.low.renderScaleMin)
    assert.equal(r.steps.length, scalerLadder('low').length)
})

test('one long pause (a hidden tab) on a steady 60: ignored', () => {
    const r = run({
        tier: 'ultra',
        seconds: 60,
        machine: steady(3, 9),
        spike: (tS, frame) => (frame === 900 ? 5000 : 0),
    })
    assert.equal(r.scaleChanges, 0)
})

// ---- phones: a 30 fps budget and no GPU timing -------------------------------------------------------------------

const PHONE = { tier: 'phone', budgetMs: 1000 / 30, gpuTiming: false }

test('phone that holds 60 or 40 fps at full scale: left alone', () => {
    for (const pixelMs of [14, 40]) {
        const r = run({ ...PHONE, seconds: 60, machine: steady(4, pixelMs) })
        assert.equal(r.scaleChanges, 0, `${pixelMs} ms`)
        assert.deepEqual(r.steps, [])
    }
})

test('phone in low power mode, a 30 Hz display: left alone', () => {
    const r = run({ ...PHONE, seconds: 60, machine: steady(4, 20), displayMs: 1000 / 30 })
    assert.equal(r.scaleChanges, 0)
})

test('phone that gets hot (work doubles after a minute): follows, holds 30, comes back once cool', () => {
    const hot = (tS) => ({ fixedMs: 4, pixelMs: tS > 60 && tS < 180 ? 80 : 40 })
    const r = run({ ...PHONE, seconds: 400, machine: hot })
    assert.ok(r.downs >= 1, 'it came down')
    assert.deepEqual(r.steps, [], 'without cutting a feature')
    assert.ok(r.scale >= TIERS.phone.renderScale - 0.051, `back up to ${r.scale}`)
})

test('phone far too slow: the floor, then lighter post, then nothing to pump', () => {
    const r = run({ ...PHONE, seconds: 90, machine: steady(20, 160), stepSavesMs: 10 })
    assert.equal(r.scale, TIERS.phone.renderScaleMin)
    assert.deepEqual(r.steps.map((step) => step.id), scalerLadder('phone'))
    assert.equal(r.ups, 0)
})

test('tier table: bounds are coherent and budgets fall with the tier', () => {
    assert.deepEqual(TIER_ORDER, ['low', 'high', 'ultra'])
    TIER_ORDER.forEach((name, level) => {
        const tier = TIERS[name]
        assert.equal(tier.level, level)
        assert.ok(tier.renderScaleMin <= tier.renderScale && tier.renderScale <= tier.renderScaleMax, name)
        if (level > 0) {
            const below = TIERS[TIER_ORDER[level - 1]]
            for (const key of ['particles', 'fogSteps', 'waterRes', 'shadowMapSize', 'lodBias', 'renderScale']) {
                assert.ok(tier[key] > below[key], `${name}.${key} is not above ${below.name}'s`)
            }
        }
    })
})

test('detection is conservative', () => {
    const pick = (adapter, backend = 'webgpu') => pickTierName({ backend, adapter })
    assert.equal(pick({ vendor: '', architecture: '' }), 'high')
    assert.equal(pick({ vendor: 'mystery' }), 'high')
    assert.equal(pick({ vendor: 'google', architecture: 'swiftshader' }), 'low')
    assert.equal(pick({ vendor: 'nvidia', fallback: true }), 'low')
    assert.equal(pick({ vendor: 'nvidia', architecture: 'lovelace' }, 'webgl2'), 'low')
    assert.equal(pick(null), 'low')
    assert.equal(pick({ vendor: 'apple', architecture: 'common-3' }), 'high')
    assert.equal(pick({ vendor: 'nvidia', architecture: '' }), 'ultra')
    assert.equal(pick({ vendor: 'nvidia', architecture: 'lovelace' }), 'ultra')
    assert.equal(pick({ vendor: 'nvidia', architecture: 'pascal' }), 'high')
    assert.equal(pick({ vendor: 'nvidia', architecture: 'ampere' }), 'high')
    assert.equal(pick({ vendor: 'nvidia', architecture: 'ampere', description: 'NVIDIA GeForce RTX 3090' }), 'ultra')
    assert.equal(pick({ vendor: 'nvidia', architecture: 'turing', description: 'GeForce GTX 1650' }), 'high')
    assert.equal(pick({ vendor: 'amd', description: 'AMD Radeon RX 7900 XTX' }), 'ultra')
    assert.equal(pick({ vendor: 'amd', architecture: 'rdna-3' }), 'high')
    assert.equal(pick({ vendor: 'intel', architecture: 'gen-9' }), 'low')
    assert.equal(pick({ vendor: 'intel', architecture: 'gen-12hp' }), 'high')
    assert.equal(pickTierName({ backend: 'webgpu', adapter: { vendor: 'apple' }, phone: true }), 'phone')
    assert.equal(pickTierName({ backend: 'webgl2', adapter: null, phone: true }), 'phone')
    assert.equal(pickTierName({ backend: 'webgpu', adapter: null, phone: true, override: 'low' }), 'low')
    assert.equal(pickTierName({ backend: 'webgl2', adapter: null, override: 'ultra' }), 'ultra')
})

console.log(results.join('\n'))
console.log(process.exitCode ? '\nFAILED' : `\nall ${results.length} passed`)
