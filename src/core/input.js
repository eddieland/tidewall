// What the player's hands are doing: keyboard, mouse, and whatever else presses "keys" (the on-screen controls in
// ui/touch.js, the controller in core/gamepad.js). Handlers only write into preallocated state; nothing allocates per
// event beyond what the browser does, and nothing at all per frame.
//
//   input.down('KeyW')        held right now (KeyboardEvent.code)
//   input.pressed('KeyF')     went down since the last frame
//   input.released('KeyF')    went up since the last frame
//   input.button(0)           mouse button held; input.buttonPressed(0) since the last frame
//   input.lookX, input.lookY  look movement in mouse pixels since the last frame
//   input.wheel               wheel steps since the last frame (positive = away from the user)
//   input.readMove(out)       walking: out.x to the right, out.y forward, length 0 to 1 (WASD, ArrowUp, sticks)
//   input.mode                'keys', 'touch' or 'gamepad': what the screen should talk about
//   input.locked              pointer lock is active
//   input.requestLock()       call from a click handler; resolves quietly if the browser refuses
//
// A code is a name for an action here, so a source that has no keys uses the same ones: 'Space' jumps, 'KeyR'
// reloads, 'Mouse0' is the trigger. Each source has its own hands: a thumb that leaves the jump button does not let
// go of a space bar that is still down.
//
//   input.set(source, code, on)   hold or let go of a code
//   input.setStick(source, x, y)  walking, -1 to 1 each
//   input.addLook(dx, dy)         looking, in mouse pixels
//   input.releaseAll(source)      let go of everything this source holds
//   input.setGamepad(connected)   core/gamepad.js says whether there is one, and input.touchedGamepad() that it is used
//
// main.js calls input.endFrame() after every frame, which clears the "since the last frame" values.

import { isPhone } from './tiers.js'

const BUTTON_CODES = ['Mouse0', 'Mouse1', 'Mouse2', 'Mouse3', 'Mouse4']
/** After a touch, browsers send the mouse events of a click as well. Those are not a mouse. */
const TOUCH_ECHO_MS = 1000

/**
 * @param {HTMLCanvasElement} canvas
 * @param {{ touch?: string | null }} [options] touch: '1' or '0' overrides the detection of a touch device
 */
export function createInput(canvas, { touch = null } = {}) {
    const held = new Set()
    const pressed = new Set()
    const released = new Set()
    const buttons = [false, false, false, false, false]
    /** code -> number of sources holding it */
    const virtual = new Map()
    /** source -> Set of codes */
    const hands = new Map()
    /** source -> { x, y } */
    const sticks = new Map()

    // A phone stays one, also with a keyboard beside it. A laptop with a touch screen is what was used last.
    const phone = touch === '1' || (touch !== '0' && isPhone())
    let last = phone ? 'touch' : 'keys'
    let padConnected = false
    let lastTouchMs = -1e9

    const input = {
        lookX: 0,
        lookY: 0,
        wheel: 0,
        locked: false,
        mode: last,
        /** Set false to make every query read "nothing" (photo mode menus, text fields). */
        enabled: true,
        down: (code) => input.enabled && (held.has(code) || virtual.get(code) > 0),
        pressed: (code) => input.enabled && pressed.has(code),
        released: (code) => input.enabled && released.has(code),
        button: (index) => input.enabled && (buttons[index] === true || virtual.get(BUTTON_CODES[index]) > 0),
        buttonPressed: (index) => input.enabled && pressed.has(BUTTON_CODES[index]),
        readMove,
        set,
        setStick,
        addLook,
        releaseAll,
        setGamepad,
        touchedGamepad: () => use('gamepad'),
        requestLock,
        exitLock: () => document.exitPointerLock?.(),
        endFrame,
        dispose,
    }

    function use(kind) {
        last = kind
        if (padConnected && (phone || last === 'gamepad')) input.mode = 'gamepad'
        else if (phone) input.mode = 'touch'
        else input.mode = last === 'gamepad' ? 'keys' : last
    }

    function set(source, code, on) {
        let hand = hands.get(source)
        if (!hand) hands.set(source, (hand = new Set()))
        if (hand.has(code) === on) return
        const count = virtual.get(code) ?? 0
        if (on) {
            hand.add(code)
            virtual.set(code, count + 1)
            if (count === 0) pressed.add(code)
        } else {
            hand.delete(code)
            virtual.set(code, count - 1)
            if (count === 1) released.add(code)
        }
    }

    function setStick(source, x, y) {
        const stick = sticks.get(source)
        if (!stick) sticks.set(source, { x, y })
        else {
            stick.x = x
            stick.y = y
        }
    }

    function addLook(dx, dy) {
        input.lookX += dx
        input.lookY += dy
    }

    function releaseAll(source) {
        for (const code of hands.get(source) ?? []) set(source, code, false)
        if (sticks.has(source)) setStick(source, 0, 0)
    }

    function setGamepad(connected) {
        padConnected = connected
        use(last)
    }

    function readMove(out) {
        out.x = 0
        out.y = 0
        if (!input.enabled) return out
        out.x = (input.down('KeyD') ? 1 : 0) - (input.down('KeyA') ? 1 : 0)
        out.y = (input.down('KeyW') || input.down('ArrowUp') ? 1 : 0) - (input.down('KeyS') ? 1 : 0)
        for (const stick of sticks.values()) {
            out.x += stick.x
            out.y += stick.y
        }
        const length = Math.hypot(out.x, out.y)
        if (length > 1) {
            out.x /= length
            out.y /= length
        }
        return out
    }

    function requestLock() {
        // A phone has no pointer to lock (Safari there has not even the function), and a controller needs none.
        if (input.mode !== 'keys' || document.pointerLockElement === canvas) return
        try {
            // Raw input skips the OS pointer acceleration; browsers that do not know the option reject, so retry.
            const request = canvas.requestPointerLock({ unadjustedMovement: true })
            if (request?.catch) request.catch(() => canvas.requestPointerLock()?.catch?.(() => {}))
        } catch {
            // No pointer lock (headless, an iframe without permission): mouse look just stays off.
        }
    }

    function endFrame() {
        input.lookX = 0
        input.lookY = 0
        input.wheel = 0
        if (pressed.size) pressed.clear()
        if (released.size) released.clear()
    }

    const isEcho = () => performance.now() - lastTouchMs < TOUCH_ECHO_MS

    function onKeyDown(event) {
        use('keys')
        if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return
        if (!event.repeat) {
            held.add(event.code)
            pressed.add(event.code)
        }
        // Keep the page still while playing: no scrolling on space or arrows, no browser find on slash.
        if (input.locked || event.code === 'Space' || event.code.startsWith('Arrow')) event.preventDefault()
    }
    function onKeyUp(event) {
        held.delete(event.code)
        released.add(event.code)
    }
    function onPointer(event) {
        if (event.pointerType === 'touch') {
            lastTouchMs = performance.now()
            use('touch')
        } else if (event.type === 'pointerdown' || Math.abs(event.movementX) + Math.abs(event.movementY) > 2) use('keys')
    }
    function onMouseMove(event) {
        if (!input.locked) return
        input.lookX += event.movementX
        input.lookY += event.movementY
    }
    function onMouseDown(event) {
        if (event.button >= buttons.length || isEcho()) return
        buttons[event.button] = true
        pressed.add(BUTTON_CODES[event.button])
    }
    function onMouseUp(event) {
        if (event.button < buttons.length) buttons[event.button] = false
    }
    function onWheel(event) {
        input.wheel += -Math.sign(event.deltaY)
        if (input.locked) event.preventDefault()
    }
    function onLockChange() {
        input.locked = document.pointerLockElement === canvas
    }
    // Losing focus eats the key-up events, which would leave the player walking forever.
    function onBlur() {
        held.clear()
        buttons.fill(false)
    }
    const onContextMenu = (event) => event.preventDefault()

    const listeners = [
        [window, 'keydown', onKeyDown],
        [window, 'keyup', onKeyUp],
        [window, 'blur', onBlur],
        [window, 'pointerdown', onPointer, { capture: true, passive: true }],
        [window, 'pointermove', onPointer, { capture: true, passive: true }],
        [document, 'mousemove', onMouseMove],
        [document, 'pointerlockchange', onLockChange],
        [canvas, 'mousedown', onMouseDown],
        [window, 'mouseup', onMouseUp],
        [canvas, 'wheel', onWheel, { passive: false }],
        [canvas, 'contextmenu', onContextMenu],
    ]
    for (const [target, type, fn, options] of listeners) target.addEventListener(type, fn, options)

    function dispose() {
        for (const [target, type, fn, options] of listeners) target.removeEventListener(type, fn, options)
    }

    return input
}
