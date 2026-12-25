#!/usr/bin/env node
// Headless capture: the team's eyes. Starts its own Vite dev server on a free port, opens the demo in headless
// Chromium on the SwiftShader software WebGPU adapter in capture mode (?capture=1), waits for
// window.__captureReady, writes <out>/<shot><suffix>.png and prints one line per shot.
//
// It proves what is drawn and that shaders compile. It never proves speed.
//
//   node tools/capture.mjs                                   every shot in src/world/shots.js, all features
//   node tools/capture.mjs --shot hall-entry --size 640x360  one shot, small (software rendering is slow)
//   node tools/capture.mjs --only world,shading,post         only these features
//   node tools/capture.mjs --off post --tier ultra --frames 30 --suffix -ultra
//   node tools/capture.mjs --backend webgl                   the WebGL 2 fallback path
//   node tools/capture.mjs --query "hdr=1&scale=0.5"         extra URL parameters
//
// Exit code 1 (the PNG is still written) when a shot has a console error or warning, a page error, a failed
// feature, a GPU error, a blank frame, or does not get ready within --timeout seconds.

import { mkdir, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { chromium } from 'playwright'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// A real WebGPU device on the SwiftShader CPU adapter (NOTES.md D3). The first five flags give the device; the
// two ANGLE flags give the compositor a (software) GL to put the canvas on screen with. Without them the device
// works but the WebGPU canvas is never composited: screenshots and drawImage() read back transparent black.
// They also make the WebGL 2 backend (--backend webgl) run on SwiftShader.
const CHROMIUM_ARGS = [
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan',
    '--use-vulkan=swiftshader',
    '--use-webgpu-adapter=swiftshader',
    '--ignore-gpu-blocklist',
    '--use-gl=angle',
    '--use-angle=swiftshader',
]

// Console output that is about the software browser and not about our code. Add a line only for a message that
// was actually seen, with where it comes from.
const HARMLESS = [
    // ANGLE's Vulkan back end on SwiftShader, --backend webgl only: a performance note from the driver about how it
    // splits render passes, on a frame with a lightning strike in it (hall-lightning, turn-burst, run-bore with
    // --frames 14). tools/smoke.mjs lists the same message.
    /GL Driver Message \(OpenGL, Performance, GL_CLOSE_PATH_NV, High\): Running out of reserved outsideRenderPass/,
]

// A frame whose luma variance (luma in 0..1) is below this is one flat color: nothing was drawn.
const BLANK_VARIANCE = 1e-5

/** A mistake on the command line: reported as one line, without a stack. */
function usage(text) {
    const error = new Error(text)
    error.usage = true
    return error
}

function parseArgs(argv) {
    const options = {
        shot: 'all',
        only: null,
        off: null,
        tier: null,
        size: '960x540',
        frames: null,
        backend: null,
        out: 'captures',
        suffix: '',
        timeout: '240',
        query: '',
    }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--help' || arg === '-h') {
            console.log(
                'usage: node tools/capture.mjs [--shot <name|all>] [--only a,b] [--off a,b] [--tier ultra|high|low]\n' +
                    '       [--size WxH] [--frames N] [--backend webgl] [--out dir] [--suffix text] [--timeout seconds]\n' +
                    '       [--query "a=b&c=d"]',
            )
            process.exit(0)
        }
        const key = arg.startsWith('--') ? arg.slice(2) : null
        if (!key || !(key in options)) throw usage(`unknown argument "${arg}" (try --help)`)
        const value = argv[++i]
        if (value === undefined) throw usage(`--${key} needs a value`)
        options[key] = value
    }
    const size = /^(\d+)x(\d+)$/.exec(options.size)
    if (!size) throw usage(`--size must look like 960x540, got "${options.size}"`)
    options.width = Number(size[1])
    options.height = Number(size[2])
    options.timeoutMs = Math.max(1, Number(options.timeout) || 240) * 1000
    return options
}

/** Shot names from src/world/shots.js, or ['default'] while that file does not exist. */
async function listShots() {
    const file = path.join(ROOT, 'src/world/shots.js')
    try {
        const module = await import(pathToFileURL(file).href)
        const shots = module.shots ?? module.SHOTS ?? module.default
        const list = Array.isArray(shots) ? shots : Object.values(shots ?? {})
        const names = list.map((shot) => shot?.name).filter((name) => typeof name === 'string')
        if (names.length > 0) return names
        console.error('capture: src/world/shots.js has no named shots; using "default"')
    } catch (error) {
        if (error?.code !== 'ERR_MODULE_NOT_FOUND') console.error(`capture: could not read shots.js: ${error?.message}`)
    }
    return ['default']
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

/** Luma statistics of the PNG itself, decoded in the page: the check on what was really written to disk. */
function pngLuma(page, png) {
    return page.evaluate(async (base64) => {
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
        const canvas = new OffscreenCanvas(64, 36)
        const context = canvas.getContext('2d')
        context.drawImage(bitmap, 0, 0, 64, 36)
        const data = context.getImageData(0, 0, 64, 36).data
        let sum = 0
        let sumSquares = 0
        for (let i = 0; i < data.length; i += 4) {
            const luma = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255
            sum += luma
            sumSquares += luma * luma
        }
        const mean = sum / (data.length / 4)
        return { mean, variance: Math.max(0, sumSquares / (data.length / 4) - mean * mean) }
    }, png.toString('base64'))
}

async function captureShot(browser, baseUrl, shot, options) {
    const query = new URLSearchParams(options.query)
    query.set('capture', '1')
    query.set('shot', shot)
    for (const key of ['only', 'off', 'tier', 'frames', 'backend']) {
        if (options[key] !== null) query.set(key, options[key])
    }
    const url = `${baseUrl}/?${query}`
    const file = path.join(options.outDir, `${shot}${options.suffix}.png`)
    const problems = []

    const page = await browser.newPage({
        viewport: { width: options.width, height: options.height },
        deviceScaleFactor: 1,
    })
    page.on('console', (message) => {
        const type = message.type()
        if (type !== 'error' && type !== 'warning') return
        const text = message.text()
        if (HARMLESS.some((pattern) => pattern.test(text))) return
        problems.push(`console ${type}: ${text}`)
    })
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
    page.on('requestfailed', (request) => problems.push(`request failed: ${request.url()}`))
    page.on('crash', () => problems.push('page crashed'))

    const startMs = Date.now()
    let stats = null
    try {
        await page.goto(url, { waitUntil: 'load', timeout: options.timeoutMs })
        await page.waitForFunction(() => window.__captureReady === true, null, { timeout: options.timeoutMs })
        stats = await page.evaluate(() => window.__stats)
    } catch (error) {
        problems.push(`not ready: ${String(error?.message ?? error).split('\n')[0]}`)
        // Say how far boot got, so a hung feature is named.
        const states = await page
            .evaluate(
                () =>
                    window.__ctx?.features
                        ?.list()
                        .map((f) => `${f.id}:${f.state}`)
                        .join(' ') ?? null,
            )
            .catch(() => null)
        if (states) problems.push(`boot state: ${states}`)
    }
    const ms = Date.now() - startMs

    let shotLuma = null
    try {
        const png = await page.screenshot({ path: file })
        shotLuma = await pngLuma(page, png)
    } catch (error) {
        problems.push(`screenshot failed: ${String(error?.message ?? error).split('\n')[0]}`)
    }
    await page.close().catch(() => {})

    if (stats?.fatal) problems.push(`fatal: ${stats.fatal}`)
    const failed = (stats?.features ?? []).filter((feature) => feature.state === 'failed')
    for (const feature of failed) problems.push(`feature ${feature.id} failed: ${feature.error}`)
    if (stats?.gpuErrors > 0) problems.push(`gpu errors: ${stats.gpuErrors}`)
    if (stats?.threeErrors > 0) problems.push(`renderer errors: ${stats.threeErrors}`)
    if (stats?.renderFailures > 0) problems.push(`render exceptions: ${stats.renderFailures}`)
    for (const text of stats?.errors ?? []) problems.push(`  ${text.split('\n')[0]}`)
    if (stats && stats.lumaVariance !== null && stats.lumaVariance < BLANK_VARIANCE) {
        problems.push(`blank canvas: luma variance ${stats.lumaVariance.toExponential(2)}`)
    }
    if (shotLuma && shotLuma.variance < BLANK_VARIANCE) {
        problems.push(`blank screenshot: luma variance ${shotLuma.variance.toExponential(2)}`)
    }

    return { shot, file, ms, stats, shotLuma, problems }
}

function printResult(result) {
    const { shot, file, ms, stats, shotLuma, problems } = result
    const fixed = (value, digits) => (typeof value === 'number' ? value.toFixed(digits) : 'n/a')
    const features = stats?.features ?? []
    const count = (state) => features.filter((feature) => feature.state === state).length
    const skipped = features.filter((feature) => feature.state === 'skipped').map((feature) => feature.id)
    const line = [
        problems.length === 0 ? 'ok  ' : 'FAIL',
        shot,
        stats ? `${stats.backend}/${stats.tier}` : 'no-stats',
        `${ms} ms`,
        `draws ${stats?.drawCalls ?? 'n/a'}`,
        `tris ${stats?.triangles ?? 'n/a'}`,
        `features ${count('ok')} ok ${count('failed')} failed${skipped.length ? ` (skipped: ${skipped.join(',')})` : ''}`,
        `luma ${fixed(stats?.meanLuma, 3)} var ${fixed(stats?.lumaVariance, 4)}`,
        `png-luma ${fixed(shotLuma?.mean, 3)}`,
        `-> ${path.relative(process.cwd(), file)}`,
    ]
    console.log(line.join('  '))
    for (const problem of problems) console.log(`      ${problem}`)
    const loud = (stats?.toasts ?? []).filter((toast) => toast.level !== 'info')
    for (const toast of loud) console.log(`      toast ${toast.level}: ${toast.text}`)
}

async function main() {
    const options = parseArgs(process.argv.slice(2))
    options.outDir = path.resolve(process.cwd(), options.out)
    await mkdir(options.outDir, { recursive: true })
    const shots = options.shot === 'all' ? await listShots() : options.shot.split(',')

    // A private dependency cache per run, so parallel captures never write the same folder.
    const cacheDir = path.join(os.tmpdir(), `fps-showpiece-vite-${process.pid}`)
    let server = null
    let browser = null
    let failures = 0
    try {
        const port = await freePort()
        server = await createServer({
            root: ROOT,
            configFile: path.join(ROOT, 'vite.config.js'),
            // Import the config as it is instead of bundling it to a temp file first: one less shared write.
            configLoader: 'native',
            logLevel: 'error',
            cacheDir,
            // Other agents edit files while a capture runs: no file watching, no reload in the middle of a shot.
            // forwardConsole off: this tool reads the page's console itself and would print everything twice.
            server: { host: '127.0.0.1', port, strictPort: true, hmr: false, watch: null, forwardConsole: false },
        })
        await server.listen()
        browser = await chromium.launch({ args: CHROMIUM_ARGS })

        for (const shot of shots) {
            const result = await captureShot(browser, `http://127.0.0.1:${port}`, shot, options)
            printResult(result)
            if (result.problems.length > 0) failures++
        }
    } finally {
        await browser?.close().catch(() => {})
        await server?.close().catch(() => {})
        await rm(cacheDir, { recursive: true, force: true }).catch(() => {})
    }

    if (failures > 0) {
        console.log(`capture: ${failures} of ${shots.length} shot(s) failed`)
        process.exitCode = 1
    }
}

main().catch((error) => {
    console.error(`capture: ${error?.usage ? error.message : (error?.stack ?? error)}`)
    process.exitCode = 1
})
