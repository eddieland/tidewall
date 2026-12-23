// What happened, in words someone can paste back. No real GPU had run this demo when this was written, so the first
// person to open it on a phone is its first test: every failure has to say what it was, without a console.
//
//   report.note(kind, text)      remember a line (repeats are counted, the list is bounded)
//   report.stage(name)           where boot is; also written to sessionStorage, see "crash memory"
//   report.text()                the whole report as plain text
//   report.previous              what the last visit in this tab died of, or null
//   describeError(error)         message and stack as one text, in every browser
//   copyText(text)               to the clipboard; false when the browser refuses both ways of doing it
//
// Crash memory: when Safari runs a page out of memory it reloads it without a word, and nothing in the page gets to
// run first. So the current stage is kept in sessionStorage and cleared when the page is left on purpose. A boot
// that finds a stage still standing knows that the last one died there.
//
// Created before the renderer and before anything can fail. Uses the wall clock: it is about real time.

const KEY = 'tidewall:run'
const MAX_LINES = 80
const MAX_LINE_LENGTH = 600
/** A page that died after running this long is one death, not a loop: the count starts again. */
const STEADY_MS = 180_000

/** The message and the stack. Chrome puts the message at the top of error.stack, Safari leaves it out. */
export function describeError(error) {
    const name = String(error)
    const stack = error?.stack
    if (!stack) return error?.message && !name.includes(error.message) ? error.message : name
    return stack.includes(error.message || name) ? stack : `${name}\n${stack}`
}

const seconds = (ms) => (ms / 1000).toFixed(1)

function readRun() {
    try {
        return JSON.parse(sessionStorage.getItem(KEY) ?? 'null')
    } catch {
        return null
    }
}

function writeRun(run) {
    try {
        if (run) sessionStorage.setItem(KEY, JSON.stringify(run))
        else sessionStorage.removeItem(KEY)
    } catch {
        // Private browsing or storage switched off: no crash memory, nothing else is lost.
    }
}

/** @returns the report; there is one per page */
export function createReport() {
    const startMs = performance.now()
    /** @type {Map<string, { atMs: number, kind: string, text: string, count: number }>} */
    const lines = new Map()
    const stages = []
    let dropped = 0
    /** Named blocks of facts, filled in as they become known: () => string | string[] */
    const facts = new Map()

    const last = readRun()
    const died = last && last.open === true
    const deaths = died ? (last.ranMs > STEADY_MS ? 1 : (last.deaths ?? 0) + 1) : 0
    const run = { open: !document.hidden, stage: 'start', deaths, ranMs: 0, query: location.search }
    writeRun(run)

    function note(kind, text) {
        text = String(text).slice(0, MAX_LINE_LENGTH)
        const key = `${kind}:${text}`
        const seen = lines.get(key)
        if (seen) {
            seen.count++
            return
        }
        // Keep the first ones: the first error is usually the cause and the later ones its echo.
        if (lines.size >= MAX_LINES) {
            dropped++
            return
        }
        lines.set(key, { atMs: performance.now() - startMs, kind, text, count: 1 })
    }

    window.addEventListener('error', (event) => {
        if (event.message) note('error', `${event.message} (${event.filename?.split('/').pop() ?? '?'}:${event.lineno})`)
    })
    window.addEventListener('unhandledrejection', (event) => {
        note('rejection', describeError(event.reason))
    })
    // Features that carry on without something say why on the console, which nobody can read on a phone.
    for (const type of ['warn', 'error']) {
        const print = console[type].bind(console)
        console[type] = (...args) => {
            print(...args)
            try {
                const text = args.map((arg) => (arg instanceof Error ? describeError(arg) : String(arg))).join(' ')
                // showFatal writes its own line.
                if (!text.startsWith('[fatal]')) note(type, text)
            } catch {
                // An object that has no text. The console showed it; it must not become an error of its own.
            }
        }
    }

    // Hidden is where a phone kills pages as a matter of course, and leaving is not dying: neither is a crash.
    const close = () => {
        run.open = false
        run.ranMs = performance.now() - startMs
        writeRun(run)
    }
    const reopen = () => {
        run.open = true
        writeRun(run)
    }
    window.addEventListener('pagehide', close)
    window.addEventListener('pageshow', (event) => {
        if (event.persisted) reopen()
    })
    document.addEventListener('visibilitychange', () => (document.hidden ? close() : reopen()))

    function stage(name) {
        const atMs = performance.now() - startMs
        const before = stages[stages.length - 1]
        if (before) before.tookMs = atMs - before.atMs
        stages.push({ name, atMs, tookMs: -1 })
        run.stage = name
        run.ranMs = atMs
        // A tab opened in the background may be thrown away there: that is not a crash either.
        run.open = !document.hidden
        writeRun(run)
    }

    function text() {
        const out = [
            `TIDEWALL report, ${new Date().toISOString()}, ${seconds(performance.now() - startMs)} s after the start`,
            `page     ${location.pathname}${location.search || ' (no parameters)'}`,
            `browser  ${navigator.userAgent}`,
            `screen   ${window.innerWidth}x${window.innerHeight} css px, ratio ${window.devicePixelRatio}, ` +
                `screen ${screen.width}x${screen.height}, touch points ${navigator.maxTouchPoints ?? 0}`,
        ]
        if (died) out.push(`LAST VISIT DIED at "${last.stage}" after ${seconds(last.ranMs ?? 0)} s (${deaths} in a row)`)
        for (const [name, read] of facts) {
            let value
            try {
                value = read()
            } catch (error) {
                value = `could not be read: ${error?.message ?? error}`
            }
            for (const line of Array.isArray(value) ? value : [value]) out.push(`${name.padEnd(8)} ${line}`)
        }
        const slow = stages.filter((entry) => entry.tookMs >= 300)
        if (slow.length > 0) {
            out.push(`loading  ${slow.map((entry) => `${entry.name} ${seconds(entry.tookMs)} s`).join(', ')}`)
        }
        out.push(`stage    ${run.stage}`)
        if (lines.size === 0) out.push('errors   none')
        for (const { atMs, kind, text: line, count } of lines.values()) {
            out.push(`${kind.padEnd(8)} ${seconds(atMs)} s${count > 1 ? ` x${count}` : ''}: ${line}`)
        }
        if (dropped > 0) out.push(`...and ${dropped} more that did not fit`)
        return out.join('\n')
    }

    const report = {
        note,
        stage,
        text,
        lines,
        /** Add or replace a block of facts: fn returns a line or a list of lines when the report is read. */
        facts: (name, fn) => facts.set(name, fn),
        /** Tell the crash memory that the page is still alive (called now and then while it runs). */
        alive() {
            run.ranMs = performance.now() - startMs
            if (!document.hidden) writeRun(run)
        },
        previous: died ? { stage: last.stage, ranMs: last.ranMs ?? 0, deaths } : null,
    }
    window.__report = report // the fatal panel in index.html reads it, whatever state the modules are in
    return report
}

/** Put text on the clipboard. Resolves to false if the browser refuses: show the text to be copied by hand. */
export async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text)
        return true
    } catch {
        // No permission, or not a secure context: the old way still works from inside a tap.
    }
    const area = document.createElement('textarea')
    area.value = text
    area.readOnly = true
    area.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;font-size:16px'
    document.body.append(area)
    try {
        area.focus({ preventScroll: true })
        area.setSelectionRange(0, text.length)
        return document.execCommand('copy') === true
    } catch {
        return false
    } finally {
        area.remove()
    }
}
