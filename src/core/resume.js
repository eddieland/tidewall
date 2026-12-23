// Leaving the browser while the demo loads can strand it. The boot waits on the GPU in several places, and a phone
// that suspends the page may never deliver the answer, or may take the GPU device away. Nothing can be resumed from
// there, but a reload starts clean. So: when the page comes back and the boot does not move, reload it, once.

import { bootStepCount } from './toast.js'

/** How long the boot may stand still after the page comes back. */
const STALL_MS = 6000
const RELOADED_KEY = 'tidewall:reloaded-after-suspend'

/** @param {{ deviceLost: boolean }} health */
export function reloadStalledBoot(health) {
    let timer = 0

    function onVisibility() {
        clearTimeout(timer)
        if (window.__booted) {
            document.removeEventListener('visibilitychange', onVisibility)
            return
        }
        if (document.hidden) return
        const before = bootStepCount()
        timer = setTimeout(() => {
            if (window.__booted || (!health.deviceLost && bootStepCount() !== before)) return
            // Once per tab until a boot succeeds: a device that stalls every time must not reload forever.
            // Without storage there is no way to count, so leave the page alone (the "taking longer" line shows).
            try {
                if (sessionStorage.getItem(RELOADED_KEY)) return
                sessionStorage.setItem(RELOADED_KEY, '1')
            } catch {
                return
            }
            location.reload()
        }, STALL_MS)
    }
    document.addEventListener('visibilitychange', onVisibility)
}

/** A boot succeeded: a later suspended load may reload again. */
export function bootSucceeded() {
    try {
        sessionStorage.removeItem(RELOADED_KEY)
    } catch {
        // No storage: nothing was counted.
    }
}
