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
async function open(name, { phone = 'large', landscape = true, query = '', init = null, boot = true } = {}) {
    const { width, height, ratio, agent } = PHONES[phone]
    const context = await browser.newContext({
        // Landscape loses less to the bars.
        viewport: landscape ? { width: height + 80, height: width - 40 } : { width, height },
        deviceScaleFactor: ratio,
        hasTouch: true,
        isMobile: true,
        userAgent: agent,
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
        shot: (suffix) => page.screenshot({ path: path.join(ROOT, options.out, `${name}${suffix ?? ''}.png`) }),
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

const GROUPS = { failures: failureCases }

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
