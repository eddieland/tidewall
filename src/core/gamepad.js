// A game controller through the Gamepad API, turned into the codes and sticks of core/input.js. main.js calls poll()
// once a frame, before the features: the API has no events for buttons.
//
// Browsers only show a controller to the page after one of its buttons was pressed, so "connected" is late and can
// not be guessed. While one is connected on a phone, the on-screen controls go away (input.mode, ui/touch.js).
//
//   left stick walk, right stick look, LT or a click on the left stick sprint, A jump, B crouch, RT, Y or d-pad up
//   the lamp, X walks it again from the closing card, menu button pause, view button photo mode. In photo mode: LB and RB down and up,
//   triggers zoom, A save, X panel, Y thirds, B leave.
//
// Every button is also held as 'Pad0' to 'Pad16' (the standard mapping's numbers), which the menus in ui/hud.js read.

const DEAD_ZONE = 0.16
const TRIGGER_ON = 0.35 // analog triggers, and RT must not chatter at the point where it switches
const TRIGGER_OFF = 0.2
/** Radians a second at full tilt, over the radians one mouse pixel turns: a stick is a speed, a mouse a distance. */
const LOOK_PX_PER_S = 2.7 / 0.0022
const LOOK_PITCH = 0.7

const PLAY = {
    0: 'Space',
    1: 'KeyC',
    2: 'KeyR',
    3: 'KeyF',
    6: 'ShiftLeft',
    7: 'KeyF',
    8: 'KeyP',
    10: 'ShiftLeft',
    12: 'KeyF',
}
const PHOTO = { 0: 'Enter', 1: 'KeyP', 2: 'KeyH', 3: 'KeyG', 4: 'KeyQ', 5: 'KeyE', 6: 'Period', 7: 'Comma', 8: 'KeyP' }
const BUTTONS = 17
const RAW = Array.from({ length: BUTTONS }, (_, i) => `Pad${i}`)

/** How far a stick has to go before it counts as "I play with this now": more than an old one drifts. */
const USED_AT = 0.4

/**
 * Fingerprint readers, headset remotes, wheels and pedals call themselves gamepads too. Only what the browser maps to
 * the standard layout has its buttons where the tables above say.
 */
export const isController = (pad) =>
    pad?.connected === true && pad.mapping === 'standard' && pad.buttons.length >= 10 && pad.axes.length >= 4

/** Dead zone and curve for one stick; writes x and y, length 0 to 1. */
export function shapeStick(x, y, out) {
    const length = Math.hypot(x, y)
    if (length < DEAD_ZONE) {
        out.x = 0
        out.y = 0
        return out
    }
    const wanted = Math.min(1, (length - DEAD_ZONE) / (0.96 - DEAD_ZONE))
    out.x = (x / length) * wanted
    out.y = (y / length) * wanted
    return out
}

/**
 * @param {ReturnType<import('./input.js').createInput>} input
 * @param {{ screen: () => 'play' | 'photo' | 'menu', lookScale: () => number, invert?: boolean }} game
 */
export function createGamepad(input, game) {
    const down = new Array(BUTTONS).fill(false)
    /** Buttons that were pressed on another screen: the press that closed the menu must not jump as well. */
    const stale = new Array(BUTTONS).fill(false)
    const stick = { x: 0, y: 0 }
    const mapped = new Set([...Object.values(PLAY), ...Object.values(PHOTO)])
    const wanted = new Set()
    let connected = false
    let screen = ''
    let id = ''
    let present = false
    const rested = [false, false]
    let tilted = false
    let wasTilted = false

    const scan = () => {
        try {
            for (const pad of navigator.getGamepads?.() ?? []) if (isController(pad)) return pad
        } catch {
            // Not allowed in this frame (a permissions policy): there is no controller then.
        }
        return null
    }
    const wake = () => {
        present = true
    }
    window.addEventListener('gamepadconnected', wake)
    // One that was there before a reload sends no event in some browsers until it is touched again.
    if (scan()) wake()

    function letGo() {
        connected = false
        down.fill(false)
        rested.fill(false)
        input.releaseAll('pad')
        input.setGamepad(false)
    }

    function poll(dt) {
        if (!present) return
        const pad = scan()
        if (!pad) {
            if (connected) letGo()
            return
        }
        if (!connected) {
            connected = true
            id = pad.id
            input.setGamepad(true)
            input.touchedGamepad()
        }

        const now = game.screen()
        let used = false
        tilted = false
        for (let i = 0; i < BUTTONS; i++) {
            const button = pad.buttons[i]
            const value = button ? Math.max(button.value, button.pressed ? 1 : 0) : 0
            const on = value > (down[i] ? TRIGGER_OFF : TRIGGER_ON)
            if (on !== down[i]) used = true
            down[i] = on
            if (!on) stale[i] = false
            input.set('pad', RAW[i], on)
        }
        if (now !== screen) {
            screen = now
            for (let i = 0; i < BUTTONS; i++) stale[i] = down[i]
        }

        const map = now === 'photo' ? PHOTO : now === 'play' ? PLAY : null
        wanted.clear()
        if (map) {
            for (let i = 0; i < BUTTONS; i++) if (down[i] && !stale[i] && map[i]) wanted.add(map[i])
        }
        for (const code of mapped) input.set('pad', code, wanted.has(code))

        readStick(pad, 0)
        input.setStick('pad', map ? stick.x : 0, map ? -stick.y : 0)
        readStick(pad, 1)
        if (stick.x !== 0 || stick.y !== 0) {
            // Squared: small corrections stay small, and full tilt still turns round in a good second.
            const k = Math.hypot(stick.x, stick.y) * LOOK_PX_PER_S * game.lookScale() * Math.min(dt, 0.1)
            if (map) input.addLook(stick.x * k, stick.y * k * LOOK_PITCH)
        }
        // Not on every frame: someone who takes the mouse must get it, whatever the other hand's stick says.
        if (used || (tilted && !wasTilted)) input.touchedGamepad()
        wasTilted = tilted
    }

    /** One stick into `stick`. It counts from the moment it was seen at rest: an axis stuck at one end never does. */
    function readStick(pad, index) {
        shapeStick(pad.axes[index * 2], pad.axes[index * 2 + 1], stick)
        if (stick.x === 0 && stick.y === 0) rested[index] = true
        else if (!rested[index]) {
            stick.x = 0
            stick.y = 0
        }
        if (Math.hypot(stick.x, stick.y) > USED_AT) tilted = true
    }

    return {
        poll,
        get connected() {
            return connected
        },
        /** PlayStation controllers have other names on their buttons. */
        get playstation() {
            return /playstation|dualshock|dualsense|054c/i.test(id)
        },
    }
}
