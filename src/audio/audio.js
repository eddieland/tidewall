// Spatial, synthesized sound (feature 'audio'). No samples: src/audio/synth.js builds every sound from oscillators
// and filtered noise, puts positional ones through HRTF panners and everything through a convolution reverb whose
// impulse response is generated for the zone (the Pillar Hall: six dark seconds).
//
// Browsers only start audio from a user gesture, so the AudioContext is not even constructed until the first
// pointerdown or keydown (constructing one earlier logs a console warning). Until then, and always in capture
// mode, every call on ctx.api.audio is a silent no-op.
//
//   ctx.api.audio.play(name, { pos, gain, pitch, delay })   pos: [x, y, z] | Vector3 | none (in the head)
//   ctx.api.audio.setZone(name)        reverb for 'hall' | 'gallery' | 'descent' | 'spillway' | 'dawn'
//   ctx.api.audio.setIntensity(x)      0..1 music tension; 'enemy:alert' pushes it up for a while by itself
//   ctx.api.audio.unlock()             call from a gesture handler (the feature also listens by itself)
//   ctx.api.audio.muted                read/write
//   ctx.api.audio.names()              every sound name play() knows
//
// URL: ?mute=1 starts muted, ?volume=0.5 sets the master level, ?hrtf=0 forces cheap equal-power panning.
//
// Events consumed: lightning, step, impact, explode, splash, break, zone, objective, enter, pause, enemy:alert,
// enemy:calm, enemy:death, player:land, player:hurt, player:respawn, player:flashlight, and the director's 'cue'
// and 'arc' (src/game/director.js): the pump that stops, each row of lamps dropping out, the water running back,
// the hall holding its breath, the groan, the second of nothing, the outfall, the lift and first light are all
// scored from those. It also reads ctx.api.enemies.list (a hum per living Lamplighter), ctx.u.surge (the flood
// roar) and ctx.api.setpiece.under (the ear under water: one lowpass over everything).

import { createEngine, prepareData } from './synth.js'

const DATA_SAMPLE_RATE = 48000
const LAMP_SLOTS = 3
const NEAR_M = 1.2
const MAX_HUMS = 6
const LAMP_HEAR_M = 22
const LAMP_LEVEL = { sodium: 0.08, tube: 0.11, cyan: 0.03, red: 0.04, beacon: 0.05 }

/** On an iPhone the finger has to come up before it counts as a gesture; elsewhere going down is enough. */
const GESTURES = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown']

const state = {
    ctx: null,
    ac: null,
    engine: null,
    data: null,
    rng: null,
    unlocked: false,
    wantMuted: false,
    enabled: true,
    zone: 'hall',
    intensity: 0,
    alert: 0,
    stillAt: -1, // sim time at which the hall goes still before the outfall; -1 = not armed
    volume: 0.85,
    hrtf: true,
    bedHrtf: false,
    failed: false,
    voices: 12,
    world: { grates: [], trickles: [], heart: null, waterLevel: 0.55, hums: 0 },
    bounds: null,
    // Lamps as flat arrays so the nearest-three search touches no objects.
    lampCount: 0,
    lampPos: new Float32Array(0),
    lampLevel: new Float32Array(0),
    lampFlicker: new Float32Array(0),
    best: new Int32Array(LAMP_SLOTS),
    bestD2: new Float32Array(LAMP_SLOTS),
    slotLamp: new Int32Array(LAMP_SLOTS).fill(-1),
    tickIn: new Float32Array(LAMP_SLOTS),
    lampIn: 0,
    dripIn: 1,
    swellIn: 14,
    lastThunderT: -10,
    stepSide: 1,
    gestureHandler: null,
}

// Scratch for readPos.
let px = 0
let py = 0
let pz = 0

/** Read [x, y, z] or { x, y, z } into px, py, pz. False if there is no usable position. */
function readPos(pos) {
    if (!pos) return false
    if (Array.isArray(pos) || ArrayBuffer.isView(pos)) {
        px = +pos[0]
        py = +pos[1]
        pz = +pos[2]
    } else {
        px = +pos.x
        py = +pos.y
        pz = +pos.z
    }
    return Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)
}

function surfaceSound(surface) {
    const s = typeof surface === 'string' ? surface : ''
    if (s.includes('wat') || s.includes('wade')) return 'step-wade'
    if (s.includes('metal') || s.includes('grat') || s.includes('deck') || s.includes('lift')) return 'step-metal'
    return 'step-concrete'
}

function impactSound(kind) {
    const k = typeof kind === 'string' ? kind : ''
    if (k.includes('wat')) return 'impact-water'
    if (k.includes('glass')) return 'impact-glass'
    if (k.includes('metal') || k.includes('grat') || k.includes('pipe') || k.includes('rail') || k.includes('core')) {
        return 'impact-metal'
    }
    if (k.includes('enemy') || k.includes('lamplighter') || k.includes('drone') || k.includes('heart')) {
        return 'impact-enemy'
    }
    return 'impact-concrete'
}

/** The contract's play: safe with any arguments, before unlock, and in capture mode. */
function play(name, options) {
    const engine = state.engine
    if (!engine || !state.enabled || typeof name !== 'string') return false
    try {
        const gain = options?.gain
        const pitch = options?.pitch
        const delay = options?.delay
        if (name === 'thunder') {
            engine.thunder(gain ?? 0.8, options?.distanceM ?? 400, delay)
            return true
        }
        if (name === 'step') name = surfaceSound(options?.surface ?? options?.kind)
        else if (name === 'impact') name = impactSound(options?.kind)
        if (readPos(options?.pos)) {
            // A source at the listener's own head (the muzzle, the player's feet) has no direction to pan from.
            const ear = engine.ear
            const dx = px - ear.x
            const dy = py - ear.y
            const dz = pz - ear.z
            if (dx * dx + dy * dy + dz * dz > NEAR_M * NEAR_M) {
                return engine.play(name, true, px, py, pz, gain, pitch, delay)
            }
        }
        return engine.play(name, false, 0, 0, 0, gain, pitch, delay)
    } catch (error) {
        // A sound is never worth a broken frame.
        console.info('[audio] play failed', name, error)
        return false
    }
}

function unlock() {
    const s = state
    if (!s.ctx || s.ctx.capture || s.failed) return
    try {
        if (!s.engine) {
            const AudioContextClass = window.AudioContext ?? window.webkitAudioContext
            if (!AudioContextClass) return
            // Ask for the rate the buffers were made at; a browser that refuses gets its own rate and the engine
            // regenerates them.
            try {
                s.ac = new AudioContextClass({ latencyHint: 'interactive', sampleRate: DATA_SAMPLE_RATE })
            } catch {
                s.ac = new AudioContextClass()
            }
            s.engine = createEngine(s.ac, {
                data: s.data,
                voices: s.voices,
                hrtf: s.hrtf,
                bedHrtf: s.bedHrtf,
                volume: s.volume,
            })
            // One hum per Lamplighter the enemies feature built (it inits before audio; absent means none).
            const drones = s.ctx.api.enemies?.list
            s.world.hums = Math.min(MAX_HUMS, Array.isArray(drones) ? drones.length : 0)
            s.engine.setZone(s.zone)
            s.engine.setListener(s.ctx.camera.matrixWorld.elements)
            s.engine.startAmbience(s.world)
            s.engine.setMuted(s.wantMuted)
            s.engine.setBedsEnabled(s.enabled)
        }
        s.unlocked = true
        // Keep listening for gestures until the context really runs: a browser may refuse the first one.
        if (s.ac.state === 'running') stopListening()
        else {
            void s.ac
                .resume()
                .then(() => {
                    if (s.ac?.state === 'running') stopListening()
                })
                .catch(() => {})
        }
    } catch (error) {
        console.info('[audio] could not start', error)
        s.ctx.toast?.('Sound is off: the browser would not start audio', 'info')
        s.engine = null
        s.failed = true
        stopListening()
    }
}

function stopListening() {
    const handler = state.gestureHandler
    if (!handler) return
    for (const type of GESTURES) window.removeEventListener(type, handler, true)
    state.gestureHandler = null
}

function startListening() {
    if (state.gestureHandler) return
    state.gestureHandler = () => unlock()
    for (const type of GESTURES) window.addEventListener(type, state.gestureHandler, true)
}

function readWorld(ctx) {
    const layout = ctx.layout
    const world = state.world
    const waterLevel = layout?.hall?.waterLevel ?? 0.55
    world.waterLevel = waterLevel
    for (const g of layout?.grates ?? []) {
        if (!g?.min || !g?.max) continue
        world.grates.push([(g.min[0] + g.max[0]) / 2, waterLevel + 0.4, (g.min[1] + g.max[1]) / 2])
    }
    if (readPos(layout?.heart?.pos)) world.heart = [px, py, pz]
    // Three pillars near the hero aisle run with water: one side face each, just above the surface.
    const rng = state.rng
    const pillars = layout?.pillars ?? []
    for (let i = 0; i < 3 && pillars.length > 0; i++) {
        const pillar = pillars[Math.floor(rng() * pillars.length)]
        if (!readPos(pillar?.pos)) continue
        const halfW = (pillar.size?.[0] ?? 2.2) / 2 + 0.15
        world.trickles.push([px + (rng() < 0.5 ? -halfW : halfW), waterLevel + 0.5, pz + (rng() - 0.5) * 4])
    }
    if (layout?.hall?.min && layout?.hall?.max) state.bounds = { min: layout.hall.min, max: layout.hall.max }

    const lamps = layout?.lamps ?? []
    state.lampPos = new Float32Array(lamps.length * 3)
    state.lampLevel = new Float32Array(lamps.length)
    state.lampFlicker = new Float32Array(lamps.length)
    let n = 0
    for (const lamp of lamps) {
        if (!readPos(lamp?.pos)) continue
        state.lampPos[n * 3] = px
        state.lampPos[n * 3 + 1] = py
        state.lampPos[n * 3 + 2] = pz
        state.lampLevel[n] = LAMP_LEVEL[lamp.kind] ?? 0.03
        state.lampFlicker[n] = +lamp.flicker || 0
        n++
    }
    state.lampCount = n
}

/** Keep the three buzz emitters on the three nearest lamps, without moving one that is already on its lamp. */
function followLamps(engine) {
    const s = state
    const ear = engine.ear
    const { best, bestD2, slotLamp, lampPos } = s
    best.fill(-1)
    bestD2.fill(LAMP_HEAR_M * LAMP_HEAR_M)
    for (let i = 0; i < s.lampCount; i++) {
        const dx = lampPos[i * 3] - ear.x
        const dy = lampPos[i * 3 + 1] - ear.y
        const dz = lampPos[i * 3 + 2] - ear.z
        const d2 = dx * dx + dy * dy + dz * dz
        if (d2 >= bestD2[LAMP_SLOTS - 1]) continue
        let k = LAMP_SLOTS - 1
        while (k > 0 && bestD2[k - 1] > d2) {
            bestD2[k] = bestD2[k - 1]
            best[k] = best[k - 1]
            k--
        }
        bestD2[k] = d2
        best[k] = i
    }
    // Free the slots whose lamp fell out of the nearest set, then hand them to the newcomers.
    for (let slot = 0; slot < LAMP_SLOTS; slot++) {
        const lamp = slotLamp[slot]
        if (lamp >= 0 && best.indexOf(lamp) < 0) slotLamp[slot] = -1
    }
    for (let k = 0; k < LAMP_SLOTS; k++) {
        const lamp = best[k]
        if (lamp < 0 || slotLamp.indexOf(lamp) >= 0) continue
        const slot = slotLamp.indexOf(-1)
        if (slot < 0) break
        slotLamp[slot] = lamp
        s.tickIn[slot] = 0.2 + s.rng() * 0.8
    }
    for (let slot = 0; slot < LAMP_SLOTS; slot++) {
        const lamp = slotLamp[slot]
        if (lamp < 0) engine.setLamp(slot, -1, 0, -100, 0, 0)
        else
            engine.setLamp(
                slot,
                lamp,
                lampPos[lamp * 3],
                lampPos[lamp * 3 + 1],
                lampPos[lamp * 3 + 2],
                s.lampLevel[lamp],
            )
    }
}

function subscribe(ctx) {
    const on = (name, fn) => ctx.events.on(name, fn)

    on('lightning', (e) => {
        const engine = state.engine
        if (!engine || !state.enabled) return
        // One thunder per strike, even if a neighbour emits per pulse.
        if (ctx.time.t - state.lastThunderT < 1.2 && ctx.time.t >= state.lastThunderT) return
        state.lastThunderT = ctx.time.t
        const power = Number.isFinite(e?.power) ? e.power : 0.7
        const distanceM = Number.isFinite(e?.distanceM) ? e.distanceM : 150 + (1 - Math.min(1, power)) * 900
        engine.thunder(power, distanceM)
    })
    on('step', (e) => {
        state.stepSide = -state.stepSide
        const speed = Number.isFinite(e?.speed) ? e.speed : 3
        play(surfaceSound(e?.surface ?? e?.kind), {
            gain: Math.min(1.3, 0.6 + speed * 0.1),
            pitch: 1 + state.stepSide * 0.03,
        })
    })
    on('player:land', (e) => {
        const speed = Number.isFinite(e?.speed) ? e.speed : 4
        play(surfaceSound(e?.surface), { gain: Math.min(2, 0.9 + speed * 0.15), pitch: 0.72 })
    })
    on('player:hurt', () => play('impact-enemy', { gain: 0.7, pitch: 0.45 }))
    on('impact', (e) => {
        const power = Number.isFinite(e?.power) ? e.power : 1
        play(impactSound(e?.kind), { pos: e?.pos, gain: Math.min(1.5, 0.45 + power * 0.55) })
    })
    on('explode', (e) => play('explode', { pos: e?.pos, gain: Math.min(1.5, 0.6 + (e?.power ?? 1) * 0.4) }))
    on('splash', (e) => play('splash', { pos: e?.pos, gain: Math.min(1.5, 0.4 + (e?.power ?? 1) * 0.4) }))
    on('break', (e) => play('glass', { pos: e?.pos }))
    on('objective', (e) => {
        if ((typeof e === 'string' ? e : e?.text) !== '') play('ui-objective')
    })
    on('zone', (e) => {
        if (typeof e?.name === 'string') api.setZone(e.name)
    })
    on('enemy:alert', () => {
        state.alert = 1
    })
    on('enemy:calm', () => {
        state.alert = Math.min(state.alert, 0.45)
    })
    on('enemy:death', () => {
        state.alert = Math.min(state.alert, 0.6)
    })
    // Small confirmations for things the player did with their hands.
    on('enter', () => play('ui-confirm'))
    on('pause', () => play('ui-blip'))
    on('player:flashlight', () => play('dry', { gain: 0.5, pitch: 1.5 }))
    on('player:respawn', () => play('ui-confirm', { pitch: 0.75 }))

    // --- The three minutes, scored from the director's cues ---
    const layer = (name, level, seconds) => state.engine?.setLayer(name, level, seconds)
    const hush = (level, seconds) => state.engine?.setHush(level, seconds)
    on('arc', (e) => {
        if (e?.phase === 'arrive') {
            // In from the weather: the hall is quiet until the stair, and the pump is a long way off.
            hush(0.55, 0.1)
            hush(1, 14)
        } else if (e?.phase === 'ride') {
            layer('columns', 0.4, 6)
            layer('water', 0.3, 4)
        } else if (e?.phase === 'dawn') {
            // Out through the roof: the rain is ending, the hall is under water behind you.
            layer('rain', 0.22, 9)
            layer('wind', 0.6, 9)
            layer('columns', 0, 3)
            layer('water', 0, 3)
            layer('lamps', 0, 2)
            layer('enemies', 0, 2)
            layer('music', 0.25, 8)
            play('dawn', { delay: 2.5 })
        }
    })
    on('cue', (e) => {
        const name = e?.name
        if (name === 'pump-stop') {
            play('pump-stop', { pos: e.pos })
            layer('heart', 0, 2.8)
        } else if (name === 'row-dark') {
            play('relay', { pos: e.pos, pitch: 1 - 0.04 * (e.value ?? 0) })
        } else if (name === 'lamp-on') {
            play('dry', { gain: 0.5, pitch: 1.5 })
        } else if (name === 'drawback') {
            play('drawback')
            layer('water', 0.2, 3)
        } else if (name === 'hush') {
            // Everything that was a comfort goes: the rain is still there, but a long way up.
            layer('lamps', 0, 1.5)
            layer('music', 0, 2)
            hush(0.3, 2.4)
        } else if (name === 'groan') {
            play('groan', { pos: e.pos })
            // ... and then the second of nothing before the outfall goes.
            const turn = ctx.api.director?.turn
            const leftS = turn ? turn.burst - turn.groan : 3.7
            state.stillAt = ctx.time.t + Math.max(0.5, leftS - 1.5)
        } else if (name === 'burst') {
            state.stillAt = -1
            hush(1, 0.05)
            layer('water', 1, 0.3)
            layer('columns', 0.6, 0.3)
            play('seaburst', { pos: e.pos })
        } else if (name === 'caught') {
            play('plunge')
        } else if (name === 'board') {
            play('lift', { pos: e.pos })
        } else if (name === 'wave-hit') {
            play('wave-hit', { pos: e.pos })
        } else if (name === 'top') {
            play('lift-stop', { pos: e.pos })
        }
    })
}

const api = {
    play,
    setZone(name) {
        if (typeof name !== 'string') return
        state.zone = name
        try {
            state.engine?.setZone(name)
        } catch (error) {
            console.info('[audio] setZone failed', error)
        }
    },
    setIntensity(x) {
        state.intensity = Math.min(Math.max(+x || 0, 0), 1)
    },
    unlock,
    names: () => state.engine?.names ?? [],
    get muted() {
        return state.wantMuted
    },
    set muted(on) {
        state.wantMuted = !!on
        state.engine?.setMuted(state.wantMuted)
    },
    /** 'capture' | 'locked' | 'running' | 'suspended' | 'unsupported', for the HUD and the profiler. */
    get status() {
        if (state.ctx?.capture) return 'capture'
        if (!state.engine) return state.failed ? 'unsupported' : 'locked'
        return state.ac.state === 'running' ? 'running' : 'suspended'
    },
}

export const feature = {
    id: 'audio',
    label: 'Spatial audio',
    describe: 'Synthesized HRTF sound in a six-second procedural reverb: storm, water, the pump that stops, the sea, music',

    async init(ctx) {
        state.ctx = ctx
        state.rng = ctx.rng(0xa0d10)
        state.wantMuted = ctx.params.get('mute') === '1'
        const volume = Number.parseFloat(ctx.params.get('volume') ?? '')
        if (Number.isFinite(volume)) state.volume = Math.min(Math.max(volume, 0), 1)
        const level = ctx.tier?.level ?? 0
        state.hrtf = ctx.params.get('hrtf') !== '0' && (level >= 1 || ctx.params.get('hrtf') === '1')
        state.bedHrtf = state.hrtf && level >= 2
        state.voices = level >= 2 ? 16 : level === 1 ? 12 : 8

        ctx.api.audio = api
        subscribe(ctx)
        // A capture is silent: no context, no buffers, no listeners.
        if (ctx.capture) return
        if (!(window.AudioContext ?? window.webkitAudioContext)) {
            ctx.toast('Sound is off: this browser has no Web Audio', 'info')
            state.failed = true
            return
        }

        readWorld(ctx)
        // Noise loops and the hall's impulse response, made now so the first click does not hitch.
        state.data = prepareData(DATA_SAMPLE_RATE)
        state.data.impulse(state.zone)

        startListening()
        // A hidden tab should not keep raining.
        document.addEventListener('visibilitychange', () => {
            const ac = state.ac
            if (!ac || !state.unlocked) return
            if (document.hidden) void ac.suspend().catch(() => {})
            else {
                // An iPhone that took a call in between only starts again from a tap: wait for one until it runs.
                startListening()
                void ac
                    .resume()
                    .then(() => {
                        if (ac.state === 'running') stopListening()
                    })
                    .catch(() => {})
            }
        })
    },

    update(ctx, dt) {
        const s = state
        const engine = s.engine
        if (!engine || s.ac.state !== 'running') return
        const realDt = Math.min(ctx.time.realDt ?? dt, 0.1)

        engine.setListener(ctx.camera.matrixWorld.elements)

        s.alert = Math.max(0, s.alert - realDt / 24)
        engine.setIntensity(Math.max(s.intensity, s.alert, ctx.u.surge?.value ?? 0))
        engine.setSurge(ctx.u.surge?.value ?? 0)
        engine.setMuffle(ctx.api.setpiece?.under ?? 0)
        if (s.stillAt >= 0 && ctx.time.t >= s.stillAt) {
            s.stillAt = -1
            engine.setHush(0.02, 0.5)
        }
        engine.tick(realDt)
        if (!s.enabled) return

        const ear = engine.ear
        const rng = s.rng

        // Drips: the ceiling leaks everywhere, each drop a long tail in the hall.
        s.dripIn -= dt
        if (s.dripIn <= 0) {
            s.dripIn = 0.25 + rng() * rng() * 3.2
            const angle = rng() * Math.PI * 2
            const distM = 2.5 + rng() * 24
            let x = ear.x + Math.cos(angle) * distM
            let z = ear.z + Math.sin(angle) * distM
            if (s.bounds) {
                x = Math.min(Math.max(x, s.bounds.min[0] + 1), s.bounds.max[0] - 1)
                z = Math.min(Math.max(z, s.bounds.min[2] + 1), s.bounds.max[2] - 1)
            }
            engine.play('drip', true, x, s.world.waterLevel, z, 0.5 + rng() * 0.7, 0.8 + rng() * 0.5, 0)
        }

        // Distant metal, somewhere out in the dark: the sparse half of the music bed.
        s.swellIn -= realDt
        if (s.swellIn <= 0) {
            s.swellIn = (16 + rng() * 26) * (1 - 0.5 * engine.intensity)
            const angle = rng() * Math.PI * 2
            const distM = 30 + rng() * 40
            engine.play(
                'swell',
                true,
                ear.x + Math.cos(angle) * distM,
                ear.y + 4,
                ear.z + Math.sin(angle) * distM,
                1,
                1,
                0,
            )
        }

        // Lamplighters hum where they hover; the pitch climbs with their temper.
        const hums = engine.humCount()
        if (hums > 0) {
            const drones = ctx.api.enemies?.list
            for (let i = 0; i < hums; i++) {
                const drone = drones?.[i]
                const pos = drone?.pos
                if (!drone || drone.alive === false || !pos || !Number.isFinite(pos.x)) {
                    engine.setHum(i, 0, 0, 0, 0, 1)
                    continue
                }
                const mood = drone.state
                const pitch = mood === 'alert' ? 1.42 : mood === 'search' ? 1.19 : 1
                engine.setHum(i, pos.x, pos.y, pos.z, mood === 'alert' ? 1 : 0.7, pitch)
            }
        }

        // Lamps: buzz from the nearest three; failing tubes tick.
        s.lampIn -= realDt
        if (s.lampIn <= 0) {
            s.lampIn = 0.4
            followLamps(engine)
        }
        for (let slot = 0; slot < LAMP_SLOTS; slot++) {
            const lamp = s.slotLamp[slot]
            if (lamp < 0 || s.lampFlicker[lamp] <= 0) continue
            s.tickIn[slot] -= dt
            if (s.tickIn[slot] > 0) continue
            s.tickIn[slot] = 0.04 + (rng() * rng() * 1.2) / Math.max(0.1, s.lampFlicker[lamp])
            const i = lamp * 3
            engine.play('tube-tick', true, s.lampPos[i], s.lampPos[i + 1], s.lampPos[i + 2], 0.6 + rng() * 0.6, 1, 0)
        }
    },

    /** The X-ray toggle: beds fade out and events stop; the context keeps running so turning it back on is instant. */
    setEnabled(on) {
        state.enabled = !!on
        state.engine?.setBedsEnabled(state.enabled)
    },
}
