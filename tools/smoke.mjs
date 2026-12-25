#!/usr/bin/env node
// Interactive smoke test of the PLAYABLE hall (not capture mode). Starts its own Vite dev server like
// tools/capture.mjs, opens the demo in headless Chromium on the SwiftShader software WebGPU adapter and plays it
// through real input events (keyboard, mouse buttons, mouse drags): dismiss the title card, walk the catwalk,
// take the entry stair down into the water, the lamp, photo mode, the X-ray panel with a debug view and the wipe,
// the profiler, a tier-key reload. The `arc` pass starts where the outfall gives way (?arc=run), sprints to the
// lift with the bore behind, rides it out of the hall and waits for the closing card.
// After every step it asserts through window.__ctx that frames advance, no GPU or render error was counted, no
// feature failed and the player is where a player can be.
//
//   node tools/smoke.mjs                      low/webgpu (full), low/webgl2 and high/webgpu (short), then the arc
//   node tools/smoke.mjs --pass low           one pass: low | webgl | high | arc
//   node tools/smoke.mjs --size 480x270       viewport (software rendering: keep it small)
//   node tools/smoke.mjs --out captures/dev/smoke
//   node tools/smoke.mjs --from stairs        full pass without the panel steps (lamp, X-ray, profiler, photo
//                                             mode, pause): straight to the stair and the water
//   node tools/smoke.mjs --query "off=cloth"  extra URL parameters for every pass
//   node tools/smoke.mjs --seconds 20         game time the full pass plays to (default 60); the scripted steps
//                                             take about 17 s of it, the rest is a sprint down the aisle
//
// The page runs with ?nolock=1: headless Chromium gives no pointer lock, so looking is a mouse drag (with the
// right button).
//
// It proves the game layer works end to end. It never proves speed: one frame is 1/20 s of game time here
// whatever it costs, so "a minute of game time" is about 1200 frames.
//
// Exit code 1 when a step fails. Screenshots are written whether it passes or not.

import { mkdir, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium } from 'playwright'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// The same flags as tools/capture.mjs (NOTES.md D3 and D11): a real WebGPU device on SwiftShader, and a software
// GL for the compositor so screenshots are not black.
const CHROMIUM_ARGS = [
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan',
    '--use-vulkan=swiftshader',
    '--use-webgpu-adapter=swiftshader',
    '--ignore-gpu-blocklist',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--autoplay-policy=no-user-gesture-required',
]

// Console output that is about the software browser and not about our code. Add a line only for a message that
// was actually seen, with where it comes from.
const HARMLESS = [
    // ANGLE's Vulkan back end on SwiftShader, WebGL 2 pass only: a performance note from the driver about how it
    // splits render passes. Seen four times during the first seconds, then "will no longer repeat".
    /GL Driver Message \(OpenGL, Performance, GL_CLOSE_PATH_NV, High\): Running out of reserved outsideRenderPass/,
]

const LOOK_RAD_PER_PX = 0.0022 // src/game/player.js
const BOOT_TIMEOUT_MS = 420_000
const STEP_TIMEOUT_MS = 240_000
const VERBOSE = process.env.SMOKE_VERBOSE === '1'

function parseArgs(argv) {
    const options = { pass: 'all', size: '480x270', out: 'captures/dev/smoke', seconds: '60', query: '', from: '' }
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i].startsWith('--') ? argv[i].slice(2) : null
        if (!key || !(key in options))
            throw new Error(`unknown argument "${argv[i]}" (--pass, --size, --out, --seconds, --query, --from)`)
        options[key] = argv[++i]
    }
    const size = /^(\d+)x(\d+)$/.exec(options.size)
    if (!size) throw new Error(`--size must look like 480x270, got "${options.size}"`)
    options.width = Number(size[1])
    options.height = Number(size[2])
    options.seconds = Number(options.seconds) || 0
    return options
}

function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer()
        probe.once('error', reject)
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address()
            probe.close(() => resolve(port))
        })
    })
}

const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a))

/** One page and everything the steps do to it. */
function createDriver(page, options, passName) {
    const problems = []
    const notes = []
    const consoleProblems = []
    let shotIndex = 0
    let baseline = null
    const startMs = Date.now()

    page.on('console', (message) => {
        const type = message.type()
        if (type !== 'error' && type !== 'warning') return
        const text = message.text()
        if (HARMLESS.some((pattern) => pattern.test(text))) return
        consoleProblems.push(`console ${type}: ${text.split('\n')[0]}`)
    })
    page.on('pageerror', (error) => consoleProblems.push(`page error: ${error.message}`))
    page.on('crash', () => consoleProblems.push('page crashed'))

    /** Everything the assertions read, in one round trip. */
    const snapshot = () =>
        page.evaluate(() => {
            const ctx = window.__ctx
            if (!ctx) return null
            const player = ctx.api.player
            const smoke = window.__smoke ?? null
            return {
                frame: ctx.time.frame,
                t: ctx.time.t,
                scale: ctx.time.scale ?? 1,
                gpuErrors: ctx.health.gpuErrors,
                threeErrors: ctx.health.threeErrors,
                renderFailures: ctx.health.renderFailures,
                deviceLost: ctx.health.deviceLost === true,
                errors: [...ctx.health.gpuErrorLog.keys(), ...ctx.health.threeErrorLog.keys()].map(
                    (text) => String(text).split('\n')[0],
                ),
                failed: ctx.features
                    .list()
                    .filter((entry) => entry.state === 'failed')
                    .map((entry) => `${entry.id}: ${entry.error}`),
                skipped: ctx.features
                    .list()
                    .filter((entry) => entry.state === 'skipped')
                    .map((entry) => entry.id),
                toasts: ctx.health.toasts.filter((toast) => toast.level !== 'info').map((toast) => toast.text),
                backend: ctx.backend,
                tier: ctx.tier.name,
                renderScale: ctx.renderScale,
                player: player?.position
                    ? {
                          x: player.position.x,
                          y: player.position.y,
                          z: player.position.z,
                          yaw: player.yaw,
                          pitch: player.pitch,
                          health: player.health,
                          dead: player.dead,
                          depth: player.depth,
                          onGround: player.onGround,
                      }
                    : null,
                camera: { x: ctx.camera.position.x, y: ctx.camera.position.y, z: ctx.camera.position.z },
                director: ctx.api.director
                    ? { phase: ctx.api.director.phase, ended: ctx.api.director.ended === true, liftTopY: ctx.api.director.liftTopY }
                    : null,
                flashlight: ctx.u.flashlight.value,
                bore: { x: ctx.u.bore.value.x, w: ctx.u.bore.value.w },
                blackout: { x: ctx.u.blackout.value.x, w: ctx.u.blackout.value.w },
                debugView: ctx.u.debugView.value,
                xraySplit: ctx.u.xraySplit.value,
                waterLevel: ctx.u.waterLevel.value,
                hud: ctx.api.hud ? { entered: ctx.api.hud.entered, paused: ctx.api.hud.paused } : null,
                photo: ctx.api.photomode?.active === true,
                xray: ctx.api.xray ? { open: ctx.api.xray.open, view: ctx.api.xray.view } : null,
                profiler: ctx.api.profiler ? { visible: ctx.api.profiler.visible } : null,
                enemies: (ctx.api.enemies?.list ?? []).map((view) => ({
                    id: view.id,
                    alive: view.alive,
                    x: view.pos?.x,
                    y: view.pos?.y,
                    z: view.pos?.z,
                })),
                smoke,
            }
        })

    // Tier high on a software adapter with busy cores has been seen at nine seconds a frame: allow thirty.
    async function waitFrames(count, timeoutMs = Math.max(STEP_TIMEOUT_MS, count * 30_000)) {
        const from = await page.evaluate(() => window.__ctx.time.frame)
        await page.waitForFunction((target) => window.__ctx.time.frame >= target, from + count, {
            timeout: timeoutMs,
            polling: 50,
        })
    }

    async function shot(name) {
        const file = path.join(options.outDir, `${passName}-${String(++shotIndex).padStart(2, '0')}-${name}.png`)
        // A screenshot that times out on a starved machine is a missing picture, not a broken game: a note.
        await page
            .screenshot({ path: file, timeout: 90_000 })
            .catch((error) => notes.push(`screenshot ${name} not taken: ${error.message.split('\n')[0]}`))
        return file
    }

    /** The checks every step ends with. Returns the snapshot. */
    async function check(step, extra) {
        const now = await snapshot()
        const fail = (text) => problems.push(`[${step}] ${text}`)
        if (!now) {
            fail('window.__ctx is gone')
            return null
        }
        if (baseline) {
            if (now.frame <= baseline.frame)
                fail(`the frame counter did not advance (${baseline.frame} -> ${now.frame})`)
            if (now.gpuErrors > baseline.gpuErrors) fail(`new GPU errors: ${now.gpuErrors - baseline.gpuErrors}`)
            if (now.threeErrors > baseline.threeErrors)
                fail(`new renderer errors: ${now.threeErrors - baseline.threeErrors}`)
            if (now.renderFailures > baseline.renderFailures) fail('a render threw')
            for (const text of now.errors) if (!baseline.errors.includes(text)) fail(`  ${text}`)
            for (const text of now.failed) if (!baseline.failed.includes(text)) fail(`feature failed: ${text}`)
            for (const text of now.toasts) if (!baseline.toasts.includes(text)) notes.push(`[${step}] toast: ${text}`)
        }
        if (now.deviceLost) fail('the GPU device was lost')
        const p = now.player
        if (p) {
            if (![p.x, p.y, p.z, p.yaw, p.pitch].every(Number.isFinite))
                fail(`player state is not finite: ${JSON.stringify(p)}`)
            if (p.y < -0.05) fail(`the player is below the floor: y = ${p.y.toFixed(2)}`)
            if (Math.abs(p.x) > 42 || Math.abs(p.z) > 84.5)
                fail(`the player left the hall: ${p.x.toFixed(1)}, ${p.z.toFixed(1)}`)
        } else fail('no player')
        while (consoleProblems.length > 0) fail(consoleProblems.shift())
        try {
            extra?.(now, fail)
        } catch (error) {
            fail(`check threw: ${error.message}`)
        }
        const where = p ? `${p.x.toFixed(1)}, ${p.y.toFixed(2)}, ${p.z.toFixed(1)}` : 'n/a'
        const wallS = ((Date.now() - startMs) / 1000).toFixed(0).padStart(4)
        const mine = problems.filter((text) => text.startsWith(`[${step}]`)).length
        console.log(
            `  ${mine === 0 ? 'ok  ' : 'FAIL'} ${step.padEnd(26)} ${wallS} s  frame ${now.frame}  t ${now.t.toFixed(2)}  at ${where}`,
        )
        baseline = now
        return now
    }

    /** Turn by dragging with the right button. Positive yaw turns left, as in player.js. */
    async function look(yawRad, pitchRad = 0) {
        let px = -yawRad / LOOK_RAD_PER_PX
        let py = -pitchRad / LOOK_RAD_PER_PX
        const midX = Math.round(options.width / 2)
        const midY = Math.round(options.height / 2)
        const maxX = options.width / 2 - 20
        const maxY = options.height / 2 - 20
        let guard = 0
        while ((Math.abs(px) >= 1 || Math.abs(py) >= 1) && guard++ < 16) {
            const dx = Math.max(-maxX, Math.min(maxX, px))
            const dy = Math.max(-maxY, Math.min(maxY, py))
            await page.mouse.move(midX - dx / 2, midY - dy / 2)
            await page.mouse.down({ button: 'right' })
            await page.mouse.move(midX, midY, { steps: 2 })
            await page.mouse.move(midX + dx / 2, midY + dy / 2, { steps: 2 })
            await page.mouse.up({ button: 'right' })
            px -= dx
            py -= dy
        }
    }

    /** Face a world point (yaw only, or yaw and pitch from the eye), closing the loop on the player's own state. */
    async function aimAt(x, y, z, withPitch, settle = withPitch) {
        for (let i = 0; i < 3; i++) {
            const p = (await snapshot()).player
            const dx = x - p.x
            const dz = z - p.z
            const wantYaw = Math.atan2(-dx, -dz)
            const dYaw = wrapAngle(wantYaw - p.yaw)
            let dPitch = 0
            if (withPitch) dPitch = Math.atan2(y - (p.y + 1.65), Math.hypot(dx, dz)) - p.pitch
            if (Math.abs(dYaw) < 0.006 && Math.abs(dPitch) < 0.006) return
            await look(dYaw, dPitch)
            if (settle) await waitFrames(1)
            else return
        }
    }

    /** Walk to a point on the floor plan with W held, re-aiming as it goes. Returns true if it got there. */
    async function walkTo(x, z, { tolM = 0.5, maxFrames = 400, sprint = true, stride = 30, until = null } = {}) {
        let frames = 0
        let reached = false
        while (frames < maxFrames) {
            const p = (await snapshot()).player
            const dist = Math.hypot(x - p.x, z - p.z)
            if (VERBOSE) {
                const at = `${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)} yaw ${p.yaw.toFixed(2)}`
                console.log(`    walkTo ${x}, ${z}: at ${at}, ${dist.toFixed(2)} m to go, ${frames} frames`)
            }
            if (dist <= tolM) {
                reached = true
                break
            }
            if (until && (await until())) break
            // Stand still to turn: the keys stay down across these calls, and a slow machine renders several
            // frames between two of them.
            await page.keyboard.up('KeyW')
            await aimAt(x, 0, z, false)
            if (sprint) await page.keyboard.down('ShiftLeft')
            await page.keyboard.down('KeyW')
            // 0.21 m a frame walking (4.2 m/s at the 1/20 s frame cap): stop a little short and look again.
            const speedM = sprint ? 0.32 : 0.21
            const n = Math.max(1, Math.min(stride, Math.floor((dist - tolM) / speedM)))
            await waitFrames(n)
            await page.keyboard.up('KeyW')
            frames += n
        }
        await page.keyboard.up('KeyW')
        if (sprint) await page.keyboard.up('ShiftLeft')
        return reached
    }

    async function tap(code, frames = 2) {
        await page.keyboard.down(code)
        await waitFrames(1)
        await page.keyboard.up(code)
        if (frames > 1) await waitFrames(frames - 1)
    }

    return { page, problems, notes, snapshot, waitFrames, shot, check, look, aimAt, walkTo, tap }
}

async function bootPass(browser, baseUrl, query, options, passName) {
    const page = await browser.newPage({
        viewport: { width: options.width, height: options.height },
        deviceScaleFactor: 1,
    })
    const driver = createDriver(page, options, passName)
    const startMs = Date.now()
    await page.goto(`${baseUrl}/?${query}`, { waitUntil: 'load', timeout: BOOT_TIMEOUT_MS })
    await waitBooted(driver)
    console.log(`  booted in ${((Date.now() - startMs) / 1000).toFixed(1)} s`)
    return driver
}

async function waitBooted(driver) {
    const { page } = driver
    await page.waitForFunction(() => window.__booted === true || document.querySelector('#fatal.on'), null, {
        timeout: BOOT_TIMEOUT_MS,
        polling: 250,
    })
    const booted = await page.evaluate(() => window.__booted === true)
    if (!booted) throw new Error('the demo showed its fatal screen instead of booting')
    // Count what happens, from the events the rest of the game hears.
    await page.evaluate(() => {
        const ctx = window.__ctx
        const smoke = { step: 0, surfaces: {}, hurt: 0, alerts: 0, cues: [], arcs: [], objectives: 0, captions: 0 }
        window.__smoke = smoke
        ctx.events.on('step', (e) => {
            smoke.step++
            smoke.surfaces[e?.surface] = (smoke.surfaces[e?.surface] ?? 0) + 1
        })
        ctx.events.on('player:hurt', () => smoke.hurt++)
        ctx.events.on('enemy:alert', () => smoke.alerts++)
        ctx.events.on('cue', (e) => smoke.cues.push(e?.name))
        ctx.events.on('arc', (e) => smoke.arcs.push(e?.phase))
        ctx.events.on('objective', () => smoke.objectives++)
        ctx.events.on('caption', () => smoke.captions++)
    })
}

/** Title card, entry, a first walk and a turn: the opening every pass shares. */
async function stepsEnter(driver, options) {
    const { page, check, waitFrames, shot } = driver
    await waitFrames(2, BOOT_TIMEOUT_MS)
    const boot = await check('boot', (now, fail) => {
        if (now.failed.length > 0) fail(`features failed at boot: ${now.failed.join('; ')}`)
        if (now.gpuErrors + now.threeErrors + now.renderFailures > 0) fail(`errors at boot: ${now.errors.join(' | ')}`)
        if (now.hud && now.hud.entered) fail('the HUD says the game was entered before any click')
    })
    console.log(
        `  ${boot.backend}/${boot.tier}  scale ${boot.renderScale}  skipped: ${boot.skipped.join(',') || 'none'}`,
    )
    await shot('title')

    await page.mouse.click(Math.round(options.width / 2), Math.round(options.height / 2))
    await waitFrames(3)
    await check('title dismissed', (now, fail) => {
        if (now.hud && !now.hud.entered) fail('a click on the title card did not enter the game')
        if (now.hud?.paused) fail('the game is paused right after entering')
    })
    // The title card fades for a second of wall time before it leaves the layout.
    await page.waitForTimeout(1200)
}

async function stepsWalkAndTurn(driver) {
    const { page, check, waitFrames, look, shot } = driver
    const before = (await driver.snapshot()).player
    await page.keyboard.down('KeyW')
    await waitFrames(6)
    await page.keyboard.up('KeyW')
    await waitFrames(1)
    await check('walk forward (W)', (now, fail) => {
        const moved = Math.hypot(now.player.x - before.x, now.player.z - before.z)
        if (moved < 0.6) fail(`W held for 6 frames moved the player ${moved.toFixed(2)} m`)
        if (Math.abs(now.player.y - before.y) > 0.3) fail(`the player changed height on the landing: ${now.player.y}`)
    })
    await look(-0.6, -0.15)
    await waitFrames(2)
    await check('turn (mouse drag)', (now, fail) => {
        const dYaw = wrapAngle(now.player.yaw - before.yaw)
        if (Math.abs(dYaw + 0.6) > 0.08) fail(`a 0.6 rad drag to the right turned the view ${dYaw.toFixed(3)} rad`)
        if (Math.abs(now.player.pitch + 0.15) > 0.05) fail(`pitch after the drag is ${now.player.pitch.toFixed(3)} rad`)
    })
    await shot('catwalk')
}

/** The long pass: every panel from the landing, then the stair into the water, the aisle and the tier keys. */
async function fullPass(driver, options) {
    const { page, check, waitFrames, shot, walkTo, tap } = driver
    await stepsEnter(driver, options)
    await stepsWalkAndTurn(driver)

    const layout = await page.evaluate(() => ({
        path: window.__ctx.layout.path.map((p) => [p.x ?? p[0], p.y ?? p[1], p.z ?? p[2]]),
        waterLevel: window.__ctx.layout.hall.waterLevel,
    }))
    if (options.from !== 'stairs') await stepsPanels(driver, options)

    // --- The entry stair, from layout.path: along the landing, flight A east, the mid landing, flight B south ---
    let reachedAll = true
    for (const point of layout.path.slice(1, 10)) {
        const reached = await walkTo(point[0], point[2], { tolM: 0.5, maxFrames: 200, sprint: false })
        if (!reached) {
            reachedAll = false
            break
        }
    }
    await shot('stair-foot')
    const wade = await check('stairs into the water', (now, fail) => {
        if (!reachedAll) fail('the walk along layout.path stopped short of the stair foot')
        if (now.player.y > 0.3) fail(`the player is not on the hall floor: y = ${now.player.y.toFixed(2)}`)
        if (!(now.player.depth > 0.3)) fail(`wading depth reads ${now.player.depth}`)
        if (!(now.smoke.surfaces.water > 0)) fail(`no water footstep event: ${JSON.stringify(now.smoke.surfaces)}`)
        if (!(now.smoke.surfaces.concrete > 0))
            fail(`no concrete footstep event: ${JSON.stringify(now.smoke.surfaces)}`)
        if (now.player.health < 100 && now.smoke.hurt === 0) fail('health dropped with no player:hurt event')
        if (now.director && now.director.phase !== 'wade') fail(`in the water the phase is "${now.director.phase}"`)
        if (now.director && !now.smoke.arcs.includes('arrive')) fail('no "arc" event for the arrival')
    })
    if (!wade) return

    // --- On down the hero aisle until the asked game time is played -------------------------------------------
    const last = await driver.snapshot()
    const endFrame = last.frame + Math.max(0, Math.round((options.seconds - last.t) / 0.05))
    for (const point of layout.path.slice(9, 14)) {
        const left = endFrame - (await driver.snapshot()).frame
        if (left <= 0) break
        await walkTo(point[0], point[2], { tolM: 1, maxFrames: left })
    }
    if (endFrame > last.frame) await shot('aisle')
    const end = await check('played to the end', (now, fail) => {
        if (now.player.dead) fail('the player is dead')
        if (now.director && now.smoke.objectives < 1) fail('nobody was told where to go (no "objective" event)')
        if (now.director && now.smoke.captions < 1) fail('nothing was said (no "caption" event)')
        if (now.director && !(now.waterLevel > layout.waterLevel + 0.01)) fail('the water has not started to rise')
    })
    driver.notes.push(
        `ended at t = ${end.t.toFixed(1)} s, frame ${end.frame}, health ${Math.round(end.player.health)}, scale ` +
            `${end.renderScale}, water ${end.waterLevel.toFixed(2)} m, steps ${JSON.stringify(end.smoke.surfaces)}, ` +
            `alerts ${end.smoke.alerts}, hurt ${end.smoke.hurt}`,
    )

    // --- Tier keys: with the profiler open, 1 is this tier (no reload) and 2 reloads as high --------------------
    if (!end.profiler?.visible) await tap('Backquote', 2)
    await tap('Digit1', 2)
    await check('tier key 1 (same tier)', (now, fail) => {
        if (now.frame < end.frame) fail('pressing 1 on tier low reloaded the page')
    })
    await Promise.all([
        page.waitForURL(/tier=high/, { timeout: STEP_TIMEOUT_MS, waitUntil: 'commit' }),
        page.keyboard.press('Digit2'),
    ])
        .then(() => console.log('  ok   tier key 2 reloads the page with tier=high'))
        .catch((error) =>
            driver.problems.push(`[tier key 2] no reload with tier=high: ${error.message.split('\n')[0]}`),
        )
}

/** The lamp, X-ray, profiler, photo mode and pause, standing still. */
async function stepsPanels(driver, options) {
    const { page, check, waitFrames, shot, tap } = driver
    await tap('KeyF', 2)
    await check('flashlight on (F)', (now, fail) => {
        if (now.flashlight !== 1) fail(`ctx.u.flashlight is ${now.flashlight}`)
    })
    await shot('flashlight')
    await tap('KeyF', 2)
    await check('flashlight off (F)', (now, fail) => {
        if (now.flashlight !== 0) fail(`ctx.u.flashlight is ${now.flashlight}`)
    })

    await stepsXray(driver)

    await tap('Backquote', 2)
    await check('profiler opens (`)', (now, fail) => {
        if (!now.profiler?.visible) fail('backquote did not show the profiler')
    })
    await page.waitForTimeout(600)
    await waitFrames(1)
    await shot('profiler')

    await stepsPhoto(driver, options)
    await stepsPause(driver)
}

/** X-ray panel: open, a debug view through a real click on its chip, the wipe, back to final, close. */
async function stepsXray(driver) {
    const { page, check, waitFrames, shot, tap } = driver
    await tap('KeyX', 2)
    const opened = await check('X-ray panel opens (X)', (now, fail) => {
        if (!now.xray?.open) fail('X did not open the X-ray panel')
        if (now.hud?.paused) fail('opening the X-ray panel paused the game')
    })
    await shot('xray-panel')
    const viewChip = page.locator('#tw-xray .tw-chip', { hasText: /^NORMAL$/ }).first()
    let clicked = null
    if ((await viewChip.count()) > 0) {
        clicked = (await viewChip.textContent()).trim()
        await viewChip
            .click({ timeout: 30_000 })
            .catch((error) => driver.problems.push(`[xray] chip click: ${error.message.split('\n')[0]}`))
    } else {
        const chips = await page.locator('#tw-xray .tw-chip').allTextContents()
        driver.problems.push(`[xray] no NORMAL chip in the panel; chips: ${chips.join(' | ')}`)
    }
    await waitFrames(2)
    await check('X-ray debug view', (now, fail) => {
        if (clicked && now.xray.view === opened.xray.view)
            fail(`clicking the "${clicked}" chip left the view at "${now.xray.view}"`)
        if (clicked && now.debugView === 0) fail('ctx.u.debugView is still 0 after picking a shading view')
    })
    await shot('xray-view')
    // The wipe: a post view at half. The chips are the same code path; the API call keeps this step short.
    const postViews = await page.evaluate(() => {
        const ctx = window.__ctx
        const names = ctx.api.post?.debugViews ?? []
        const list = (Array.isArray(names) ? names : Object.keys(names)).filter((name) => name !== 'final')
        const xray = ctx.api.xray
        if (list.length > 0) xray.setView(list[0])
        xray.setSplit(0.5)
        return list
    })
    await waitFrames(2)
    await check('X-ray split', (now, fail) => {
        if (Math.abs(now.xraySplit - 0.5) > 1e-3) fail(`ctx.u.xraySplit is ${now.xraySplit}`)
        if (postViews.length > 0 && now.xray.view !== postViews[0]) fail(`the view is "${now.xray.view}"`)
    })
    await shot('xray-split')
    driver.notes.push(`X-ray: chip "${clicked ?? 'none'}", post views: ${postViews.join(', ') || 'none'}`)
    await page.evaluate(() => window.__ctx.api.xray.applyPreset('everything'))
    await tap('KeyX', 2)
    await check('X-ray panel closes (X)', (now, fail) => {
        if (now.xray?.open) fail('X did not close the X-ray panel')
        if (now.debugView !== 0) fail(`debugView is still ${now.debugView} after the "everything" preset`)
        if (now.xraySplit !== 0) fail(`xraySplit is still ${now.xraySplit}`)
        if (now.hud?.paused) fail('closing the X-ray panel paused the game')
    })
}

async function stepsPhoto(driver, options) {
    const { page, check, waitFrames, shot, tap } = driver
    const before = await driver.snapshot()
    await tap('KeyP', 2)
    const entered = await check('photo mode on (P)', (now, fail) => {
        if (!now.photo) fail('P did not enter photo mode')
    })
    // Fly and look: the free camera runs on real time while the sim clock holds.
    await page.keyboard.down('KeyS')
    await page.mouse.move(options.width / 2 - 60, options.height / 2)
    await page.mouse.down({ button: 'left' })
    await page.mouse.move(options.width / 2 + 60, options.height / 2 + 10, { steps: 4 })
    await page.mouse.up({ button: 'left' })
    await waitFrames(4)
    await page.keyboard.up('KeyS')
    await check('photo mode holds time', (now, fail) => {
        if (now.t !== entered.t) fail(`ctx.time.t moved in photo mode: ${entered.t} -> ${now.t}`)
        const flew = Math.hypot(
            now.camera.x - entered.camera.x,
            now.camera.y - entered.camera.y,
            now.camera.z - entered.camera.z,
        )
        if (flew < 0.05) fail(`the free camera did not move with S held (${flew.toFixed(3)} m)`)
        const p = now.player
        if (Math.hypot(p.x - before.player.x, p.z - before.player.z) > 0.01) fail('the player body moved in photo mode')
    })
    await shot('photo-mode')
    await tap('KeyP', 3)
    await check('photo mode off (P)', (now, fail) => {
        if (now.photo) fail('P did not leave photo mode')
        if (!(now.t > entered.t)) fail('ctx.time.t did not resume after photo mode')
        if (now.scale !== 1) fail(`ctx.time.scale is ${now.scale} after photo mode`)
        const eyeY = now.player.y + 1.65
        const off = Math.hypot(now.camera.x - now.player.x, now.camera.z - now.player.z)
        if (off > 0.3 || Math.abs(now.camera.y - eyeY) > 0.5) fail('the camera did not return to the player')
        if (now.hud?.paused) fail('leaving photo mode paused the game')
    })
}

/** Escape without pointer lock toggles the pause panel, and the pause holds the sim clock. */
async function stepsPause(driver) {
    const { check, shot, tap } = driver
    await tap('Escape', 2)
    const paused = await check('pause (Escape)', (now, fail) => {
        if (!now.hud?.paused) fail('Escape did not open the pause panel')
    })
    await shot('pause')
    await tap('Escape', 3)
    await check('resume (Escape)', (now, fail) => {
        if (now.hud?.paused) fail('Escape did not close the pause panel')
        if (!(now.t > paused.t)) fail('ctx.time.t did not resume after the pause')
        if (now.scale !== 1) fail(`ctx.time.scale is ${now.scale} after the pause`)
    })
}

/** The short pass: enter, walk, turn, the lamp; with `panels` also photo mode and the panels. */
async function shortPass(driver, options, { panels }) {
    const { check, shot, tap } = driver
    await stepsEnter(driver, options)
    await stepsWalkAndTurn(driver)
    await tap('KeyF', 2)
    await check('flashlight on (F)', (now, fail) => {
        if (now.flashlight !== 1) fail(`ctx.u.flashlight is ${now.flashlight}`)
    })
    await shot('flashlight')
    if (panels) {
        await tap('KeyX', 2)
        await tap('Backquote', 2)
        await check('X-ray and profiler open', (now, fail) => {
            if (!now.xray?.open) fail('X did not open the X-ray panel')
            if (!now.profiler?.visible) fail('backquote did not show the profiler')
        })
        await shot('panels')
        await tap('KeyX', 2)
    }
    if (panels) await stepsPhoto(driver, options)
}

/**
 * The second half of the three minutes, from where the outfall gives way: sprint to the lift with the bore behind,
 * ride out of the hall, wait for the dawn and the closing card. ?warp makes it short enough to play here.
 */
async function arcPass(driver, options) {
    const { page, check, waitFrames, shot, walkTo } = driver
    await stepsEnter(driver, options)
    const lift = await page.evaluate(() => window.__ctx.layout.lift.pos)
    await waitFrames(40)
    await shot('burst')
    const burst = await check('the outfall gives way', (now, fail) => {
        if (now.director?.phase !== 'run') fail(`the phase is "${now.director?.phase}", not "run"`)
        if (!now.smoke.cues.includes('burst')) fail('no "burst" cue')
        if (!(now.bore.w > 0)) fail('no bore on the water (ctx.u.bore.w)')
        if (!(now.blackout.x > 0)) fail('the lamps are not out (ctx.u.blackout.x)')
    })
    if (!burst) return
    // Round the island on the hero aisle, up the aisle, then east to the lift. Long strides: the bore does not wait.
    const route = [[7, -30], [1.9, -27], [1.9, -15], [7, -11], [7, lift[2]], [lift[0] - 5, lift[2]], [lift[0], lift[2]]]
    // Whoever the bore catches is carried to the lift: then the test lets go of the keys and waits, as it does
    // when a leg does not arrive.
    const over = async () => {
        const now = await driver.snapshot()
        return now.director?.phase !== 'run' || now.smoke.cues.includes('caught')
    }
    for (const [x, z] of route) {
        const reached = await walkTo(x, z, { tolM: 1.2, maxFrames: 900, stride: 60, until: over })
        if (!reached || (await over())) break
    }
    for (let i = 0; i < 40 && (await driver.snapshot()).director?.phase === 'run'; i++) await waitFrames(60)
    await shot('lift')
    const boarded = await check('to the lift', (now, fail) => {
        if (now.director?.phase !== 'ride') fail(`at the lift the phase is "${now.director?.phase}", not "ride"`)
        if (!now.smoke.cues.includes('board')) fail('no "board" cue')
        if (now.player.dead) fail('the player is dead')
    })
    driver.notes.push(
        `the run: ${boarded ? (boarded.t - burst.t).toFixed(1) : 'n/a'} s from the burst to the lift, caught by the ` +
            `bore: ${boarded?.smoke.cues.includes('caught') ? 'yes' : 'no'}, drones swept: ` +
            `${boarded ? boarded.enemies.filter((drone) => drone.alive === false).length : 'n/a'}`,
    )
    if (!boarded || boarded.director?.phase !== 'ride') return

    // The ride: the deck carries the player out of the hall, and the water comes up the shaft after it.
    await waitFrames(150)
    await shot('ride')
    await check('riding up', (now, fail) => {
        if (!(now.player.y > boarded.player.y + 4)) fail(`the lift has not carried the player: y = ${now.player.y}`)
        if (!(now.waterLevel > burst.waterLevel + 2)) fail(`the water is not following: ${now.waterLevel} m`)
        if (Math.hypot(now.player.x - lift[0], now.player.z - lift[2]) > 3) fail('the player left the deck')
    })
    let ended = null
    for (let i = 0; i < 40 && !ended; i++) {
        await waitFrames(60)
        const now = await driver.snapshot()
        if (now.director?.ended) ended = now
        if (i === 4) await shot('top')
    }
    // The card fades in over wall time.
    await page.waitForTimeout(1500)
    await shot('end')
    const card = await page.evaluate(() => {
        const el = document.querySelector('.tw-end')
        return el ? { on: el.classList.contains('tw-on'), text: el.textContent.trim().slice(0, 80) } : null
    })
    await check('dawn and the closing card', (now, fail) => {
        if (!ended) fail(`the arc did not end; the phase is "${now.director?.phase}"`)
        if (!now.smoke.arcs.includes('dawn')) fail('no "arc" event for the dawn')
        if (!now.smoke.cues.includes('top')) fail('the lift never reached the top (no "top" cue)')
        if (!(now.player.y > 20)) fail(`the player is not on the sea wall: y = ${now.player.y}`)
        if (!card?.on) fail(`the closing card is not showing: ${JSON.stringify(card)}`)
    })
    driver.notes.push(`ended at t = ${ended?.t.toFixed(1) ?? 'n/a'} s; cues: ${(ended ?? burst).smoke.cues.join(' ')}`)
}

async function main() {
    const options = parseArgs(process.argv.slice(2))
    options.outDir = path.resolve(process.cwd(), options.out)
    await mkdir(options.outDir, { recursive: true })

    const cacheDir = path.join(os.tmpdir(), `fps-showpiece-vite-smoke-${process.pid}`)
    let server = null
    let browser = null
    const failures = []
    const want = (name) => options.pass === 'all' || options.pass.split(',').includes(name)
    try {
        const port = await freePort()
        server = await createServer({
            root: ROOT,
            configFile: path.join(ROOT, 'vite.config.js'),
            configLoader: 'native',
            logLevel: 'error',
            cacheDir,
            server: { host: '127.0.0.1', port, strictPort: true, hmr: false, watch: null, forwardConsole: false },
        })
        await server.listen()
        browser = await chromium.launch({ args: CHROMIUM_ARGS })
        const baseUrl = `http://127.0.0.1:${port}`

        const report = (name, driver) => {
            for (const note of driver.notes) console.log(`  note: ${note}`)
            for (const problem of driver.problems) console.log(`  PROBLEM ${problem}`)
            if (driver.problems.length > 0) failures.push(name)
        }
        const run = async (name, driver, body) => {
            try {
                await body()
            } catch (error) {
                driver.problems.push(`[${name}] the pass stopped: ${String(error?.message ?? error).split('\n')[0]}`)
                await driver.shot('stopped')
                const state = await driver.snapshot().catch(() => null)
                if (state)
                    console.log(
                        `  state at the stop: ${JSON.stringify({ ...state, enemies: undefined, smoke: undefined })}`,
                    )
            }
            report(name, driver)
        }

        if (want('low')) {
            console.log('pass low: tier low on WebGPU, the full route')
            const driver = await bootPass(
                browser,
                baseUrl,
                `tier=low&nolock=1${options.query ? `&${options.query}` : ''}`,
                options,
                'low',
            )
            await run('low', driver, () => fullPass(driver, options))
            await driver.page.close().catch(() => {})
        }
        if (want('webgl')) {
            console.log('pass webgl: tier low on the WebGL 2 backend, the short route')
            const driver = await bootPass(
                browser,
                baseUrl,
                `tier=low&nolock=1&backend=webgl${options.query ? `&${options.query}` : ''}`,
                options,
                'webgl',
            )
            await run('webgl', driver, () => shortPass(driver, options, { panels: true }))
            await driver.page.close().catch(() => {})
        }
        if (want('high')) {
            console.log('pass high: tier high on WebGPU, the short route')
            const driver = await bootPass(
                browser,
                baseUrl,
                `tier=high&nolock=1${options.query ? `&${options.query}` : ''}`,
                options,
                'high',
            )
            await run('high', driver, () => shortPass(driver, options, { panels: false }))
            await driver.page.close().catch(() => {})
        }
        if (want('arc')) {
            console.log('pass arc: tier low on WebGPU, from the burst to the closing card')
            const driver = await bootPass(
                browser,
                baseUrl,
                `tier=low&nolock=1&arc=run&warp=4${options.query ? `&${options.query}` : ''}`,
                options,
                'arc',
            )
            await run('arc', driver, () => arcPass(driver, options))
            await driver.page.close().catch(() => {})
        }
    } finally {
        await browser?.close().catch(() => {})
        await server?.close().catch(() => {})
        await rm(cacheDir, { recursive: true, force: true }).catch(() => {})
    }

    if (failures.length > 0) {
        console.log(`smoke: FAILED in ${failures.join(', ')}`)
        process.exitCode = 1
    } else console.log('smoke: ok')
}

main().catch((error) => {
    console.error(`smoke: ${error?.stack ?? error}`)
    process.exitCode = 1
})
