#!/usr/bin/env node
// Headless check of the synthesizer, since nobody can listen in CI: renders every sound in synth.js, the ambience
// (whole and layer by layer), thunder, the surge and an everything-at-once stress mix through an
// OfflineAudioContext in headless Chromium, and fails if any is non-finite, silent, clipping or carries a DC
// offset. Prints peak and RMS in dBFS so the mix can be balanced by numbers.
//
//   node src/audio/check.mjs             everything
//   node src/audio/check.mjs seaburst    one sound      (also: thunder, ambience)
//
// Not loaded by the demo. It measures levels; it cannot tell whether a sound is any good. For that, open the
// demo with ?dev=audio-board and listen.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium } from 'playwright'

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'synth.js')
const src = await readFile(SRC, 'utf8')
const browser = await chromium.launch()
const page = await browser.newPage()
const logs = []
page.on('console', (m) => logs.push(`${m.type()}: ${m.text()}`))
page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`))
await page.goto('about:blank')
await page.addScriptTag({ type: 'module', content: src + '\nwindow.__synth = { createEngine, prepareData }\n' })
await page.waitForFunction(() => !!window.__synth)
const only = process.argv[2] ?? null
const results = await page.evaluate(async (only) => {
    const { createEngine, prepareData } = window.__synth
    const SR = 48000
    const t0 = performance.now()
    const data = prepareData(SR)
    data.impulse('hall')
    const prepMs = performance.now() - t0
    const world = {
        grates: [
            [7, 0.95, 42],
            [7, 0.95, -21],
            [7, 0.95, -63],
            [-21, 0.95, 21],
        ],
        trickles: [
            [1.2, 1, 50],
            [12.8, 1, 30],
        ],
        heart: [7, 9, -84],
        waterLevel: 0.55,
    }
    const cam = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 7, 1.7, 60, 1]
    async function render(seconds, setup, hrtf = true) {
        const oac = new OfflineAudioContext(2, Math.floor(SR * seconds), SR)
        const engine = createEngine(oac, { data, voices: 8, hrtf })
        engine.setZone('hall')
        engine.setListener(cam)
        setup(engine)
        const buffer = await oac.startRendering()
        const stats = { peak: 0, rms: 0, finite: true, tailRms: 0, dc: 0 }
        let sum = 0
        let tail = 0
        let dc = 0
        const n = buffer.length
        const tailFrom = Math.floor(n * 0.8)
        for (let c = 0; c < 2; c++) {
            const d = buffer.getChannelData(c)
            for (let i = 0; i < n; i++) {
                const v = d[i]
                if (!Number.isFinite(v)) stats.finite = false
                const a = Math.abs(v)
                if (a > stats.peak) stats.peak = a
                sum += v * v
                dc += v
                if (i >= tailFrom) tail += v * v
            }
        }
        stats.rms = Math.sqrt(sum / (2 * n))
        stats.tailRms = Math.sqrt(tail / (2 * (n - tailFrom)))
        stats.dc = dc / (2 * n)
        return stats
    }
    const out = { prepMs, sounds: {} }
    const probe = createEngine(new OfflineAudioContext(2, 128, SR), { data, voices: 2 })
    const names = probe.names
    // In the head, not in the hall; and the ones that take their time.
    const FLAT = ['drawback', 'plunge', 'dawn']
    const LONG = { swell: 10, 'pump-stop': 6, drawback: 6, groan: 5, seaburst: 6, lift: 12, dawn: 14 }
    for (const name of names) {
        if (only && name !== only) continue
        const positional = !name.startsWith('ui-') && !name.startsWith('step') && !FLAT.includes(name)
        const seconds = LONG[name] ?? 3
        out.sounds[name] = await render(seconds, (e) => {
            const ok = e.play(name, positional, 9, 2, 54, 1, 1, 0.05)
            if (!ok) throw new Error('play returned false for ' + name)
        })
    }
    if (!only || only === 'thunder') {
        out.sounds['thunder-near'] = await render(8, (e) => e.thunder(1, 60, 0))
        out.sounds['thunder-far'] = await render(10, (e) => e.thunder(0.5, 900, 0))
    }
    if (!only || only === 'ambience') {
        out.sounds['ambience'] = await render(8, (e) => e.startAmbience(world))
        out.sounds['amb-2d-only'] = await render(6, (e) => e.startAmbience({}))
        out.sounds['amb-2d-dawn-zone'] = await render(6, (e) => {
            e.setZone('dawn')
            e.startAmbience({})
        })
        out.sounds['burst-dawn-zone'] = await render(3, (e) => {
            e.setZone('dawn')
            e.play('seaburst', false, 0, 0, 0, 1, 1, 0.05)
        })
        out.sounds['burst-hall-zone'] = await render(3, (e) => {
            e.play('seaburst', false, 0, 0, 0, 1, 1, 0.05)
        })
        for (const name of ['rain', 'wind', 'columns', 'water', 'heart', 'lamps', 'music']) {
            const levels = { rain: 0, wind: 0, columns: 0, water: 0, heart: 0, lamps: 0, music: 0 }
            levels[name] = 1
            out.sounds['layer-' + name] = await render(6, (e) => {
                e.startAmbience({ ...world, levels })
                e.setLamp(0, 1, 9, 5, 57, 0.05)
            })
        }
        out.sounds['amb-grates'] = await render(6, (e) => e.startAmbience({ grates: world.grates }))
        out.sounds['amb-heart'] = await render(6, (e) => e.startAmbience({ heart: world.heart }))
        out.sounds['amb-trickles'] = await render(6, (e) => e.startAmbience({ trickles: world.trickles }))
        out.sounds['amb-near-heart'] = await render(6, (e) => {
            e.setListener([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 7, 1.7, -60, 1])
            e.startAmbience(world)
        })
        out.sounds['amb-under-grate'] = await render(6, (e) => {
            e.setListener([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 7, 1.7, 42, 1])
            e.startAmbience(world)
        })
        out.sounds['ambience-tense'] = await render(8, (e) => {
            e.startAmbience(world)
            e.setIntensity(1)
            e.tick(100)
        })
        out.sounds['ambience-equalpower'] = await render(4, (e) => e.startAmbience(world), false)
        // Everything at once: the limiter and the soft clip must hold.
        out.sounds['stress'] = await render(6, (e) => {
            e.startAmbience(world)
            e.setIntensity(1)
            e.tick(100)
            e.thunder(1, 40, 0)
            for (let i = 0; i < 12; i++) {
                e.play('wave-hit', false, 0, 0, 0, 1, 1, 0.3 + i * 0.52)
                e.play('explode', true, 7 + i, 2, 58, 1.5, 1, 0.35 + i * 0.1)
                e.play('impact-metal', true, 5, 2, 57, 1.5, 1, 0.32 + i * 0.1)
            }
            e.play('lamplighter-death', true, 7, 6, 50, 1, 1, 0.5)
            e.play('seaburst', true, 7, 9, -20, 1, 1, 0.2)
            e.setSurge(1)
        })
        // The turn's own controls: the hall holds its breath, the pump's layer stops, the ear goes under.
        out.sounds['hush'] = await render(4, (e) => {
            e.startAmbience(world)
            e.setHush(0.05, 1)
            e.setLayer('heart', 0, 1)
            e.setLayer('no-such-layer', 0, 1)
        })
        out.sounds['under-water'] = await render(4, (e) => {
            e.startAmbience(world)
            e.setSurge(1)
            e.setMuffle(1)
            e.play('plunge', false, 0, 0, 0, 1, 1, 0.1)
        })
        out.sounds['surge'] = await render(5, (e) => {
            e.startAmbience({ levels: { rain: 0, wind: 0, water: 0, music: 0, lamps: 0 } })
            e.setSurge(1)
        })
        out.sounds['hum-patrol-8m'] = await render(4, (e) => {
            e.startAmbience({ hums: 2, levels: { rain: 0, wind: 0, water: 0, music: 0, lamps: 0 } })
            e.setHum(0, 7, 6, 52, 0.7, 1)
            e.setHum(1, 0, 0, 0, 0, 1)
            e.setHum(5, 0, 0, 0, 1, 1)
        })
        out.sounds['hum-alert-8m'] = await render(4, (e) => {
            e.startAmbience({ hums: 2, levels: { rain: 0, wind: 0, water: 0, music: 0, lamps: 0 } })
            e.setHum(0, 7, 6, 52, 1, 1.42)
        })
        // Zone switch and unknown names must not throw.
        out.sounds['zones'] = await render(3, (e) => {
            e.setZone('gallery')
            e.setZone('nonsense')
            e.setZone('dawn')
            if (e.play('no-such-sound', false, 0, 0, 0)) throw new Error('unknown name played')
            e.play('impact-whatever', true, 7, 2, 55, 1, 1, 0.1)
            e.play('step', false, 0, 0, 0, 1, 1, 0.5)
            e.setMuted(false)
            e.setBedsEnabled(true)
            e.setLamp(0, 3, 1, 2, 3, 0.05)
        })
    }
    return out
}, only)
await browser.close()

let failed = 0
console.log(`prepareData + hall impulse: ${results.prepMs.toFixed(0)} ms`)
const db = (x) => (x > 0 ? (20 * Math.log10(x)).toFixed(1) : '-inf')
for (const [name, s] of Object.entries(results.sounds)) {
    const problems = []
    if (!s.finite) problems.push('non-finite')
    if (s.rms < 1e-5) problems.push('silent')
    if (s.peak >= 0.999) problems.push('clipping')
    if (Math.abs(s.dc) > 0.01) problems.push('dc offset')
    if (problems.length) failed++
    console.log(
        `${problems.length ? 'FAIL' : 'ok  '} ${name.padEnd(22)} peak ${db(s.peak).padStart(6)} dB  ` +
            `rms ${db(s.rms).padStart(6)} dB  tail ${db(s.tailRms).padStart(6)} dB  ${problems.join(', ')}`,
    )
}
for (const line of logs) console.log('  console>', line)
if (logs.some((l) => l.startsWith('error') || l.startsWith('pageerror') || l.startsWith('warning'))) failed++
console.log(failed ? `FAILED: ${failed}` : 'ALL OK')
process.exit(failed ? 1 : 0)
