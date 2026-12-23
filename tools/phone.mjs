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

const failureCases = [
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
