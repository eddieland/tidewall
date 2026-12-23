// How the on-screen controls look and turn, kept between visits. The pause panel (ui/hud.js) has the sliders, the
// controls (ui/touch.js) and the controller (main.js) read the values.

const KEY = 'tidewall:touch'

/** key -> [default, smallest, largest, step] */
export const TOUCH_RANGES = {
    size: [1, 0.75, 1.4, 0.05],
    opacity: [0.6, 0.2, 1, 0.05],
    look: [1, 0.3, 2.5, 0.1],
}

function load() {
    let stored = {}
    try {
        stored = JSON.parse(localStorage.getItem(KEY) ?? '{}') ?? {}
    } catch {
        // Private browsing, or not ours: the defaults.
    }
    const values = {}
    for (const [key, [usual, min, max]] of Object.entries(TOUCH_RANGES)) {
        const value = Number(stored[key])
        values[key] = stored[key] !== undefined && value >= min && value <= max ? value : usual
    }
    return values
}

export const touchSettings = load()

const listeners = new Set()

export function onTouchSettings(fn) {
    listeners.add(fn)
}

export function setTouchSetting(key, value) {
    const [, min, max] = TOUCH_RANGES[key]
    touchSettings[key] = Math.min(max, Math.max(min, value))
    try {
        localStorage.setItem(KEY, JSON.stringify(touchSettings))
    } catch {
        // Lasts for this visit.
    }
    for (const fn of listeners) fn(touchSettings)
}
