// The feature registry (NOTES.md D5): every technique is a module loaded in a fixed order inside try/catch.
// A feature that fails to load, fails its init or keeps throwing in update is switched off with a toast, and the
// frame still renders.
//
//   ?only=world,shading   load only these ids        ?off=post,water   skip these ids
//   ?dev=name             also load src/dev/name.js (a preview harness), just before post

import { bootLine, bootStep, nextPaint } from './toast.js'

// Init order. Earlier features publish the APIs later ones build on (instancing and shading before world; post
// last so it sees every pass the others registered). The import() strings are literal so the bundler follows them.
const REGISTRY = [
    ['instancing', () => import('../render/instancing.js')],
    ['shading', () => import('../render/shading.js')],
    ['materials', () => import('../world/materials/index.js')],
    ['world', () => import('../world/build.js')],
    ['sky', () => import('../render/sky.js')],
    ['water', () => import('../sim/water.js')],
    ['particles', () => import('../sim/particles.js')],
    ['volumetrics', () => import('../render/volumetrics.js')],
    ['cloth', () => import('../sim/cloth.js')],
    ['destruct', () => import('../sim/destruct.js')],
    ['player', () => import('../game/player.js')],
    ['weapon', () => import('../game/weapon.js')],
    ['enemies', () => import('../game/enemies.js')],
    ['director', () => import('../game/director.js')],
    ['setpiece', () => import('../game/setpiece.js')],
    ['audio', () => import('../audio/audio.js')],
    ['hud', () => import('../ui/hud.js')],
    ['profiler', () => import('../ui/profiler.js')],
    ['diag', () => import('../ui/diag.js')],
    ['photomode', () => import('../ui/photomode.js')],
    ['touch', () => import('../ui/touch.js')],
    ['xray', () => import('../ui/xray.js')],
    ['post', () => import('../render/post.js')],
]

/** What the boot overlay calls each step. An id without an entry shows as itself. */
const STEP_NAMES = {
    instancing: 'the drawing system',
    shading: 'lighting',
    materials: 'concrete and metal',
    world: 'the pillar hall',
    sky: 'the storm sky',
    particles: 'rain and sparks',
    volumetrics: 'fog and light beams',
    weapon: 'the bolt gun',
    enemies: 'the searchlight drones',
    audio: 'sound',
    hud: 'the on-screen display',
    photomode: 'photo mode',
    touch: 'the touch controls',
    xray: 'the X-ray view',
    post: 'image effects, tested on your graphics chip',
}
/** Init blocks the page, so between steps the boot overlay gets a paint, at most this often. */
const PAINT_EVERY_MS = 50

export const FEATURE_IDS = REGISTRY.map(([id]) => id)

const MAX_UPDATE_ERRORS = 3
// Per-feature update times are smoothed over about twenty frames: browsers round the clock to 0.1 ms or worse.
const UPDATE_MS_KEEP = 0.95

const idList = (text) =>
    text
        ? text
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
        : null
const message = (error) => (error instanceof Error ? error.message : String(error))

/**
 * @typedef {object} FeatureEntry
 * @property {string} id
 * @property {string} label
 * @property {string} describe
 * @property {'pending' | 'ok' | 'failed' | 'skipped' | 'off'} state
 *     ok: running. failed: threw. skipped: a cap in `needs` is missing. off: excluded by ?only= or ?off=.
 * @property {boolean} ok        false only for 'failed'
 * @property {boolean} enabled   update runs and the X-ray toggle is on
 * @property {number} ms         load + init time
 * @property {string | null} error
 * @property {object | null} feature  the module's `feature` export
 * @property {number} updateMs      smoothed milliseconds spent in update() per frame (0 with no update)
 * @property {number} updateLastMs  the same for the last frame only
 */

export function createFeatures(ctx) {
    const only = idList(ctx.params.get('only'))
    const off = idList(ctx.params.get('off')) ?? []

    // ?dev=name loads src/dev/name.js as an extra feature just before post: a preview harness for one module.
    const devModules = import.meta.glob('../dev/*.js')
    const registry = [...REGISTRY]
    for (const name of idList(ctx.params.get('dev')) ?? []) {
        const load = devModules[`../dev/${name}.js`]
        if (load) registry.splice(registry.length - 1, 0, [`dev:${name}`, load])
        else ctx.toast(`No dev feature src/dev/${name}.js`, 'warn')
    }

    /** @type {FeatureEntry[]} */
    const entries = registry.map(([id]) => ({
        id,
        label: id,
        describe: '',
        state: 'pending',
        ok: true,
        enabled: false,
        ms: 0,
        error: null,
        feature: null,
        updateErrors: 0,
        updateMs: 0, // smoothed cost of this feature's update(), for the profiler
        updateLastMs: 0,
    }))
    const byId = new Map(entries.map((entry) => [entry.id, entry]))
    /** Entries with an update function, in init order: the per-frame loop walks this and nothing else. */
    const updating = []
    /**
     * Wall-clock timing of the update loop, for the profiler only (nothing in the sim reads it). startMs is when
     * this frame's update() began, which the profiler uses as the start of the frame's CPU work.
     */
    const timing = { startMs: 0, updateMs: 0, smoothedUpdateMs: 0 }

    function fail(entry, error, phase) {
        entry.state = 'failed'
        entry.ok = false
        entry.enabled = false
        entry.error = `${phase}: ${message(error)}`
        console.error(`[feature:${entry.id}] ${phase} failed`, error)
        ctx.toast(`${entry.label} is off: ${phase} failed (${message(error)})`, 'error')
        ctx.events.emit('feature:failed', { id: entry.id, error })
    }

    async function loadOne(entry, load) {
        if (!entry.id.startsWith('dev:') && ((only && !only.includes(entry.id)) || off.includes(entry.id))) {
            entry.state = 'off'
            return
        }
        bootLine(entry.id, 'loading')
        // Wall clock, for the boot report only.
        const startMs = performance.now()

        // What a failing init may have left behind is taken back out: scene children, API slots, the frame hook.
        const childrenBefore = ctx.scene.children.slice()
        const apiBefore = { ...ctx.api }
        const renderFrameBefore = ctx.renderFrame

        try {
            const module = await load()
            const feature = module.feature
            if (!feature || typeof feature.init !== 'function') throw new Error('module has no feature.init')
            entry.feature = feature
            entry.label = feature.label ?? entry.id
            entry.describe = feature.describe ?? ''

            const missing = Object.keys(feature.needs ?? {}).filter((cap) => feature.needs[cap] && !ctx.caps[cap])
            if (missing.length > 0) {
                entry.state = 'skipped'
                entry.error = `needs ${missing.join(', ')}`
                ctx.toast(`${entry.label} skipped: this device has no ${missing.join(', ')}`, 'warn')
                bootLine(entry.id, 'skipped', entry.error)
                return
            }

            await feature.init(ctx)
            entry.state = 'ok'
            entry.enabled = true
            if (typeof feature.update === 'function') updating.push(entry)
        } catch (error) {
            for (const child of ctx.scene.children.slice()) {
                if (!childrenBefore.includes(child)) ctx.scene.remove(child)
            }
            for (const key of Object.keys(ctx.api)) {
                if (!(key in apiBefore)) delete ctx.api[key]
            }
            Object.assign(ctx.api, apiBefore)
            ctx.renderFrame = renderFrameBefore
            fail(entry, error, entry.feature ? 'init' : 'load')
        } finally {
            entry.ms = Math.round((performance.now() - startMs) * 10) / 10
            if (entry.state === 'ok') bootLine(entry.id, 'ok', `${Math.round(entry.ms)} ms`)
            if (entry.state === 'failed') bootLine(entry.id, 'failed', entry.error ?? 'failed')
        }
    }

    return {
        /** Load and init every feature in order. Never throws; failures are recorded on the entries. */
        async loadAll() {
            for (const unknown of [...(only ?? []), ...off].filter((id) => !byId.has(id))) {
                ctx.toast(`Unknown feature id "${unknown}" in the URL`, 'warn')
            }
            let paintedMs = -Infinity
            for (let i = 0; i < registry.length; i++) {
                const { id } = entries[i]
                bootStep(`Step ${i + 1} of ${registry.length}: ${STEP_NAMES[id] ?? id}`, i, registry.length)
                // post is the step that waits longest on the GPU: its name must be on screen before it starts.
                if (!ctx.capture && (id === 'post' || performance.now() - paintedMs > PAINT_EVERY_MS)) {
                    await nextPaint()
                    paintedMs = performance.now()
                }
                await loadOne(entries[i], registry[i][1])
            }
        },

        /** Per frame, in init order. A feature that throws three times is switched off; the others carry on. */
        update(dt) {
            // One clock read per feature: each update is timed from the end of the one before it. Costs well
            // under a microsecond a feature and allocates nothing.
            let lastMs = performance.now()
            timing.startMs = lastMs
            for (let i = 0; i < updating.length; i++) {
                const entry = updating[i]
                if (!entry.enabled) {
                    entry.updateLastMs = 0
                    entry.updateMs *= UPDATE_MS_KEEP
                    continue
                }
                try {
                    entry.feature.update(ctx, dt)
                } catch (error) {
                    entry.updateErrors++
                    if (entry.updateErrors >= MAX_UPDATE_ERRORS) fail(entry, error, 'update')
                    else console.error(`[feature:${entry.id}] update threw (${entry.updateErrors})`, error)
                }
                const nowMs = performance.now()
                entry.updateLastMs = nowMs - lastMs
                entry.updateMs = entry.updateMs * UPDATE_MS_KEEP + entry.updateLastMs * (1 - UPDATE_MS_KEEP)
                lastMs = nowMs
            }
            timing.updateMs = lastMs - timing.startMs
            timing.smoothedUpdateMs = timing.smoothedUpdateMs * UPDATE_MS_KEEP + timing.updateMs * (1 - UPDATE_MS_KEEP)
        },

        /** { startMs, updateMs, smoothedUpdateMs } of the update loop (a live object: read, do not write). */
        timing,

        /** Every entry in init order (live objects: read, do not write). For the X-ray panel and the profiler. */
        list: () => entries,

        get: (id) => byId.get(id) ?? null,

        /** The X-ray toggle. Returns the new enabled state (a failed or absent feature stays off). */
        setEnabled(id, on) {
            const entry = byId.get(id)
            if (!entry || entry.state !== 'ok') return false
            try {
                entry.feature.setEnabled?.(on)
                entry.enabled = on
            } catch (error) {
                fail(entry, error, 'setEnabled')
            }
            return entry.enabled
        },
    }
}
