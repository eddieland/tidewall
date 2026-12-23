// Photo mode. Feature 'photomode': P pauses the sim (ctx.time.scale = 0), detaches a free camera and opens a lens
// panel bound to the post chain's live parameters.
//
//   P          enter / leave                 click the view     capture the mouse (Esc gives the cursor back)
//   WASD       fly, Shift = fast             drag on the view   look without capturing the mouse
//   Q / E      down / up                     wheel              fly speed
//   [ / ]      roll                          , / .              zoom in / out (field of view)
//   G          rule of thirds                H                  hide the panel
//   Enter      save a PNG of the frame
//
// URL (for captures): photo=1 enters at boot; in capture mode the panel shows only with panel=1 and the thirds
// grid only with thirds=1, so a judged frame stays clean.
//
// The camera is written after the player's update (photomode sits later in the registry), so a player that does
// not yet read ctx.api.photomode.active cannot fight it. By convention the HUD and the weapon hide while
// ctx.api.photomode.active is true; the 'photomode' event ({ active }) fires on every change.
//
// This file also exports the instrument-panel DOM kit (ensurePanelStyle, el, makePanel, makeSlider, makeSwitch,
// makeChip) that the X-ray panel shares, so the two read as one set of instruments.

import * as THREE from 'three/webgpu'

// ---------------------------------------------------------------------------------------------------------------
// The panel kit
// ---------------------------------------------------------------------------------------------------------------

const STYLE_ID = 'tw-panel-style'

const FONT = "ui-monospace, 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace"

const CSS = `
.tw-panel { position: absolute; top: 12px; width: min(304px, calc(50% - 18px)); max-height: calc(100% - 24px);
    display: none;
    flex-direction: column; box-sizing: border-box; pointer-events: auto; color: #a9dfee;
    font: 11px/1.4 ${FONT}; letter-spacing: 0.03em; user-select: none; -webkit-user-select: none;
    background: linear-gradient(180deg, rgba(7, 16, 22, 0.9), rgba(3, 9, 13, 0.84));
    border: 1px solid rgba(95, 225, 255, 0.24);
    box-shadow: 0 14px 44px rgba(0, 0, 0, 0.55), inset 0 0 0 1px rgba(0, 0, 0, 0.5),
        inset 0 1px 0 rgba(170, 240, 255, 0.1);
    backdrop-filter: blur(9px) saturate(1.15); -webkit-backdrop-filter: blur(9px) saturate(1.15); }
.tw-panel.open { display: flex; }
.tw-panel.tw-left { left: 12px; }
.tw-panel.tw-right { right: 12px; }
.tw-panel::before, .tw-panel::after { content: ''; position: absolute; width: 9px; height: 9px;
    border: 1px solid #5fe1ff; pointer-events: none; }
.tw-panel::before { left: -1px; top: -1px; border-right: 0; border-bottom: 0; }
.tw-panel::after { right: -1px; bottom: -1px; border-left: 0; border-top: 0; }
.tw-head { display: flex; align-items: center; gap: 8px; padding: 6px 10px 5px; flex: none;
    border-bottom: 1px solid rgba(95, 225, 255, 0.18);
    background: linear-gradient(90deg, rgba(95, 225, 255, 0.11), transparent 72%); }
.tw-title { color: #e6f8fd; font-weight: 600; letter-spacing: 0.28em; white-space: nowrap; }
.tw-sub { flex: 1; color: #5d8796; font-size: 9px; letter-spacing: 0.18em; white-space: nowrap; overflow: hidden;
    text-overflow: ellipsis; }
.tw-key { color: #04141a; background: #5fe1ff; padding: 0 5px; font-weight: 700; font-size: 10px; }
.tw-body { overflow-x: hidden; overflow-y: auto; padding: 1px 10px 8px; scrollbar-width: thin;
    scrollbar-color: rgba(95, 225, 255, 0.35) transparent; }
.tw-sec-h { display: flex; align-items: center; gap: 6px; margin: 8px 0 4px; color: #5d8796; font-size: 9px;
    letter-spacing: 0.22em; white-space: nowrap; }
.tw-sec-h::after { content: ''; flex: 1; height: 1px;
    background: linear-gradient(90deg, rgba(95, 225, 255, 0.3), transparent); }
.tw-row { display: grid; grid-template-columns: 82px 1fr 48px; align-items: center; column-gap: 8px;
    height: 19px; }
.tw-row > label { color: #86b9c8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tw-val { text-align: right; color: #e6f8fd; font-variant-numeric: tabular-nums; white-space: nowrap; }
.tw-row.dim > label, .tw-row.dim .tw-val { color: #4a6a76; }
.tw-range { -webkit-appearance: none; appearance: none; width: 100%; height: 15px; margin: 0; padding: 0;
    background: transparent; cursor: ew-resize; outline: none; }
.tw-range::-webkit-slider-runnable-track { height: 2px;
    background: linear-gradient(90deg, #5fe1ff var(--fill, 50%), rgba(95, 225, 255, 0.2) var(--fill, 50%)); }
.tw-range::-webkit-slider-thumb { -webkit-appearance: none; width: 5px; height: 13px; margin-top: -5.5px;
    border: 0; border-radius: 0; background: #e6f8fd; box-shadow: 0 0 6px rgba(95, 225, 255, 0.9); }
.tw-range::-moz-range-track { height: 2px; background: rgba(95, 225, 255, 0.2); }
.tw-range::-moz-range-progress { height: 2px; background: #5fe1ff; }
.tw-range::-moz-range-thumb { width: 5px; height: 13px; border: 0; border-radius: 0; background: #e6f8fd;
    box-shadow: 0 0 6px rgba(95, 225, 255, 0.9); }
.tw-range:disabled { opacity: 0.3; cursor: default; }
.tw-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.tw-chips + .tw-chips { margin-top: 4px; }
.tw-chip { font: inherit; font-size: 10px; line-height: 1.3; letter-spacing: 0.08em; text-transform: uppercase;
    color: #a9dfee; background: rgba(95, 225, 255, 0.05); border: 1px solid rgba(95, 225, 255, 0.26);
    border-radius: 0; padding: 2px 6px; margin: 0; cursor: pointer; white-space: nowrap; }
.tw-chip:hover { border-color: #5fe1ff; color: #e6f8fd; }
.tw-chip.on { background: #5fe1ff; border-color: #5fe1ff; color: #04141a; font-weight: 700; }
.tw-chip.off { color: #4a6a76; border-color: rgba(95, 225, 255, 0.12); text-decoration: line-through; }
.tw-chip.amber { color: #ffb347; border-color: rgba(255, 179, 71, 0.4); background: rgba(255, 179, 71, 0.05); }
.tw-chip.amber.on { background: #ffb347; border-color: #ffb347; color: #1a0e02; }
.tw-chip b { font-weight: 400; opacity: 0.55; margin-left: 5px; }
.tw-sw { position: relative; flex: none; width: 22px; height: 11px; padding: 0; margin: 0; border-radius: 0;
    border: 1px solid rgba(95, 225, 255, 0.4); background: rgba(0, 0, 0, 0.45); cursor: pointer; }
.tw-sw::after { content: ''; position: absolute; top: 1px; left: 1px; width: 8px; height: 7px;
    background: #4a6a76; transition: left 0.12s ease; }
.tw-sw.on::after { left: 11px; background: #5fe1ff; box-shadow: 0 0 6px #5fe1ff; }
.tw-sw:disabled { opacity: 0.3; cursor: default; }
.tw-swrow { display: flex; align-items: center; gap: 8px; height: 19px; color: #86b9c8; white-space: nowrap; }
.tw-swrow span { overflow: hidden; text-overflow: ellipsis; }
.tw-swrow i { margin-left: auto; font-style: normal; font-size: 9px; color: #5d8796; letter-spacing: 0.08em; }
.tw-grid2 { display: grid; grid-template-columns: 1fr 1fr; column-gap: 10px; }
.tw-stats { display: grid; grid-template-columns: auto 1fr; gap: 0 10px; font-variant-numeric: tabular-nums; }
.tw-stats > span { color: #5d8796; font-size: 9px; letter-spacing: 0.16em; line-height: 16px; }
.tw-stats > b { color: #e6f8fd; font-weight: 400; text-align: right; white-space: nowrap; overflow: hidden;
    text-overflow: ellipsis; }
.tw-note { color: #5d8796; font-size: 9px; letter-spacing: 0.06em; line-height: 1.35; margin-top: 3px; }
.tw-note.amber { color: #ffb347; }
.tw-chips + .tw-note { margin-top: 6px; }
.tw-note + .tw-chips { margin-top: 3px; }
.tw-foot { flex: none; padding: 5px 10px 6px; border-top: 1px solid rgba(95, 225, 255, 0.14); color: #5d8796;
    font-size: 9px; letter-spacing: 0.08em; line-height: 1.55; }
.tw-foot b { color: #5fe1ff; font-weight: 400; }
.tw-overlay { position: absolute; inset: 0; pointer-events: none; display: none; }
.tw-overlay.on { display: block; }
.tw-thirds i { position: absolute; background: rgba(230, 248, 253, 0.42);
    box-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.35); }
.tw-thirds i.v { top: 0; bottom: 0; width: 1px; }
.tw-thirds i.h { left: 0; right: 0; height: 1px; }
@media (pointer: coarse) {
    /* On the left, over the stick: the buttons on the right close it again. No blur: it is a pass over the canvas. */
    .tw-panel { width: min(304px, calc(100vw - 175px * var(--tw-size, 1))); touch-action: pan-y; backdrop-filter: none; -webkit-backdrop-filter: none; }
    .tw-panel.tw-right { right: auto; left: max(12px, env(safe-area-inset-left)); }
    .tw-panel .tw-body { overscroll-behavior: contain; }
    .tw-panel .tw-key, .tw-panel .tw-chip b { display: none; }
    .tw-panel .tw-row, .tw-panel .tw-swrow { height: 30px; }
    .tw-panel .tw-range { height: 30px; }
    .tw-panel .tw-range::-webkit-slider-thumb { width: 14px; height: 22px; margin-top: -10px; }
    .tw-panel .tw-chip { padding: 9px 10px; }
    .tw-panel .tw-sw { width: 34px; height: 22px; }
    .tw-panel .tw-sw::after { width: 14px; height: 18px; }
    .tw-panel .tw-sw.on::after { left: 17px; }
}
.tw-flash { position: absolute; inset: 0; pointer-events: none; background: #e6f8fd; opacity: 0; }
`

/** Install the shared panel stylesheet once. */
export function ensurePanelStyle() {
    if (document.getElementById(STYLE_ID)) return
    const style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = CSS
    document.head.appendChild(style)
}

/** A DOM element with a class and optional text. */
export function el(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
}

/**
 * An instrument panel: header (title, subtitle, key cap), scrolling body, optional footer of key hints.
 * Returns { root, body, foot, section(title) -> element, setOpen(on), isOpen() }.
 */
export function makePanel({ id, title, sub, key, side = 'left', parent }) {
    ensurePanelStyle()
    const root = el('section', `tw-panel tw-${side}`)
    root.id = id
    const head = el('header', 'tw-head')
    head.append(el('span', 'tw-title', title), el('span', 'tw-sub', sub ?? ''))
    if (key) head.append(el('span', 'tw-key', key))
    const body = el('div', 'tw-body')
    const foot = el('footer', 'tw-foot')
    foot.style.display = 'none'
    root.append(head, body, foot)
    // A clicked control keeps the keyboard focus, and then Space or Enter would press it again while flying.
    root.addEventListener('click', () => {
        const focused = document.activeElement
        if (focused instanceof HTMLElement && root.contains(focused)) focused.blur()
    })
    // The page must not scroll or zoom under the panel, and the game must not see these as its own.
    root.addEventListener('contextmenu', (event) => event.preventDefault())
    ;(parent ?? document.body).appendChild(root)

    let open = false
    return {
        root,
        body,
        foot,
        section(name) {
            const wrap = el('div', 'tw-sec')
            wrap.append(el('div', 'tw-sec-h', name))
            body.appendChild(wrap)
            return wrap
        },
        setHints(html) {
            foot.innerHTML = html
            foot.style.display = html ? '' : 'none'
        },
        setOpen(on) {
            open = on === true
            root.classList.toggle('open', open)
        },
        isOpen: () => open,
    }
}

/**
 * A labeled slider row with a numeric readout. onInput(value) fires while dragging.
 * Returns { row, input, set(value), get() }.
 */
export function makeSlider({ label, min, max, step, value, digits = 2, unit = '', onInput }) {
    const row = el('div', 'tw-row')
    const name = el('label', '', label)
    const input = el('input', 'tw-range')
    input.type = 'range'
    input.min = String(min)
    input.max = String(max)
    input.step = String(step)
    input.setAttribute('aria-label', label)
    const readout = el('span', 'tw-val')
    row.append(name, input, readout)

    function show(v) {
        const span = Number(input.max) - Number(input.min)
        const fill = span > 0 ? ((v - Number(input.min)) / span) * 100 : 0
        input.style.setProperty('--fill', `${Math.min(100, Math.max(0, fill)).toFixed(1)}%`)
        readout.textContent = `${v.toFixed(digits)}${unit}`
    }
    function set(v) {
        input.value = String(v)
        show(Number(v))
    }
    input.addEventListener('input', () => {
        const v = Number.parseFloat(input.value)
        if (!Number.isFinite(v)) return
        show(v)
        onInput?.(v)
    })
    input.addEventListener('change', () => input.blur())
    set(value)
    return { row, input, set, get: () => Number.parseFloat(input.value) }
}

/** A small hard-edged switch with a label. Returns { row, button, set(on), get(), setDisabled(off) }. */
export function makeSwitch({ label, on = false, note = '', onChange }) {
    const row = el('div', 'tw-swrow')
    const button = el('button', 'tw-sw')
    button.type = 'button'
    button.setAttribute('role', 'switch')
    button.setAttribute('aria-label', label)
    const text = el('span', '', label)
    const aside = el('i', '', note)
    row.append(button, text, aside)
    let state = false
    function set(value) {
        state = value === true
        button.classList.toggle('on', state)
        button.setAttribute('aria-checked', state ? 'true' : 'false')
    }
    button.addEventListener('click', () => {
        const result = onChange?.(!state)
        set(typeof result === 'boolean' ? result : !state)
    })
    set(on)
    return {
        row,
        button,
        aside,
        set,
        get: () => state,
        setDisabled(disabled) {
            button.disabled = disabled === true
        },
    }
}

/** A chip button. Returns the button; toggle its 'on' class to mark it active. */
export function makeChip(label, onClick, key) {
    const button = el('button', 'tw-chip', label)
    button.type = 'button'
    if (key) button.append(el('b', '', key))
    button.addEventListener('click', onClick)
    return button
}

// ---------------------------------------------------------------------------------------------------------------
// Photo mode
// ---------------------------------------------------------------------------------------------------------------

const LOOK_RAD_PER_PX = 0.0022 // at 70 degrees; scaled with the field of view so a long lens pans slowly
const ROLL_RAD_PER_S = 0.7
const ZOOM_PER_S = 0.9 // e-folds of field of view per second
const FOV_MIN_DEG = 6
const FOV_MAX_DEG = 120
const SPEED_MIN_M_S = 0.2
const SPEED_MAX_M_S = 160
const SPRINT = 4
const GLIDE_PER_S = 9 // how fast the velocity follows the keys: a camera with a little mass
const MAX_REAL_DT = 0.1
const READOUT_EVERY = 6 // frames between readout refreshes

// Lens sliders, bound to ctx.api.post.params[key] (a TSL uniform) when the post chain publishes that key.
const LENS = [
    { key: 'exposure', label: 'EXPOSURE', unit: ' EV', min: -4, max: 4, step: 0.05, digits: 2 },
    { key: 'bloom', label: 'BLOOM', min: 0, max: 0.4, step: 0.005, digits: 3 },
    { key: 'halation', label: 'HALATION', min: 0, max: 0.6, step: 0.01, digits: 2 },
    { key: 'streak', label: 'STREAK', min: 0, max: 0.4, step: 0.005, digits: 3 },
    { key: 'aberration', label: 'ABERRATION', min: 0, max: 0.012, step: 0.0001, digits: 4 },
    { key: 'vignette', label: 'VIGNETTE', unit: ' EV', min: 0, max: 2.5, step: 0.05, digits: 2 },
    { key: 'grain', label: 'GRAIN', min: 0, max: 0.2, step: 0.0025, digits: 3 },
    { key: 'saturation', label: 'SATURATION', min: 0, max: 2, step: 0.01, digits: 2 },
    { key: 'contrast', label: 'CONTRAST', min: 0.5, max: 1.6, step: 0.01, digits: 2 },
]

const HINTS = {
    touch:
        '<b>LEFT THUMB</b> fly · <b>UP / DOWN</b> buttons<br>' +
        '<b>DRAG</b> on the right to look · <b>PINCH</b> to zoom<br>' +
        '<b>LENS</b> this panel · <b>SAVE</b> · <b>II</b> leave',
    gamepad:
        '<b>STICKS</b> fly and look · <b>LB / RB</b> down/up<br>' +
        '<b>TRIGGERS</b> zoom · <b>VIEW</b> leave<br>' +
        'On the lower, right, left and upper button: save, leave, this panel, thirds',
    keys:
        '<b>WASD</b> fly · <b>Q/E</b> down/up · <b>SHIFT</b> fast<br>' +
        '<b>WHEEL</b> speed · <b>[ ]</b> roll · <b>, .</b> zoom<br>' +
        '<b>CLICK</b> or drag the view to look · <b>ESC</b> cursor<br>' +
        '<b>ENTER</b> save · <b>G</b> thirds · <b>H</b> hide · <b>P</b> exit',
}

const S = {
    ctx: null,
    active: false,
    bootEnter: false,
    // the free camera
    pos: new THREE.Vector3(),
    vel: new THREE.Vector3(),
    yaw: 0,
    pitch: 0,
    roll: 0,
    fov: 70,
    speed: 6,
    // what to give back on exit
    savedPos: new THREE.Vector3(),
    savedQuat: new THREE.Quaternion(),
    savedFov: 70,
    savedScale: 1,
    timeScale: 0,
    // look by dragging, for when the mouse is not captured
    dragging: false,
    dragX: 0,
    dragY: 0,
    // panel
    panel: null,
    panelWanted: true,
    panelAway: false, // closed by us for a touch screen, not by the player
    hintsFor: '', // the input mode the footer talks about
    move: { x: 0, y: 0 },
    lensHost: null,
    lensParams: null, // the post params object the sliders are bound to (rebound if it changes)
    lensRows: [], // { key, uniform, slider, base, user }
    exposureBase: 1, // ctx.u.exposure at enter, for the fallback exposure slider
    sliders: { time: null, fov: null, roll: null },
    readout: { pos: null, lens: null, status: null },
    shown: { x: NaN, y: NaN, z: NaN, fov: NaN, roll: NaN, speed: NaN },
    thirds: false,
    thirdsEl: null,
    flashEl: null,
    // save
    saveWanted: false,
    saveDownload: true,
    saveShare: false, // hand it to the phone's share sheet, where "Save Image" is
    saveWaiters: [],
    shotCanvas: null,
    shotCount: 0,
}

const euler = new THREE.Euler(0, 0, 0, 'YXZ')
const quat = new THREE.Quaternion()
const wish = new THREE.Vector3()

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const isNumberUniform = (node) => node != null && typeof node.value === 'number'
const signed = (v, digits) => `${v < 0 ? '-' : '+'}${Math.abs(v).toFixed(digits)}`

// ---- panel ----------------------------------------------------------------------------------------------------

function buildPanel(ctx) {
    const parent = ctx.ui ?? document.body
    const panel = makePanel({
        id: 'tw-photo',
        title: 'PHOTO',
        sub: 'ST9 · FREE CAMERA · SIM HELD',
        key: 'P',
        side: 'right',
        parent,
    })
    S.panel = panel

    const camera = panel.section('CAMERA')
    const stats = el('div', 'tw-stats')
    S.readout.pos = el('b', '', '')
    S.readout.lens = el('b', '', '')
    stats.append(el('span', '', 'POS'), S.readout.pos, el('span', '', 'LENS'), S.readout.lens)
    camera.appendChild(stats)
    S.sliders.fov = makeSlider({
        label: 'FIELD',
        unit: '°',
        min: FOV_MIN_DEG,
        max: FOV_MAX_DEG,
        step: 0.5,
        value: 70,
        digits: 1,
        onInput: (v) => {
            S.fov = v
        },
    })
    S.sliders.roll = makeSlider({
        label: 'ROLL',
        unit: '°',
        min: -90,
        max: 90,
        step: 0.5,
        value: 0,
        digits: 1,
        onInput: (v) => {
            S.roll = THREE.MathUtils.degToRad(v)
        },
    })
    camera.append(S.sliders.fov.row, S.sliders.roll.row)

    S.lensHost = panel.section('LENS · POST CHAIN')

    const time = panel.section('TIME')
    S.sliders.time = makeSlider({
        label: 'TIME SCALE',
        unit: '×',
        min: 0,
        max: 1,
        step: 0.01,
        value: 0,
        digits: 2,
        onInput: (v) => {
            S.timeScale = v
            if (S.active) ctx.time.scale = v
        },
    })
    time.appendChild(S.sliders.time.row)

    const frame = panel.section('FRAME')
    const chips = el('div', 'tw-chips')
    const thirdsChip = makeChip('THIRDS', () => setThirds(!S.thirds), 'G')
    thirdsChip.id = 'tw-photo-thirds'
    chips.append(
        makeChip('SAVE PNG', () => void requestSave(true, ctx.input?.mode === 'touch'), '⏎'),
        thirdsChip,
        makeChip('RESET', () => resetLens(), ''),
        makeChip('EXIT', () => exit(), 'P'),
    )
    frame.appendChild(chips)
    S.readout.status = el('div', 'tw-note', 'PNG is the canvas only: panels and guides stay out.')
    frame.appendChild(S.readout.status)

    const thirds = el('div', 'tw-overlay tw-thirds')
    thirds.id = 'tw-photo-thirds-grid'
    for (const [kind, at] of [
        ['v', 'left:33.333%'],
        ['v', 'left:66.667%'],
        ['h', 'top:33.333%'],
        ['h', 'top:66.667%'],
    ]) {
        const line = el('i', kind)
        line.style.cssText = at
        thirds.appendChild(line)
    }
    S.thirdsEl = thirds
    S.flashEl = el('div', 'tw-flash')
    // Under the panels: guides belong to the picture, not to the instruments.
    parent.prepend(thirds, S.flashEl)
}

/** (Re)build the lens sliders against the post chain's params. Post loads after this feature, so not in init. */
function bindLens(ctx) {
    const params = ctx.api.post?.params ?? null
    if (params === S.lensParams && S.lensRows.length > 0) return
    S.lensParams = params
    for (const row of S.lensRows) row.slider.row.remove()
    S.lensRows.length = 0
    S.lensHost.querySelector('.tw-note')?.remove()

    for (const spec of LENS) {
        const uniformNode = params?.[spec.key]
        if (!isNumberUniform(uniformNode)) continue
        const base = uniformNode.value
        const row = { key: spec.key, uniform: uniformNode, base, user: base, slider: null }
        row.slider = makeSlider({
            ...spec,
            min: Math.min(spec.min, base),
            max: Math.max(spec.max, base),
            value: base,
            onInput: (v) => {
                row.user = v
                if (S.active) uniformNode.value = v
            },
        })
        S.lensRows.push(row)
        S.lensHost.appendChild(row.slider.row)
    }

    if (S.lensRows.length === 0) {
        // No post chain: exposure still works through the shared uniform, as a bias in stops.
        S.exposureBase = ctx.u.exposure.value
        const row = { key: 'exposure', uniform: null, base: 0, user: 0, slider: null }
        row.slider = makeSlider({
            ...LENS[0],
            value: 0,
            onInput: (v) => {
                row.user = v
                if (S.active) ctx.u.exposure.value = S.exposureBase * 2 ** v
            },
        })
        S.lensRows.push(row)
        S.lensHost.append(row.slider.row, el('div', 'tw-note amber', 'POST CHAIN OFFLINE · EXPOSURE ONLY'))
    }
}

/** Write the photographer's settings (on enter) or the game's own (on exit) into the post chain. */
function applyLens(ctx, photo) {
    for (const row of S.lensRows) {
        const value = photo ? row.user : row.base
        if (row.uniform) row.uniform.value = value
        else ctx.u.exposure.value = S.exposureBase * 2 ** value
    }
}

function resetLens() {
    for (const row of S.lensRows) {
        row.user = row.base
        row.slider.set(row.base)
    }
    if (S.active && S.ctx) applyLens(S.ctx, true)
    S.roll = 0
    S.fov = S.savedFov
    setStatus('LENS AND ROLL RESET')
}

function setThirds(on) {
    S.thirds = on === true
    S.thirdsEl?.classList.toggle('on', S.thirds && S.active)
    document.getElementById('tw-photo-thirds')?.classList.toggle('on', S.thirds)
}

function setStatus(text, amber = false) {
    const status = S.readout.status
    if (!status) return
    status.textContent = text
    status.classList.toggle('amber', amber)
}

function showPanel(ctx) {
    // A capture is judged as a picture: the instruments stay out unless the URL asks for them.
    const allowed = !ctx.capture || ctx.params.get('panel') === '1'
    S.panel?.setOpen(S.active && S.panelWanted && allowed)
    const mode = ctx.input?.mode ?? 'keys'
    if (S.hintsFor !== mode) {
        S.hintsFor = mode
        S.panel?.setHints(HINTS[mode])
    }
}

function refreshReadout(force) {
    const shown = S.shown
    const p = S.pos
    if (force || p.x !== shown.x || p.y !== shown.y || p.z !== shown.z) {
        shown.x = p.x
        shown.y = p.y
        shown.z = p.z
        S.readout.pos.textContent = `${signed(p.x, 1)}  ${signed(p.y, 1)}  ${signed(p.z, 1)} m`
    }
    if (force || S.fov !== shown.fov || S.roll !== shown.roll || S.speed !== shown.speed) {
        shown.fov = S.fov
        shown.roll = S.roll
        shown.speed = S.speed
        // Focal length a full-frame stills camera (24 mm tall sensor) would need for this vertical field.
        const focalMm = 12 / Math.tan(THREE.MathUtils.degToRad(S.fov) / 2)
        S.readout.lens.textContent = `${focalMm.toFixed(0)} mm · ${S.speed.toFixed(1)} m/s`
        if (document.activeElement !== S.sliders.fov.input) S.sliders.fov.set(S.fov)
        if (document.activeElement !== S.sliders.roll.input) {
            S.sliders.roll.set(clamp(THREE.MathUtils.radToDeg(S.roll), -90, 90))
        }
    }
}

// ---- enter / exit ---------------------------------------------------------------------------------------------

function enter() {
    const ctx = S.ctx
    if (!ctx || S.active) return
    const { camera, time } = ctx
    S.savedPos.copy(camera.position)
    S.savedQuat.copy(camera.quaternion)
    S.savedFov = camera.fov
    S.savedScale = time.scale ?? 1

    S.pos.copy(camera.position)
    S.vel.set(0, 0, 0)
    euler.setFromQuaternion(camera.quaternion, 'YXZ')
    S.yaw = euler.y
    S.pitch = euler.x
    S.roll = euler.z
    S.fov = camera.fov
    S.dragX = 0
    S.dragY = 0

    S.active = true
    // On a phone the panel is half the picture: it waits for its button.
    if (ctx.input?.mode === 'touch') {
        S.panelWanted = false
        S.panelAway = true
    }
    time.scale = S.timeScale
    bindLens(ctx)
    applyLens(ctx, true)
    S.thirdsEl?.classList.toggle('on', S.thirds)
    showPanel(ctx)
    refreshReadout(true)
    // The cursor is needed for the panel; a click on the view takes the mouse again.
    if (!ctx.capture) ctx.input?.exitLock?.()
    // For anything styled in CSS: html.photomode is set while photo mode owns the camera.
    document.documentElement.classList.add('photomode')
    ctx.events?.emit('photomode', { active: true })
}

/** The panel that made room for a thumb is wanted again, by whoever plays next. */
function panelBack() {
    if (S.panelAway) S.panelWanted = true
    S.panelAway = false
}

function exit() {
    const ctx = S.ctx
    if (!ctx || !S.active) return
    const { camera, time } = ctx
    S.active = false
    time.scale = S.savedScale
    applyLens(ctx, false)
    camera.position.copy(S.savedPos)
    camera.quaternion.copy(S.savedQuat)
    if (camera.fov !== S.savedFov) {
        camera.fov = S.savedFov
        camera.updateProjectionMatrix()
    }
    S.thirdsEl?.classList.remove('on')
    panelBack()
    showPanel(ctx)
    document.documentElement.classList.remove('photomode')
    ctx.events?.emit('photomode', { active: false })
}

// ---- save -----------------------------------------------------------------------------------------------------

/**
 * Save the next rendered frame as a PNG. Resolves with { name, width, height, bytes, blob } or null on failure.
 * A WebGPU canvas only holds its frame until the task that rendered it ends, so the copy is taken inside
 * ctx.renderFrame, straight after the draw.
 */
function requestSave(download = true, share = false) {
    S.saveShare = share
    S.saveWanted = true
    S.saveDownload = download !== false
    return new Promise((resolve) => {
        S.saveWaiters.push(resolve)
    })
}

function finishSave(result) {
    const waiters = S.saveWaiters.splice(0)
    for (const resolve of waiters) resolve(result)
}

/** Wrap ctx.renderFrame for exactly one frame. Whoever owns it (post, or the plain render) is put back first. */
function armSave(ctx) {
    S.saveWanted = false
    const original = ctx.renderFrame
    ctx.renderFrame = () => {
        ctx.renderFrame = original
        original()
        try {
            grabFrame(ctx)
        } catch (error) {
            setStatus(`SAVE FAILED · ${error?.message ?? error}`, true)
            finishSave(null)
        }
    }
}

function grabFrame(ctx) {
    const source = ctx.renderer.domElement
    const width = source.width
    const height = source.height
    if (!S.shotCanvas) S.shotCanvas = document.createElement('canvas')
    const copy = S.shotCanvas
    copy.width = width
    copy.height = height
    const context = copy.getContext('2d')
    context.drawImage(source, 0, 0, width, height)

    S.shotCount++
    const name = `tidewall-${String(S.shotCount).padStart(3, '0')}.png`
    const download = S.saveDownload
    copy.toBlob((blob) => {
        if (!blob) {
            setStatus('SAVE FAILED · THE CANVAS COULD NOT BE ENCODED', true)
            finishSave(null)
            return
        }
        const saved = () => setStatus(`SAVED ${name} · ${width} × ${height} · ${(blob.size / 1024).toFixed(0)} KB`)
        const file = S.saveShare ? shareable(blob, name) : null
        if (file) {
            navigator.share({ files: [file] }).then(saved, (error) => {
                // Closing the sheet is an answer, not a failure.
                if (error?.name === 'AbortError') return setStatus('NOT SAVED')
                console.info('[photomode] the share sheet did not open', error)
                downloadAs(blob, name)
                saved()
                ctx.toast?.(`Saved ${name} with the downloads.`, 'info')
            })
        } else {
            if (download) downloadAs(blob, name)
            saved()
        }
        finishSave({ name, width, height, bytes: blob.size, blob })
    }, 'image/png')

    if (!ctx.capture) S.flashEl?.animate?.([{ opacity: 0.5 }, { opacity: 0 }], { duration: 320, easing: 'ease-out' })
}

function downloadAs(blob, name) {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 4000)
}

/** A phone keeps pictures in its photo library, and only the share sheet gets there. */
function shareable(blob, name) {
    try {
        const file = new File([blob], name, { type: 'image/png' })
        return navigator.canShare?.({ files: [file] }) ? file : null
    } catch {
        return null
    }
}

// ---- the feature ----------------------------------------------------------------------------------------------

export const feature = {
    id: 'photomode',
    label: 'Photo mode',
    describe: 'P: pauses the sim, free camera with roll and zoom, live lens controls on the post chain, PNG export',

    async init(ctx) {
        S.ctx = ctx
        buildPanel(ctx)

        // Look by dragging on the view, for when the mouse is not captured (the panel needs the cursor).
        ctx.canvas.addEventListener('mousedown', () => {
            S.dragging = S.active
        })
        window.addEventListener('mouseup', () => {
            S.dragging = false
        })
        document.addEventListener('mousemove', (event) => {
            if (!S.active || !S.dragging || ctx.input.locked) return
            S.dragX += event.movementX
            S.dragY += event.movementY
        })
        // Works with any player, or none: a click on the view takes the mouse for flying.
        ctx.canvas.addEventListener('click', () => {
            if (S.active && !ctx.capture) ctx.input.requestLock()
        })

        S.thirds = ctx.params.get('thirds') === '1'
        S.bootEnter = ctx.params.get('photo') === '1'

        ctx.api.photomode = {
            /** True while photo mode owns the camera. The HUD and the weapon hide while it is. */
            get active() {
                return S.active
            },
            enter,
            exit,
            toggle: () => (S.active ? exit() : enter()),
            /** Save the next frame; resolves with { name, width, height, bytes, blob } or null. */
            save: (options) => requestSave(options?.download !== false, options?.share === true),
            /** Multiply the field of view: a pinch. */
            zoom(factor) {
                if (S.active && factor > 0) S.fov = clamp(S.fov * factor, FOV_MIN_DEG, FOV_MAX_DEG)
            },
        }
    },

    update(ctx) {
        const { input, camera } = ctx
        if (S.bootEnter) {
            // The first frame, not init: by now the post chain has published the parameters the sliders bind.
            S.bootEnter = false
            enter()
            setThirds(S.thirds)
        }
        if (input.pressed('KeyP')) {
            if (S.active) exit()
            else enter()
        }
        if (S.saveWanted) armSave(ctx)
        if (!S.active) return
        // A controller came or went: other words, and the panel is back where there is room for it.
        if (S.hintsFor !== input.mode) {
            if (input.mode !== 'touch') panelBack()
            showPanel(ctx)
        }

        if (input.pressed('KeyG')) setThirds(!S.thirds)
        if (input.pressed('KeyH')) {
            S.panelWanted = !S.panelWanted
            showPanel(ctx)
        }
        if (input.pressed('Enter') || input.pressed('NumpadEnter')) void requestSave(true)

        // The sim clock may be stopped (that is the point); the camera runs on the real frame time.
        const dt = Math.min(ctx.time.realDt ?? 1 / 60, MAX_REAL_DT)

        const lookX = input.lookX + S.dragX
        const lookY = input.lookY + S.dragY
        S.dragX = 0
        S.dragY = 0
        if (lookX !== 0 || lookY !== 0) {
            const perPx = LOOK_RAD_PER_PX * (S.fov / 70)
            S.yaw -= lookX * perPx
            S.pitch = clamp(S.pitch - lookY * perPx, -1.55, 1.55)
        }
        const rollDir = (input.down('BracketRight') ? 1 : 0) - (input.down('BracketLeft') ? 1 : 0)
        if (rollDir !== 0) S.roll = clamp(S.roll - rollDir * ROLL_RAD_PER_S * dt, -Math.PI, Math.PI)
        const zoomDir = (input.down('Period') ? 1 : 0) - (input.down('Comma') ? 1 : 0)
        if (zoomDir !== 0) S.fov = clamp(S.fov * Math.exp(zoomDir * ZOOM_PER_S * dt), FOV_MIN_DEG, FOV_MAX_DEG)
        if (input.wheel !== 0) S.speed = clamp(S.speed * 1.25 ** input.wheel, SPEED_MIN_M_S, SPEED_MAX_M_S)

        // Fly along the view without the roll, so a tilted horizon does not turn "forward" into a spiral.
        input.readMove(S.move)
        wish.set(S.move.x, 0, -S.move.y)
        if (wish.lengthSq() > 0) {
            euler.set(S.pitch, S.yaw, 0, 'YXZ')
            wish.applyQuaternion(quat.setFromEuler(euler))
        }
        wish.y += (input.down('KeyE') ? 1 : 0) - (input.down('KeyQ') ? 1 : 0)
        const sprint = input.down('ShiftLeft') || input.down('ShiftRight') ? SPRINT : 1
        wish.multiplyScalar(S.speed * sprint)
        S.vel.lerp(wish, 1 - Math.exp(-GLIDE_PER_S * dt))
        if (S.vel.lengthSq() < 1e-8) S.vel.set(0, 0, 0)
        S.pos.addScaledVector(S.vel, dt)

        camera.position.copy(S.pos)
        euler.set(S.pitch, S.yaw, S.roll, 'YXZ')
        camera.quaternion.setFromEuler(euler)
        if (camera.fov !== S.fov) {
            camera.fov = S.fov
            camera.updateProjectionMatrix()
        }

        if (S.panel.isOpen() && ctx.time.frame % READOUT_EVERY === 0) refreshReadout(false)
    },

    /** The X-ray switch: off leaves photo mode and gives the camera back. */
    setEnabled(on) {
        if (!on) exit()
    },
}
