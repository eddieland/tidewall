// Leaving the browser while the demo loads can strand it. The boot waits on the GPU in several places, and a phone
// that suspends the page may never deliver the answer, or may take the GPU device away. Nothing can be resumed from
// there, but a reload starts clean. So: when the page comes back and the loading screen does not move, reload it, once.
//
// The reload counts as leaving, not as a crash: core/report.js closes its crash memory on pagehide.

/** How long the loading screen may stand still after the page comes back. */
const STALL_MS = 6000
const RELOADED_KEY = 'tidewall:reloaded-after-suspend'
/** Kept in place of the step's name once the page has named it. */
const TOLD = '1'

const words = (id) => document.getElementById(id)?.textContent ?? ''
/** What the loading screen says it is doing. Every step, and every count inside one, changes these words. */
const progress = () => `${words('boot-status')} / ${words('boot-step')}`
/** The message panel is open: with a failure, or with a report to select and copy. */
const panelOpen = () => document.getElementById('fatal')?.classList.contains('on') === true

/**
 * @param {{ deviceLost: boolean }} health
 * @param {{ note: (kind: string, text: string) => void }} report
 */
export function reloadStalledBoot(health, report) {
    sayWhy(report)
    let timer = 0
    let readBeforeLeaving = false

    function onVisibility() {
        clearTimeout(timer)
        if (window.__booted) {
            document.removeEventListener('visibilitychange', onVisibility)
            return
        }
        if (document.hidden) {
            readBeforeLeaving = panelOpen()
            return
        }
        // It had already failed, with its reasons on screen, before anyone left. They may be back to copy them.
        if (readBeforeLeaving) return
        const before = progress()
        timer = setTimeout(() => {
            if (window.__booted) return
            const failed = health.deviceLost || Boolean(window.__fatal)
            if (!failed && (panelOpen() || progress() !== before)) return
            // Once per tab until a boot succeeds: a device that stalls every time must not reload forever.
            // Without storage there is no way to count, so leave the page alone (it says what to try by itself).
            try {
                if (sessionStorage.getItem(RELOADED_KEY)) return
                const why = window.__fatal ? ` (${window.__fatal.text})` : ''
                sessionStorage.setItem(RELOADED_KEY, `"${words('boot-step')}"${why}`)
            } catch {
                return
            }
            location.reload()
        }, STALL_MS)
    }
    document.addEventListener('visibilitychange', onVisibility)
    // Whoever presses something on the message panel or among the loading screen's buttons has taken over.
    for (const type of ['pointerdown', 'keydown']) {
        document.addEventListener(type, (event) => {
            if (event.target.closest?.('#fatal, #boot-help')) clearTimeout(timer)
        })
    }
}

/** After the reload: say that it happened, on the loading screen (it covers the toasts) and in the report. */
function sayWhy(report) {
    try {
        const step = sessionStorage.getItem(RELOADED_KEY)
        if (!step || step === TOLD) return
        sessionStorage.setItem(RELOADED_KEY, TOLD)
        report.note('resume', `loading stopped at ${step} while the page was away; reloaded`)
        const line = document.getElementById('boot-again')
        if (!line) return
        line.textContent = 'Loading had stopped while you were away, so it started again.'
        line.hidden = false
    } catch {
        // No storage: nothing was reloaded either.
    }
}

/** A boot succeeded: a later suspended load may reload again. */
export function bootSucceeded() {
    try {
        sessionStorage.removeItem(RELOADED_KEY)
    } catch {
        // No storage: nothing was counted.
    }
}
