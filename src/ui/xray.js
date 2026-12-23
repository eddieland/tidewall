// The X-ray view. Feature 'xray': X opens an instrument panel that takes the frame apart, so a graphics engineer
// can see what each technique contributes.
//
//   VIEW       one debug view at a time: shading's (ctx.u.debugView: albedo, normal, roughness, light grid only,
//              real lights only, wetness) or the post chain's (ctx.api.post.debugViews), with a wipe line
//              (ctx.u.xraySplit: left of the line is the debug view, right the final frame)
//   PRESETS    one click: everything, or everything but one technique (no GI, no fog, no water sim, no post...)
//   CULLING    freeze the cull frustum (ctx.api.instancing.freeze) and fly out with photo mode to see it; LOD
//              tint, ghosts of culled instances, live counts
//   TECHNIQUES every entry of ctx.features.list(): label, what it does, state, init time, and a switch
//   POST CHAIN one chip per part of the post chain (bloom, halation, streak, ...)
//
// URL (for captures):
//   xray=<view>      a view at boot: 1..8 or albedo|normal|roughness|grid|lights|wetness (shading), or a post view
//                    name (no-post, normals, depth, bloom, volumetrics, streak, zones)
//   split=0..1       the wipe line (default 1, all debug, when a post view is asked for)
//   preset=<name>    everything | no-gi | no-fog | no-water | no-post | no-particles | no-cull
//   freeze=1         freeze culling at the boot camera          tint=1   LOD tint
//   panel=1          show the panel (in capture mode it is hidden otherwise, so judged frames stay clean)
//   xraypanel=0      with panel=1, leave this panel closed (to show the photo panel alone)

import { el, makeChip, makePanel, makeSlider, makeSwitch } from './photomode.js'

// Shading's views are a uniform read by every surface material: they change the whole frame, the wipe does not
// cut them. If shading.js starts honoring ctx.u.xraySplit, flip this and the wipe line shows for them too.
const SHADING_HONORS_SPLIT = false

const SHADING_VIEWS = [
    { id: 'albedo', n: 1, label: 'ALBEDO', tip: 'Base color only: the procedural materials without light' },
    { id: 'normal', n: 2, label: 'NORMAL', tip: 'World-space shading normal, after the height-field bump' },
    { id: 'roughness', n: 3, label: 'ROUGH', tip: 'Roughness after rain wetness' },
    { id: 'grid', n: 4, label: 'GRID ONLY', tip: 'Baked light grid only: bounce and fill, the real lights muted' },
    { id: 'lights', n: 5, label: 'LIGHTS ONLY', tip: 'The fixed set of real lights only: no light grid' },
    { id: 'wetness', n: 6, label: 'WET', tip: 'Wetness masks: red damp, green puddle, blue tide line' },
    { id: 'irradiance', n: 7, label: 'GRID RAW', tip: 'The light grid sample itself: irradiance at the surface' },
    { id: 'grid-dir', n: 8, label: 'GRID DIR', tip: 'The light grid dominant direction' },
]

// Each preset is "everything", then these features switched off (and, for post, the look parts of the chain).
const PRESETS = [
    { id: 'everything', label: 'EVERYTHING', off: [], tip: 'Every technique on, final frame' },
    { id: 'no-gi', label: 'NO GI', off: ['shading'], tip: 'Light grid off: only the real lights remain' },
    { id: 'no-fog', label: 'NO FOG', off: ['volumetrics'], tip: 'No volumetric light or fog' },
    { id: 'no-water', label: 'NO WATER SIM', off: ['water'], tip: 'Compute water off' },
    { id: 'no-particles', label: 'NO PARTICLES', off: ['particles'], tip: 'GPU particles off: no rain or spray' },
    { id: 'no-cull', label: 'NO CULL', off: ['instancing'], tip: 'Every instance drawn at full detail' },
    { id: 'no-post', label: 'NO POST', off: ['post'], tip: 'Exposure and tone curve only' },
]

// Parts of the post chain that are not "the look": switching post off as a technique leaves these alone, so the
// comparison stays at the same exposure and the fog stays the fog feature's to switch.
const POST_KEEP = ['aa', 'autoExposure', 'volumetrics']

const REFRESH_EVERY = 15 // frames between panel refreshes while it is open

const HINTS =
    '<b>X</b> panel · <b>P</b> free camera (sim held)<br>' +
    'Freeze culling, then fly out with <b>P</b> to see what the GPU cull keeps.'

const X = {
    ctx: null,
    open: false,
    built: false,
    boot: true,
    panel: null,
    view: 'final',
    viewKind: 'final', // 'final' | 'shading' | 'post'
    preset: 'everything',
    viewChips: new Map(), // id -> button
    presetChips: new Map(),
    partChips: new Map(),
    partOn: new Map(), // post part -> boolean, as far as this panel knows
    rows: [], // { entry, sw, row, state, ms, shownState, shownMs, shownEnabled }
    split: null,
    splitLine: null,
    splitLabelL: null,
    splitNote: null,
    cull: { freeze: null, tint: null, ghosts: null, frozen: false, tintOn: false, ghostsOn: false },
    stats: { inst: null, tris: null, lod: null, frame: null },
    shownStats: { visible: -1, instances: -1, tris: -1, draws: -1 },
}

const clamp01 = (v) => Math.min(1, Math.max(0, v))
const int = (n) => Math.round(n).toLocaleString('en-US')

function big(n) {
    if (!Number.isFinite(n)) return '–'
    if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
    if (n >= 1e4) return `${(n / 1e3).toFixed(1)}K`
    return int(n)
}

/** Call a neighbor's API without letting it take the panel down. */
function safely(what, fn) {
    try {
        return fn()
    } catch (error) {
        X.ctx?.toast?.(`X-ray: ${what} failed (${error?.message ?? error})`, 'warn')
        return undefined
    }
}

// ---- views and the wipe ---------------------------------------------------------------------------------------

function postViews() {
    const views = X.ctx.api.post?.debugViews
    return Array.isArray(views) ? views : []
}

/** Resolve a URL or panel value to { kind, id }: '4' and 'grid' are shading's view 4, 'bloom' is a post view. */
function resolveView(value) {
    const text = String(value ?? '')
        .trim()
        .toLowerCase()
    if (text === '' || text === '0' || text === 'final') return { kind: 'final', id: 'final' }
    const number = Number.parseInt(text, 10)
    const shading = SHADING_VIEWS.find((view) => view.id === text || (String(number) === text && view.n === number))
    if (shading) return { kind: 'shading', id: shading.id }
    if (postViews().includes(text)) return { kind: 'post', id: text }
    return null
}

function setView(value, fromPanel = false) {
    const ctx = X.ctx
    const resolved = resolveView(value)
    if (!resolved) {
        ctx.toast?.(`X-ray: no debug view named "${value}"`, 'warn')
        return false
    }
    const post = ctx.api.post
    if (resolved.kind === 'shading') {
        ctx.u.debugView.value = SHADING_VIEWS.find((view) => view.id === resolved.id).n
        safely('the post view', () => post?.setDebugView?.('final'))
    } else {
        ctx.u.debugView.value = 0
        safely('the post view', () => post?.setDebugView?.(resolved.id))
        // Picked in the panel with the wipe parked at "all final": show half, or nothing would change.
        if (resolved.kind === 'post' && fromPanel && ctx.u.xraySplit.value <= 0) setSplit(0.5)
    }
    X.view = resolved.id
    X.viewKind = resolved.kind
    for (const [id, chip] of X.viewChips) chip.classList.toggle('on', id === X.view)
    syncSplit()
    return true
}

function setSplit(value) {
    X.ctx.u.xraySplit.value = clamp01(value)
    X.split?.set(X.ctx.u.xraySplit.value)
    syncSplit()
}

/** The wipe line over the view, its labels, and whether the slider means anything for the current view. */
function syncSplit() {
    const ctx = X.ctx
    const split = ctx.u.xraySplit.value
    const cuts = X.viewKind === 'post' || (X.viewKind === 'shading' && SHADING_HONORS_SPLIT)
    if (X.split) {
        X.split.input.disabled = !cuts
        X.split.row.classList.toggle('dim', !cuts)
    }
    if (X.splitNote) {
        X.splitNote.textContent =
            X.viewKind === 'shading' && !cuts
                ? 'Shading views replace the whole frame; the wipe cuts the post views.'
                : X.viewKind === 'post'
                  ? 'Left of the line: the debug view. Right: the final frame.'
                  : 'Pick a view to compare it against the final frame.'
    }
    const line = X.splitLine
    if (!line) return
    // Out of a judged capture unless the panel was asked for.
    const allowed = X.open && (!ctx.capture || ctx.params.get('panel') === '1')
    const show = allowed && cuts && split > 0.002 && split < 0.998
    line.classList.toggle('on', show)
    if (show) {
        line.style.left = `${(split * 100).toFixed(2)}%`
        X.splitLabelL.textContent = X.view.toUpperCase()
    }
}

// ---- features and presets -------------------------------------------------------------------------------------

function postLookParts() {
    const parts = X.ctx.api.post?.parts
    return Array.isArray(parts) ? parts.filter((part) => !POST_KEEP.includes(part)) : []
}

function setPostPart(part, on) {
    const post = X.ctx.api.post
    if (typeof post?.setEnabled !== 'function') return
    safely(`post part ${part}`, () => post.setEnabled(part, on))
    X.partOn.set(part, on)
    X.partChips.get(part)?.classList.toggle('off', !on)
}

/** A feature can be switched if it is running and has something to switch: its own toggle, or an update. */
function switchable(entry) {
    if (entry.id === 'xray') return false // the panel cannot switch itself off and still be reached
    if (entry.state !== 'ok' || !entry.feature) return false
    if (entry.id === 'post') return postLookParts().length > 0
    return typeof entry.feature.setEnabled === 'function' || typeof entry.feature.update === 'function'
}

function featureOn(entry) {
    if (entry.id === 'post') return entry.state === 'ok' && postLookParts().some((part) => X.partOn.get(part) !== false)
    return entry.enabled === true
}

function setFeature(id, on) {
    const ctx = X.ctx
    const entry = ctx.features?.get?.(id)
    if (!entry || !switchable(entry)) return false
    if (id === 'post') {
        // The post chain is not removed (it owns the frame): its look parts go, exposure and the curve stay.
        for (const part of postLookParts()) setPostPart(part, on)
        return on
    }
    return ctx.features.setEnabled(id, on) === true
}

function applyPreset(id) {
    const preset = PRESETS.find((entry) => entry.id === id)
    const ctx = X.ctx
    if (!preset || !ctx.features) return false
    for (const entry of ctx.features.list()) {
        if (!switchable(entry)) continue
        const want = !preset.off.includes(entry.id)
        if (featureOn(entry) !== want) setFeature(entry.id, want)
    }
    if (!preset.off.includes('post')) {
        for (const [part, on] of X.partOn) if (!on) setPostPart(part, true)
    }
    if (id === 'everything') {
        setView('final')
        setSplit(0)
        setFreeze(false)
        setCullDebug(false, false)
    }
    markPreset(id)
    refresh(true)
    return true
}

function markPreset(id) {
    X.preset = id
    for (const [key, chip] of X.presetChips) chip.classList.toggle('on', key === id)
}

// ---- culling --------------------------------------------------------------------------------------------------

function setFreeze(on) {
    const instancing = X.ctx.api.instancing
    if (typeof instancing?.freeze !== 'function') return false
    safely('freeze culling', () => instancing.freeze(on))
    X.cull.frozen = on
    X.cull.freeze?.set(on)
    return on
}

function setCullDebug(tint, ghosts) {
    const instancing = X.ctx.api.instancing
    if (typeof instancing?.setDebug !== 'function') return
    safely('the LOD tint', () => instancing.setDebug(tint ? 1 : 0, ghosts))
    X.cull.tintOn = tint
    X.cull.ghostsOn = ghosts
    X.cull.tint?.set(tint)
    X.cull.ghosts?.set(ghosts)
}

// ---- the panel ------------------------------------------------------------------------------------------------

function buildShell(ctx) {
    const parent = ctx.ui ?? document.body
    X.panel = makePanel({
        id: 'tw-xray',
        title: 'X-RAY',
        sub: 'ST9 · TECHNIQUE BREAKDOWN',
        key: 'X',
        side: 'left',
        parent,
    })
    X.panel.setHints(HINTS)

    // The wipe line lives over the view, under the panels.
    const line = el('div', 'tw-overlay tw-wipe')
    line.id = 'tw-xray-wipe'
    line.style.cssText =
        'inset:0 auto 0 50%;width:0;border-left:1px solid rgba(95,225,255,0.85);' +
        'box-shadow:0 0 10px rgba(95,225,255,0.55)'
    const tag =
        'position:absolute;bottom:14px;white-space:nowrap;font:9px/1.6 ui-monospace,Menlo,Consolas,monospace;' +
        'letter-spacing:0.22em;padding:1px 7px;background:rgba(4,12,16,0.82);color:#5fe1ff;' +
        'border:1px solid rgba(95,225,255,0.3)'
    X.splitLabelL = el('span', '', 'DEBUG')
    X.splitLabelL.style.cssText = `${tag};right:8px`
    const right = el('span', '', 'FINAL')
    right.style.cssText = `${tag};left:7px;color:#e6f8fd`
    line.append(X.splitLabelL, right)
    X.splitLine = line
    parent.prepend(line)
}

/** Build the panel's contents. Runs on the first frame, not in init: post (last to load) is there by then. */
function buildContents(ctx) {
    if (X.built) return
    X.built = true
    const panel = X.panel

    // VIEW
    const view = panel.section('VIEW')
    const addView = (host, id, label, tip, amber) => {
        const chip = makeChip(label, () => {
            setView(X.view === id ? 'final' : id, true)
        })
        chip.title = tip ?? ''
        if (amber) chip.classList.add('amber')
        X.viewChips.set(id, chip)
        host.appendChild(chip)
    }
    const finalRow = el('div', 'tw-chips')
    addView(finalRow, 'final', 'FINAL FRAME', 'The finished frame')
    view.appendChild(finalRow)
    view.appendChild(el('div', 'tw-note', 'SHADING · WHOLE FRAME'))
    const shadingRow = el('div', 'tw-chips')
    for (const entry of SHADING_VIEWS) addView(shadingRow, entry.id, entry.label, entry.tip)
    view.appendChild(shadingRow)
    const names = postViews().filter((name) => name !== 'final')
    if (names.length > 0) {
        view.appendChild(el('div', 'tw-note', 'POST CHAIN · WIPE'))
        const postRow = el('div', 'tw-chips')
        for (const name of names) addView(postRow, name, name.toUpperCase(), `Post chain view: ${name}`, true)
        view.appendChild(postRow)
    }
    X.split = makeSlider({
        label: 'WIPE',
        min: 0,
        max: 1,
        step: 0.005,
        value: ctx.u.xraySplit.value,
        digits: 2,
        onInput: (v) => {
            ctx.u.xraySplit.value = v
            syncSplit()
        },
    })
    X.split.row.style.marginTop = '4px'
    X.splitNote = el('div', 'tw-note', '')
    view.append(X.split.row, X.splitNote)

    // PRESETS
    const presets = panel.section('ONE CLICK · WHAT DOES IT ADD')
    const presetRow = el('div', 'tw-chips')
    for (const preset of PRESETS) {
        const chip = makeChip(preset.label, () => applyPreset(preset.id))
        chip.title = preset.tip
        X.presetChips.set(preset.id, chip)
        presetRow.appendChild(chip)
    }
    presets.appendChild(presetRow)

    // CULLING
    const cull = panel.section('GPU CULLING')
    const instancing = ctx.api.instancing
    const cullGrid = el('div', 'tw-grid2')
    // The URL may have set these before the panel existed.
    X.cull.freeze = makeSwitch({ label: 'FREEZE CULL', on: X.cull.frozen, onChange: (on) => setFreeze(on) })
    X.cull.tint = makeSwitch({
        label: 'LOD TINT',
        on: X.cull.tintOn,
        onChange: (on) => {
            setCullDebug(on, X.cull.ghostsOn)
            return on
        },
    })
    X.cull.ghosts = makeSwitch({
        label: 'GHOSTS',
        on: X.cull.ghostsOn,
        onChange: (on) => {
            setCullDebug(X.cull.tintOn, on)
            return on
        },
    })
    const fly = makeChip('FREE CAMERA', () => ctx.api.photomode?.enter?.(), 'P')
    fly.title = 'Enter photo mode: the sim holds and the camera flies free'
    const flyWrap = el('div', 'tw-swrow')
    flyWrap.appendChild(fly)
    X.cull.freeze.setDisabled(typeof instancing?.freeze !== 'function')
    X.cull.tint.setDisabled(typeof instancing?.setDebug !== 'function')
    X.cull.ghosts.setDisabled(typeof instancing?.setDebug !== 'function')
    cullGrid.append(X.cull.freeze.row, flyWrap, X.cull.tint.row, X.cull.ghosts.row)
    const stats = el('div', 'tw-stats')
    X.stats.inst = el('b', '', '–')
    X.stats.tris = el('b', '', '–')
    X.stats.lod = el('b', '', '–')
    X.stats.frame = el('b', '', '–')
    stats.append(
        el('span', '', 'VISIBLE'),
        X.stats.inst,
        el('span', '', 'TRIANGLES'),
        X.stats.tris,
        el('span', '', 'LOD 0·1·2·3'),
        X.stats.lod,
        el('span', '', 'FRAME'),
        X.stats.frame,
    )
    cull.append(cullGrid, stats)

    // POST CHAIN parts
    const parts = ctx.api.post?.parts
    if (Array.isArray(parts) && typeof ctx.api.post?.setEnabled === 'function') {
        const off = (ctx.params.get('postoff') ?? '').split(',')
        const chain = panel.section('POST CHAIN · PARTS')
        const partRow = el('div', 'tw-chips')
        for (const part of parts) {
            if (!X.partOn.has(part)) X.partOn.set(part, !off.includes(part))
            const chip = makeChip(part.replace(/([a-z])([A-Z])/g, '$1 $2'), () => {
                setPostPart(part, X.partOn.get(part) === false)
                markPreset('')
                refresh(true)
            })
            chip.classList.toggle('off', X.partOn.get(part) === false)
            chip.title = `Switch the ${part} stage of the post chain`
            X.partChips.set(part, chip)
            partRow.appendChild(chip)
        }
        chain.appendChild(partRow)
    }

    // TECHNIQUES
    const list = panel.section('TECHNIQUES')
    const style =
        'display:grid;grid-template-columns:22px 1fr auto;column-gap:8px;align-items:center;' +
        'padding:2px 0 2px;border-bottom:1px dotted rgba(95,225,255,0.1)'
    for (const entry of ctx.features?.list?.() ?? []) {
        const row = el('div', 'tw-feat')
        row.style.cssText = style
        const sw = makeSwitch({
            label: entry.label,
            onChange: (on) => {
                const result = setFeature(entry.id, on)
                markPreset('')
                refresh(true)
                return result
            },
        })
        // Only the button: the row lays the label out itself.
        const name = el('span', '', entry.label)
        name.style.cssText = 'color:#e6f8fd;white-space:nowrap;overflow:hidden;text-overflow:ellipsis'
        const meta = el('span', '', '')
        meta.style.cssText = 'font-size:9px;letter-spacing:0.1em;white-space:nowrap;text-align:right'
        const desc = el('div', '', entry.describe)
        desc.style.cssText =
            'grid-column:2 / 4;font-size:9px;line-height:1.3;letter-spacing:0.01em;color:#5d8796;' +
            'white-space:nowrap;overflow:hidden;text-overflow:ellipsis'
        // One line each keeps twenty techniques on one screen; the row opens to the full text under the cursor.
        row.addEventListener('mouseenter', () => {
            desc.style.whiteSpace = 'normal'
        })
        row.addEventListener('mouseleave', () => {
            desc.style.whiteSpace = 'nowrap'
        })
        row.title = entry.describe
        row.append(sw.button, name, meta, desc)
        list.appendChild(row)
        X.rows.push({ entry, sw, row, name, meta, desc, shown: '' })
    }

    for (const [id, chip] of X.viewChips) chip.classList.toggle('on', id === X.view)
    markPreset(X.preset)
    syncSplit()
}

const STATE_COLOR = { ok: '#5fe1ff', failed: '#ff5a4d', skipped: '#ffb347', off: '#4a6a76', pending: '#4a6a76' }

/** Bring the panel up to date with the registry and the counters. Writes the DOM only where something changed. */
function refresh(force) {
    const ctx = X.ctx
    if (!X.built) return
    for (const row of X.rows) {
        const entry = row.entry
        const can = switchable(entry)
        const on = featureOn(entry)
        // 'MUTED' is this panel's doing; the registry's own states say why a feature never ran.
        const muted = entry.state === 'ok' && !on
        const state = muted ? 'MUTED' : entry.state === 'off' ? 'NOT LOADED' : entry.state.toUpperCase()
        const key = `${state}|${can}|${on}|${entry.ms}|${entry.label}`
        if (!force && key === row.shown) continue
        row.shown = key
        row.sw.set(on)
        row.sw.setDisabled(!can)
        row.name.textContent = entry.label
        row.name.style.color = on || entry.id === 'xray' ? '#e6f8fd' : '#5d8796'
        const ms = entry.ms >= 1000 ? `${(entry.ms / 1000).toFixed(1)} s` : `${Math.round(entry.ms)} ms`
        row.meta.textContent = entry.state === 'off' || entry.state === 'pending' ? state : `${state} · ${ms}`
        row.meta.style.color = muted ? '#ffb347' : (STATE_COLOR[entry.state] ?? '#5d8796')
        const text = entry.error ? `${entry.describe} [${entry.error}]` : entry.describe
        if (row.desc.textContent !== text) {
            row.desc.textContent = text
            row.title = text
        }
    }

    const stats = ctx.api.instancing?.stats
    const info = ctx.renderer?.info?.render
    const shown = X.shownStats
    if (stats && (force || stats.visible !== shown.visible || stats.instances !== shown.instances)) {
        shown.visible = stats.visible
        shown.instances = stats.instances
        const share = stats.instances > 0 ? Math.round((stats.visible / stats.instances) * 100) : 0
        X.stats.inst.textContent = `${int(stats.visible)} of ${int(stats.instances)} · ${share}%`
        const lods = stats.perLod
        X.stats.lod.textContent = Array.isArray(lods) ? lods.map(int).join(' · ') : '–'
    }
    if (stats && (force || stats.trianglesSubmitted !== shown.tris)) {
        shown.tris = stats.trianglesSubmitted
        const mode = `${String(stats.mode ?? '').toUpperCase()}${stats.frozen ? ' · FROZEN' : ''}`
        X.stats.tris.textContent = `${big(stats.trianglesSubmitted)} of ${big(stats.trianglesUnculled)} · ${mode}`
    }
    if (info && (force || info.drawCalls !== shown.draws)) {
        shown.draws = info.drawCalls
        X.stats.frame.textContent = `${int(info.drawCalls)} draws · ${big(info.triangles)} tris`
    }
    if (stats && stats.frozen !== undefined && stats.frozen !== X.cull.frozen) {
        X.cull.frozen = stats.frozen === true
        X.cull.freeze?.set(X.cull.frozen)
    }
}

function setOpen(on) {
    const ctx = X.ctx
    X.open = on === true
    // A capture is judged as a picture: the instruments stay out unless the URL asks for them.
    const allowed = !ctx.capture || ctx.params.get('panel') === '1'
    if (X.open && allowed) buildContents(ctx)
    X.panel?.setOpen(X.open && allowed)
    if (X.open) {
        refresh(true)
        // The panel needs the cursor; a click on the view takes the mouse back.
        if (!ctx.capture) ctx.input?.exitLock?.()
    }
    syncSplit()
}

/** What the URL asked for, applied on the first frame so the post chain is there to hear it. */
function applyBoot(ctx) {
    const params = ctx.params
    const number = (name) => {
        const value = Number.parseFloat(params.get(name) ?? '')
        return Number.isFinite(value) ? value : null
    }
    const split = number('split')
    const asked = params.get('xray')
    if (asked) {
        const resolved = resolveView(asked)
        if (setView(asked)) {
            if (split !== null) setSplit(split)
            else if (resolved?.kind === 'post') setSplit(1)
        }
    } else if (split !== null && !params.get('postview')) {
        setSplit(split)
    }
    const preset = params.get('preset')
    if (preset && !applyPreset(preset)) ctx.toast?.(`X-ray: no preset named "${preset}"`, 'warn')
    if (params.get('freeze') === '1') setFreeze(true)
    if (params.get('tint') === '1') setCullDebug(true, params.get('ghosts') === '1')
    if (params.get('panel') === '1' && params.get('xraypanel') !== '0') setOpen(true)
}

export const feature = {
    id: 'xray',
    label: 'X-ray view',
    describe: 'X: debug views with a wipe line, a switch for every technique, frozen culling, one-click presets',

    async init(ctx) {
        X.ctx = ctx
        buildShell(ctx)
        // Shading reads this uniform from the first frame; everything else waits for the first update.
        const early = Number.parseInt(ctx.params.get('xray') ?? '', 10)
        if (SHADING_VIEWS.some((view) => view.n === early)) ctx.u.debugView.value = early

        if (!ctx.capture && ctx.input.mode === 'keys') {
            ctx.toast?.('X: X-ray view of every technique · P: photo mode and free camera', 'info')
        }

        ctx.api.xray = {
            get open() {
                return X.open
            },
            get view() {
                return X.view
            },
            setOpen,
            setView: (name) => setView(name),
            setSplit,
            applyPreset,
            presets: PRESETS.map((preset) => preset.id),
            shadingViews: SHADING_VIEWS.map((view) => view.id),
        }
    },

    update(ctx) {
        if (X.boot) {
            X.boot = false
            applyBoot(ctx)
        }
        if (ctx.input.pressed('KeyX')) setOpen(!X.open)
        if (X.open && ctx.time.frame % REFRESH_EVERY === 0) refresh(false)
    },
}
