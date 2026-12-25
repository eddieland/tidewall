// HUD and front end: DOM and CSS only, inside ctx.ui. No three.
//
// What it shows: the title card until the first click, where you are and the errand ('objective' { text }), an
// amber marker over ctx.api.director.waypoint with its distance, captions ('caption' { text, seconds, speaker }),
// a wash on a hard landing ('player:hurt'), a soft amber edge pulse on 'enemy:alert', the closing card on the
// director's 'end' cue, a controls card (H toggles, Tab holds) and a pause panel (Escape or pointer-lock loss) with
// the tier selector and the technique list from ctx.features.list(). Both the title card and the pause panel lead
// to the station log (stationlog.js; L opens it). On a touch screen the panel also has photo mode, full screen and
// the sliders for the on-screen controls, and it is where the controls are listed.
//
// There is no crosshair, no health and nothing to count: the player carries a lamp and has legs.
//
// Every hint names what the player has in hand: keys, the screen (ui/touch.js) or a controller (ctx.input.mode).
//
// URL: ?hud=0 hides everything. In capture mode the HUD is hidden unless ?hud=1 (the in-game HUD), ?hud=title,
// pause, controls or end.
//
// Events it emits: 'enter' {} on the first click and 'pause' { on }. What is said and when is the director's.
//
// Everything animated runs on prebuilt Web Animations (cancel + play), so update() only compares numbers and
// writes the DOM when one of them changed. UI timers use ctx.time.realDt.

import { isPhone } from '../core/tiers.js'
import { createStationLog } from './stationlog.js'
import { setTouchSetting, TOUCH_RANGES, touchSettings } from './touch-settings.js'

const STYLE = `
.tw-hud {
    --tw-c: #a9ecf6; --tw-dim: rgba(169, 236, 246, 0.5); --tw-faint: rgba(169, 236, 246, 0.2);
    --tw-amber: #ffb347; --tw-red: #ff5a4d; --tw-ink: #e6f2f5; --tw-plate: rgba(5, 11, 15, 0.62);
    position: absolute; inset: 0; overflow: hidden; pointer-events: none; user-select: none;
    -webkit-user-select: none;
    font-family: ui-monospace, 'SF Mono', 'Cascadia Mono', 'JetBrains Mono', Menlo, Consolas,
        'DejaVu Sans Mono', monospace;
    font-size: clamp(10px, 1.48vh, 24px); line-height: 1.2; font-weight: 500; color: var(--tw-c);
    text-transform: uppercase; letter-spacing: 0.16em; font-variant-numeric: tabular-nums;
    text-shadow: 0 0 0.35em rgba(0, 0, 0, 0.9), 0 0 1.4em rgba(95, 225, 255, 0.22);
}
.tw-hud * { box-sizing: border-box; }
.tw-hide { display: none !important; }
.tw-layer { position: absolute; inset: 0; }
.tw-game { transition: opacity 0.6s ease; }
.tw-game.tw-out { opacity: 0; }

/* The way: an amber diamond over the place to go, and how far. At the edge of the frame when it is behind. */
.tw-way { position: absolute; left: 0; top: 0; width: 0; height: 0; opacity: 0; transition: opacity 0.5s ease; will-change: transform; }
.tw-way.tw-on { opacity: 0.92; }
.tw-way i {
    position: absolute; left: -0.42em; top: -0.42em; width: 0.84em; height: 0.84em; border: 0.14em solid var(--tw-amber);
    background: rgba(255, 179, 71, 0.22); transform: rotate(45deg); box-shadow: 0 0 0.8em rgba(255, 179, 71, 0.5);
}
.tw-way span {
    position: absolute; left: 50%; top: 0.95em; transform: translateX(-50%); width: max-content; font-size: 0.72em;
    letter-spacing: 0.26em; text-indent: 0.26em; color: var(--tw-amber);
}
.tw-way.tw-edge i { animation: tw-breathe 1.1s ease-in-out infinite; }

/* The closing card: the scene stays, the name comes back. */
.tw-end {
    background: linear-gradient(180deg, rgba(3, 8, 12, 0) 40%, rgba(3, 8, 12, 0.72) 100%);
    opacity: 0; transition: opacity 4s ease;
}
.tw-end.tw-on { opacity: 1; }
.tw-end-block { position: absolute; left: 7vw; bottom: 19%; }
.tw-end-name {
    margin: 0; font-size: clamp(22px, min(7.4vh, 7vw), 120px); line-height: 1; font-weight: 700; letter-spacing: 0.3em;
    color: var(--tw-ink); text-shadow: 0 0 0.5em rgba(255, 200, 150, 0.35);
    -webkit-mask-image: linear-gradient(180deg, #000 0 45%, transparent 45% 50%, #000 50%);
    mask-image: linear-gradient(180deg, #000 0 45%, transparent 45% 50%, #000 50%);
}
.tw-end-sub { margin-top: 1.1em; font-size: 0.95em; letter-spacing: 0.3em; color: var(--tw-ink); }
.tw-again {
    pointer-events: auto; cursor: pointer; display: inline-block; margin-top: 1.6em; padding: 0.7em 1.2em 0.6em;
    font: inherit; font-size: 0.86em; letter-spacing: 0.34em; text-transform: uppercase; color: var(--tw-ink);
    background: rgba(5, 11, 15, 0.5); border: 1px solid var(--tw-amber);
}

/* Top left: where you are and what you are doing. */
.tw-brief { position: absolute; left: 2.2em; top: 1.9em; max-width: 46vw; }
.tw-zone { font-size: 0.72em; letter-spacing: 0.3em; color: var(--tw-dim); }
.tw-zone b { font-weight: 500; color: var(--tw-c); }
.tw-rule { width: 13em; height: 1px; margin: 0.55em 0 0.6em; background: linear-gradient(90deg, var(--tw-dim), transparent); }
.tw-objective { display: flex; align-items: baseline; gap: 0.7em; font-size: 1.02em; color: var(--tw-ink); }
.tw-objective::before {
    content: ''; flex: none; width: 0.5em; height: 0.5em; border: 1px solid var(--tw-amber);
    background: rgba(255, 179, 71, 0.35); transform: translateY(-0.08em) rotate(45deg);
}
.tw-objective.tw-empty { visibility: hidden; }
.tw-hint { position: absolute; right: 2.2em; top: 1.9em; font-size: 0.72em; letter-spacing: 0.3em; color: var(--tw-dim); transition: opacity 1.2s ease; }
.tw-hint b { font-weight: 500; color: var(--tw-c); border: 1px solid var(--tw-dim); padding: 0.05em 0.38em 0 0.5em; margin-right: 0.3em; }
.tw-hint.tw-out { opacity: 0; }

/* Captions: one or two lines above the bottom edge, like a subtitle and not like a dialog box. */
.tw-caption {
    position: absolute; left: 50%; bottom: max(13.5%, 8.2em); transform: translateX(-50%); width: max-content; max-width: min(74vw, 62em);
    padding: 0.5em 1.1em 0.46em; text-align: center; text-transform: none; letter-spacing: 0.05em; line-height: 1.45;
    font-size: 1.04em; color: var(--tw-ink); background: var(--tw-plate); border-left: 2px solid var(--tw-dim);
    text-shadow: 0 0 0.3em rgba(0, 0, 0, 0.9); opacity: 0; transition: opacity 0.45s ease;
}
.tw-caption.tw-on { opacity: 1; }
.tw-caption b { margin-right: 0.8em; font-size: 0.74em; font-weight: 500; letter-spacing: 0.3em; text-transform: uppercase; color: var(--tw-dim); }

/* Full-frame washes: hidden (display none) whenever they are not playing, so they cost no compositing. */
.tw-hurt { background: radial-gradient(ellipse 72% 66% at 50% 50%, transparent 38%, rgba(190, 20, 10, 0.34) 78%, rgba(120, 6, 0, 0.78) 100%); opacity: 0; }
.tw-alert { box-shadow: inset 0 0 9em 0.5em rgba(255, 179, 71, 0.2), inset 0 0 2em rgba(255, 179, 71, 0.16); opacity: 0; }

/* Title card. The scene shows through the middle: it is the hero shot's own poster. */
.tw-title {
    pointer-events: auto; cursor: pointer;
    background: linear-gradient(180deg, rgba(3, 8, 12, 0.86) 0%, rgba(3, 8, 12, 0.22) 34%, rgba(3, 8, 12, 0.3) 58%, rgba(3, 8, 12, 0.93) 100%);
    transition: opacity 0.9s ease;
}
.tw-title.tw-out { opacity: 0; pointer-events: none; }
.tw-title-head { position: absolute; left: 2.6em; right: 2.6em; top: 2.1em; display: flex; justify-content: space-between; font-size: 0.72em; letter-spacing: 0.34em; color: var(--tw-dim); }
.tw-title-block { position: absolute; left: 7vw; bottom: 21%; }
.tw-title-name {
    margin: 0 0 0 -0.04em; font-size: clamp(26px, min(9.4vh, 8.6vw), 150px); line-height: 1; font-weight: 700; letter-spacing: 0.3em;
    color: var(--tw-ink); text-shadow: 0 0 0.5em rgba(95, 225, 255, 0.28);
    /* Stencil bridge: one cut through every letter. */
    -webkit-mask-image: linear-gradient(180deg, #000 0 45%, transparent 45% 50%, #000 50%);
    mask-image: linear-gradient(180deg, #000 0 45%, transparent 45% 50%, #000 50%);
}
.tw-title-sub { display: flex; align-items: center; gap: 1.1em; margin-top: 1.2em; font-size: 1.05em; letter-spacing: 0.34em; color: var(--tw-c); }
.tw-title-sub::before { content: ''; width: 3.4em; height: 1px; background: var(--tw-amber); }
.tw-title-enter { position: absolute; left: 0; right: 0; bottom: 8.5%; text-align: center; font-size: 0.92em; letter-spacing: 0.5em; text-indent: 0.5em; color: var(--tw-ink); animation: tw-breathe 2.6s ease-in-out infinite; }
.tw-title-enter::before, .tw-relock::before { content: '[ '; color: var(--tw-amber); }
.tw-title-enter::after, .tw-relock::after { content: ' ]'; color: var(--tw-amber); }
.tw-relock { position: absolute; left: 0; right: 0; top: 62%; text-align: center; font-size: 0.8em; letter-spacing: 0.44em; text-indent: 0.44em; color: var(--tw-ink); animation: tw-breathe 2.6s ease-in-out infinite; }
.tw-title-foot { position: absolute; right: 2.6em; bottom: 2.1em; font-size: 0.68em; letter-spacing: 0.3em; color: var(--tw-dim); text-align: right; }

/* Controls card and pause panel share the plate. */
.tw-plate { background: rgba(5, 11, 15, 0.84); border: 1px solid var(--tw-faint); border-top: 2px solid var(--tw-c); box-shadow: 0 2em 5em rgba(0, 0, 0, 0.55); text-shadow: none; }
.tw-plate h2 { margin: 0; font-size: 0.74em; font-weight: 500; letter-spacing: 0.36em; color: var(--tw-dim); }
.tw-controls { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: max-content; padding: 1.5em 1.9em 1.4em; background: rgba(5, 11, 15, 0.97); }
.tw-keys { display: grid; grid-template-columns: auto auto auto auto; gap: 0.62em 1.1em; margin-top: 1.2em; align-items: center; font-size: 0.86em; }
.tw-keys kbd, .tw-foot kbd {
    justify-self: start; padding: 0.22em 0.56em 0.12em 0.7em; font: inherit; text-align: center; color: var(--tw-ink);
    border: 1px solid var(--tw-dim); border-bottom-width: 2px; white-space: nowrap;
}
.tw-keys span { padding-right: 1.6em; color: var(--tw-c); white-space: nowrap; }
.tw-pause { pointer-events: auto; display: flex; align-items: center; justify-content: center; background: rgba(2, 6, 9, 0.6); }
.tw-pause-panel { display: grid; grid-template-columns: 17em minmax(0, 1fr); gap: 0 2.4em; width: min(92vw, 70em); max-height: 92vh; padding: 1.8em 2.1em 1.5em; }
.tw-pause-name { margin: 0.5em 0 0.2em; font-size: 2em; font-weight: 700; letter-spacing: 0.3em; color: var(--tw-ink); }
.tw-pause-sub { font-size: 0.72em; letter-spacing: 0.2em; white-space: nowrap; color: var(--tw-amber); }
.tw-btn {
    display: block; width: 100%; margin-top: 0.6em; padding: 0.7em 0.9em 0.56em; font: inherit; font-size: 0.86em; letter-spacing: 0.3em; text-transform: uppercase;
    text-align: left; color: var(--tw-c); background: rgba(169, 236, 246, 0.04); border: 1px solid var(--tw-faint); cursor: pointer;
}
.tw-btn:hover, .tw-btn:focus-visible { color: #041015; background: var(--tw-c); outline: none; }
.tw-btn.tw-current { border-color: var(--tw-amber); color: var(--tw-amber); }
.tw-btn.tw-current:hover { color: #120a02; background: var(--tw-amber); }
.tw-btn small { float: right; font-size: 0.82em; letter-spacing: 0.16em; opacity: 0.65; }
.tw-resume { margin: 1.5em 0 1.7em; border-color: var(--tw-c); }
.tw-note { margin-top: 0.8em; font-size: 0.68em; letter-spacing: 0.18em; line-height: 1.5; color: var(--tw-dim); }
.tw-tech { min-width: 0; overflow-y: auto; }
.tw-tech-list { margin-top: 1em; font-size: 0.78em; letter-spacing: 0.08em; line-height: 1.62; }
.tw-tech-row { display: flex; align-items: baseline; gap: 0.7em; white-space: nowrap; }
.tw-tech-row::before { content: ''; flex: none; width: 0.52em; height: 0.52em; background: var(--tw-c); }
.tw-tech-row b { flex: none; width: 15em; overflow: hidden; text-overflow: ellipsis; font-weight: 500; color: var(--tw-ink); }
.tw-tech-row span { overflow: hidden; text-overflow: ellipsis; text-transform: none; letter-spacing: 0.03em; color: var(--tw-dim); }
.tw-tech-row.tw-idle::before { background: transparent; border: 1px solid var(--tw-dim); }
.tw-tech-row.tw-idle b { color: var(--tw-dim); }
.tw-tech-row.tw-bad::before { background: var(--tw-amber); }
.tw-tech-row.tw-bad b, .tw-tech-row.tw-bad span { color: var(--tw-amber); }
.tw-foot { grid-column: 1 / -1; margin-top: 1.4em; padding-top: 0.9em; border-top: 1px solid var(--tw-faint); font-size: 0.72em; letter-spacing: 0.22em; color: var(--tw-dim); }
.tw-foot kbd { display: inline-block; margin: 0 0.5em 0 1.4em; border-bottom-width: 1px; }
.tw-foot kbd:first-child { margin-left: 0; }

/* Buttons and sliders that only a touch screen or a controller needs. */
.tw-more { display: none; }
.tw-touch .tw-more, .tw-pad .tw-more { display: block; }
.tw-touch .tw-foot, .tw-pad .tw-foot { display: none; }
.tw-more h2 { margin-top: 1.4em; }
.tw-slider { display: flex; align-items: center; gap: 1em; margin-top: 0.5em; font-size: 0.86em; }
.tw-slider span { flex: none; width: 10.5em; white-space: nowrap; }
.tw-slider input { flex: 1; min-width: 0; height: 2.8em; margin: 0; accent-color: var(--tw-c); touch-action: pan-y; }
.tw-more .tw-keys { grid-template-columns: auto 1fr; gap: 0.5em 1em; margin-top: 0.9em; }
.tw-more .tw-keys span { padding: 0; white-space: normal; }
.tw-pad .tw-slider-size, .tw-pad .tw-slider-opacity { display: none; }
.tw-pad .tw-pause :focus { outline: 2px solid var(--tw-amber); outline-offset: 2px; }

/* A phone: text by its short side, everything inside the safe area, readouts away from both thumbs. */
.tw-touch {
    --l: max(env(safe-area-inset-left), 12px); --r: max(env(safe-area-inset-right), 10px);
    --t: max(env(safe-area-inset-top), 8px); --b: max(env(safe-area-inset-bottom), 12px);
    font-size: clamp(11px, 3vmin, 15px); -webkit-tap-highlight-color: transparent;
}
.tw-touch .tw-brief { left: var(--l); top: calc(var(--t) + 0.3em); max-width: 44vw; }
.tw-touch .tw-hint { display: none; }
.tw-touch.tw-pad .tw-hint { display: block; top: auto; bottom: var(--b); right: var(--r); }
.tw-touch .tw-end-block { left: max(var(--l), 6vw); bottom: 24%; }
.tw-touch .tw-caption { bottom: calc(var(--b) + 0.4em); max-width: calc(100vw - 480px * var(--tw-size, 1)); min-width: 16em; font-size: 0.95em; }
.tw-touch .tw-title-head { left: var(--l); right: var(--r); top: calc(var(--t) + 0.6em); gap: 2em; }
.tw-touch .tw-title > .tw-log-door { left: var(--l); top: calc(var(--t) + 2.6em); }
.tw-more .tw-log-door { margin-top: 0.7em; }
.tw-touch .tw-log-door kbd, .tw-pad .tw-log-door kbd { display: none; }
.tw-touch .tw-title-block { left: max(var(--l), 6vw); bottom: 26%; }
.tw-touch .tw-title-foot { right: var(--r); bottom: calc(var(--b) + 0.2em); }
.tw-touch .tw-pause { padding: var(--t) var(--r) var(--b) var(--l); }
.tw-touch .tw-pause-panel { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 0 2em; width: 100%; max-height: 100%; padding: 1.2em 1.4em; overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y; -webkit-overflow-scrolling: touch; }
.tw-touch .tw-pause-sub { white-space: normal; }
.tw-touch .tw-btn { min-height: 44px; }
.tw-touch .tw-resume { margin: 1em 0 0; }
.tw-touch .tw-tier-head, .tw-pad .tw-tier-head { margin-top: 1.6em; }
.tw-touch .tw-tech, .tw-pad .tw-tech { overflow: visible; margin-top: 1.6em; grid-column: 1 / -1; }
.tw-pad .tw-pause-panel { overflow-y: auto; }
.tw-touch .tw-tech-row { white-space: normal; }
.tw-touch .tw-tech-row b { width: 12em; }
@media (orientation: portrait) {
    .tw-touch .tw-brief { top: calc(var(--t) + 5.2em); max-width: 70vw; }
    .tw-touch .tw-caption { bottom: calc(var(--b) + 300px * var(--tw-size, 1)); max-width: 92vw; width: 92vw; }
    .tw-touch .tw-pause-panel { grid-template-columns: minmax(0, 1fr); }
    .tw-touch .tw-title-sub { letter-spacing: 0.14em; }
    .tw-touch .tw-title-head span + span { display: none; }
    .tw-touch .tw-title-enter { bottom: 14%; }
}

@keyframes tw-blink { from { opacity: 1; } to { opacity: 0.25; } }
@keyframes tw-breathe { 0%, 100% { opacity: 0.45; } 50% { opacity: 1; } }
/* A capture takes a handful of frames: nothing may be caught half way through a fade. */
.tw-static, .tw-static * { transition: none !important; animation: none !important; }
`

const CONTROLS = {
    keys: [
        ['W A S D', 'Move'],
        ['Mouse', 'Look'],
        ['F', 'Lamp'],
        ['V', 'Free camera'],
        ['P', 'Photo mode'],
        ['X', 'X-ray panel'],
        ['`', 'Profiler'],
        ['Esc', 'Pause · quality tier'],
        ['1 2 3', 'Tier, while paused'],
        ['H / Tab', 'This card'],
    ],
    touch: [
        ['Left thumb', 'Walk; the stick is where you touch'],
        ['All the way', 'Sprint, or tap Sprint'],
        ['Drag right', 'Look around'],
        ['Jump', 'Jump; drag it to look'],
        ['Crouch', 'Tap for down, tap for up'],
        ['Light', 'Lamp'],
        ['II', 'This panel'],
    ],
    gamepad: [
        ['Left stick', 'Walk'],
        ['Right stick', 'Look'],
        ['A', 'Jump'],
        ['B', 'Crouch, held'],
        ['LT', 'Sprint, or click the left stick'],
        ['Y', 'Lamp'],
        ['View', 'Photo mode'],
        ['Menu', 'This panel'],
    ],
}
/** The same buttons on a PlayStation controller. */
const PLAYSTATION = { LT: 'L2', X: 'Square', A: 'Cross', B: 'Circle', Y: 'Triangle', View: 'Create', Menu: 'Options' }
const ENTER_TEXT = { keys: 'Click to enter', touch: 'Tap to enter', gamepad: 'Press a button to enter' }

// In the profiler's key order (1 low, 2 high, 3 ultra), so the digits mean the same thing in both panels.
const TIERS = [
    ['phone', 'Phone', 'Held in a hand · 30 fps'],
    ['low', 'Low', 'Anything else'],
    ['high', 'High', 'Laptop GPU'],
    ['ultra', 'Ultra', 'RTX-class · HDR'],
]

const QUEUE_SIZE = 6
const PAUSE_GRACE_S = 0.2
const HINT_SECONDS = 14
/** How to walk it again from the closing card, by what the player has in hand. */
const AGAIN_TEXT = { keys: 'R · walk it again', touch: 'Walk it again', gamepad: 'X · walk it again' }
/** The way marker keeps this far from the edge of the frame, as a share of it. */
const WAY_MARGIN = 0.08

function el(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
}

/** A number from the first of up to three field names that has one; a function is called. NaN when absent. */
function prebuilt(node, keyframes, durationMs, easing = 'ease-out') {
    if (typeof node.animate !== 'function') return null
    try {
        const animation = node.animate(keyframes, { duration: durationMs, easing, fill: 'none' })
        animation.cancel()
        return animation
    } catch {
        return null
    }
}

function replay(animation) {
    if (!animation) return
    animation.cancel()
    animation.play()
}

/** A full-frame wash that is display: none except while its animation runs. */
function wash(className, keyframes, durationMs) {
    const node = el('div', `tw-layer ${className} tw-hide`)
    const animation = prebuilt(node, keyframes, durationMs)
    if (animation) animation.onfinish = () => node.classList.add('tw-hide')
    return {
        node,
        play() {
            if (!animation) return
            node.classList.remove('tw-hide')
            replay(animation)
        },
    }
}

let state = null

function build(ctx) {
    const root = el('div', 'tw-hud')
    const style = el('style')
    style.textContent = STYLE
    root.append(style)

    // Washes sit under the readouts.
    const hurt = wash('tw-hurt', [{ opacity: 0 }, { opacity: 1, offset: 0.12 }, { opacity: 0 }], 900)
    // Slow in, slow out and amber, so it can never be mistaken for lightning or strobe with it.
    const alert = wash('tw-alert', [{ opacity: 0 }, { opacity: 1, offset: 0.22 }, { opacity: 0 }], 1300)

    // In-game layer.
    const game = el('div', 'tw-layer tw-game tw-out')

    const way = el('div', 'tw-way')
    const wayText = el('span')
    way.append(el('i'), wayText)

    const brief = el('div', 'tw-brief')
    const zone = el('div', 'tw-zone')
    const zoneName = el('b', '', 'Pillar Hall')
    zone.append('TW-9 // ', zoneName)
    const objective = el('div', 'tw-objective tw-empty', '')
    const objectiveAnim = prebuilt(
        objective,
        [
            { opacity: 0, transform: 'translateX(-0.8em)' },
            { opacity: 1, transform: 'none' },
        ],
        700,
    )
    brief.append(zone, el('div', 'tw-rule'), objective)

    const hint = el('div', 'tw-hint')
    hint.append(el('b', '', 'H'), 'Controls')

    const caption = el('div', 'tw-caption')
    const captionSpeaker = el('b')
    const captionText = el('span')
    caption.append(captionSpeaker, captionText)

    game.append(way, brief, hint, caption)

    // Controls card.
    const controls = el('div', 'tw-controls tw-plate tw-hide')
    const keys = el('div', 'tw-keys')
    controls.append(el('h2', '', 'TW-9 // Operator controls'), keys)

    // Pause panel.
    const pause = el('div', 'tw-layer tw-pause tw-hide')
    const panel = el('div', 'tw-pause-panel tw-plate')
    const left = el('div')
    const resume = el('button', 'tw-btn tw-resume', 'Resume')
    resume.type = 'button'
    const resumeHow = el('small')
    resume.append(resumeHow)
    const photo = el('button', 'tw-btn', 'Photo mode')
    photo.type = 'button'
    const actions = el('div', 'tw-more')
    actions.append(photo)
    // Not on an iPhone, which has no full screen for pages (its home screen is the way there).
    let full = null
    if (document.fullscreenEnabled) {
        full = el('button', 'tw-btn', 'Full screen')
        full.type = 'button'
        actions.append(full)
    }
    left.append(
        el('h2', '', 'TW-9 // Hold'),
        el('div', 'tw-pause-name', 'Tidewall'),
        el('div', 'tw-pause-sub', 'Pumps offline · water rising'),
        resume,
        actions,
        el('h2', 'tw-tier-head', 'Quality tier'),
    )
    const tierButtons = TIERS.map(([name, label, note], i) => {
        const button = el('button', `tw-btn${ctx.tier?.name === name ? ' tw-current' : ''}`, `${i}  ${label}`)
        button.type = 'button'
        button.dataset.tier = name
        button.append(el('small', '', note))
        left.append(button)
        return button
    })
    left.append(el('div', 'tw-note', 'Choosing a tier reloads the station.'))
    const tech = el('div', 'tw-tech')
    const techList = el('div', 'tw-tech-list')
    tech.append(el('h2', '', 'Running techniques'), techList)
    const foot = el('div', 'tw-foot')
    for (const [key, what] of [
        ['H', 'Controls'],
        ['P', 'Photo mode'],
        ['X', 'X-ray'],
        ['`', 'Profiler'],
    ]) {
        foot.append(el('kbd', '', key), what)
    }
    // The controls and their settings, for hands without a keyboard to press H on.
    const hands = el('div', 'tw-more')
    const handKeys = el('div', 'tw-keys')
    const sliders = el('div')
    sliders.append(el('h2', '', 'Settings'))
    for (const [key, label] of [['size', 'Button size'], ['opacity', 'Opacity'], ['look', 'Look speed']]) {
        const [, min, max, step] = TOUCH_RANGES[key]
        const row = el('label', `tw-slider tw-slider-${key}`)
        const input = el('input')
        Object.assign(input, { type: 'range', min, max, step, value: touchSettings[key] })
        input.addEventListener('input', () => setTouchSetting(key, Number(input.value)))
        row.append(el('span', '', label), input)
        sliders.append(row)
    }
    hands.append(el('h2', '', 'Controls'), handKeys, sliders)
    panel.append(left, hands, tech, foot)
    pause.append(panel)

    // Title card.
    const title = el('div', 'tw-layer tw-title tw-hide')
    const head = el('div', 'tw-title-head')
    head.append(el('span', '', 'Coastal flood authority · Sea wall sector 4'), el('span', '', 'TW-9'))
    const block = el('div', 'tw-title-block')
    const sub = el('div', 'tw-title-sub', 'Station 9 · three minutes · sound on')
    block.append(el('h1', 'tw-title-name', 'Tidewall'), sub)
    const backendName = ctx.backend === 'webgpu' ? 'WebGPU' : 'WebGL 2'
    const footText = `${backendName} · ${ctx.tier?.name ?? 'auto'} tier${ctx.caps?.hdr ? ' · HDR' : ''}`
    const enter = el('div', 'tw-title-enter')
    const titleFoot = el('div', 'tw-title-foot')
    title.append(head, block, enter, titleFoot)

    // The closing card.
    const end = el('div', 'tw-layer tw-end tw-hide')
    const endBlock = el('div', 'tw-end-block')
    const again = el('button', 'tw-again')
    again.type = 'button'
    endBlock.append(
        el('h1', 'tw-end-name', 'Tidewall'),
        el('div', 'tw-end-sub', 'Sea wall sector 4 · first light'),
        again,
    )
    end.append(endBlock)

    const relock = el('div', 'tw-relock tw-hide', 'Click to take control')
    root.append(hurt.node, alert.node, game, end, relock, controls, pause, title)
    // Drawn for the eye, many times a second. The title card and the pause panel can be read out.
    for (const layer of [hurt.node, alert.node, game, relock]) layer.setAttribute('aria-hidden', 'true')

    // What changed lately: a way in on the title card and at the foot of the pause panel, if the build knew.
    const log = createStationLog(root)
    if (log) {
        title.append(log.door())
        foot.append(log.door())
        actions.append(log.door()) // the foot is a line of keys, and hidden where there are none
    }

    return {
        root,
        game,
        hurt,
        alert,
        way,
        wayText,
        end,
        again,
        zoneName,
        objective,
        objectiveAnim,
        hint,
        caption,
        captionSpeaker,
        captionText,
        controls,
        keys,
        handKeys,
        enter,
        titleFoot,
        footText,
        pause,
        panel,
        resume,
        resumeHow,
        photo,
        full,
        tierButtons,
        techList,
        title,
        relock,
        log,
    }
}

/** Say everything in terms of what the player has in hand. */
function speak(s, mode) {
    const { dom, ctx } = s
    s.mode = mode
    const small = mode === 'touch' || (mode === 'gamepad' && isPhone())
    dom.root.classList.toggle('tw-touch', small)
    document.documentElement.classList.toggle('touch-ui', small) // index.html moves the toasts
    dom.root.classList.toggle('tw-pad', mode === 'gamepad')
    const playstation = mode === 'gamepad' && ctx.gamepad?.playstation === true
    for (const host of [dom.keys, dom.handKeys]) {
        host.textContent = ''
        for (const [key, what] of CONTROLS[mode]) {
            host.append(el('kbd', '', playstation ? (PLAYSTATION[key] ?? key) : key), el('span', '', what))
        }
    }
    dom.enter.textContent = ENTER_TEXT[mode]
    dom.again.textContent = AGAIN_TEXT[mode]
    dom.titleFoot.textContent = dom.footText + (mode === 'keys' ? ' · H for controls' : '')
    dom.resumeHow.textContent = { keys: 'Click', touch: '', gamepad: playstation ? 'Options' : 'Menu' }[mode]
    dom.hint.replaceChildren(
        el('b', '', mode === 'keys' ? 'H' : playstation ? 'Options' : 'Menu'),
        mode === 'keys' ? 'Controls' : 'Pause and controls',
    )
}

/** The station log with a controller, if it is open: the d-pad scrolls it, any other button closes it. */
function readBook(s) {
    const book = s.dom.root.querySelector('.tw-log')
    if (!book) return false
    const { input } = s.ctx
    const step = (input.pressed('Pad13') ? 1 : 0) - (input.pressed('Pad12') ? 1 : 0)
    if (step !== 0) book.querySelector('.tw-log-list').scrollBy({ top: step * 90 })
    else if (anyPadButton(input)) book.close()
    return true
}

/** The pause panel with a controller: up and down walk through it, left and right turn a slider. */
function navigate(s) {
    const { ctx, dom } = s
    const { input } = ctx
    if (readBook(s)) return
    if (input.pressed('Pad1') || input.pressed('Pad9')) return setPaused(s, false)
    const items = [...dom.pause.querySelectorAll('button, input')].filter((node) => node.offsetParent !== null)
    if (items.length === 0) return
    const at = items.indexOf(document.activeElement)
    const step = (input.pressed('Pad13') ? 1 : 0) - (input.pressed('Pad12') ? 1 : 0)
    if (step !== 0) items[at < 0 ? 0 : (at + step + items.length) % items.length].focus()
    const node = items[at]
    if (!node) return
    if (input.pressed('Pad0')) node.click()
    const turn = (input.pressed('Pad15') ? 1 : 0) - (input.pressed('Pad14') ? 1 : 0)
    if (turn !== 0 && node.type === 'range') {
        if (turn > 0) node.stepUp()
        else node.stepDown()
        node.dispatchEvent(new Event('input'))
    }
}

function startPhoto(s) {
    setPaused(s, false)
    s.ctx.api.photomode?.enter?.()
}

function toggleFullScreen() {
    if (document.fullscreenElement) void document.exitFullscreen?.()
    else {
        document.documentElement
            .requestFullscreen?.({ navigationUI: 'hide' })
            // Android turns the phone for us; anything else says no, and that is fine.
            .then(() => screen.orientation?.lock?.('landscape'))
            .catch(() => {})
    }
}

/** Rebuilt each time the pause panel opens: the registry is live and features can fail while playing. */
function fillTechniques(ctx, host) {
    host.textContent = ''
    let entries = []
    try {
        entries = ctx.features?.list?.() ?? []
    } catch {
        entries = []
    }
    for (const entry of entries) {
        if (!entry || entry.state === 'off' || entry.state === 'pending' || String(entry.id).startsWith('dev:'))
            continue
        const bad = entry.state === 'failed' || entry.state === 'skipped'
        const idle = entry.state === 'ok' && entry.enabled === false
        const row = el('div', `tw-tech-row${bad ? ' tw-bad' : idle ? ' tw-idle' : ''}`)
        const note = bad
            ? entry.state === 'skipped'
                ? `Skipped: ${entry.error ?? 'not supported'}`
                : 'Failed safe'
            : entry.describe
        row.append(el('b', '', entry.label ?? entry.id), el('span', '', note ?? ''))
        row.title = entry.describe ?? ''
        host.append(row)
    }
    if (!host.firstChild) host.append(el('div', 'tw-note', 'Nothing reported.'))
}

export const feature = {
    id: 'hud',
    label: 'HUD and front end',
    describe: 'Title card, the errand and the way to it, captions, the closing card and the pause panel: DOM over the canvas',

    async init(ctx) {
        const host = ctx.ui ?? document.getElementById('ui')
        if (!host) throw new Error('no #ui layer to build the HUD in')
        const mode = ctx.params?.get?.('hud') ?? ''
        // A capture is judged as a picture: the HUD stays out of it unless the URL asks.
        const off = mode === '0' || (ctx.capture && mode === '')
        const preview = ctx.capture && !off

        const dom = build(ctx)
        if (preview) dom.root.classList.add('tw-static')
        if (off) dom.root.classList.add('tw-hide')
        host.append(dom.root)

        const s = {
            ctx,
            dom,
            off,
            preview,
            hidden: off,
            entered: false,
            enteredAtT: 0,
            enteredRealS: 0,
            mode: '',
            paused: false,
            pausedSim: false,
            unlockPendingS: -1,
            wasLocked: false,
            controlsOn: false,
            controlsShown: false,
            tabDown: false,
            captionLeftS: 0,
            captionGapS: 0,
            queue: [],
            queueHead: 0,
            queueCount: 0,
            wayOn: false,
            wayX: -1,
            wayY: -1,
            wayM: -1,
            wayTarget: null,
            wayEdge: false,
            ended: false,
            viewW: 0,
            viewH: 0,
            everLocked: false,
            relockShown: false,
            lastAlertRealS: -10,
            realS: 0,
            hintGone: false,
            listeners: [],
        }
        for (let i = 0; i < QUEUE_SIZE; i++) s.queue.push({ text: '', seconds: 0, speaker: '' })
        state = s

        const on = (name, fn) => {
            ctx.events.on(name, fn)
            return fn
        }

        on('objective', (payload) => setObjective(s, typeof payload === 'string' ? payload : payload?.text))
        on('resize', () => {
            s.viewW = 0
        })
        on('caption', (payload) => {
            if (typeof payload === 'string') pushCaption(s, payload, 0, '')
            else if (payload) pushCaption(s, payload.text, payload.seconds, payload.speaker)
        })
        on('zone', (payload) => {
            const name = typeof payload === 'string' ? payload : (payload?.label ?? payload?.name)
            if (name) dom.zoneName.textContent = String(name).replace(/[-_]/g, ' ')
        })
        on('player:hurt', (payload) => {
            if (s.hidden) return
            const amount = typeof payload?.amount === 'number' ? payload.amount : 20
            // The animation owns opacity; the strength of this hit rides on a filter.
            dom.hurt.node.style.filter = `opacity(${Math.min(1, 0.45 + amount / 40).toFixed(2)})`
            dom.hurt.play()
        })
        on('cue', (payload) => {
            if (payload?.name === 'end') showEnd(s)
        })
        on('enemy:alert', () => {
            // At most one pulse every 2.5 s, however many drones notice at once.
            if (s.hidden || s.realS - s.lastAlertRealS < 2.5) return
            s.lastAlertRealS = s.realS
            dom.alert.play()
        })

        ctx.api.hud = {
            get visible() {
                return !s.hidden
            },
            get paused() {
                return s.paused
            },
            get entered() {
                return s.entered
            },
            /** Set true while another panel owns the mouse, so losing pointer lock does not open the pause panel. */
            suppressPause: false,
            setObjective: (text) => setObjective(s, text),
            caption: (text, seconds, speaker) => pushCaption(s, text, seconds, speaker),
            pause: (on2) => setPaused(s, on2 !== false),
        }

        if (off) return
        speak(s, preview ? 'keys' : (ctx.input?.mode ?? 'keys'))

        if (preview) {
            // Stills for review: put the HUD in the state the URL names, with no fades and no input.
            if (mode === 'title') dom.title.classList.remove('tw-hide')
            else {
                enterGame(s, false)
                setObjective(s, 'Pump 9 is failing. Go and look')
                pushCaption(s, 'Station 9. Pump hall. Nobody has signed the log in eleven days.', 60, '')
                if (mode === 'pause') {
                    fillTechniques(ctx, dom.techList)
                    dom.pause.classList.remove('tw-hide')
                    dom.game.classList.add('tw-out')
                }
                if (mode === 'controls') dom.controls.classList.remove('tw-hide')
                if (mode === 'end') showEnd(s)
            }
            return
        }

        dom.title.classList.remove('tw-hide')

        const listen = (target, type, fn, options) => {
            target.addEventListener(type, fn, options)
            s.listeners.push([target, type, fn, options])
        }
        listen(dom.title, 'click', () => enterGame(s, true))
        listen(dom.again, 'click', () => location.reload())
        listen(dom.resume, 'click', (event) => {
            event.stopPropagation()
            setPaused(s, false)
            ctx.input?.requestLock?.()
        })
        // A click on the dimmed scene around the panel resumes too.
        listen(dom.pause, 'click', (event) => {
            if (event.target !== dom.pause) return
            setPaused(s, false)
            ctx.input?.requestLock?.()
        })
        listen(dom.photo, 'click', () => startPhoto(s))
        if (dom.full) listen(dom.full, 'click', toggleFullScreen)
        // Away from the page is not playing: hold the station until the player is back and says so.
        listen(document, 'visibilitychange', () => {
            if (document.hidden && ctx.api.photomode?.active !== true) setPaused(s, true)
        })
        for (const button of dom.tierButtons) {
            listen(button, 'click', (event) => {
                event.stopPropagation()
                reloadWithTier(button.dataset.tier)
            })
        }
        listen(window, 'keydown', (event) => {
            if (s.hidden || event.repeat) return
            if (event.code === 'Tab') {
                // On the title card and the pause panel it walks their buttons.
                if (!s.entered || s.paused) return
                // Tab would walk the browser's focus out of the canvas.
                event.preventDefault()
                s.tabDown = true
                return
            }
            if (event.code === 'KeyL' && !event.ctrlKey && !event.metaKey && !event.altKey && (!s.entered || s.paused)) {
                dom.log?.open()
                return
            }
            if (!s.entered) {
                if (event.code === 'Enter' || event.code === 'Space') enterGame(s, true)
                return
            }
            if (event.code === 'KeyH') s.controlsOn = !s.controlsOn
            else if (event.code === 'KeyR' && s.ended && !s.paused) location.reload()
            else if (event.code === 'Escape') {
                // With pointer lock the browser takes Escape and the lock-loss path below pauses instead.
                if (!ctx.input?.locked) setPaused(s, !s.paused)
            } else if (s.paused && /^Digit[0-3]$/.test(event.code)) {
                reloadWithTier(TIERS[Number(event.code.slice(5))][0])
            }
        })
        listen(window, 'keyup', (event) => {
            if (event.code === 'Tab') s.tabDown = false
        })
        listen(window, 'blur', () => {
            s.tabDown = false
        })
    },

    update(ctx) {
        const s = state
        if (!s || s.off) return
        const dom = s.dom
        const realDt = ctx.time.realDt ?? ctx.time.dt ?? 0
        s.realS += realDt

        // Photo mode takes the whole frame.
        const hidden = ctx.api.photomode?.active === true
        if (hidden !== s.hidden) {
            s.hidden = hidden
            dom.root.classList.toggle('tw-hide', hidden)
        }
        const locked = ctx.input?.locked === true
        if (!s.preview && ctx.input && ctx.input.mode !== s.mode) speak(s, ctx.input.mode)
        if (hidden || s.preview) {
            // Photo mode drops the pointer lock itself: leaving it must not read as "the player pressed Escape".
            s.wasLocked = locked
            s.unlockPendingS = -1
            return
        }

        if (!s.entered) {
            // Another feature's click handler may have taken the lock first: that is an entry too.
            if (locked) enterGame(s, false)
            if (s.mode === 'gamepad' && !readBook(s) && anyPadButton(ctx.input)) enterGame(s, true)
            s.wasLocked = locked
            return
        }
        if (s.mode === 'gamepad') {
            if (s.paused) navigate(s)
            else if (ctx.input.pressed('Pad9')) setPaused(s, true)
        }

        // Pause on the edge of losing pointer lock, after a beat in which a panel that took the mouse on purpose
        // (photo mode, X-ray) can say so.
        const gained = locked && !s.wasLocked
        if (s.wasLocked && !locked) s.unlockPendingS = PAUSE_GRACE_S
        if (locked) s.unlockPendingS = -1
        s.wasLocked = locked
        if (s.unlockPendingS >= 0) {
            s.unlockPendingS -= realDt
            if (s.unlockPendingS < 0 && !s.paused && !otherPanelOpen(ctx)) setPaused(s, true)
        }
        if (s.paused && gained) setPaused(s, false)
        if (locked) s.everLocked = true

        // Out of a panel with the mouse still free: say how to get it back, without stopping the world.
        const relock = s.mode === 'keys' && s.everLocked && !locked && !s.paused && s.unlockPendingS < 0 && !otherPanelOpen(ctx)
        if (relock !== s.relockShown) {
            s.relockShown = relock
            dom.relock.classList.toggle('tw-hide', !relock)
        }

        const controlsOn = (s.controlsOn || s.tabDown) && !s.paused
        if (controlsOn !== s.controlsShown) {
            s.controlsShown = controlsOn
            dom.controls.classList.toggle('tw-hide', !controlsOn)
        }
        if (!s.hintGone && s.realS - s.enteredRealS > HINT_SECONDS) {
            s.hintGone = true
            dom.hint.classList.add('tw-out')
        }

        waypoint(s)
        captions(s, s.paused ? 0 : realDt)
        // A controller's X is the R key (core/gamepad.js); a thumb has the button on the card.
        if (s.ended && !s.paused && s.mode === 'gamepad' && ctx.input.pressed('KeyR')) location.reload()
    },

    setEnabled(on) {
        const s = state
        if (!s || s.off) return
        s.dom.root.style.visibility = on ? '' : 'hidden'
    },
}

function anyPadButton(input) {
    for (let i = 0; i < 10; i++) if (input.pressed(`Pad${i}`)) return true
    return false
}

function otherPanelOpen(ctx) {
    const api = ctx.api
    if (api.hud?.suppressPause) return true
    if (api.photomode?.active) return true
    const xray = api.xray
    return xray?.open === true || xray?.active === true || xray?.visible === true
}

function reloadWithTier(name) {
    try {
        const url = new URL(location.href)
        url.searchParams.set('tier', name)
        location.assign(url.href)
    } catch (error) {
        console.info('[hud] could not reload with a new tier', error)
    }
}

function enterGame(s, fromGesture) {
    if (s.entered) return
    const { ctx, dom } = s
    s.entered = true
    s.enteredAtT = ctx.time.t
    s.enteredRealS = s.realS
    dom.title.classList.add('tw-out')
    dom.game.classList.remove('tw-out')
    if (s.preview) {
        dom.title.classList.add('tw-hide')
        return
    }
    setTimeout(() => dom.title.classList.add('tw-hide'), 1000)
    if (fromGesture && ctx.params?.get?.('nolock') !== '1') ctx.input?.requestLock?.()
    try {
        // Browsers only start audio from a user gesture; this click is the first one.
        ctx.api.audio?.unlock?.()
    } catch (error) {
        console.info('[hud] audio unlock failed', error)
    }
    ctx.events.emit('enter', {})
}

function setPaused(s, on) {
    if (s.paused === on || !s.entered || s.preview) return
    const { ctx, dom } = s
    s.paused = on
    s.unlockPendingS = -1
    if (on) {
        // Not every pause starts by losing the mouse: a controller's menu button, a finger, a hidden page.
        if (ctx.input?.locked) ctx.input.exitLock()
        fillTechniques(ctx, dom.techList)
        // Hold the sim only if nobody else is already scaling time, and hand back exactly what was taken.
        if ((ctx.time.scale ?? 1) === 1) {
            ctx.time.scale = 0
            s.pausedSim = true
        }
    } else if (s.pausedSim) {
        if (ctx.time.scale === 0) ctx.time.scale = 1
        s.pausedSim = false
    }
    dom.pause.classList.toggle('tw-hide', !on)
    document.documentElement.classList.toggle('paused', on) // on a phone the toasts would lie on the panel
    dom.game.classList.toggle('tw-out', on)
    ctx.events.emit('pause', { on })
}

function setObjective(s, text) {
    if (typeof text !== 'string') return
    const dom = s.dom
    // An empty errand: there is nothing left to do but look.
    if (text === '') {
        dom.objective.classList.add('tw-empty')
        return
    }
    dom.objective.textContent = text
    dom.objective.classList.remove('tw-empty')
    if (!s.preview) replay(dom.objectiveAnim)
}

function pushCaption(s, text, seconds, speaker) {
    if (typeof text !== 'string' || text === '') return
    // A full queue drops its oldest line: the newest thing said matters most.
    if (s.queueCount === QUEUE_SIZE) {
        s.queueHead = (s.queueHead + 1) % QUEUE_SIZE
        s.queueCount--
    }
    const slot = s.queue[(s.queueHead + s.queueCount) % QUEUE_SIZE]
    slot.text = text
    // Reading time when the sender gave none: 2 s plus about 15 characters a second.
    slot.seconds = typeof seconds === 'number' && seconds > 0 ? seconds : Math.min(9, 2 + text.length / 15)
    slot.speaker = typeof speaker === 'string' ? speaker : ''
    s.queueCount++
    if (s.preview) captions(s, 0)
}

function captions(s, dt) {
    const dom = s.dom
    if (s.captionLeftS > 0) {
        s.captionLeftS -= dt
        if (s.captionLeftS <= 0) {
            dom.caption.classList.remove('tw-on')
            s.captionGapS = 0.5
        }
        return
    }
    if (s.captionGapS > 0) {
        s.captionGapS -= dt
        return
    }
    if (s.queueCount === 0) return
    const slot = s.queue[s.queueHead]
    s.queueHead = (s.queueHead + 1) % QUEUE_SIZE
    s.queueCount--
    dom.captionSpeaker.textContent = slot.speaker
    dom.captionSpeaker.classList.toggle('tw-hide', slot.speaker === '')
    dom.captionText.textContent = slot.text
    dom.caption.classList.add('tw-on')
    s.captionLeftS = slot.seconds
}

/** The closing card: the name comes back over the scene, with the way to walk it again. */
function showEnd(s) {
    if (s.ended) return
    const dom = s.dom
    s.ended = true
    dom.end.classList.remove('tw-hide')
    dom.objective.classList.add('tw-empty')
    if (s.preview) dom.end.classList.add('tw-on')
    // One frame later, so the fade has a start to run from.
    else requestAnimationFrame(() => dom.end.classList.add('tw-on'))
}

/**
 * The way marker: the director's waypoint through the camera, held inside the frame when the place is off it or
 * behind. Written in steps of 4 px and whole meters, so standing still writes nothing.
 */
function waypoint(s) {
    const { ctx, dom } = s
    const target = ctx.api.director?.waypoint ?? null
    const on = target !== null && !s.ended
    if (on !== s.wayOn) {
        s.wayOn = on
        dom.way.classList.toggle('tw-on', on)
    }
    if (!on) return
    const camera = ctx.camera
    const v = camera.matrixWorldInverse.elements
    const p = camera.projectionMatrix.elements
    const x = target.pos[0]
    const y = target.pos[1]
    const z = target.pos[2]
    const vx = v[0] * x + v[4] * y + v[8] * z + v[12]
    const vy = v[1] * x + v[5] * y + v[9] * z + v[13]
    const vz = v[2] * x + v[6] * y + v[10] * z + v[14]
    const meters = Math.round(Math.hypot(vx, vy, vz))
    // In front: where it is. Behind: the side it is on, pushed to the edge.
    const w = Math.max(-vz, 0.01)
    let nx = (p[0] * vx) / w
    let ny = (p[5] * vy) / w
    const behind = vz > 0
    if (behind) {
        nx = vx >= 0 ? 2 : -2
        ny = 0
    }
    const limit = 1 - 2 * WAY_MARGIN
    const edge = behind || Math.abs(nx) > limit || Math.abs(ny) > limit
    nx = Math.min(limit, Math.max(-limit, nx))
    ny = Math.min(limit, Math.max(-limit * 0.8, ny))
    // Measured again only after the window has changed: a layout read on every frame is not free.
    if (s.viewW === 0) {
        s.viewW = dom.root.clientWidth
        s.viewH = dom.root.clientHeight
    }
    const width = s.viewW
    const height = s.viewH
    const px = Math.round(((nx * 0.5 + 0.5) * width) / 4) * 4
    const py = Math.round(((0.5 - ny * 0.5) * height) / 4) * 4
    if (px !== s.wayX || py !== s.wayY) {
        s.wayX = px
        s.wayY = py
        dom.way.style.transform = `translate(${px}px, ${py}px)`
    }
    if (meters !== s.wayM || target !== s.wayTarget) {
        s.wayM = meters
        s.wayTarget = target
        dom.wayText.textContent = target.far ? target.label : `${target.label} · ${meters} m`
    }
    if (edge !== s.wayEdge) {
        s.wayEdge = edge
        dom.way.classList.toggle('tw-edge', edge)
    }
}
