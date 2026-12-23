// The DOM side of failure handling: the toast stack, the boot overlay's progress lines and the fatal panel.
// UI timing here uses setTimeout (wall clock) on purpose: it is presentation, not simulation.

const LEVELS = ['info', 'warn', 'error']
const MAX_VISIBLE = 6
const LIFE_MS = { info: 4500, warn: 8000, error: 14000 }

/**
 * @param {{ health?: { toasts: { text: string, level: string, count: number }[] } }} [options]
 * @returns {(text: string, level?: 'info' | 'warn' | 'error') => void}
 */
export function createToaster({ health } = {}) {
    const stack = typeof document === 'undefined' ? null : document.getElementById('toasts')
    /** @type {Map<string, { el: HTMLElement | null, count: number, record: object, timer: number }>} */
    const live = new Map()

    return function toast(text, level = 'info') {
        if (!LEVELS.includes(level)) level = 'info'
        text = String(text)
        const key = `${level}:${text}`
        let entry = live.get(key)

        if (entry) {
            // The same message again: count it instead of stacking a copy (a per-frame error would flood the page).
            entry.count++
            entry.record.count = entry.count
            if (entry.el) entry.el.textContent = `${text}  ×${entry.count}`
        } else {
            const record = { text, level, count: 1 }
            if (health) health.toasts.push(record)
            if (level !== 'info') console.info(`[toast:${level}] ${text}`)
            let el = null
            if (stack) {
                el = document.createElement('div')
                el.className = `toast ${level}`
                el.textContent = text
                stack.prepend(el)
                while (stack.children.length > MAX_VISIBLE) stack.lastElementChild?.remove()
            }
            entry = { el, count: 1, record, timer: 0 }
            live.set(key, entry)
        }

        clearTimeout(entry.timer)
        const done = entry
        entry.timer = setTimeout(() => {
            live.delete(key)
            if (!done.el) return
            done.el.classList.add('out')
            setTimeout(() => done.el.remove(), 450)
        }, LIFE_MS[level])
    }
}

/** Set or update one progress line on the boot overlay. state: 'loading' | 'ok' | 'skipped' | 'failed'. */
export function bootLine(id, state, detail = '') {
    if (typeof document === 'undefined') return
    const host = document.getElementById('boot-lines')
    if (!host) return
    let line = host.querySelector(`[data-id="${id}"]`)
    if (!line) {
        line = document.createElement('div')
        line.dataset.id = id
        line.append(document.createElement('b'), document.createElement('i'))
        line.firstChild.textContent = id
        host.append(line)
    }
    line.className = `boot-line ${state}`
    line.title = detail
    line.lastChild.textContent = state === 'loading' ? '…' : detail || state
}

export function bootStatus(text) {
    const el = typeof document === 'undefined' ? null : document.getElementById('boot-status')
    if (el) el.textContent = text
}

export function hideBoot() {
    const el = typeof document === 'undefined' ? null : document.getElementById('boot')
    if (!el) return
    el.classList.add('done')
    setTimeout(() => el.remove(), 900)
}

/** The last resort: nothing can render. index.html owns the panel and its styling. */
export function showFatal(text, detail = '') {
    console.error(`[fatal] ${text}${detail ? `\n${detail}` : ''}`)
    if (typeof window !== 'undefined' && typeof window.__showFatal === 'function') window.__showFatal(text, detail)
}
