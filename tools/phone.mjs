#!/usr/bin/env node
// Phone tests in headless Chromium with touch emulation, on the software WebGPU adapter and on WebGL 2.
//
//   node tools/phone.mjs                         every group
//   node tools/phone.mjs --group failures        one group (see GROUPS at the bottom)
//   node tools/phone.mjs --out captures/dev/phone --jobs 2
//
// It proves that the page behaves: what is on screen, what a finger does, what is said when something breaks. It
// proves nothing about speed, and Chromium is not Safari. Exit code 1 when a check fails. Look at the screenshots.

import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium } from 'playwright'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// As in tools/capture.mjs (NOTES.md D3 and D11).
const CHROMIUM_ARGS = [
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan',
    '--use-vulkan=swiftshader',
    '--use-webgpu-adapter=swiftshader',
    '--ignore-gpu-blocklist',
    '--use-gl=angle',
    '--use-angle=swiftshader',
]
const IPHONE =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 ' +
    'Mobile/15E148 Safari/604.1'
const ANDROID =
    'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile ' +
    'Safari/537.36'
/** CSS pixels in portrait. The viewport is a little shorter than the screen: browser bars. */
const PHONES = {
    small: { width: 375, height: 553, ratio: 2, agent: IPHONE }, // iPhone SE
    large: { width: 430, height: 739, ratio: 3, agent: IPHONE }, // iPhone Pro Max
    android: { width: 412, height: 785, ratio: 2.625, agent: ANDROID }, // Pixel
}
const BOOT_TIMEOUT_MS = 240_000

const options = { group: 'all', out: 'captures/dev/phone', jobs: '2' }
for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i].replace(/^--/, '')
    if (!(key in options)) throw new Error(`unknown argument "${process.argv[i]}" (--group, --out, --jobs)`)
    options[key] = process.argv[i + 1]
}

let base = ''
let browser = null
const failures = []

/** One page on one phone. `check` collects failures instead of throwing, so one run shows all of them. */
async function open(
    name,
    { phone = 'large', landscape = true, desk = false, query = '', init = null, boot = true } = {},
) {
    const { width, height, ratio, agent } = PHONES[phone]
    const context = await browser.newContext({
        // Landscape loses less to the bars.
        viewport: landscape ? { width: height + 80, height: width - 40 } : { width, height },
        deviceScaleFactor: ratio,
        hasTouch: true,
        isMobile: true,
        userAgent: agent,
        ...(desk && {
            viewport: { width: 800, height: 450 },
            deviceScaleFactor: 1,
            hasTouch: false,
            isMobile: false,
            userAgent: undefined,
        }),
    })
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
    const page = await context.newPage()
    const problems = []
    page.on('console', (message) => {
        if (message.type() === 'error') problems.push(message.text().split('\n')[0])
    })
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
    if (init) await page.addInitScript(init)
    const t = {
        name,
        page,
        problems,
        check(ok, what) {
            console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}: ${what}`)
            if (!ok) failures.push(`${name}: ${what}`)
        },
        shot: (suffix) =>
            page.screenshot({ path: path.join(ROOT, options.out, `${name}${suffix ?? ''}.png`), timeout: 90_000 }),
        booted: () => page.waitForFunction(() => window.__booted || window.__fatal, null, { timeout: BOOT_TIMEOUT_MS }),
        frames: (n) =>
            page.evaluate(
                (count) =>
                    new Promise((resolve) => {
                        const until = window.__ctx.time.frame + count
                        const wait = () => (window.__ctx.time.frame >= until ? resolve() : requestAnimationFrame(wait))
                        wait()
                    }),
                n,
            ),
        close: () => context.close(),
    }
    await page.goto(`${base}/?${query}`)
    if (boot) await t.booted()
    return t
}

/** Mean brightness of the canvas, 0 to 1, read in the task that drew it. */
const picture = (t) =>
    t.page.evaluate(
        () =>
            new Promise((resolve) => {
                requestAnimationFrame(() => {
                    const small = new OffscreenCanvas(64, 32).getContext('2d')
                    small.drawImage(window.__ctx.renderer.domElement, 0, 0, 64, 32)
                    const { data } = small.getImageData(0, 0, 64, 32)
                    let sum = 0
                    for (let i = 0; i < data.length; i += 4) sum += data[i] + data[i + 1] + data[i + 2]
                    resolve(sum / (data.length * 0.75 * 255))
                })
            }),
    )

const fatalShown = (page) => page.evaluate(() => document.getElementById('fatal').classList.contains('on'))

// ---------------------------------------------------------------------------------------------------------------
// failures: what is said when the graphics chip is missing, goes away or draws nothing
// ---------------------------------------------------------------------------------------------------------------

// Few features: these are about the boot path, not about the scene.
const LIGHT = 'only=shading,materials,hud,profiler,diag,post'
const HIDE_WEBGPU = () => Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined })
const HIDE_WEBGL = () => {
    const real = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
        return /webgl/.test(kind) ? null : real.call(this, kind, ...rest)
    }
}

async function lost(backend) {
    const t = await open(`lost-${backend}`, { query: `${LIGHT}&backend=${backend}` })
    t.check((await t.page.evaluate(() => window.__ctx.backend)).startsWith(backend), `runs on ${backend}`)
    await t.frames(3)
    await t.page.evaluate(() => {
        const { backend } = window.__ctx.renderer
        if (backend.device) backend.device.destroy()
        else backend.gl.getExtension('WEBGL_lose_context').loseContext()
    })
    await t.page.waitForFunction(() => window.__fatal, null, { timeout: 10_000 }).catch(() => {})
    t.check(await fatalShown(t.page), 'a lost device shows the panel')
    t.check(await t.page.isVisible('#fatal [data-do=reload]'), 'with a way to start over')
    await t.page.tap('#fatal [data-do=copy]')
    await t.page.waitForTimeout(200)
    const copied = await t.page.evaluate(() => navigator.clipboard.readText())
    t.check(/device lost/i.test(copied) && /DEVICE LOST/.test(copied), 'the copied report says so')
    await t.shot()
    await t.close()
}

// Someone goes to another app while the page loads, and the answer it waited for never comes. Headless pages are never
// hidden, so the tests say it: __away(true) and __away(false). `lost` is how many page loads lose the answer.
const LEAVING = `
    let away = false
    const real = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden').get
    // A page that is unloading is hidden too, whatever the test says.
    const hidden = () => away || real.call(document)
    Object.defineProperty(document, 'hidden', { get: hidden })
    Object.defineProperty(document, 'visibilityState', { get: () => (hidden() ? 'hidden' : 'visible') })
    window.__away = (value) => {
        away = value
        document.dispatchEvent(new Event('visibilitychange'))
    }
    window.__loads = Number(sessionStorage.getItem('test:loads') ?? 0) + 1
    sessionStorage.setItem('test:loads', window.__loads)`
const losingAnswers = (lost) => `${LEAVING}
    if (window.__loads <= ${lost}) GPUAdapter.prototype.requestDevice = () => {
        window.__asked = true
        return new Promise(() => {})
    }`

async function leave(name, { lost, stay = false }) {
    const t = await open(name, { query: LIGHT, init: losingAnswers(lost), boot: false })
    await t.page.waitForFunction(() => window.__asked)
    if (!stay) {
        await t.page.evaluate(() => window.__away(true))
        await t.page.evaluate(() => window.__away(false))
        await t.page.waitForFunction(() => window.__loads === 2 && window.__report, null, { timeout: 10_000 })
        const seen = await t.page.evaluate(() => ({
            text: window.__report.text(),
            previous: window.__report.previous,
            // What is on top there, not only what is in the page.
            shown: (() => {
                const line = document.getElementById('boot-again')
                const { left, top, height } = line.getBoundingClientRect()
                return document.elementFromPoint(left + 20, top + height / 2) === line && line.textContent
            })(),
        }))
        t.check(/started again/.test(seen.shown), 'the reload is explained on the loading screen')
        t.check(/loading stopped at "Looking for/.test(seen.text), 'and in the report')
        t.check(seen.previous === null, 'and is not a crash')
        await t.shot()
    }
    return t
}

const failureCases = [
    async () => {
        const t = await leave('left-stalled', { lost: 1 })
        await t.booted()
        t.check((await t.page.evaluate(() => window.__ctx?.backend)) === 'webgpu', 'the second load starts, on WebGPU')
        t.check((await t.page.evaluate(() => window.__loads)) === 2, 'after one reload')
        const key = await t.page.evaluate(() => sessionStorage.getItem('tidewall:reloaded-after-suspend'))
        t.check(key === null, 'and a later load may do it again')
        await t.close()
    },
    async () => {
        const t = await leave('left-always-stalled', { lost: 9 })
        await t.page.waitForFunction(() => window.__asked)
        await t.page.evaluate(() => window.__away(true))
        await t.page.evaluate(() => window.__away(false))
        await t.booted()
        t.check((await t.page.evaluate(() => window.__loads)) === 2, 'a load that always stalls is reloaded once')
        t.check((await t.page.evaluate(() => window.__ctx?.backend)) === 'webgl2', 'and then falls back')
        await t.close()
    },
    async () => {
        const t = await leave('stayed-stalled', { lost: 9, stay: true })
        await t.booted()
        t.check((await t.page.evaluate(() => window.__loads)) === 1, 'nobody left: no reload')
        await t.close()
    },
    async () => {
        // The screen counts inside one step: that is moving, however long the step is.
        const t = await open('left-moving', { query: LIGHT, init: losingAnswers(9), boot: false })
        await t.page.waitForFunction(() => window.__asked)
        await t.page.evaluate(() => {
            let n = 0
            setInterval(() => (document.getElementById('boot-step').textContent = `Counting: ${++n}`), 1000)
            window.__away(true)
            window.__away(false)
        })
        await t.page.waitForTimeout(8000)
        t.check((await t.page.evaluate(() => window.__loads)) === 1, 'a screen that moves is left alone')
        await t.close()
    },
    async () => {
        // The chip is taken away while the page is hidden: the panel comes up, and then the reload.
        const t = await open('left-device-lost', { query: LIGHT, init: LEAVING, boot: false })
        await t.page.waitForFunction(() => window.__ctx || window.__booted)
        const early = await t.page.evaluate(() => {
            if (window.__booted) return false
            window.__away(true)
            window.__ctx.renderer.backend.device.destroy()
            return true
        })
        t.check(early, 'the device goes before the first frame')
        await t.page.waitForFunction(() => window.__fatal)
        await t.page.evaluate(() => window.__away(false))
        await t.page.waitForFunction(() => window.__loads === 2, null, { timeout: 10_000 }).catch(() => {})
        await t.booted()
        t.check((await t.page.evaluate(() => window.__loads)) === 2, 'a device lost while away reloads once')
        t.check(!(await fatalShown(t.page)), 'and the second load starts')
        const text = await t.page.evaluate(() => window.__report.text())
        t.check(/took the graphics chip away/.test(text), 'and its report says what had happened')
        await t.close()
    },
    async () => {
        // The same, but they are copying the report from that panel when the reload would come.
        const t = await open('left-copying', { query: LIGHT, init: LEAVING, boot: false })
        await t.page.waitForFunction(() => window.__ctx)
        await t.page.evaluate(() => {
            window.__away(true)
            window.__ctx.renderer.backend.device.destroy()
        })
        await t.page.waitForFunction(() => window.__fatal)
        await t.page.evaluate(() => window.__away(false))
        await t.page.tap('#fatal [data-do=copy]')
        await t.page.waitForTimeout(8000)
        t.check((await t.page.evaluate(() => window.__loads)) === 1, 'a report being copied is not taken away')
        await t.close()
    },
    async () => {
        const init = `(${HIDE_WEBGPU})();(${HIDE_WEBGL})();${LEAVING}`
        const t = await open('left-with-panel', { query: LIGHT, init })
        t.check(await fatalShown(t.page), 'it failed before anyone left')
        await t.page.evaluate(() => window.__away(true))
        await t.page.evaluate(() => window.__away(false))
        await t.page.waitForTimeout(8000)
        t.check((await t.page.evaluate(() => window.__loads)) === 1, 'the panel stays, to be read and copied')
        await t.close()
    },
    () => lost('webgpu'),
    () => lost('webgl'),
    async () => {
        const t = await open('no-webgpu', { query: LIGHT, init: HIDE_WEBGPU })
        t.check((await t.page.evaluate(() => window.__ctx?.backend)) === 'webgl2', 'falls back to WebGL 2')
        await t.close()
    },
    async () => {
        const init = `(${HIDE_WEBGPU})();(${HIDE_WEBGL})()`
        const t = await open('no-gpu', { query: LIGHT, init, landscape: false })
        t.check(await fatalShown(t.page), 'no graphics at all shows the panel')
        await t.shot()
        await t.close()
    },
    async () => {
        // A device that never answers: the page must move on by itself.
        const init = () => {
            navigator.gpu.constructor.prototype.requestAdapter = () => new Promise(() => {})
        }
        const t = await open('hanging-webgpu', { query: LIGHT, init })
        t.check((await t.page.evaluate(() => window.__ctx?.backend)) === 'webgl2', 'a hanging WebGPU falls back')
        await t.close()
    },
    async () => {
        // What a page finds after Safari ran it out of memory twice: the note of the visit that never ended.
        const init = () => {
            const run = { open: true, stage: 'Step 21 of 22: image effects', deaths: 1, ranMs: 9000 }
            if (!sessionStorage.getItem('tidewall:run')) sessionStorage.setItem('tidewall:run', JSON.stringify(run))
        }
        const t = await open('died-before', { query: `${LIGHT}&diag=1`, init })
        const text = await t.page.evaluate(() => window.__report.text())
        t.check(text.includes('LAST VISIT DIED at "Step 21'), 'the report names where the last visit died')
        t.check((await t.page.evaluate(() => window.__ctx.backend)) === 'webgl2', 'and the other backend is used')
        await t.shot()
        await t.page.reload()
        await t.booted()
        const after = await t.page.evaluate(() => window.__report.previous)
        t.check(after === null, 'leaving on purpose is not a death')
        await t.close()
    },
    async () => {
        // A driver that draws nothing: every scene render is skipped, so the canvas stays one color.
        const t = await open('blank', { query: `${LIGHT}&off=post&backend=webgl`, boot: false })
        await t.page.waitForFunction(() => window.__ctx?.features)
        await t.page.evaluate(() => {
            const { renderer, api } = window.__ctx
            renderer.render = () => renderer.backend.gl?.clear(0x4000)
            api.world ??= {} // without a world an empty picture is no surprise
        })
        await t.booted()
        await t.page.waitForFunction(() => window.__fatal, null, { timeout: 60_000 }).catch(() => {})
        t.check(await fatalShown(t.page), 'an empty picture is noticed')
        // As in a page that is not served over https.
        await t.page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
        await t.page.tap('#fatal [data-do=copy]')
        const detail = await t.page.textContent('#fatal-detail')
        t.check(detail.includes('TIDEWALL report') && /empty picture/.test(detail), 'a refused copy shows the text')
        await t.page.tap('#fatal [data-do=dismiss]')
        t.check(!(await fatalShown(t.page)), 'and the panel can be dismissed')
        await t.close()
    },
    ...['webgpu', 'webgl'].flatMap((backend) => [
        async () => {
            // Post breaks in the middle of the game: the plain picture takes over, with its depth buffer.
            const t = await open(`post-breaks-${backend}`, { query: `${LIGHT},world&backend=${backend}&scale=0.25` })
            await t.frames(3)
            await t.page.evaluate(() => {
                window.__ctx.renderFrame = () => {
                    throw new Error('broken on purpose')
                }
            })
            await t.frames(3)
            t.check(!(await fatalShown(t.page)), 'the plain picture takes over when post breaks')
            t.check((await picture(t)) > 0.002, 'and it is a picture')
            await t.shot()
            await t.close()
        },
        async () => {
            // The materials take longer than we wait: the game starts beside the compiler.
            const query = `${LIGHT},world&backend=${backend}&scale=0.25&prepare=1&postbreak=bloom`
            const t = await open(`late-${backend}`, { query })
            t.check((await picture(t)) > 0.002, 'a picture while the materials are still being prepared')
            await t.frames(4)
            t.check(!(await fatalShown(t.page)) && (await picture(t)) > 0.002, 'and after')
            t.check(t.problems.length === 0, `no errors ${t.problems.join('; ')}`)
            await t.close()
        },
    ]),
    async () => {
        const t = await open('empty-scene', { query: 'only=shading,hud,diag&diag=1&backend=webgl' })
        await t.frames(100)
        t.check(!(await fatalShown(t.page)), 'a scene without a world is no alarm')
        const text = await t.page.evaluate(async () => {
            console.warn('[test] skipped', new Error('the reason'))
            const { describeError } = await import('/src/core/report.js')
            // Safari's stack has the frames and not the message.
            const error = new TypeError('no such thing')
            error.stack = 'boot@https://example.com/main.js:1:1'
            return `${window.__report.text()}\n${describeError(error)}`
        })
        t.check(/\[test\] skipped Error: the reason/.test(text), 'the report has what only the console said')
        t.check(/TypeError: no such thing\nboot@/.test(text), 'and the message of an error in Safari')
        await t.page.evaluate(() => window.__showFatal('A test.', '', { dismiss: true }))
        const top = await t.page.evaluate(
            () => document.elementFromPoint(innerWidth / 2, 40).closest('#fatal') !== null,
        )
        t.check(top, 'the message covers an open report')
        await t.close()
    },
]

// ---------------------------------------------------------------------------------------------------------------
// hands, layout: what thumbs and a controller do, and what is where. A scene without the hall: its frames are quick.
// ---------------------------------------------------------------------------------------------------------------

const HANDS = 'only=shading,player,weapon,hud,profiler,diag,photomode,touch,xray&backend=webgl&scale=0.25'

/** Real fingers: every touch has an id and a place, and the browser gets all of them at once as from a screen. */
async function fingers(t) {
    const cdp = await t.page.context().newCDPSession(t.page)
    const down = new Map()
    const send = (type) =>
        cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [...down].map(([id, at]) => ({ id, ...at })) })
    return {
        async down(id, x, y) {
            down.set(id, { x, y })
            await send('touchStart')
        },
        async move(id, x, y) {
            down.set(id, { x, y })
            await send('touchMove')
        },
        /** touchEnd lists the fingers that go up; the others stay. */
        async up(id) {
            const at = down.get(id)
            down.delete(id)
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ id, ...at }] })
        },
        async cancel() {
            down.clear()
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
        },
    }
}

const middle = (t, id) =>
    t.page.evaluate((b) => {
        const box = document.querySelector(`#tw-touch [data-b=${b}]`).getBoundingClientRect()
        return [box.x + box.width / 2, box.y + box.height / 2]
    }, id)

const look = (t) =>
    t.page.evaluate(() => {
        const { api, input, u } = window.__ctx
        const p = api.player
        const move = input.readMove({ x: 0, y: 0 })
        return {
            x: p.position.x,
            y: p.position.y,
            z: p.position.z,
            yaw: Math.atan2(-p.forward.x, -p.forward.z),
            speed: p.speed,
            ammo: api.weapon.ammo,
            fire: input.button(0),
            sprint: input.down('ShiftLeft'),
            crouch: input.down('KeyC'),
            jump: input.down('Space'),
            light: u.flashlight.value > 0.5,
            move: [move.x, move.y],
            mode: input.mode,
            shown: api.touch.visible,
            paused: api.hud.paused,
            photo: api.photomode.active,
        }
    })

/** Everything the thumbs need, on the screen, large enough and not on top of each other or of the readouts. */
const layoutProblems = (t) =>
    t.page.evaluate(() => {
        const out = []
        const seen = []
        const { innerWidth: W, innerHeight: H } = window
        const round = [...document.querySelectorAll('#tw-touch .b, #tw-touch .stick')]
        const flat = [...document.querySelectorAll('.tw-cluster, .tw-brief')]
        for (const node of [...round, ...flat]) {
            const b = node.getBoundingClientRect()
            if (b.width === 0) continue
            const name = node.dataset.b ?? node.className
            if (b.left < 0 || b.top < 0 || b.right > W || b.bottom > H) out.push(`${name} is off the screen`)
            if (node.dataset.b && Math.min(b.width, b.height) < 40) out.push(`${name} is too small`)
            const disc = round.includes(node) && name !== 'pause'
            for (const [other, o, otherDisc] of seen) {
                if (disc && otherDisc) {
                    const dx = b.x + b.width / 2 - o.x - o.width / 2
                    const dy = b.y + b.height / 2 - o.y - o.height / 2
                    const gap = Math.hypot(dx, dy)
                    if (gap < (b.width + o.width) / 2) out.push(`${name} touches ${other}`)
                } else if (b.left < o.right && o.left < b.right && b.top < o.bottom && o.top < b.bottom) {
                    out.push(`${name} is over ${other}`)
                }
            }
            seen.push([name, b, disc])
        }
        const { scrollWidth, scrollHeight } = document.documentElement
        if (scrollWidth > W || scrollHeight > H) out.push('the page scrolls')
        return out.join(', ')
    })

async function layout(phone, landscape) {
    const t = await open(`${phone}-${landscape ? 'landscape' : 'portrait'}`, { phone, landscape, query: HANDS })
    t.check((await look(t)).mode === 'touch' && !(await look(t)).shown, 'the title card comes first')
    t.check(/tap to enter/i.test(await t.page.textContent('.tw-title-enter')), 'and says tap')
    await t.shot('-1-title')
    const hint = await t.page.evaluate(() => window.__ctx.health.toasts.map((toast) => toast.text).join(' '))
    t.check(!/WASD|P:|X:/.test(hint), 'no hint names a key')
    await t.page.tap('.tw-title')
    await t.frames(4)
    t.check((await look(t)).shown, 'the controls are there after the tap')
    await t.page.waitForTimeout(1200)
    const problems = await layoutProblems(t)
    t.check(problems === '', `everything has its place${problems && `: ${problems}`}`)
    await t.shot('-2-play')
    await t.page.touchscreen.tap(...(await middle(t, 'pause')))
    await t.frames(4)
    const now = await look(t)
    t.check(now.paused && !now.shown, 'the pause button pauses')
    await t.shot('-3-pause')
    const words = await t.page.evaluate(() => document.querySelector('.tw-pause').innerText)
    const door = t.page.locator('.tw-pause .tw-log-door:visible')
    if ((await door.count()) > 0) {
        await door.tap()
        t.check(await t.page.isVisible('.tw-log'), 'the station log opens')
        await t.shot('-3-log')
        await t.page.tap('.tw-log .tw-btn')
        await t.frames(2)
        t.check((await t.page.locator('.tw-log').count()) === 0 && (await look(t)).paused, 'and closes')
    } else t.check(false, 'the pause panel leads to the station log')
    t.check(/drag right/i.test(words) && !/W A S D|Esc\b/.test(words), 'the panel names thumbs, not keys')
    await t.page.tap('.tw-pause button:text-is("Photo mode")')
    await t.frames(4)
    t.check((await look(t)).photo, 'photo mode is one tap from there')
    await t.shot('-4-photo')
    const f = await fingers(t)
    const fov = () => t.page.evaluate(() => window.__ctx.camera.fov)
    const [w, h] = await t.page.evaluate(() => [innerWidth, innerHeight])
    const wide = await fov()
    await f.down(1, w * 0.4, h * 0.45)
    await f.down(2, w * 0.6, h * 0.45)
    await f.move(1, w * 0.2, h * 0.45)
    await f.move(2, w * 0.8, h * 0.45)
    await f.up(1)
    await f.up(2)
    await t.frames(3)
    t.check((await fov()) < wide * 0.7, 'a pinch across the middle zooms')
    await t.page.touchscreen.tap(...(await middle(t, 'lens')))
    await t.frames(3)
    t.check(await t.page.isVisible('#tw-photo'), 'the lens button opens the panel')
    await t.shot('-5-lens')
    await t.page.touchscreen.tap(...(await middle(t, 'lens')))
    await t.page.touchscreen.tap(...(await middle(t, 'pause')))
    await t.frames(3)
    const after = await look(t)
    t.check(!after.photo && after.shown && !after.paused, 'and the same corner leaves it')
    t.check(t.problems.length === 0, `no errors ${t.problems.join('; ')}`)
    await t.close()
}

async function thumbs() {
    const t = await open('thumbs', { phone: 'large', query: HANDS })
    await t.page.tap('.tw-title')
    await t.frames(6)
    const f = await fingers(t)
    const start = await look(t)
    await f.down(1, 120, 260)
    await f.move(1, 120, 225)
    await t.frames(12)
    let now = await look(t)
    t.check(now.move[1] > 0.5 && Math.hypot(now.x - start.x, now.z - start.z) > 0.05, 'the left thumb walks')
    const [fx, fy] = await middle(t, 'fire')
    await f.down(2, fx, fy)
    await t.frames(6)
    now = await look(t)
    t.check(now.fire && now.ammo < start.ammo && now.move[1] > 0.5, 'the right one fires meanwhile')
    await f.move(2, fx - 60, fy)
    await t.frames(3)
    const turned = await look(t)
    t.check(turned.yaw - now.yaw > 0.1, 'dragging the trigger turns left')
    await f.down(3, 500, 120)
    await f.move(3, 440, 120)
    await t.frames(3)
    now = await look(t)
    t.check(now.yaw - turned.yaw > 0.1 && now.fire && now.move[1] > 0.5, 'a third finger looks, nothing is let go')
    await f.up(3)
    await t.frames(2)
    t.check((await t.page.evaluate(() => window.__ctx.api.touch.fingers)) === 2, 'one finger is up')
    now = await look(t)
    t.check(now.fire && now.move[1] > 0.5, 'lifting it lets go of nothing else')
    await f.up(1)
    await t.frames(2)
    now = await look(t)
    t.check(now.fire && now.move[1] === 0, 'lifting the left thumb stops the walk, not the fire')
    await f.up(2)
    await t.frames(2)
    t.check(!(await look(t)).fire, 'and lifting the last one ends the fire')

    await f.down(1, 120, 260)
    await f.move(1, 120, 150)
    await t.frames(3)
    t.check((await look(t)).sprint, 'the stick all the way sprints')
    await f.up(1)
    await t.frames(2)
    t.check(!(await look(t)).sprint, 'and letting go stops that')
    for (const [id, key] of [['crouch', 'crouch'], ['light', 'light']]) {
        const before = (await look(t))[key]
        await t.page.touchscreen.tap(...(await middle(t, id)))
        await t.frames(3)
        t.check((await look(t))[key] !== before, `${id} switches`)
        await t.page.touchscreen.tap(...(await middle(t, id)))
        await t.frames(3)
        t.check((await look(t))[key] === before, `${id} switches back`)
    }
    const ground = (await look(t)).y
    await t.page.touchscreen.tap(...(await middle(t, 'jump')))
    await t.frames(4)
    t.check((await look(t)).y > ground + 0.02, 'jump jumps')
    await t.page.touchscreen.tap(...(await middle(t, 'reload')))
    await t.frames(2)
    t.check(await t.page.evaluate(() => window.__ctx.api.weapon.reloading === true), 'reload reloads')

    // The system takes the touches away: nothing may stay held.
    await f.down(1, 120, 260)
    await f.move(1, 120, 200)
    await f.down(2, fx, fy)
    await t.frames(2)
    await f.cancel()
    await t.frames(2)
    now = await look(t)
    t.check(!now.fire && now.move[1] === 0, 'a cancelled touch holds nothing')

    // Pinching and double tapping are not for the page.
    await f.down(1, 380, 100)
    await f.down(2, 480, 100)
    await f.move(1, 330, 100)
    await f.move(2, 560, 100)
    await f.up(1)
    await f.up(2)
    await t.page.touchscreen.tap(500, 100)
    await t.page.touchscreen.tap(500, 100)
    const page = await t.page.evaluate(() => [visualViewport.scale, scrollX, scrollY, String(getSelection())])
    t.check(page.join() === '1,0,0,', 'the page neither zooms, scrolls nor selects')

    const [px, py] = await middle(t, 'pause')
    await f.down(1, px, py)
    await t.page.waitForTimeout(800)
    await f.up(1)
    await t.frames(2)
    t.check(await t.page.isVisible('.tw-diag'), 'a long press on pause opens the report')
    t.check(!(await look(t)).paused, 'without pausing')
    await t.shot('-report')
    await t.page.evaluate(() => window.__ctx.api.diag.show(false))

    // Sliders, kept for the next visit.
    await t.page.touchscreen.tap(px, py)
    await t.frames(3)
    const width = () => t.page.evaluate(() => document.querySelector('[data-b=fire]').offsetWidth)
    await t.page.fill('.tw-slider-size input', '1.4')
    await t.page.fill('.tw-slider-opacity input', '1')
    await t.page.tap('.tw-resume')
    await t.frames(3)
    t.check((await width()) > 90, `the size slider works (${await width()} px)`)
    const problems = await layoutProblems(t)
    t.check(problems === '', `also at the largest size${problems && `: ${problems}`}`)
    await t.shot('-largest')
    const hide = (hidden) =>
        t.page.evaluate((value) => {
            Object.defineProperty(document, 'hidden', { get: () => value, configurable: true })
            document.dispatchEvent(new Event('visibilitychange'))
        }, hidden)
    await hide(true)
    await hide(false)
    await t.frames(2)
    t.check((await look(t)).paused, 'a page that was hidden comes back paused')
    t.check(t.problems.length === 0, `no errors ${t.problems.join('; ')}`)
    await t.page.reload()
    await t.booted()
    await t.page.tap('.tw-title')
    await t.frames(3)
    t.check((await width()) > 90, 'the size is remembered')
    await t.close()
}

const PAD = () => {
    const pad = { id: 'Test Pad', index: 0, connected: false, mapping: 'standard', axes: [0, 0, 0, 0], buttons: [] }
    for (let i = 0; i < 17; i++) pad.buttons.push({ pressed: false, value: 0 })
    navigator.getGamepads = () => [pad.connected ? pad : null, null, null, null]
    window.__pad = {
        plug(on) {
            pad.connected = on
            window.dispatchEvent(new Event(on ? 'gamepadconnected' : 'gamepaddisconnected'))
        },
        axes: (...values) => pad.axes.splice(0, 4, ...values),
        button: (i, value) => Object.assign(pad.buttons[i], { value, pressed: value > 0.5 }),
    }
}

/** A computer: the mouse is captured, and a controller joins in. */
async function desk() {
    const t = await open('desk', { desk: true, query: `${HANDS}&tier=low`, init: PAD })
    const pad = (fn, ...args) => t.page.evaluate(([name, list]) => window.__pad[name](...list), [fn, args])
    const locked = () => t.page.evaluate(() => window.__ctx.input.locked)
    const hint = await t.page.evaluate(() => window.__ctx.health.toasts.map((toast) => toast.text).join(' '))
    t.check(/WASD/.test(hint) && /P: photo mode/.test(hint), 'the hints name keys')
    t.check(/click to enter/i.test(await t.page.textContent('.tw-title-enter')), 'and the title says click')
    await t.page.mouse.click(400, 200)
    await t.frames(4)
    let now = await look(t)
    t.check((await locked()) && now.mode === 'keys' && !now.shown && !now.paused, 'a click captures the mouse')
    await t.page.keyboard.down('KeyW')
    await t.frames(6)
    t.check((await look(t)).move[1] === 1, 'W walks')
    await t.page.keyboard.up('KeyW')

    // A stick that never was at rest is a broken one, or a pedal.
    await pad('axes', 0, 0, -1, 0)
    await pad('plug', true)
    await t.frames(4)
    const before = await look(t)
    await t.frames(6)
    now = await look(t)
    t.check(now.yaw === before.yaw, 'an axis stuck at one end turns nothing')
    await pad('button', 9, 1)
    await t.frames(3)
    await pad('button', 9, 0)
    await t.frames(6)
    now = await look(t)
    t.check(now.mode === 'gamepad' && now.paused && !(await locked()), 'the menu button pauses and frees the mouse')
    await t.shot('-pause')
    await t.page.mouse.move(120, 200)
    await t.page.mouse.move(140, 220)
    await t.page.locator('.tw-resume').click({ delay: 150 })
    await t.frames(4)
    now = await look(t)
    t.check((await locked()) && now.mode === 'keys' && !now.paused, 'a click on resume takes the mouse back')
    await t.page.evaluate(() => document.exitPointerLock())
    await t.page.waitForTimeout(600)
    await t.frames(4)
    t.check((await look(t)).paused, 'losing the mouse pauses')
    t.check(t.problems.length === 0, `no errors ${t.problems.join('; ')}`)
    await t.close()
}

async function controller() {
    const t = await open('controller', { phone: 'large', query: HANDS, init: PAD })
    const pad = (fn, ...args) => t.page.evaluate(([name, list]) => window.__pad[name](...list), [fn, args])
    const tap = async (i) => {
        await pad('button', i, 1)
        await t.frames(3)
        await pad('button', i, 0)
        await t.frames(3)
    }
    // With the station log open on the title card, a button turns its pages or closes it, and does not start the game.
    await t.page.locator('.tw-title .tw-log-door').tap()
    await pad('plug', true)
    await t.frames(3)
    await tap(13)
    const scrolled = await t.page.evaluate(() => document.querySelector('.tw-log-list')?.scrollTop)
    t.check(scrolled > 0, 'the d-pad scrolls the station log')
    await tap(1)
    const still = await t.page.evaluate(() => [!!document.querySelector('.tw-log'), window.__ctx.api.hud.entered])
    t.check(still.join() === 'false,false', 'B closes it, and the title card is still there')
    await pad('plug', false)
    await t.frames(3)
    await t.page.tap('.tw-title')
    await t.frames(4)
    const f = await fingers(t)
    await f.down(1, 120, 260)
    await f.move(1, 120, 200)
    await t.frames(2)
    await pad('plug', true)
    await t.frames(3)
    let now = await look(t)
    t.check(now.mode === 'gamepad' && !now.shown, 'a controller sends the on-screen controls away')
    t.check(now.move[1] === 0, 'and lets go of what a thumb held')
    await f.up(1)
    await t.shot('-play')
    await pad('axes', 0, -1, 0.8, 0)
    await pad('button', 7, 1)
    await t.frames(8)
    const later = await look(t)
    const looked = later.yaw < now.yaw - 0.05
    t.check(later.move[1] > 0.9 && looked && later.ammo < now.ammo, 'sticks walk and look, RT fires')
    await pad('axes', 0.1, 0.1, 0, 0)
    await pad('button', 7, 0)
    await t.frames(3)
    now = await look(t)
    t.check(now.move[0] === 0 && !now.fire, 'a stick at rest does nothing')
    await tap(3)
    t.check((await look(t)).light !== now.light, 'Y is the flashlight')
    await tap(9)
    t.check((await look(t)).paused, 'the menu button pauses')
    const words = await t.page.evaluate(() => document.querySelector('.tw-pause').innerText)
    t.check(/right stick/i.test(words) && !/left thumb/i.test(words), 'the panel names the buttons of the controller')
    await tap(13)
    await tap(13)
    await t.shot('-pause')
    await tap(0)
    now = await look(t)
    t.check(now.photo, 'the panel works from the controller')
    await tap(8)
    now = await look(t)
    t.check(!now.photo && !now.paused && !now.jump, 'and the view button leaves photo mode')
    await pad('axes', 0, -1, 0, 0)
    await t.frames(2)
    await pad('plug', false)
    await t.frames(3)
    now = await look(t)
    t.check(now.mode === 'touch' && now.shown && now.move[1] === 0, 'without it the on-screen controls are back')
    t.check(t.problems.length === 0, `no errors ${t.problems.join('; ')}`)
    await t.close()
}

const layoutCases = Object.keys(PHONES).flatMap((phone) => [() => layout(phone, true), () => layout(phone, false)])

// ---------------------------------------------------------------------------------------------------------------
// hall: the whole demo, on each phone, both ways round and on both backends. Slow, and for looking at.
// ---------------------------------------------------------------------------------------------------------------

async function hall(phone, landscape, backend) {
    const name = `hall-${phone}-${landscape ? 'landscape' : 'portrait'}-${backend}`
    const t = await open(name, { phone, landscape, query: `backend=${backend}&autoscale=0` })
    const about = await t.page.evaluate(() => {
        const { tier, renderer, backend: name, features } = window.__ctx
        const bad = features.list().filter((entry) => entry.state === 'failed' || entry.state === 'skipped')
        const { width, height } = renderer.domElement
        return { tier: tier.name, backend: name, pixels: width * height, bad: bad.length }
    })
    t.check(about.tier === 'phone' && about.backend.startsWith(backend), `phone tier on ${about.backend}`)
    t.check(about.pixels < 1.02e6 && about.bad === 0, `${(about.pixels / 1e6).toFixed(2)} MP, every feature runs`)
    await t.page.evaluate(() => document.querySelector('.tw-title').click())
    await t.frames(6)
    t.check(await t.page.evaluate(() => window.__ctx.api.touch.visible), 'the controls are up')
    // A software adapter is never idle, and the picture would wait for it: hold the last frame.
    await t.page.evaluate(() => window.__ctx.renderer.setAnimationLoop(null))
    await t.shot()
    t.check(!(await fatalShown(t.page)) && t.problems.length === 0, `no errors ${t.problems.join('; ')}`)
    await t.close()
}

const hallCases = Object.keys(PHONES).flatMap((phone) =>
    [true, false].flatMap((landscape) => ['webgpu', 'webgl'].map((backend) => () => hall(phone, landscape, backend))),
)

// ---------------------------------------------------------------------------------------------------------------

const GROUPS = { failures: failureCases, hands: [thumbs, controller, desk], layout: layoutCases, hall: hallCases }

async function main() {
    await mkdir(path.join(ROOT, options.out), { recursive: true })
    const server = await createServer({ root: ROOT, logLevel: 'silent', server: { host: '127.0.0.1', port: 0 } })
    await server.listen()
    base = `http://127.0.0.1:${server.httpServer.address().port}`
    browser = await chromium.launch({ args: CHROMIUM_ARGS })
    try {
        const names = options.group === 'all' ? Object.keys(GROUPS) : options.group.split(',')
        const queue = names.flatMap((name) => {
            if (!GROUPS[name]) throw new Error(`no group "${name}" (${Object.keys(GROUPS).join(', ')})`)
            return GROUPS[name]
        })
        const worker = async () => {
            for (let job = queue.shift(); job; job = queue.shift()) {
                try {
                    await job()
                } catch (error) {
                    failures.push(error.message)
                    console.log(` FAIL  ${error.stack}`)
                }
            }
        }
        await Promise.all(Array.from({ length: Number(options.jobs) || 1 }, worker))
    } finally {
        await browser.close()
        await server.close()
    }
    console.log(failures.length === 0 ? 'phone: all checks passed' : `phone: ${failures.length} failed`)
    process.exitCode = failures.length === 0 ? 0 : 1
}

await main()
