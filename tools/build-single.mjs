#!/usr/bin/env node
// The single-file build: runs the Vite production build, then inlines the one script bundle (and any stylesheet)
// into dist/tidewall.html. That file makes no requests: it can be attached to a message, served from any static
// host under any path, or opened next to nothing at all.
//
//   node tools/build-single.mjs            build dist/, write dist/tidewall.html, print its size
//   node tools/build-single.mjs --verify   also open it in headless Chromium on software WebGPU, from two
//                                          different paths, in capture mode, and fail on any failed feature
//   node tools/build-single.mjs --verify --no-build    verify the dist/tidewall.html that is already there

import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST = path.join(ROOT, 'dist')
const OUT = path.join(DIST, 'tidewall.html')

// The same flags as tools/capture.mjs (NOTES.md D3, D11): a real WebGPU device on the SwiftShader CPU adapter,
// and a software GL for the compositor. Keep the two lists in step.
const CHROMIUM_ARGS = [
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan',
    '--use-vulkan=swiftshader',
    '--use-webgpu-adapter=swiftshader',
    '--ignore-gpu-blocklist',
    '--use-gl=angle',
    '--use-angle=swiftshader',
]
const VERIFY_QUERY = 'capture=1&shot=hall-entry&tier=low&frames=2'
const VERIFY_TIMEOUT_MS = 300_000

/**
 * Make script or style text safe inside its HTML element. The HTML tokenizer ends a script at the first
 * "</script" whatever JavaScript thinks of it, and "<!--" followed by "<script" makes it ignore the next real
 * end tag. Both sequences only occur inside string, template and regular expression literals in a minified
 * bundle, and in all three "\/" is "/" and "\x21" is "!", so the program is unchanged.
 */
function escapeForElement(text, tag) {
    const endTag = new RegExp(`</(${tag})`, 'gi')
    return text.replace(endTag, (_, name) => `<\\/${name}`).replace(/<!--/g, () => '<\\x21--')
}

const attribute = (tagText, name) => new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tagText)?.[1] ?? null

/** Read a file the built page refers to, refusing anything that is not a plain relative path inside dist/. */
async function readAsset(reference) {
    if (/^(?:[a-z]+:)?\/\//i.test(reference) || reference.startsWith('data:')) {
        throw new Error(`the build refers to an external URL (${reference}); it cannot be inlined`)
    }
    const file = path.resolve(DIST, reference.split(/[?#]/)[0].replace(/^\//, ''))
    if (!file.startsWith(DIST + path.sep)) throw new Error(`asset outside dist/: ${reference}`)
    return readFile(file, 'utf8')
}

/** Replace every match of `pattern` in `html` with what `replacer(match)` resolves to (it may be async). */
async function replaceAsync(html, pattern, replacer) {
    const parts = []
    let last = 0
    for (const match of html.matchAll(pattern)) {
        parts.push(html.slice(last, match.index), await replacer(match[0]))
        last = match.index + match[0].length
    }
    parts.push(html.slice(last))
    return parts.join('')
}

async function inline() {
    let html = await readFile(path.join(DIST, 'index.html'), 'utf8')
    let scripts = 0

    // Preload hints point at files that will not exist beside the single file.
    html = html.replace(/[ \t]*<link\b[^>]*\brel=["']modulepreload["'][^>]*>\s*?\n?/gi, '')

    html = await replaceAsync(html, /<link\b[^>]*\brel=["']stylesheet["'][^>]*>/gi, async (tag) => {
        const href = attribute(tag, 'href')
        if (!href) return tag
        return `<style>${escapeForElement(await readAsset(href), 'style')}</style>`
    })

    html = await replaceAsync(html, /<script\b[^>]*\bsrc=["'][^"']*["'][^>]*>\s*<\/script>/gi, async (tag) => {
        const open = tag.slice(0, tag.indexOf('>') + 1)
        const src = attribute(open, 'src')
        const code = escapeForElement(await readAsset(src), 'script')
        scripts++
        // An inline module script has no fetch, so `crossorigin` goes with `src`; `type="module"` stays (the
        // bundle uses top-level import.meta and must stay deferred until the document is parsed).
        const kept = open
            .replace(/\ssrc\s*=\s*["'][^"']*["']/i, '')
            .replace(/\scrossorigin(?:\s*=\s*["'][^"']*["'])?/i, '')
        return `${kept}\n${code}\n</script>`
    })

    if (scripts === 0) throw new Error('dist/index.html has no script with a src: nothing was inlined')
    // What is left must not reach for a file: an asset the bundle would fetch at runtime is a broken single file.
    const leftover = /<(?:script|link|img|source|audio|video)\b[^>]*\b(?:src|href)=["'](?!#|data:|\?)[^"']+["']/i.exec(
        html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ''),
    )
    if (leftover) throw new Error(`the page still refers to a file: ${leftover[0]}`)

    await writeFile(OUT, html)
    return (await stat(OUT)).size
}

async function build() {
    const { build: viteBuild } = await import('vite')
    await viteBuild({
        root: ROOT,
        configFile: path.join(ROOT, 'vite.config.js'),
        configLoader: 'native',
        logLevel: 'warn',
    })
}

/** A static server for one folder, with a log of every request it answered. */
function serve(folder) {
    const requests = []
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' }
    const server = http.createServer(async (request, response) => {
        const url = new URL(request.url, 'http://localhost')
        const file = path.resolve(folder, `.${decodeURIComponent(url.pathname)}`)
        requests.push(url.pathname)
        try {
            if (!file.startsWith(folder + path.sep)) throw new Error('outside the folder')
            const body = await readFile(file)
            response.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' })
            response.end(body)
        } catch {
            response.writeHead(404).end('not found')
        }
    })
    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve({ server, requests, port: server.address().port }))
    })
}

/** Open one URL in capture mode and return what went wrong (an empty list is a pass) and the page's stats. */
async function openAndCheck(browser, url, label) {
    const problems = []
    const requested = []
    const page = await browser.newPage({ viewport: { width: 640, height: 360 }, deviceScaleFactor: 1 })
    page.on('console', (message) => {
        const type = message.type()
        if (type === 'error' || type === 'warning') problems.push(`console ${type}: ${message.text()}`)
    })
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
    page.on('request', (request) => requested.push(request.url()))
    page.on('requestfailed', (request) => problems.push(`request failed: ${request.url()}`))

    const startMs = Date.now()
    let stats = null
    try {
        await page.goto(url, { waitUntil: 'load', timeout: VERIFY_TIMEOUT_MS })
        await page.waitForFunction(() => window.__captureReady === true, null, { timeout: VERIFY_TIMEOUT_MS })
        stats = await page.evaluate(() => window.__stats)
    } catch (error) {
        problems.push(`not ready: ${String(error?.message ?? error).split('\n')[0]}`)
    }
    await page.close().catch(() => {})

    // The single file must be the only thing the page asked for (blob: and data: URLs are made by the page).
    const extra = requested.filter(
        (entry) => !/^(?:blob|data):/.test(entry) && entry.split('?')[0] !== url.split('?')[0],
    )
    for (const entry of extra) problems.push(`external request: ${entry}`)

    const features = stats?.features ?? []
    if (!stats) problems.push('no window.__stats')
    if (stats?.fatal) problems.push(`fatal: ${stats.fatal}`)
    for (const feature of features.filter((entry) => entry.state === 'failed')) {
        problems.push(`feature ${feature.id} failed: ${feature.error}`)
    }
    if (stats?.gpuErrors > 0) problems.push(`gpu errors: ${stats.gpuErrors}`)
    if (stats?.threeErrors > 0) problems.push(`renderer errors: ${stats.threeErrors}`)
    if (stats?.renderFailures > 0) problems.push(`render exceptions: ${stats.renderFailures}`)
    if (stats && stats.lumaVariance !== null && stats.lumaVariance < 1e-5) problems.push('blank canvas')

    const count = (state) => features.filter((feature) => feature.state === state).length
    const skipped = features.filter((feature) => feature.state === 'skipped').map((feature) => feature.id)
    const skippedText = skipped.length > 0 ? ` (skipped: ${skipped.join(',')})` : ''
    console.log(
        [
            problems.length === 0 ? 'ok  ' : 'FAIL',
            label,
            stats ? `${stats.backend}/${stats.tier}` : 'no-stats',
            `${Date.now() - startMs} ms`,
            `draws ${stats?.drawCalls ?? 'n/a'}`,
            `tris ${stats?.triangles ?? 'n/a'}`,
            `features ${count('ok')} ok ${count('failed')} failed${skippedText}`,
            `luma ${typeof stats?.meanLuma === 'number' ? stats.meanLuma.toFixed(3) : 'n/a'}`,
            `requests ${requested.length}`,
        ].join('  '),
    )
    for (const problem of problems) console.log(`      ${problem}`)
    return problems.length === 0
}

async function verify() {
    const { chromium } = await import('playwright')
    // A copy under another name, two folders down, in a folder with nothing else in it: if the page needed
    // anything from dist/ or cared about its own path, this is where it shows.
    const elsewhere = path.join(os.tmpdir(), `tidewall-single-${process.pid}`)
    const moved = path.join(elsewhere, 'some', 'other path', 'renamed.html')
    await mkdir(path.dirname(moved), { recursive: true })
    await cp(OUT, moved)

    let first = null
    let second = null
    let browser = null
    let passed = 0
    try {
        first = await serve(DIST)
        second = await serve(elsewhere)
        browser = await chromium.launch({ args: CHROMIUM_ARGS })
        const urls = [
            ['dist/tidewall.html', `http://127.0.0.1:${first.port}/tidewall.html?${VERIFY_QUERY}`],
            ['moved and renamed', `http://127.0.0.1:${second.port}/some/other%20path/renamed.html?${VERIFY_QUERY}`],
        ]
        for (const [label, url] of urls) {
            if (await openAndCheck(browser, url, label)) passed++
        }
        const fetched = [...first.requests, ...second.requests].filter((entry) => !entry.endsWith('.html'))
        if (fetched.length > 0) {
            console.log(`      the servers were asked for more than the page: ${fetched.join(', ')}`)
            passed = 0
        }
    } finally {
        await browser?.close().catch(() => {})
        first?.server.close()
        second?.server.close()
        await rm(elsewhere, { recursive: true, force: true }).catch(() => {})
    }
    return passed === 2
}

async function main() {
    const flags = new Set(process.argv.slice(2))
    for (const flag of flags) {
        if (flag !== '--verify' && flag !== '--no-build') throw new Error(`unknown argument "${flag}"`)
    }
    if (!flags.has('--no-build')) {
        await build()
        const sizeBytes = await inline()
        const where = path.relative(process.cwd(), OUT)
        console.log(`build-single: ${where}  ${sizeBytes} bytes (${(sizeBytes / 1024 / 1024).toFixed(2)} MiB)`)
    }
    if (flags.has('--verify') && !(await verify())) {
        console.log('build-single: verification failed')
        process.exitCode = 1
    }
}

main().catch((error) => {
    console.error(`build-single: ${error?.stack ?? error}`)
    process.exitCode = 1
})
