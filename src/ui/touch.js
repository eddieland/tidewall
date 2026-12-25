// On-screen controls for a phone or a tablet: a stick under the left thumb, look by dragging on the right half,
// and buttons. Shown while input.mode is 'touch' and the game (or photo mode) is on; a controller sends them away.
//
// One element covers the screen under the panels and takes every touch. Each touch gets a job when it lands and
// keeps it until it is lifted, wherever it wanders: walk, look, a button, or in photo mode the second finger of a
// pinch. So a thumb that slides off a button still holds it, and a third finger changes nothing for the first
// two. The jump button looks around as well while it is held.
//
// The stick appears where the thumb lands. Pushed past its ring it sprints; the sprint button does the same until
// the stick is let go. Crouch is a switch, because no thumb is free to hold it.
//
// Everything goes through core/input.js as the same codes the keys have. Size, opacity and look speed come from
// ui/touch-settings.js. A long press on the pause button opens the report (ui/diag.js).
//
// ctx.api.touch: { visible, fingers, releaseAll() }

import { onTouchSettings, touchSettings } from './touch-settings.js'

const SOURCE = 'touch'
const LOOK_PX = 2.3 // mouse pixels for one CSS pixel of thumb: half a phone's width turns you round
const STICK_ZONE = 0.45 // share of the width where a touch walks
const STICK_RADIUS = 0.82 // of --u, how far the knob travels
const SPRINT_AT = 1.25 // thumb distance over the stick's radius
const DEAD = 0.12
const LONG_PRESS_MS = 600
const PINCH_MS = 300 // in photo mode, two fingers that land this close together are a pinch wherever they are

// Units: 1 is --u, about a thumb's width. right/bottom (or left/top) are to the button's edge.
const BUTTONS = {
    play: [
        { id: 'jump', label: 'Jump', code: 'Space', size: 1.3, right: 0.2, bottom: 1.05, looks: true, main: true },
        { id: 'crouch', label: 'Crouch', code: 'KeyC', size: 0.9, right: 0.45, bottom: 0.05, toggle: true },
        { id: 'light', label: 'Light', code: 'KeyF', size: 0.9, right: 1.7, bottom: 0.7 },
        { id: 'sprint', label: 'Sprint', code: 'ShiftLeft', size: 0.9, left: 0.1, bottom: 2.4, toggle: true },
    ],
    photo: [
        { id: 'save', label: 'Save', act: 'save', size: 1.2, right: 0.15, bottom: 0.7, main: true },
        { id: 'lens', label: 'Lens', code: 'KeyH', size: 0.9, right: 1.55, bottom: 0.3 },
        { id: 'up', label: 'Up', code: 'KeyE', size: 0.9, left: 0.1, bottom: 2.4 },
        { id: 'down', label: 'Down', code: 'KeyQ', size: 0.9, left: 1.15, bottom: 2.4 },
    ],
}

const STYLE = `
#tw-touch {
    --u: calc(clamp(52px, 15.5vmin, 68px) * var(--tw-size, 1));
    --l: max(env(safe-area-inset-left), 10px); --r: max(env(safe-area-inset-right), 10px);
    --t: max(env(safe-area-inset-top), 8px); --b: max(env(safe-area-inset-bottom), 10px);
    position: absolute; inset: 0; display: none; pointer-events: auto; touch-action: none;
    user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; -webkit-tap-highlight-color: transparent;
    font: 600 11px/1 ui-monospace, 'SF Mono', Menlo, Consolas, monospace; letter-spacing: 0.06em; text-transform: uppercase;
}
#tw-touch.on { display: block; }
#tw-touch .b, #tw-touch .stick {
    position: absolute; box-sizing: border-box; display: flex; align-items: center; justify-content: center;
    border-radius: 50%; opacity: var(--tw-opacity, 0.6); color: #e6f2f5; text-shadow: 0 0 3px #000, 0 0 3px #000;
    border: 1.5px solid rgba(169, 236, 246, 0.85); background: rgba(5, 14, 19, 0.42);
}
#tw-touch .b { font-size: calc(var(--u) * 0.17); }
#tw-touch .b.main { border-color: #ffb347; font-size: calc(var(--u) * 0.24); }
#tw-touch .b.on { background: rgba(169, 236, 246, 0.6); color: #041015; text-shadow: none; }
#tw-touch .b.main.on { background: rgba(255, 179, 71, 0.65); }
#tw-touch .stick { width: calc(var(--u) * 2); height: calc(var(--u) * 2); margin: calc(var(--u) * -1) 0 0 calc(var(--u) * -1); border-style: dashed; border-color: rgba(169, 236, 246, 0.6); }
#tw-touch .stick.on { border-style: solid; }
#tw-touch .stick.fast { border-color: #ffb347; }
#tw-touch .stick i { width: 42%; height: 42%; border-radius: 50%; background: rgba(169, 236, 246, 0.65); }
#tw-touch .pause { top: var(--t); right: var(--r); width: max(44px, calc(var(--u) * 0.8)); height: max(44px, calc(var(--u) * 0.8)); border-radius: 10px; }
#tw-touch .pause i { width: 4px; height: 16px; margin: 0 3px; background: currentColor; }
/* The closing card: only looking around is left, and the card has its own button. */
#tw-touch.ended .b:not(.pause), #tw-touch.ended .stick { display: none; }
#tw-touch[data-set='play'] .b[data-in='photo'], #tw-touch[data-set='photo'] .b[data-in='play'] { display: none; }
`

let T = null

function build(ctx) {
    const style = document.createElement('style')
    style.textContent = STYLE
    const root = document.createElement('div')
    root.id = 'tw-touch'
    const stick = document.createElement('div')
    stick.className = 'stick'
    const knob = document.createElement('i')
    stick.append(knob)
    root.append(style, stick)
    const byId = {}
    for (const [set, list] of Object.entries(BUTTONS)) {
        for (const spec of list) {
            const node = document.createElement('div')
            node.className = `b${spec.main ? ' main' : ''}`
            node.dataset.in = set
            node.dataset.b = spec.id
            node.setAttribute('role', 'button')
            node.setAttribute('aria-label', spec.label)
            node.textContent = spec.label
            const at = (side, inset) =>
                spec[side] === undefined ? '' : `${side}:calc(var(--${inset}) + var(--u) * ${spec[side]});`
            node.style.cssText =
                `width:calc(var(--u) * ${spec.size});height:calc(var(--u) * ${spec.size});` +
                at('left', 'l') + at('right', 'r') + at('bottom', 'b')
            root.append(node)
            byId[spec.id] = { ...spec, node, on: false }
        }
    }
    const pause = document.createElement('div')
    pause.className = 'b pause'
    pause.dataset.b = 'pause'
    pause.setAttribute('role', 'button')
    pause.append(document.createElement('i'), document.createElement('i'))
    root.append(pause)
    byId.pause = { id: 'pause', node: pause, on: false }
    // Under the panels: they are what a finger wants when one is open.
    ;(ctx.ui ?? document.body).prepend(root)
    return { root, stick, knob, byId }
}

function press(button, on) {
    if (button.on === on) return
    button.on = on
    button.node.classList.toggle('on', on)
    if (button.code) T.ctx.input.set(SOURCE, button.code, on)
    // Nobody sprints in a crouch: asking for it stands up.
    if (on && button.id === 'sprint') press(T.dom.byId.crouch, false)
}

function restStick() {
    const u = T.unit
    T.dom.stick.style.left = `calc(var(--l) + ${u * 1.15}px)`
    T.dom.stick.style.top = `calc(100% - var(--b) - ${u * 1.15}px)`
    T.dom.knob.style.transform = ''
    T.dom.stick.classList.remove('on', 'fast')
}

function moveStick(job, x, y) {
    const { input } = T.ctx
    const radius = T.unit * STICK_RADIUS
    const dx = x - job.x0
    const dy = y - job.y0
    const length = Math.hypot(dx, dy)
    const reach = length / radius
    const k = length > 0 ? Math.min(1, reach) / length : 0
    T.dom.knob.style.transform = `translate(${dx * k * radius}px, ${dy * k * radius}px)`
    const live = Math.min(1, Math.max(0, (reach - DEAD) / (0.9 - DEAD)))
    input.setStick(SOURCE, length > 0 ? (dx / length) * live : 0, length > 0 ? (-dy / length) * live : 0)
    // A little slack on the way back, so that the edge does not flicker.
    const fast = reach > (job.fast ? 1.05 : SPRINT_AT)
    if (fast !== job.fast) {
        job.fast = fast
        input.set(`${SOURCE}-stick`, 'ShiftLeft', fast)
        T.dom.stick.classList.toggle('fast', fast)
        if (fast) press(T.dom.byId.crouch, false)
    }
}

function pinchLength() {
    let first = null
    for (const job of T.jobs.values()) {
        if (job.kind !== 'look') continue
        if (first) return Math.hypot(first.x - job.x, first.y - job.y)
        first = job
    }
    return 0
}

function onDown(event) {
    const { ctx, jobs, dom } = T
    // The mouse of a laptop with a touch screen, before it has moved: it wants the view, not the buttons.
    if (ctx.input.mode !== 'touch') {
        dom.root.classList.remove('on')
        T.shown = false
        releaseAll()
        ctx.input.requestLock()
        return
    }
    event.preventDefault()
    if (jobs.has(event.pointerId)) finish(event.pointerId, true)
    const x = event.clientX
    const y = event.clientY
    try {
        dom.root.setPointerCapture(event.pointerId)
    } catch {
        // Already lifted: its pointerup is on the way.
    }
    const button = dom.byId[event.target.closest?.('[data-b]')?.dataset.b]
    if (button) {
        const job = { kind: 'button', button, x, y, timer: 0, done: false }
        jobs.set(event.pointerId, job)
        if (button.toggle) press(button, !button.on)
        else press(button, true)
        if (button.id === 'pause') {
            job.timer = setTimeout(() => {
                job.done = true
                press(button, false)
                ctx.api.diag?.toggle?.()
            }, LONG_PRESS_MS)
        }
        return
    }
    let walking = false
    let pinching = false
    for (const [id, job] of jobs) {
        if (T.set === 'photo' && job.kind !== 'button' && event.timeStamp - job.since < PINCH_MS) {
            pinching = true
            if (job.kind !== 'stick') continue
            finish(id, true)
            jobs.set(id, { kind: 'look', x: job.x, y: job.y, since: 0 })
        } else walking ||= job.kind === 'stick'
    }
    if (!walking && !pinching && x < dom.root.clientWidth * STICK_ZONE) {
        jobs.set(event.pointerId, { kind: 'stick', x0: x, y0: y, x, y, fast: false, since: event.timeStamp })
        dom.stick.style.left = `${x}px`
        dom.stick.style.top = `${y}px`
        dom.stick.classList.add('on')
        return
    }
    jobs.set(event.pointerId, { kind: 'look', x, y, since: event.timeStamp })
    T.pinch = pinchLength()
}

function onMove(event) {
    const job = T.jobs.get(event.pointerId)
    if (!job) return
    event.preventDefault()
    const dx = event.clientX - job.x
    const dy = event.clientY - job.y
    job.x = event.clientX
    job.y = event.clientY
    if (job.kind === 'stick') moveStick(job, job.x, job.y)
    else if (job.kind === 'look' || job.button.looks) {
        const pinch = T.set === 'photo' ? pinchLength() : 0
        if (pinch > 0) {
            if (T.pinch > 0) T.ctx.api.photomode?.zoom?.(T.pinch / pinch)
            T.pinch = pinch
        } else {
            const k = LOOK_PX * touchSettings.look
            T.ctx.input.addLook(dx * k, dy * k)
        }
    }
}

/** A touch is over. cancelled: the system took it away (a call, a gesture of its own), so it presses nothing. */
function finish(id, cancelled) {
    const job = T.jobs.get(id)
    if (!job) return
    T.jobs.delete(id)
    clearTimeout(job.timer)
    const { ctx, dom } = T
    if (job.kind === 'stick') {
        ctx.input.releaseAll(`${SOURCE}-stick`)
        ctx.input.setStick(SOURCE, 0, 0)
        press(dom.byId.sprint, false)
        restStick()
    } else if (job.kind === 'look') T.pinch = 0
    else if (!job.button.toggle) {
        press(job.button, false)
        if (cancelled || job.done) return
        if (job.button.id === 'pause') {
            if (T.set === 'photo') ctx.api.photomode?.exit?.()
            else ctx.api.hud?.pause?.(true)
        } else if (job.button.act === 'save') void ctx.api.photomode?.save?.({ share: true })
    }
}

function releaseAll() {
    for (const id of [...T.jobs.keys()]) finish(id, true)
    for (const button of Object.values(T.dom.byId)) press(button, false)
    T.ctx.input.releaseAll(SOURCE)
}

/** With a controller nobody touches the screen, and a phone would dim it in the middle of the game. */
function stayAwake(on) {
    on &&= !document.hidden
    if (on === T.awake) return
    T.awake = on
    if (on) {
        navigator.wakeLock?.request('screen').then(
            (lock) => {
                if (T.awake) T.wakeLock = lock
                else void lock.release()
            },
            () => {}, // low battery, or not allowed: the phone does as it likes
        )
    } else {
        void T.wakeLock?.release()
        T.wakeLock = null
    }
}

function measure() {
    T.unit = T.dom.byId.jump.node.offsetWidth || T.dom.byId.lens.node.offsetWidth / 0.9 || 60
    if (![...T.jobs.values()].some((job) => job.kind === 'stick')) restStick()
}

function applySettings() {
    // On the page, because the HUD makes room for the pause button.
    document.documentElement.style.setProperty('--tw-size', touchSettings.size)
    T.dom.root.style.setProperty('--tw-opacity', touchSettings.opacity)
    if (T.shown) measure()
}

export const feature = {
    id: 'touch',
    label: 'Touch controls',
    describe: 'A stick, drag to look and buttons on a touch screen, until a controller is connected',

    async init(ctx) {
        if (ctx.capture) return
        T = { ctx, dom: build(ctx), jobs: new Map(), shown: false, set: '', ended: false, unit: 60, pinch: 0, enabled: true, awake: false, wakeLock: null }
        const { root } = T.dom
        root.addEventListener('pointerdown', onDown)
        root.addEventListener('pointermove', onMove)
        root.addEventListener('pointerup', (event) => finish(event.pointerId, false))
        root.addEventListener('pointercancel', (event) => finish(event.pointerId, true))
        root.addEventListener('lostpointercapture', (event) => finish(event.pointerId, true))
        root.addEventListener('contextmenu', (event) => event.preventDefault())
        // iPhone: without this a double tap still zooms and a long press still opens the magnifier.
        root.addEventListener('touchstart', (event) => event.preventDefault(), { passive: false })
        window.addEventListener('blur', releaseAll)
        document.addEventListener('visibilitychange', () => {
            releaseAll()
            // The browser takes the wake lock back from a hidden page; the next frame asks again.
            if (document.hidden) stayAwake(false)
        })
        ctx.events.on('resize', () => T.shown && measure())
        onTouchSettings(applySettings)
        applySettings()
        ctx.api.touch = {
            get visible() {
                return T.shown
            },
            /** Fingers on the controls now. */
            get fingers() {
                return T.jobs.size
            },
            releaseAll,
        }
    },

    update(ctx) {
        if (!T) return
        const hud = ctx.api.hud
        const photo = ctx.api.photomode?.active === true
        const playing = !hud || hud.visible === false || (hud.entered && !hud.paused)
        const show = T.enabled && ctx.input.mode === 'touch' && (photo || playing)
        const set = photo ? 'photo' : 'play'
        const ended = ctx.api.director?.ended === true && !photo
        if (ended !== T.ended) {
            T.ended = ended
            if (ended) releaseAll()
            T.dom.root.classList.toggle('ended', ended)
        }
        stayAwake((playing || photo) && ctx.input.mode !== 'keys')
        if (show === T.shown && set === T.set) return
        // Whatever was held belongs to the screen that is going away.
        releaseAll()
        T.shown = show
        T.set = set
        T.dom.root.dataset.set = set
        T.dom.root.classList.toggle('on', show)
        T.dom.byId.pause.node.setAttribute('aria-label', photo ? 'Leave photo mode' : 'Pause')
        if (show) measure()
    },

    setEnabled(on) {
        if (T) T.enabled = on
    },
}
