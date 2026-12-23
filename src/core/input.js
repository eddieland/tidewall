// Keyboard, mouse-look and wheel state. Handlers only write into preallocated state; nothing allocates per event
// beyond what the browser does, and nothing at all per frame.
//
//   input.down('KeyW')        held right now (KeyboardEvent.code)
//   input.pressed('KeyF')     went down since the last frame
//   input.released('KeyF')    went up since the last frame
//   input.button(0)           mouse button held; input.buttonPressed(0) since the last frame
//   input.lookX, input.lookY  mouse movement in pixels since the last frame, only while pointer locked
//   input.wheel               wheel steps since the last frame (positive = away from the user)
//   input.locked              pointer lock is active
//   input.requestLock()       call from a click handler; resolves quietly if the browser refuses
//
// main.js calls input.endFrame() after every frame, which clears the "since the last frame" values.

export function createInput(canvas) {
    const held = new Set()
    const pressed = new Set()
    const released = new Set()
    const buttons = [false, false, false, false, false]
    const buttonsPressed = [false, false, false, false, false]

    const input = {
        lookX: 0,
        lookY: 0,
        wheel: 0,
        locked: false,
        /** Set false to make every query read "nothing" (photo mode menus, text fields). */
        enabled: true,
        down: (code) => input.enabled && held.has(code),
        pressed: (code) => input.enabled && pressed.has(code),
        released: (code) => input.enabled && released.has(code),
        button: (index) => input.enabled && buttons[index] === true,
        buttonPressed: (index) => input.enabled && buttonsPressed[index] === true,
        requestLock,
        exitLock: () => document.exitPointerLock?.(),
        endFrame,
        dispose,
    }

    function requestLock() {
        if (document.pointerLockElement === canvas) return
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
        buttonsPressed.fill(false)
    }

    function onKeyDown(event) {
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
    function onMouseMove(event) {
        if (!input.locked) return
        input.lookX += event.movementX
        input.lookY += event.movementY
    }
    function onMouseDown(event) {
        if (event.button < buttons.length) {
            buttons[event.button] = true
            buttonsPressed[event.button] = true
        }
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

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    document.addEventListener('mousemove', onMouseMove)
    document.addEventListener('pointerlockchange', onLockChange)
    canvas.addEventListener('mousedown', onMouseDown)
    window.addEventListener('mouseup', onMouseUp)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    canvas.addEventListener('contextmenu', onContextMenu)

    function dispose() {
        window.removeEventListener('keydown', onKeyDown)
        window.removeEventListener('keyup', onKeyUp)
        window.removeEventListener('blur', onBlur)
        document.removeEventListener('mousemove', onMouseMove)
        document.removeEventListener('pointerlockchange', onLockChange)
        canvas.removeEventListener('mousedown', onMouseDown)
        window.removeEventListener('mouseup', onMouseUp)
        canvas.removeEventListener('wheel', onWheel)
        canvas.removeEventListener('contextmenu', onContextMenu)
    }

    return input
}
