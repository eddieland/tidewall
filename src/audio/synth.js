// The synthesizer behind the audio feature: every sound in TIDEWALL is built here from oscillators and filtered
// noise, no samples. It depends on nothing but a BaseAudioContext, so the same code runs live (AudioContext) and
// in a headless check that renders each sound through an OfflineAudioContext and measures it.
//
// Graph:   voices (HRTF panners) ─┐
//          flat 2D one-shots ─────┼─> dry ────────────┐
//          beds (rain, pump, pad) ┘                    ├─> compressor ─> limiter ─> soft clip ─> master ─> out
//          every source's send ─> pre-delay ─> zone convolver (procedural impulse) ─┘
//
// Mix targets: rain and the pump drone sit low, events sit forward.

const TAU = Math.PI * 2
const SPEED_OF_SOUND_MPS = 343
const MUFFLE_OPEN_HZ = 20000
const MUFFLE_SHUT_HZ = 420

/** mulberry32, local so this file imports nothing. */
export function makeRng(seed) {
    let a = seed >>> 0
    return function next() {
        a = (a + 0x6d2b79f5) | 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Data: noise loops and impulse responses, as plain Float32Arrays so they can be made before a context exists.

function makeNoise(kind, seconds, sampleRate, seed) {
    const n = Math.floor(seconds * sampleRate)
    const out = new Float32Array(n)
    const rng = makeRng(seed)
    if (kind === 'white') {
        for (let i = 0; i < n; i++) out[i] = rng() * 2 - 1
    } else if (kind === 'pink') {
        // Paul Kellet's filter bank: -3 dB per octave within half a dB.
        let b0 = 0
        let b1 = 0
        let b2 = 0
        let b3 = 0
        let b4 = 0
        let b5 = 0
        let b6 = 0
        for (let i = 0; i < n; i++) {
            const w = rng() * 2 - 1
            b0 = 0.99886 * b0 + w * 0.0555179
            b1 = 0.99332 * b1 + w * 0.0750759
            b2 = 0.969 * b2 + w * 0.153852
            b3 = 0.8665 * b3 + w * 0.3104856
            b4 = 0.55 * b4 + w * 0.5329522
            b5 = -0.7616 * b5 - w * 0.016898
            out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11
            b6 = w * 0.115926
        }
    } else {
        // Brown: a leaky integrator, so it never drifts off center.
        let y = 0
        for (let i = 0; i < n; i++) {
            y = (y + (rng() * 2 - 1) * 0.02) / 1.02
            out[i] = y * 3.5
        }
    }
    // Blend the tail into the head so the loop point does not click.
    const fade = Math.min(Math.floor(0.05 * sampleRate), n >> 2)
    for (let i = 0; i < fade; i++) {
        const k = i / fade
        out[i] = out[i] * k + out[n - fade + i] * (1 - k)
    }
    return out.subarray(0, n - fade)
}

/**
 * One channel of a room impulse: sparse early reflections, then noise that decays 60 dB over `seconds` while a
 * two-pole low-pass closes from `brightHz` to `darkHz`, the way wet concrete eats the top end first.
 */
function makeImpulseChannel({ seconds, brightHz, darkHz, earlyM }, sampleRate, seed) {
    const n = Math.floor(seconds * sampleRate)
    const out = new Float32Array(n)
    const rng = makeRng(seed)
    const closeS = seconds * 0.16
    let y1 = 0
    let y2 = 0
    let a = 1
    for (let i = 0; i < n; i++) {
        const t = i / sampleRate
        if ((i & 63) === 0) {
            const cutoffHz = darkHz + (brightHz - darkHz) * Math.exp(-t / closeS)
            a = 1 - Math.exp((-TAU * cutoffHz) / sampleRate)
        }
        y1 += a * (rng() * 2 - 1 - y1)
        y2 += a * (y1 - y2)
        // The diffuse field takes a few tens of milliseconds to build in a big room.
        const build = Math.min(1, t / 0.04)
        out[i] = y2 * build * Math.exp((-6.9 * t) / seconds) * 3
    }
    // Early reflections: the water, the nearest pillars, the ceiling 22 m up.
    for (let k = 0; k < 14; k++) {
        const pathM = earlyM * (0.25 + rng() * 2.4)
        const i = Math.floor((pathM / SPEED_OF_SOUND_MPS) * sampleRate)
        if (i < n - 2) {
            const amp = ((rng() < 0.5 ? -1 : 1) * 0.55) / (1 + pathM * 0.08)
            out[i] += amp
            out[i + 1] += amp * 0.5
        }
    }
    return out
}

/** Reverb per zone. The hall is a concrete cathedral: about six seconds, dark. Later zones are shorter. */
export const ZONE_REVERB = {
    hall: { seconds: 6, wet: 1, preDelayMs: 45, brightHz: 5200, darkHz: 420, earlyM: 14 },
    gallery: { seconds: 2.6, wet: 0.7, preDelayMs: 15, brightHz: 6000, darkHz: 900, earlyM: 6 },
    descent: { seconds: 1.6, wet: 0.6, preDelayMs: 10, brightHz: 6500, darkHz: 1200, earlyM: 3 },
    spillway: { seconds: 0.7, wet: 0.18, preDelayMs: 0, brightHz: 4000, darkHz: 1500, earlyM: 20 },
    dawn: { seconds: 0.6, wet: 0.14, preDelayMs: 0, brightHz: 5000, darkHz: 1800, earlyM: 20 },
}

/** Everything that takes real CPU to generate. Make it once (at boot, before the first gesture) and reuse it. */
export function prepareData(sampleRate) {
    const impulses = new Map()
    return {
        sampleRate,
        white: makeNoise('white', 2.3, sampleRate, 0x51a7e),
        pink: makeNoise('pink', 4.1, sampleRate, 0x9b1d5),
        brown: makeNoise('brown', 5.3, sampleRate, 0x3c0de),
        /** [left, right] for a zone, generated on first use. */
        impulse(name) {
            let pair = impulses.get(name)
            if (!pair) {
                const spec = ZONE_REVERB[name] ?? ZONE_REVERB.hall
                pair = [makeImpulseChannel(spec, sampleRate, 0x1d0 + name.length), null]
                pair[1] = makeImpulseChannel(spec, sampleRate, 0x2e1 + name.length * 7)
                impulses.set(name, pair)
            }
            return pair
        },
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Engine

const SOFT_CLIP = (() => {
    // Linear to 0.6, then a tanh shoulder that lands just under 1: the last guard after the limiter.
    const curve = new Float32Array(1025)
    for (let i = 0; i < curve.length; i++) {
        const x = (i / 512 - 1) * 2 // the shaper's input range is mapped to -2..2 by the pre-gain below
        const s = Math.abs(x)
        const y = s < 0.6 ? s : 0.6 + 0.38 * Math.tanh((s - 0.6) / 0.38)
        curve[i] = Math.sign(x) * y
    }
    return curve
})()

/**
 * @param {BaseAudioContext} ac
 * @param {object} [options] data (prepareData result), voices (pool size), hrtf (false: equal-power panning),
 *     bedHrtf (true: the standing emitters use HRTF too), seed, volume (0..1)
 */
export function createEngine(ac, options = {}) {
    const sampleRate = ac.sampleRate
    const data = options.data && options.data.sampleRate === sampleRate ? options.data : prepareData(sampleRate)
    const rng = makeRng(options.seed ?? 0xa0d10)
    const panningModel = options.hrtf === false ? 'equalpower' : 'HRTF'
    // The standing emitters (rain columns, trickles, the pump, lamps) are broad noise that gains little from HRTF
    // and would hold a dozen convolving panners open forever: they get it only when asked.
    const bedPanningModel = options.hrtf !== false && options.bedHrtf === true ? 'HRTF' : 'equalpower'
    const volume = options.volume ?? 0.85
    const nyquistHz = sampleRate * 0.45

    const buffers = {}
    for (const kind of ['white', 'pink', 'brown']) {
        const buffer = ac.createBuffer(1, data[kind].length, sampleRate)
        buffer.getChannelData(0).set(data[kind])
        buffers[kind] = buffer
    }

    // --- Master bus ---
    const dry = ac.createGain()
    dry.gain.value = 1
    const compressor = ac.createDynamicsCompressor()
    compressor.threshold.value = -22
    compressor.knee.value = 14
    compressor.ratio.value = 2.5
    compressor.attack.value = 0.015
    compressor.release.value = 0.3
    const limiter = ac.createDynamicsCompressor()
    limiter.threshold.value = -4
    limiter.knee.value = 0
    limiter.ratio.value = 20
    limiter.attack.value = 0.002
    limiter.release.value = 0.12
    // Chromium's compressor adds make-up gain; trim it back before the limiter.
    const trim = ac.createGain()
    trim.gain.value = 0.6
    const clipIn = ac.createGain()
    clipIn.gain.value = 0.5 // maps -2..2 onto the shaper's -1..1 input
    const clip = ac.createWaveShaper()
    clip.curve = SOFT_CLIP
    const master = ac.createGain()
    master.gain.value = volume
    dry.connect(compressor)
    compressor.connect(trim)
    trim.connect(limiter)
    limiter.connect(clipIn)
    clipIn.connect(clip)
    // Under water everything is heard through it: one lowpass over the whole mix (setMuffle).
    const muffle = ac.createBiquadFilter()
    muffle.type = 'lowpass'
    muffle.Q.value = 0.5
    muffle.frequency.value = MUFFLE_OPEN_HZ
    clip.connect(muffle)
    muffle.connect(master)
    master.connect(ac.destination)

    // --- Reverb: one convolver per zone, made on first use, cross-faded by setZone ---
    const reverbIn = ac.createGain()
    const preDelay = ac.createDelay(0.25)
    preDelay.delayTime.value = 0.045
    reverbIn.connect(preDelay)
    const zones = new Map()
    let zoneName = ''

    function zoneNode(name) {
        let zone = zones.get(name)
        if (!zone) {
            const pair = data.impulse(name)
            const buffer = ac.createBuffer(2, pair[0].length, sampleRate)
            buffer.getChannelData(0).set(pair[0])
            buffer.getChannelData(1).set(pair[1])
            const convolver = ac.createConvolver()
            convolver.buffer = buffer
            const gain = ac.createGain()
            gain.gain.value = 0
            preDelay.connect(convolver)
            convolver.connect(gain)
            gain.connect(compressor)
            zone = { convolver, gain, spec: ZONE_REVERB[name] }
            zones.set(name, zone)
        }
        return zone
    }

    function setZone(name) {
        if (!ZONE_REVERB[name]) name = 'hall'
        if (name === zoneName) return
        const t = ac.currentTime
        const next = zoneNode(name)
        for (const zone of zones.values()) zone.gain.gain.setTargetAtTime(zone === next ? next.spec.wet : 0, t, 0.4)
        preDelay.delayTime.setTargetAtTime(next.spec.preDelayMs / 1000, t, 0.2)
        zoneName = name
    }

    // --- Listener ---
    const listener = ac.listener
    const hasListenerParams = !!listener.positionX
    const ear = { x: 0, y: 0, z: 0 }

    /** e: a camera's matrixWorld elements (column-major). */
    function setListener(e) {
        ear.x = e[12]
        ear.y = e[13]
        ear.z = e[14]
        if (hasListenerParams) {
            listener.positionX.value = e[12]
            listener.positionY.value = e[13]
            listener.positionZ.value = e[14]
            listener.forwardX.value = -e[8]
            listener.forwardY.value = -e[9]
            listener.forwardZ.value = -e[10]
            listener.upX.value = e[4]
            listener.upY.value = e[5]
            listener.upZ.value = e[6]
        } else {
            listener.setPosition(e[12], e[13], e[14])
            listener.setOrientation(-e[8], -e[9], -e[10], e[4], e[5], e[6])
        }
    }

    function placePanner(panner, x, y, z) {
        if (panner.positionX) {
            panner.positionX.value = x
            panner.positionY.value = y
            panner.positionZ.value = z
        } else panner.setPosition(x, y, z)
    }

    function makePanner(refM, rolloff, model) {
        const panner = ac.createPanner()
        panner.panningModel = model ?? panningModel
        panner.distanceModel = 'inverse'
        panner.refDistance = refM
        panner.rolloffFactor = rolloff
        panner.maxDistance = 1000
        return panner
    }

    // --- Voice pool for positional one-shots ---
    const voiceCount = options.voices ?? 12
    const voices = []
    for (let i = 0; i < voiceCount; i++) {
        const input = ac.createGain()
        const panner = makePanner(3, 1)
        const send = ac.createGain()
        send.gain.value = 0
        input.connect(panner)
        panner.connect(dry)
        // The send is taken before the panner: the reverberant field falls off far more slowly than the direct
        // sound, so a distant drip is mostly hall.
        input.connect(send)
        send.connect(reverbIn)
        voices.push({ input, panner, send, busyUntil: 0 })
    }

    function takeVoice() {
        let best = voices[0]
        for (let i = 1; i < voices.length; i++) if (voices[i].busyUntil < best.busyUntil) best = voices[i]
        return best
    }

    // --- Building blocks ---

    /** Linear attack, then an exponential decay that is 40 dB down after `decayS`. */
    function envelope(param, t, peak, attackS, decayS) {
        param.setValueAtTime(0, t)
        param.linearRampToValueAtTime(peak, t + attackS)
        param.setTargetAtTime(0, t + attackS, decayS / 4.6)
    }

    /** o: { kind, d, a, gain, type, f, f1, q, rate, pan } a burst of filtered noise. */
    function noise(out, t, o) {
        const buffer = buffers[o.kind ?? 'white']
        const attackS = o.a ?? 0.002
        const source = ac.createBufferSource()
        source.buffer = buffer
        source.loop = true
        source.playbackRate.value = o.rate ?? 1
        let node = source
        if (o.type) {
            const filter = ac.createBiquadFilter()
            filter.type = o.type
            filter.Q.value = o.q ?? 0.7
            filter.frequency.setValueAtTime(o.f, t)
            if (o.f1) filter.frequency.exponentialRampToValueAtTime(o.f1, t + attackS + o.d)
            node.connect(filter)
            node = filter
        }
        const gain = ac.createGain()
        envelope(gain.gain, t, o.gain, attackS, o.d)
        node.connect(gain)
        if (o.pan && ac.createStereoPanner) {
            const pan = ac.createStereoPanner()
            pan.pan.value = o.pan
            gain.connect(pan)
            pan.connect(out)
        } else gain.connect(out)
        source.start(t, rng() * (buffer.duration - 0.2))
        source.stop(t + attackS + o.d * 1.7 + 0.05)
    }

    /** o: { type, f, f1, glide, d, a, gain } one oscillator with a pitch glide and an envelope. */
    function tone(out, t, o) {
        // A partial above the band would only alias (and the browser warns about it).
        if (o.f > nyquistHz) return
        const attackS = o.a ?? 0.003
        const osc = ac.createOscillator()
        osc.type = o.type ?? 'sine'
        osc.frequency.setValueAtTime(o.f, t)
        if (o.f1) osc.frequency.exponentialRampToValueAtTime(o.f1, t + (o.glide ?? o.d))
        const gain = ac.createGain()
        envelope(gain.gain, t, o.gain, attackS, o.d)
        osc.connect(gain)
        gain.connect(out)
        osc.start(t)
        osc.stop(t + attackS + o.d * 1.7 + 0.05)
    }

    /** Struck metal: inharmonic partials, the high ones dying first. */
    function ring(out, t, baseHz, ratios, decayS, gain, attackS) {
        for (let i = 0; i < ratios.length; i++) {
            tone(out, t, {
                f: baseHz * ratios[i],
                d: decayS / (1 + i * 0.4),
                gain: gain / (1 + i * 0.55),
                a: attackS ?? 0.002,
            })
        }
    }

    const PLATE = [1, 1.47, 2.09, 2.83, 3.71]
    const BAR = [1, 2.76, 5.4, 8.93]
    const BELL = [1, 1.19, 1.56, 2.0, 2.51, 3.01]

    // --- One-shot recipes: (out, t, pitch, power) -> seconds the voice stays busy ---

    const recipes = {
        // The lamp's switch: a dry valve click.
        dry(out, t, p) {
            click(out, t, 0.6, 2400 * p)
            tone(out, t, { f: 210 * p, f1: 120 * p, d: 0.03, gain: 0.25 })
            ring(out, t + 0.004, 1380 * p, PLATE, 0.09, 0.04)
            noise(out, t + 0.01, { type: 'bandpass', f: 4200, q: 1, d: 0.06, gain: 0.07 })
            return 0.2
        },
        'step-concrete'(out, t, p) {
            tone(out, t, { f: 95 * p, f1: 52 * p, d: 0.07, gain: 0.5 })
            noise(out, t, { kind: 'pink', type: 'lowpass', f: 1700 * p, d: 0.06, gain: 0.7 })
            // The floor is wet: a thin slap of water under the boot.
            noise(out, t + 0.012, { type: 'bandpass', f: 3400, q: 1.2, d: 0.05, gain: 0.1 })
            return 0.2
        },
        'step-wade'(out, t, p) {
            // Knee-deep water: a push, a slosh that closes over the leg, a few bubbles.
            noise(out, t, {
                kind: 'pink',
                type: 'bandpass',
                f: 320 * p,
                f1: 950 * p,
                q: 0.9,
                a: 0.05,
                d: 0.2,
                gain: 0.8,
            })
            noise(out, t + 0.1, { type: 'bandpass', f: 1500 * p, f1: 500 * p, q: 1.4, a: 0.04, d: 0.28, gain: 0.3 })
            noise(out, t + 0.16, { type: 'highpass', f: 4200, a: 0.03, d: 0.2, gain: 0.07 })
            for (let i = 0; i < 3; i++) {
                const f = (380 + rng() * 500) * p
                tone(out, t + 0.12 + rng() * 0.25, { f, f1: f * 1.7, glide: 0.03, d: 0.05, gain: 0.09 })
            }
            return 0.6
        },
        'step-metal'(out, t, p) {
            tone(out, t, { f: 120 * p, f1: 70 * p, d: 0.05, gain: 0.4 })
            noise(out, t, { type: 'bandpass', f: 2800, q: 1.5, d: 0.04, gain: 0.3 })
            ring(out, t, (360 + rng() * 60) * p, BAR, 0.3, 0.09)
            ring(out, t + 0.03, (523 + rng() * 80) * p, PLATE, 0.18, 0.04)
            return 0.4
        },
        'impact-concrete'(out, t, p, power) {
            noise(out, t, { type: 'bandpass', f: 2600 * p, f1: 900 * p, q: 0.8, d: 0.07, a: 0.0005, gain: 0.9 * power })
            tone(out, t, { f: 180 * p, f1: 70 * p, d: 0.08, gain: 0.5 * power })
            noise(out, t + 0.03, { kind: 'pink', type: 'highpass', f: 3000, a: 0.05, d: 0.35, gain: 0.08 * power })
            // Chips landing.
            for (let i = 0; i < 3; i++) click(out, t + 0.08 + rng() * 0.3, 0.12 * power, 2500 + rng() * 3000)
            return 0.5
        },
        'impact-metal'(out, t, p, power) {
            noise(out, t, { type: 'highpass', f: 3000, d: 0.02, a: 0.0005, gain: 0.7 * power })
            ring(out, t, (820 + rng() * 500) * p, PLATE, 0.6, 0.16 * power)
            ring(out, t, (2100 + rng() * 900) * p, BAR, 0.25, 0.05 * power)
            if (rng() < 0.4) {
                // A ricochet whining off into the dark.
                const f = 2600 + rng() * 1200
                tone(out, t + 0.01, { f, f1: f * 0.45, glide: 0.3, d: 0.3, a: 0.01, gain: 0.07 * power })
            }
            return 0.8
        },
        'impact-water'(out, t, p, power) {
            tone(out, t, { f: 300 * p, f1: 110 * p, glide: 0.08, d: 0.1, gain: 0.5 * power })
            noise(out, t, { type: 'bandpass', f: 2200 * p, f1: 600 * p, q: 0.9, a: 0.004, d: 0.22, gain: 0.5 * power })
            noise(out, t + 0.08, { type: 'highpass', f: 5000, a: 0.04, d: 0.3, gain: 0.06 * power })
            return 0.5
        },
        'impact-glass'(out, t, p, power) {
            noise(out, t, { type: 'highpass', f: 5200, d: 0.05, a: 0.0005, gain: 0.6 * power })
            ring(out, t, (3100 + rng() * 800) * p, BELL, 0.3, 0.1 * power)
            return 0.4
        },
        'impact-enemy'(out, t, p, power) {
            // A hit on a Lamplighter's shell: clank, and a spit of shorted current.
            ring(out, t, (540 + rng() * 120) * p, BAR, 0.35, 0.18 * power)
            noise(out, t, { type: 'bandpass', f: 1800, q: 2, d: 0.05, a: 0.0005, gain: 0.6 * power })
            tone(out, t + 0.02, {
                type: 'sawtooth',
                f: 2400 * p,
                f1: 300 * p,
                glide: 0.08,
                d: 0.07,
                gain: 0.06 * power,
            })
            return 0.5
        },
        splash(out, t, p, power) {
            recipes['impact-water'](out, t, p * 0.8, power)
            noise(out, t + 0.05, {
                kind: 'pink',
                type: 'bandpass',
                f: 700,
                f1: 1800,
                q: 0.7,
                a: 0.08,
                d: 0.5,
                gain: 0.4 * power,
            })
            return 0.9
        },
        glass(out, t, p, power) {
            // A pane letting go: the crack, then shards ringing as they land.
            noise(out, t, { type: 'highpass', f: 3800, d: 0.09, a: 0.0005, gain: 0.8 * power })
            for (let i = 0; i < 9; i++) {
                const at = t + rng() * rng() * 0.7
                ring(out, at, (2400 + rng() * 4200) * p, BELL, 0.12 + rng() * 0.2, 0.05 * power)
            }
            noise(out, t + 0.1, { type: 'highpass', f: 6500, a: 0.1, d: 0.5, gain: 0.07 * power })
            return 1
        },
        explode(out, t, p, power) {
            tone(out, t, { f: 110 * p, f1: 28 * p, glide: 0.35, d: 0.6, gain: 1.0 * power })
            noise(out, t, { type: 'highpass', f: 1500, d: 0.05, a: 0.0005, gain: 0.9 * power })
            noise(out, t, { kind: 'brown', type: 'lowpass', f: 1400, f1: 120, d: 0.9, gain: 1.0 * power })
            noise(out, t + 0.1, { kind: 'pink', type: 'bandpass', f: 900, q: 0.6, a: 0.15, d: 1.2, gain: 0.25 * power })
            for (let i = 0; i < 5; i++) click(out, t + 0.2 + rng() * 0.9, 0.15 * power, 1500 + rng() * 3000)
            return 1.8
        },
        // A single drop into still water: the pitch rises as the bubble closes.
        drip(out, t, p) {
            const f = (700 + rng() * 900) * p
            tone(out, t, { f, f1: f * 1.9, glide: 0.028, d: 0.07, a: 0.001, gain: 0.5 })
            tone(out, t + 0.004, { f: f * 0.5, f1: f * 0.62, glide: 0.05, d: 0.05, gain: 0.15 })
            noise(out, t, { type: 'highpass', f: 5000, d: 0.008, a: 0.0005, gain: 0.12 })
            return 0.15
        },
        'tube-tick'(out, t, p) {
            click(out, t, 0.5, 4200 * p)
            tone(out, t, { type: 'sawtooth', f: 100, d: 0.05, gain: 0.05 })
            ring(out, t, 2900 * p, BELL, 0.05, 0.03)
            return 0.1
        },
        // Lamplighter voices. They speak in sonar and glass.
        'lamplighter-ping'(out, t, p) {
            const f = 1318.5 * p
            tone(out, t, { f: f * 1.012, f1: f, glide: 0.06, d: 1.1, a: 0.004, gain: 0.32 })
            tone(out, t, { f: f * 2.005, d: 0.5, a: 0.004, gain: 0.07 })
            tone(out, t, { f: f * 0.5, d: 0.7, a: 0.01, gain: 0.08 })
            noise(out, t, { type: 'bandpass', f, q: 9, d: 0.03, a: 0.001, gain: 0.25 })
            tone(out, t + 0.19, { f: f * 1.5, d: 0.5, a: 0.004, gain: 0.1 })
            return 1.4
        },
        'lamplighter-alert'(out, t, p) {
            // The searchlight has found something: a rising two-voice query, then three hard pips.
            tone(out, t, { type: 'sawtooth', f: 392 * p, f1: 1396 * p, glide: 0.45, a: 0.05, d: 0.5, gain: 0.11 })
            tone(out, t, { type: 'square', f: 396 * p, f1: 1480 * p, glide: 0.45, a: 0.05, d: 0.5, gain: 0.06 })
            noise(out, t, { type: 'bandpass', f: 800, f1: 3600, q: 3, a: 0.2, d: 0.3, gain: 0.12 })
            for (let i = 0; i < 3; i++) {
                tone(out, t + 0.52 + i * 0.11, { type: 'square', f: 1568 * p, d: 0.05, a: 0.002, gain: 0.1 })
                tone(out, t + 0.52 + i * 0.11, { f: 2349 * p, d: 0.07, a: 0.002, gain: 0.12 })
            }
            return 1.1
        },
        'lamplighter-death'(out, t, p) {
            // The voice winds down and breaks up; the shell rings; the lamp pops.
            tone(out, t, { type: 'sawtooth', f: 880 * p, f1: 48 * p, glide: 1.3, a: 0.01, d: 1.5, gain: 0.14 })
            tone(out, t, { type: 'square', f: 1320 * p, f1: 61 * p, glide: 1.1, a: 0.01, d: 1.3, gain: 0.07 })
            for (let i = 0; i < 7; i++) {
                const at = t + 0.05 + rng() * 1.1
                noise(out, at, { type: 'bandpass', f: 1500 + rng() * 4000, q: 4, d: 0.03, a: 0.0005, gain: 0.4 })
            }
            ring(out, t + 0.02, 410 * p, BAR, 1.2, 0.16)
            noise(out, t + 1.25, { type: 'highpass', f: 2500, d: 0.06, a: 0.0005, gain: 0.6 })
            tone(out, t + 1.25, { f: 140 * p, f1: 38 * p, glide: 0.2, d: 0.4, gain: 0.7 })
            return 2.2
        },
        // --- The turn (src/game/director.js cues) ---
        // The pump runs down: the drone of the motor falls through the floor, the chuff slows, a last clunk.
        'pump-stop'(out, t, p) {
            tone(out, t, { type: 'sawtooth', f: 58 * p, f1: 11 * p, glide: 3.4, a: 0.05, d: 3.6, gain: 0.34 })
            tone(out, t, { f: 116 * p, f1: 20 * p, glide: 3.2, a: 0.05, d: 3.2, gain: 0.3 })
            noise(out, t, { kind: 'brown', type: 'lowpass', f: 420, f1: 60, a: 0.1, d: 3.4, gain: 0.9 })
            // Chuffs, each later than the last.
            let at = 0.2
            for (let i = 0; i < 9; i++) {
                noise(out, t + at, { kind: 'pink', type: 'bandpass', f: 260 - i * 18, q: 1.4, a: 0.02, d: 0.16, gain: 0.5 })
                at += 0.2 + i * 0.07
            }
            ring(out, t + 3.55, 92 * p, BAR, 2.4, 0.3, 0.004)
            noise(out, t + 3.55, { kind: 'pink', type: 'lowpass', f: 900, d: 0.12, gain: 0.7 })
            return 6
        },
        // A row of lamps loses power: the contactor drops out, and the tubes ping as they cool.
        relay(out, t, p) {
            click(out, t, 1, 1700 * p)
            tone(out, t, { f: 132 * p, f1: 58 * p, glide: 0.08, d: 0.16, gain: 0.8 })
            noise(out, t, { kind: 'pink', type: 'lowpass', f: 1100, d: 0.09, gain: 0.7 })
            ring(out, t + 0.01, 780 * p, PLATE, 0.5, 0.05)
            tone(out, t + 0.02, { type: 'sawtooth', f: 100 * p, f1: 40 * p, glide: 0.5, a: 0.005, d: 0.5, gain: 0.08 })
            return 0.8
        },
        // The water lets go and runs back to the outfall: a long drag of it over the floor, falling in pitch.
        drawback(out, t, p) {
            noise(out, t, { kind: 'pink', type: 'bandpass', f: 1300 * p, f1: 240 * p, q: 0.8, a: 1.3, d: 3.4, gain: 0.8 })
            noise(out, t + 0.3, { type: 'bandpass', f: 3800, f1: 900, q: 1.2, a: 1.6, d: 2.6, gain: 0.16 })
            noise(out, t, { kind: 'brown', type: 'lowpass', f: 260, a: 1.5, d: 3.2, gain: 0.8 })
            return 5.5
        },
        // Steel holding back the sea, and not for long: a bowed groan, a creak that climbs, rivets letting go.
        groan(out, t, p) {
            for (const f of [41.2, 55, 61.7]) {
                tone(out, t, { type: 'sawtooth', f: f * p, f1: f * p * 1.09, glide: 3, a: 0.7, d: 2.9, gain: 0.12 })
            }
            ring(out, t + 0.2, 98 * p, BELL, 3.4, 0.12, 0.5)
            noise(out, t + 0.5, { kind: 'pink', type: 'bandpass', f: 320 * p, f1: 980 * p, q: 14, a: 1.4, d: 1.3, gain: 0.5 })
            for (const at of [1.5, 2.15, 2.5, 2.72]) {
                click(out, t + at, 0.8, 900 + at * 500)
                tone(out, t + at, { f: 160, f1: 70, glide: 0.05, d: 0.09, gain: 0.5 })
            }
            return 4.2
        },
        // The outfall gives way: the blow, the tear of steel, and the sea coming through after it.
        seaburst(out, t, p) {
            tone(out, t, { f: 64 * p, f1: 22 * p, glide: 0.9, a: 0.004, d: 1.6, gain: 1.3 })
            tone(out, t, { type: 'triangle', f: 128 * p, f1: 36 * p, glide: 0.4, a: 0.003, d: 0.6, gain: 0.6 })
            noise(out, t, { type: 'highpass', f: 1800, d: 0.09, a: 0.001, gain: 1 })
            noise(out, t, { kind: 'brown', type: 'lowpass', f: 900, f1: 120, a: 0.01, d: 2.6, gain: 1.5 })
            ring(out, t + 0.03, 143 * p, BAR, 2.6, 0.22)
            ring(out, t + 0.31, 211 * p, PLATE, 1.6, 0.14)
            // The water: arrives a beat behind the blow and does not stop.
            noise(out, t + 0.25, { kind: 'pink', type: 'lowpass', f: 2600, f1: 700, a: 0.5, d: 4.5, gain: 1 })
            noise(out, t + 0.35, { type: 'bandpass', f: 3200, f1: 1400, q: 0.6, a: 0.7, d: 3.5, gain: 0.25 })
            return 6
        },
        // The bore reaches the lift: a mass of water on a steel cage.
        'wave-hit'(out, t, p) {
            tone(out, t, { f: 78 * p, f1: 30 * p, glide: 0.5, a: 0.004, d: 0.9, gain: 1.1 })
            noise(out, t, { kind: 'pink', type: 'lowpass', f: 3200, f1: 500, a: 0.01, d: 1.6, gain: 1.1 })
            noise(out, t + 0.05, { type: 'bandpass', f: 4200, f1: 1500, q: 0.7, a: 0.08, d: 1.1, gain: 0.3 })
            ring(out, t + 0.02, 176 * p, PLATE, 2.2, 0.2)
            ring(out, t + 0.12, 437 * p, BAR, 1.2, 0.08)
            return 2.6
        },
        // Going under: the thump of the water closing, and air leaving.
        plunge(out, t, p) {
            tone(out, t, { f: 90 * p, f1: 38 * p, glide: 0.25, d: 0.5, gain: 0.9 })
            noise(out, t, { kind: 'brown', type: 'lowpass', f: 600, d: 0.7, a: 0.01, gain: 1.2 })
            for (let i = 0; i < 9; i++) {
                const at = 0.1 + rng() * 1.3
                const f = (280 + rng() * 520) * p
                tone(out, t + at, { f, f1: f * 1.7, glide: 0.07, d: 0.07, a: 0.004, gain: 0.16 })
            }
            return 1.6
        },
        // The lift: the brake lets go, the hoist motor winds up and holds, chain over the sheave.
        lift(out, t, p) {
            click(out, t, 1, 800)
            ring(out, t, 118 * p, BAR, 1.2, 0.25)
            tone(out, t + 0.1, { type: 'sawtooth', f: 37 * p, f1: 74 * p, glide: 1.6, a: 0.5, d: 22, gain: 0.16 })
            tone(out, t + 0.1, { type: 'square', f: 111 * p, f1: 222 * p, glide: 1.6, a: 0.6, d: 22, gain: 0.035 })
            noise(out, t + 0.1, { kind: 'pink', type: 'bandpass', f: 500, f1: 1100, q: 1.5, a: 1.2, d: 22, gain: 0.2 })
            for (let i = 0; i < 40; i++) click(out, t + 0.6 + i * 0.27 + rng() * 0.03, 0.2 + rng() * 0.15, 2600 + rng() * 900)
            return 11.5
        },
        'lift-stop'(out, t, p) {
            tone(out, t, { f: 104 * p, f1: 46 * p, glide: 0.1, d: 0.3, gain: 0.9 })
            click(out, t, 1, 1200)
            ring(out, t, 131 * p, BAR, 2.8, 0.28)
            ring(out, t + 0.18, 392 * p, PLATE, 1.4, 0.07)
            noise(out, t + 0.05, { kind: 'pink', type: 'lowpass', f: 700, d: 0.4, gain: 0.5 })
            return 3
        },
        // First light: an open fifth and its third coming up slowly out of nothing, and holding.
        dawn(out, t, p) {
            const chord = [73.42, 110, 146.83, 220, 277.18, 329.63, 440]
            for (let i = 0; i < chord.length; i++) {
                const f = chord[i] * p * (1 + (rng() - 0.5) * 0.003)
                tone(out, t + i * 0.9, { f, a: 3.5 + i * 0.4, d: 16, gain: 0.085 / (1 + i * 0.22) })
                tone(out, t + i * 0.9, { type: 'triangle', f: f * 2.003, a: 5, d: 12, gain: 0.012 })
            }
            noise(out, t, { kind: 'pink', type: 'bandpass', f: 880, q: 9, a: 5, d: 12, gain: 0.05 })
            return 22
        },
        'ui-blip'(out, t, p) {
            tone(out, t, { f: 1175 * p, d: 0.05, a: 0.002, gain: 0.12 })
            tone(out, t + 0.012, { type: 'triangle', f: 2350 * p, d: 0.03, a: 0.002, gain: 0.04 })
            return 0.1
        },
        'ui-confirm'(out, t, p) {
            tone(out, t, { f: 880 * p, d: 0.08, a: 0.002, gain: 0.12 })
            tone(out, t + 0.07, { f: 1318.5 * p, d: 0.14, a: 0.002, gain: 0.12 })
            return 0.3
        },
        'ui-deny'(out, t, p) {
            tone(out, t, { type: 'triangle', f: 233 * p, d: 0.09, a: 0.002, gain: 0.2 })
            tone(out, t + 0.08, { type: 'triangle', f: 196 * p, d: 0.14, a: 0.002, gain: 0.2 })
            return 0.3
        },
        'ui-objective'(out, t, p) {
            ring(out, t, 587.3 * p, [1, 1.5, 2, 3], 0.9, 0.09, 0.01)
            tone(out, t + 0.14, { f: 880 * p, d: 0.7, a: 0.01, gain: 0.07 })
            return 1
        },
        // A far-off groan of steel for the music bed: slow, bowed, mostly reverb.
        swell(out, t, p) {
            const base = (73.42 * (rng() < 0.5 ? 2 : 3) * p) / (rng() < 0.3 ? 2 : 1)
            for (let i = 0; i < BELL.length; i++) {
                const f = base * BELL[i] * (1 + (rng() - 0.5) * 0.004)
                tone(out, t + rng() * 0.6, {
                    f,
                    f1: f * 0.985,
                    glide: 7,
                    a: 2.2 + rng() * 1.5,
                    d: 5,
                    gain: 0.07 / (1 + i * 0.4),
                })
            }
            noise(out, t, { kind: 'pink', type: 'bandpass', f: base * 4, q: 12, a: 3, d: 4, gain: 0.12 })
            return 9
        },
    }

    function click(out, t, gain, hz) {
        noise(out, t, { type: 'bandpass', f: hz, q: 2.2, d: 0.012, a: 0.0005, gain })
    }

    /**
     * Thunder for a strike `distanceM` away: nothing, then (if close) a tearing crack, a body, and a long roll
     * that is mostly reverb. Not positional: it comes down every grate at once.
     */
    function thunder(power, distanceM, when) {
        const delayS = Math.min(Math.max(distanceM / SPEED_OF_SOUND_MPS, 0.12), 5)
        const t = ac.currentTime + (when ?? 0) + delayS
        const near = Math.min(1, Math.max(0, 1 - distanceM / 1400))
        const p = Math.min(1, Math.max(0.15, power))
        const out = flatOut(0.9 * p, 0.55)
        const cracks = 2 + Math.floor(rng() * 4 * near)
        let at = t
        for (let i = 0; i < cracks; i++) {
            noise(out, at, {
                type: 'bandpass',
                f: 900 + near * 2200,
                f1: 300,
                q: 0.5,
                d: 0.09 + rng() * 0.1,
                a: 0.001,
                gain: (0.5 + near * 0.7) / (1 + i * 0.3),
                pan: rng() * 1.2 - 0.6,
            })
            at += 0.03 + rng() * 0.09
        }
        noise(out, t + 0.02, { kind: 'brown', type: 'lowpass', f: 500, f1: 70, a: 0.03, d: 2.2, gain: 1.3 })
        tone(out, t + 0.02, { f: 62, f1: 31, glide: 1.2, a: 0.02, d: 1.6, gain: 0.5 })
        // The roll: a handful of late arrivals from further along the channel, each lower and softer.
        let rollAt = t + 0.5
        const bumps = 5 + Math.floor(rng() * 4)
        for (let i = 0; i < bumps; i++) {
            const k = 1 - i / bumps
            noise(out, rollAt, {
                kind: 'brown',
                type: 'lowpass',
                f: 110 + 240 * k * rng(),
                f1: 60,
                a: 0.25 + rng() * 0.4,
                d: 1.4 + rng() * 1.6,
                gain: (0.35 + 0.6 * rng()) * (0.35 + 0.65 * k),
                pan: rng() * 1.6 - 0.8,
            })
            rollAt += 0.5 + rng() * 1.1
        }
        return delayS
    }

    /** A per-play output for a sound with no position: straight to the bus, with its own reverb send. */
    function flatOut(gain, wet) {
        const out = ac.createGain()
        out.gain.value = gain
        out.connect(dry)
        if (wet > 0) {
            const send = ac.createGain()
            send.gain.value = wet
            out.connect(send)
            send.connect(reverbIn)
        }
        return out
    }

    // How each sound sits in the room: reference distance (m), reverb send, loudness, minimum gap between plays.
    const DEFAULT_MIX = { ref: 3, wet: 0.25, gain: 1, gapS: 0.03 }
    const MIX = {
        dry: { ref: 2, wet: 0.08, gain: 0.7, gapS: 0.08 },
        'step-concrete': { ref: 2, wet: 0.18, gain: 0.34, gapS: 0.12 },
        'step-wade': { ref: 2, wet: 0.2, gain: 0.55, gapS: 0.12 },
        'step-metal': { ref: 2, wet: 0.2, gain: 0.4, gapS: 0.12 },
        'impact-concrete': { ref: 4, wet: 0.3, gain: 0.7, gapS: 0.03 },
        'impact-metal': { ref: 4, wet: 0.35, gain: 0.7, gapS: 0.03 },
        'impact-water': { ref: 4, wet: 0.3, gain: 0.6, gapS: 0.03 },
        'impact-glass': { ref: 4, wet: 0.3, gain: 0.6, gapS: 0.03 },
        'impact-enemy': { ref: 5, wet: 0.3, gain: 0.8, gapS: 0.03 },
        splash: { ref: 4, wet: 0.35, gain: 0.7, gapS: 0.05 },
        glass: { ref: 5, wet: 0.4, gain: 0.8, gapS: 0.08 },
        explode: { ref: 10, wet: 0.6, gain: 1, gapS: 0.08 },
        drip: { ref: 2.5, wet: 0.55, gain: 0.5, gapS: 0.02 },
        'tube-tick': { ref: 1.5, wet: 0.1, gain: 1, gapS: 0.02 },
        'lamplighter-ping': { ref: 7, wet: 0.6, gain: 0.8, gapS: 0.15 },
        'lamplighter-alert': { ref: 8, wet: 0.45, gain: 0.9, gapS: 0.3 },
        'lamplighter-death': { ref: 8, wet: 0.5, gain: 0.8, gapS: 0.2 },
        'ui-blip': { ref: 1, wet: 0, gain: 1.2, gapS: 0.03 },
        'ui-confirm': { ref: 1, wet: 0.03, gain: 0.9, gapS: 0.05 },
        'ui-deny': { ref: 1, wet: 0.03, gain: 0.7, gapS: 0.05 },
        'ui-objective': { ref: 1, wet: 0.2, gain: 0.7, gapS: 0.3 },
        swell: { ref: 14, wet: 0.7, gain: 0.5, gapS: 1 },
        'pump-stop': { ref: 30, wet: 0.5, gain: 1, gapS: 1 },
        relay: { ref: 18, wet: 0.8, gain: 1, gapS: 0.1 },
        drawback: { ref: 1, wet: 0.35, gain: 0.6, gapS: 1 },
        groan: { ref: 40, wet: 0.8, gain: 1, gapS: 1 },
        seaburst: { ref: 45, wet: 0.7, gain: 1.2, gapS: 1 },
        'wave-hit': { ref: 8, wet: 0.5, gain: 1.1, gapS: 0.5 },
        plunge: { ref: 1, wet: 0.05, gain: 0.9, gapS: 0.5 },
        lift: { ref: 6, wet: 0.3, gain: 0.8, gapS: 2 },
        'lift-stop': { ref: 6, wet: 0.4, gain: 0.9, gapS: 1 },
        dawn: { ref: 1, wet: 0.5, gain: 1, gapS: 5 },
    }
    const lastPlayed = new Map()
    for (const name of Object.keys(recipes)) lastPlayed.set(name, -100)

    const ALIASES = {
        step: 'step-concrete',
        impact: 'impact-concrete',
        break: 'glass',
        shatter: 'glass',
        explosion: 'explode',
        blip: 'ui-blip',
        ui: 'ui-blip',
        'impact-flesh': 'impact-enemy',
        'impact-drone': 'impact-enemy',
        'impact-lamplighter': 'impact-enemy',
        'impact-grating': 'impact-metal',
        'impact-wood': 'impact-concrete',
        'impact-core': 'impact-metal',
        'dry-fire': 'dry',
        empty: 'dry',
        'impact-rubber': 'impact-concrete',
        'step-water': 'step-wade',
        'step-grating': 'step-metal',
    }

    /** A name nobody registered: find the nearest thing by what the name says, so a neighbour is not silent. */
    function guess(name) {
        if (name.includes('glass')) return 'glass'
        if (name.includes('explo') || name.includes('boom')) return 'explode'
        if (name.includes('splash') || name.includes('water')) return 'splash'
        if (name.includes('metal') || name.includes('clank')) return 'impact-metal'
        if (name.includes('impact') || name.includes('debris')) return 'impact-concrete'
        if (name.includes('step') || name.includes('land')) return 'step-concrete'
        if (name.includes('ui') || name.includes('hud') || name.includes('click') || name.includes('pickup')) {
            return 'ui-blip'
        }
        return name
    }

    /**
     * Play a one-shot. x, y, z: world position, or hasPos false for a sound in the listener's head (the player's
     * own lamp, UI). when: seconds from now. Returns false if the name is unknown or it was rate limited.
     */
    function play(name, hasPos, x, y, z, gain, pitch, when) {
        let recipe = recipes[name]
        if (!recipe) {
            name = ALIASES[name] ?? guess(name)
            recipe = recipes[name]
            if (!recipe) return false
        }
        const mix = MIX[name] ?? DEFAULT_MIX
        const t = ac.currentTime + 0.004 + (when ?? 0)
        if (t - lastPlayed.get(name) < mix.gapS) return false
        lastPlayed.set(name, t)
        const level = Math.min(Math.max(gain ?? 1, 0), 3)
        const p = Math.min(Math.max(pitch ?? 1, 0.25), 4) * (0.97 + rng() * 0.06)

        if (!hasPos) {
            recipe(flatOut(mix.gain * level, mix.wet), t, p, Math.min(level, 1.5))
            return true
        }
        const voice = takeVoice()
        const dx = x - ear.x
        const dy = y - ear.y
        const dz = z - ear.z
        const distM = Math.sqrt(dx * dx + dy * dy + dz * dz)
        voice.panner.refDistance = mix.ref
        placePanner(voice.panner, x, y, z)
        // The reverberant level drops at about a third of the rate of the direct sound.
        const far = Math.max(0, distM - mix.ref)
        voice.send.gain.setValueAtTime(mix.wet * (mix.ref / (mix.ref + far * 0.3)), t)
        const out = ac.createGain()
        out.gain.value = mix.gain * level
        out.connect(voice.input)
        voice.busyUntil = t + recipe(out, t, p, Math.min(level, 1.5))
        return true
    }

    // --- Beds: looping layers that run for the whole session ---

    function loopNoise(kind, rate) {
        const source = ac.createBufferSource()
        source.buffer = buffers[kind]
        source.loop = true
        source.playbackRate.value = rate ?? 1
        source.start(0, rng() * (buffers[kind].duration - 0.2))
        return source
    }

    function filter(type, hz, q) {
        const node = ac.createBiquadFilter()
        node.type = type
        node.frequency.value = hz
        node.Q.value = q ?? 0.7
        return node
    }

    function gainNode(value) {
        const node = ac.createGain()
        node.gain.value = value
        return node
    }

    function oscillator(type, hz) {
        const osc = ac.createOscillator()
        osc.type = type
        osc.frequency.value = hz
        osc.start(0)
        return osc
    }

    /** A slow oscillator wired to a parameter: param swings by ±depth around its own value. */
    function lfo(hz, depth, param, type) {
        const osc = oscillator(type ?? 'sine', hz)
        const amount = gainNode(depth)
        osc.connect(amount)
        amount.connect(param)
        return osc
    }

    function chain(...nodes) {
        for (let i = 1; i < nodes.length; i++) nodes[i - 1].connect(nodes[i])
        return nodes[nodes.length - 1]
    }

    /** A fixed place in the world that sounds forever: { input, panner, level }. */
    function emitter(x, y, z, refM, rolloff, wet, bus) {
        const input = gainNode(1)
        const panner = makePanner(refM, rolloff, bedPanningModel)
        placePanner(panner, x, y, z)
        input.connect(panner)
        panner.connect(bus)
        if (wet > 0) chain(input, gainNode(wet), bus.send)
        return { input, panner }
    }

    /**
     * One named layer of the ambience: a level trim into the bed bus, with its own reverb send behind the trim so
     * a layer turned down takes its tail with it.
     */
    function layer(name, levels) {
        const level = levels?.[name] ?? 1
        // The pump has one bus per emitter: all of them answer to the layer's name.
        const made = (layers[name] ??= { base: level, want: 1, buses: [] })
        const bus = gainNode(level)
        bus.connect(bedBus)
        bus.send = gainNode(level)
        bus.send.connect(reverbIn)
        made.buses.push(bus)
        return bus
    }

    function applyLayer(made, seconds) {
        const t = ac.currentTime
        const tc = Math.max(seconds, 0.01) / 3
        const level = made.base * made.want * hush
        for (const bus of made.buses) {
            bus.gain.setTargetAtTime(level, t, tc)
            bus.send.gain.setTargetAtTime(level, t, tc)
        }
    }

    /**
     * Fade one layer of the ambience ('rain', 'wind', 'columns', 'water', 'heart', 'lamps', 'enemies', 'music',
     * 'surge') to `level` times its own level, reaching it in about `seconds`. The pump stops this way, and the
     * rain ends.
     */
    function setLayer(name, level, seconds = 1) {
        const made = layers[name]
        if (!made) return
        made.want = Math.max(0, +level || 0)
        applyLayer(made, seconds)
    }

    /** Scale every layer at once, tails included: 0 is a hall holding its breath, 1 is the hall again. */
    function setHush(level, seconds = 1) {
        hush = Math.min(Math.max(+level || 0, 0), 1)
        for (const name in layers) applyLayer(layers[name], seconds)
    }

    /** x in 0..1: how far under water the ear is. Writes only on change. */
    function setMuffle(x) {
        const level = Math.min(Math.max(+x || 0, 0), 1)
        if (Math.abs(level - muffled) < 0.01 && !(level === 0 && muffled !== 0)) return
        muffled = level
        const hz = MUFFLE_OPEN_HZ * (MUFFLE_SHUT_HZ / MUFFLE_OPEN_HZ) ** level
        muffle.frequency.setTargetAtTime(hz, ac.currentTime, 0.04)
    }

    const beds = { started: false, enabled: true }
    const layers = {}
    let hush = 1
    let muffled = 0
    const music = { level: 0, target: 0, filter: null, gain: null, tension: null, pulse: null, bus: null }
    const surge = { level: 0, gain: null, tone: null }
    const heart = { gain: null, rate: null, chuffRate: null }
    const lampSlots = []
    const hums = []
    const bedBus = gainNode(1)
    bedBus.connect(dry)

    /**
     * Start every ambient layer. world: { grates: [[x, y, z]...], heart: [x, y, z] | null, trickles: [[x, y,
     * z]...], levels } positions already resolved from the layout by the caller. levels trims a layer by name:
     * { rain, wind, columns, water, heart, lamps, enemies, music, surge } each defaulting to 1. hums: how many
     * drone hums to build (setHum drives them).
     */
    function startAmbience(world = {}) {
        if (beds.started) return
        beds.started = true

        // Rain on the roof and the sea wall, heard through 2 m of concrete: a wide, dull roar with gusts in it.
        const levels = world.levels
        const rainBus = layer('rain', levels)
        const rain = gainNode(0.11)
        chain(rain, rainBus)
        chain(rain, gainNode(0.25), rainBus.send)
        for (const side of [-1, 1]) {
            const pan = ac.createStereoPanner()
            pan.pan.value = side * 0.75
            chain(
                loopNoise('pink', side < 0 ? 1 : 0.93),
                filter('bandpass', 1300, 0.45),
                filter('lowpass', 3600),
                pan,
                rain,
            )
        }
        chain(loopNoise('white', 0.8), filter('highpass', 6200), gainNode(0.035), rain)
        lfo(0.071, 0.04, rain.gain)
        lfo(0.193, 0.02, rain.gain)

        // Wind across the grates: a narrow band that wanders, so it reads as a moan and not as noise.
        const windBand = filter('bandpass', 310, 3.2)
        const wind = gainNode(0.1)
        const windBus = layer('wind', levels)
        chain(loopNoise('pink', 0.7), windBand, wind, windBus)
        chain(wind, gainNode(0.5), windBus.send)
        lfo(0.047, 130, windBand.frequency)
        lfo(0.113, 45, windBand.frequency)
        lfo(0.083, 0.07, wind.gain)

        // Columns of rain falling through each grate onto the water: bright hiss with a drumming body.
        const columnBus = layer('columns', levels)
        for (const g of world.grates ?? []) {
            const column = emitter(g[0], g[1], g[2], 4.5, 1.5, 0.06, columnBus)
            const level = gainNode(0.2)
            chain(loopNoise('white', 0.9 + rng() * 0.25), filter('highpass', 2100), filter('peaking', 5200, 0.8), level)
            chain(loopNoise('pink', 1 + rng() * 0.2), filter('bandpass', 620, 0.6), gainNode(0.9), level)
            lfo(0.21 + rng() * 0.3, 0.05, level.gain)
            level.connect(column.input)
        }

        // Water lapping at the pillars: slow, low, never quite periodic.
        const lapGain = gainNode(0.07)
        const lapPan = ac.createStereoPanner()
        const waterBus = layer('water', levels)
        chain(loopNoise('brown', 1), filter('lowpass', 430), filter('highpass', 60), lapGain, lapPan, waterBus)
        lfo(0.23, 0.035, lapGain.gain)
        lfo(0.37, 0.025, lapGain.gain)
        lfo(0.041, 0.5, lapPan.pan)
        const slapGain = gainNode(0.012)
        chain(loopNoise('pink', 1.3), filter('bandpass', 900, 1.2), slapGain, lapPan)
        lfo(0.31, 0.011, slapGain.gain)

        // Trickles: water running down a pillar. A band of hiss whose level is itself noise, so it gurgles.
        for (const p of world.trickles ?? []) {
            const spot = emitter(p[0], p[1], p[2], 2.2, 1.6, 0.08, waterBus)
            const level = gainNode(0.16)
            chain(loopNoise('white', 1.1), filter('bandpass', 2600 + rng() * 1400, 3.5), level, spot.input)
            chain(loopNoise('white', 0.37 + rng() * 0.2), filter('lowpass', 9), gainNode(0.9), level.gain)
        }

        // The Heart: detuned low saws beating against each other, a sub, a turbine whine, and a ramped throb
        // that chuffs air on every stroke.
        if (world.heart) {
            const h = world.heart
            const pump = emitter(h[0], h[1], h[2], 12, 1, 0.03, layer('heart', levels))
            const level = gainNode(0.36)
            const body = filter('lowpass', 185, 1.3)
            const drone = gainNode(0.5)
            chain(oscillator('sawtooth', 41.2), gainNode(0.5), body)
            chain(oscillator('sawtooth', 41.57), gainNode(0.5), body)
            chain(oscillator('sawtooth', 61.9), gainNode(0.18), body)
            chain(oscillator('sine', 27.5), gainNode(0.7), drone)
            chain(body, drone, level)
            lfo(0.09, 45, body.frequency)
            // A negative depth turns the rising saw into a stroke: the level jumps, then falls away.
            const stroke = lfo(1.35, -0.2, drone.gain, 'sawtooth')
            const chuff = gainNode(0.11)
            chain(loopNoise('pink', 0.8), filter('bandpass', 540, 1.4), chuff, level)
            const chuffStroke = lfo(1.35, -0.1, chuff.gain, 'sawtooth')
            const whine = gainNode(0.018)
            chain(oscillator('sine', 331), whine, level)
            chain(oscillator('sine', 334.3), whine)
            chain(oscillator('triangle', 662.9), gainNode(0.3), whine)
            level.connect(pump.input)
            heart.gain = level.gain
            heart.rate = stroke.frequency
            heart.chuffRate = chuffStroke.frequency
        }

        // Lamp buzz: three emitters that follow the three nearest lamps (the caller moves them).
        const lampBus = layer('lamps', levels)
        for (let i = 0; i < 3; i++) {
            const slot = emitter(0, -100, 0, 2.5, 1.4, 0.015, lampBus)
            const level = gainNode(0)
            const hz = 100 + i * 0.4
            chain(oscillator('sawtooth', hz), filter('bandpass', 2300 + i * 350, 5), gainNode(0.5), level)
            chain(oscillator('square', hz * 2), filter('lowpass', 700), gainNode(0.06), level)
            chain(oscillator('sine', hz), gainNode(0.35), level)
            level.connect(slot.input)
            lampSlots.push({ panner: slot.panner, gain: level.gain, lamp: -1 })
        }

        // Music: a slow D minor pad whose voices drift in and out on their own clocks. Intensity opens the filter,
        // brings in a tritone and a low pulse.
        const bus = gainNode(0.022)
        const tone0 = filter('lowpass', 520, 0.8)
        const musicBus = layer('music', levels)
        chain(tone0, bus, musicBus)
        chain(bus, gainNode(0.4), musicBus.send)
        const notes = [73.42, 110, 146.83, 174.61, 220]
        for (let i = 0; i < notes.length; i++) {
            const voice = gainNode(0.5)
            for (const cents of [-7, 6]) {
                const osc = oscillator('sawtooth', notes[i])
                osc.detune.value = cents + i
                chain(osc, gainNode(0.3 / (1 + i * 0.25)), voice)
            }
            chain(oscillator('triangle', notes[i] / 2), gainNode(0.25), voice)
            lfo(0.017 + i * 0.0071, 0.45, voice.gain)
            voice.connect(tone0)
        }
        const tension = gainNode(0)
        chain(oscillator('sawtooth', 155.56), gainNode(0.25), tension)
        chain(oscillator('sawtooth', 207.65), gainNode(0.2), tension)
        chain(oscillator('sawtooth', 311.9), gainNode(0.08), tension)
        tension.connect(tone0)
        const pulse = gainNode(0)
        const pulseShape = gainNode(0.5)
        chain(oscillator('sawtooth', 36.71), filter('lowpass', 140, 2), pulseShape, pulse, musicBus)
        chain(oscillator('sine', 73.42), gainNode(0.5), pulseShape)
        lfo(2.2, -0.5, pulseShape.gain, 'sawtooth')
        // Lamplighters: each hovering drone carries a rotor throb and a thin servo whine that climbs when it has
        // seen you. Silent until setHum places one.
        const humBus = layer('enemies', levels)
        for (let i = 0; i < (world.hums ?? 0); i++) {
            const spot = emitter(0, -100, 0, 5, 1.2, 0.05, humBus)
            const level = gainNode(0)
            const rotor = gainNode(0.6)
            const body = filter('lowpass', 420, 1.1)
            const low = oscillator('sawtooth', 92 + i * 1.7)
            const mid = oscillator('triangle', 138.6 + i * 2.3)
            const whine = oscillator('sine', 622 + i * 9)
            chain(low, gainNode(0.3), body, rotor, level)
            chain(mid, gainNode(0.3), body)
            chain(whine, gainNode(0.035), level)
            chain(loopNoise('pink', 1), filter('bandpass', 1500, 2), gainNode(0.12), rotor)
            lfo(11 + i * 0.7, 0.3, rotor.gain)
            lfo(5.3, 6, whine.frequency)
            level.connect(spot.input)
            hums.push({
                panner: spot.panner,
                gain: level.gain,
                detunes: [low.detune, mid.detune, whine.detune],
                level: 0,
                pitch: 1,
            })
        }

        // The Surge: a wall of water coming up the hall. Silent until setSurge.
        const surgeBus = layer('surge', levels)
        const roar = gainNode(0)
        const roarTone = filter('lowpass', 220, 0.8)
        chain(loopNoise('brown', 1.2), roarTone, roar, surgeBus)
        chain(loopNoise('pink', 0.8), filter('bandpass', 700, 0.5), gainNode(0.7), roar)
        chain(loopNoise('white', 0.7), filter('highpass', 3500), gainNode(0.08), roar)
        chain(roar, gainNode(0.3), surgeBus.send)
        surge.gain = roar.gain
        surge.tone = roarTone.frequency

        music.filter = tone0.frequency
        music.gain = bus.gain
        music.tension = tension.gain
        music.pulse = pulse.gain
        applyIntensity()
    }

    function applyIntensity() {
        if (!music.gain) return
        const x = music.level
        music.filter.value = 480 + 1900 * x * x
        music.gain.value = 0.022 + 0.034 * x
        music.tension.value = 0.9 * Math.max(0, x - 0.35)
        music.pulse.value = 0.1 * Math.max(0, x - 0.5) * 2
        if (heart.gain) {
            heart.gain.value = 0.36 + 0.2 * x
            heart.rate.value = 1.35 + 0.9 * x
            heart.chuffRate.value = 1.35 + 0.9 * x
        }
    }

    /** x in 0..1. Smoothed by tick(), so call it as often as you like. */
    function setIntensity(x) {
        music.target = Math.min(Math.max(+x || 0, 0), 1)
    }

    /** Advance the slow, smoothed state. dtS is wall time. */
    function tick(dtS) {
        const before = music.level
        music.level += (music.target - music.level) * Math.min(1, dtS * 0.7)
        if (Math.abs(music.level - before) > 1e-5) applyIntensity()
    }

    /** x in 0..1: how much of the flood is in the room (ctx.u.surge). Call every frame; it only writes on change. */
    function setSurge(x) {
        const level = Math.min(Math.max(+x || 0, 0), 1)
        if (!surge.gain || Math.abs(level - surge.level) < 1e-4) return
        surge.level = level
        surge.gain.value = 0.55 * level * level
        surge.tone.value = 220 + 1400 * level
    }

    /** Move buzz slot i to a lamp. id identifies the lamp so an unchanged assignment costs nothing. */
    function setLamp(i, id, x, y, z, level) {
        const slot = lampSlots[i]
        if (!slot || slot.lamp === id) return
        slot.lamp = id
        const t = ac.currentTime
        slot.gain.cancelScheduledValues(t)
        slot.gain.setValueAtTime(0, t)
        placePanner(slot.panner, x, y, z)
        slot.gain.setTargetAtTime(level, t + 0.03, 0.2)
    }

    /**
     * Put hum i on a drone: call every frame with its position. level 0 silences it; pitch 1 is a calm patrol,
     * higher is agitation. Level and pitch only touch the graph when they change.
     */
    function setHum(i, x, y, z, level, pitch) {
        const hum = hums[i]
        if (!hum) return
        if (level > 0) placePanner(hum.panner, x, y, z)
        if (level !== hum.level) {
            hum.level = level
            hum.gain.setTargetAtTime(level * 0.3, ac.currentTime, level > 0 ? 0.25 : 0.6)
        }
        if (pitch !== hum.pitch) {
            hum.pitch = pitch
            const cents = 1200 * Math.log2(pitch)
            for (let k = 0; k < hum.detunes.length; k++) hum.detunes[k].setTargetAtTime(cents, ac.currentTime, 0.35)
        }
    }

    function setBedsEnabled(on) {
        beds.enabled = on
        bedBus.gain.setTargetAtTime(on ? 1 : 0, ac.currentTime, 0.2)
    }

    let muted = false
    function setMuted(on) {
        muted = !!on
        master.gain.setTargetAtTime(muted ? 0 : volume, ac.currentTime, 0.05)
    }

    return {
        ac,
        play,
        thunder,
        setZone,
        setIntensity,
        setSurge,
        setLayer,
        setHush,
        setMuffle,
        setListener,
        setLamp,
        setHum,
        humCount: () => hums.length,
        setBedsEnabled,
        setMuted,
        startAmbience,
        tick,
        ear,
        names: Object.keys(recipes),
        get muted() {
            return muted
        },
        get zone() {
            return zoneName
        },
        get intensity() {
            return music.level
        },
    }
}
