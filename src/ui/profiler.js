// The in-game profiler and the automatic scaler's hands.
//
// Overlay (backquote or F3, or ?profiler=1): a frame-time graph of the last 240 frames with the budget line, CPU
// and GPU milliseconds, draw calls and triangles, instance and particle counts, the render scale, the tier, the
// backend, HDR, what the scaler is doing and the most expensive feature updates. While it is open, keys 0, 1, 2,
// 3 reload the page on the phone, low, high and ultra tier.
//
// Auto scaling: the decisions are the pure scalerStep() in core/tiers.js (tested in node); this file measures
// the frame, feeds it, and applies the result: ctx.renderScale, then the ladder of feature cuts, then a soft tier
// demotion. It never acts in capture mode, in photo mode, with ?autoscale=0 or when ?scale= pins the scale.
//
// Measuring uses the wall clock on purpose (this is the one module whose subject is real time); nothing here
// feeds the simulation. The per-frame path allocates nothing; the text is rebuilt four times a second and only
// while the overlay is open.
//
// URL: profiler=1 (open at boot), autoscale=0, fps=N (budget, default the tier's targetFps).

import { createScaler, SCALER_STEP, scalerLadder, scalerStep, TIER_KEYS, TIER_ORDER, TIERS } from '../core/tiers.js'

const GRAPH_FRAMES = 240
const GRAPH_W = 240 // CSS pixels: one per frame
const GRAPH_H = 54
const TEXT_EVERY_MS = 250
const GPU_EVERY_FRAMES = 6 // resolve timestamp queries this often: a readback, not something to do every frame
const TOP_FEATURES = 6
// At full scale with the GPU busy for under this much of the budget, for this long: suggest the tier above.
const HEADROOM_GPU = 0.3
const HEADROOM_AFTER_S = 20
const SMOOTH = 0.1 // weight of the newest frame in the displayed averages
const COMMON_HZ = [24, 30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 180, 240, 360]
const STEP_LABELS = {
    'post:ssgi': 'screen-space GI off',
    'post:ssr': 'screen-space reflections off',
    'post:gtao': 'ambient occlusion off',
    'post:halation': 'halation off',
    'post:streak': 'lens streaks off',
    'post:lite': 'lens streaks off, less bloom',
    'post:bare': 'edge smoothing off',
    'fog:0.66': 'fog march at two thirds of its steps',
    'fog:0.5': 'fog march at half its steps',
}

const COLOR = { ok: '#3aa583', late: '#e8b04a', bad: '#ef5d5d', line: '#e9f4f7', dim: 'rgba(160,200,215,0.35)' }

const fix = (value, digits = 1) => (value >= 0 && Number.isFinite(value) ? value.toFixed(digits) : '--')
const pad = (text, width) => String(text).padStart(width)
function count(value) {
    if (!(value >= 0)) return '--'
    if (value >= 1e6) return `${(value / 1e6).toFixed(2)} M`
    if (value >= 1e4) return `${(value / 1e3).toFixed(0)} k`
    return String(Math.round(value))
}
function nearestHz(ms) {
    let best = COMMON_HZ[0]
    for (let i = 1; i < COMMON_HZ.length; i++) {
        if (Math.abs(1000 / COMMON_HZ[i] - ms) < Math.abs(1000 / best - ms)) best = COMMON_HZ[i]
    }
    return best
}

function buildPanel(host) {
    const root = document.createElement('div')
    root.id = 'profiler'
    root.style.cssText =
        'position:absolute;top:10px;right:10px;padding:6px 7px 5px;display:none;pointer-events:none;' +
        'background:rgba(5,9,13,0.8);border:1px solid rgba(120,200,220,0.28);border-radius:3px;' +
        'color:#cfe3ea;font:10px/1.38 ui-monospace,"SF Mono",Menlo,Consolas,"DejaVu Sans Mono",monospace;' +
        'font-variant-numeric:tabular-nums;text-shadow:0 1px 0 #000;z-index:20;'
    const graph = document.createElement('canvas')
    const ratio = Math.min(2, Math.max(1, Math.round(window.devicePixelRatio || 1)))
    graph.width = GRAPH_W * ratio
    graph.height = GRAPH_H * ratio
    graph.style.cssText = `display:block;width:${GRAPH_W}px;height:${GRAPH_H}px;margin-bottom:4px;`
    const text = document.createElement('pre')
    text.style.cssText = `margin:0;font:inherit;white-space:pre;min-width:${GRAPH_W}px;`
    root.append(graph, text)
    host.append(root)
    const g = graph.getContext('2d', { alpha: true })
    if (g) g.scale(ratio, ratio)
    return { root, graph, g, text }
}

export const feature = {
    id: 'profiler',
    label: 'Profiler',
    describe: 'Frame, GPU and per-feature timings, and automatic scaling that holds the frame budget',

    async init(ctx) {
        const { renderer, params, tier } = ctx
        const fpsParam = Number.parseFloat(params.get('fps') ?? '')
        const targetFps = fpsParam >= 10 && fpsParam <= 480 ? fpsParam : (tier.targetFps ?? 60)
        const budgetMs = 1000 / targetFps

        const scaleMin = Math.min(tier.renderScaleMin ?? 0.5, ctx.renderScale)
        const scaleMax = Math.max(tier.renderScaleMax ?? 1, ctx.renderScale)
        const scaler = createScaler({
            scale: ctx.renderScale,
            min: scaleMin,
            max: scaleMax,
            ladder: scalerLadder(tier.name),
        })
        const scalePinned = Number.isFinite(Number.parseFloat(params.get('scale') ?? ''))
        const auto = !ctx.capture && !scalePinned && params.get('autoscale') !== '0'
        const autoOffWhy = ctx.capture ? 'capture' : scalePinned ? '?scale=' : 'autoscale=0'

        /** Live numbers, mutated in place every frame: read them, do not keep copies of the object's fields. */
        const stats = {
            frameMs: 0, // smoothed wall time between frames
            lastFrameMs: 0,
            fps: 0,
            cpuMs: -1, // update + render submission on the main thread, smoothed; -1 until measured
            updateMs: 0, // the feature update loop's share of that
            gpuMs: -1, // render + compute passes from timestamp queries; -1 when there are none
            gpuRenderMs: -1,
            gpuComputeMs: -1,
            drawCalls: 0,
            triangles: 0, // what renderer.info saw: indirect draws are not in it
            computeCalls: 0,
            instances: 0,
            instancesVisible: 0,
            instanceTriangles: 0, // triangles the instancing feature submitted (its indirect draws included)
            particles: 0,
            renderScale: ctx.renderScale,
            budgetMs,
            refreshHz: 0, // estimated from the fastest sustained frame interval; 0 until known
            load: 0,
            ladderStep: 0,
            auto,
        }

        const history = new Float32Array(GRAPH_FRAMES)
        let head = 0
        let frames = 0
        let lastNowMs = -1
        let lastTextMs = -1e9
        let fastestMs = 0
        let visible = false
        let panel = null

        // --- GPU time ---------------------------------------------------------------------------------------------
        let gpuOn = ctx.caps.timestamp === true && typeof renderer.resolveTimestampsAsync === 'function'
        let renderPending = false
        let computePending = false
        let gpuMisses = 0
        const gpuMiss = () => {
            // The WebGL 2 backend resolves to undefined without its timer extension: give up quietly.
            if (++gpuMisses > 3 && stats.gpuRenderMs < 0) gpuOn = false
        }
        const onRenderMs = (ms) => {
            renderPending = false
            if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
                stats.gpuRenderMs = stats.gpuRenderMs < 0 ? ms : stats.gpuRenderMs + (ms - stats.gpuRenderMs) * 0.3
            } else gpuMiss()
        }
        const onComputeMs = (ms) => {
            computePending = false
            if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
                stats.gpuComputeMs = stats.gpuComputeMs < 0 ? ms : stats.gpuComputeMs + (ms - stats.gpuComputeMs) * 0.3
            }
        }
        const onGpuFail = () => {
            renderPending = false
            computePending = false
            gpuOn = false
        }
        function pollGpu() {
            if (!renderPending) {
                renderPending = true
                renderer.resolveTimestampsAsync('render').then(onRenderMs, onGpuFail)
            }
            if (!computePending && renderer.info.compute.frameCalls > 0) {
                computePending = true
                renderer.resolveTimestampsAsync('compute').then(onComputeMs, onGpuFail)
            }
        }

        // --- CPU time: a microtask queued during update runs right after the frame callback returns, which is
        // after the render was submitted. Measured from the start of the registry's update loop.
        let frameStartMs = 0
        const endOfFrame = () => {
            const ms = performance.now() - frameStartMs
            if (!(ms >= 0) || ms > 1000) return
            stats.cpuMs = stats.cpuMs < 0 ? ms : stats.cpuMs + (ms - stats.cpuMs) * SMOOTH
        }

        // --- The ladder: what each step does to the running demo ---------------------------------------------------
        let fogBaseSteps = 0
        function setFogSteps(steps) {
            const uniform = ctx.api.volumetrics?.params?.steps
            if (!uniform || typeof uniform.value !== 'number') return false
            if (fogBaseSteps === 0) fogBaseSteps = uniform.value
            const next = Math.max(Math.min(6, tier.fogSteps - 2), Math.round(steps(fogBaseSteps)))
            if (next >= uniform.value) return false
            uniform.value = next
            return true
        }
        function applyStep(id) {
            const [kind, arg] = id.split(':')
            if (kind === 'post') {
                const post = ctx.api.post
                if (arg === 'lite' || arg === 'bare') {
                    if (typeof post?.setQuality !== 'function') return false
                    post.setQuality(arg)
                    return true
                }
                if (typeof post?.setEnabled !== 'function' || !post.parts?.includes?.(arg)) return false
                post.setEnabled(arg, false)
                return true
            }
            if (kind === 'fog') {
                const fraction = Number.parseFloat(arg)
                return setFogSteps((base) => base * fraction)
            }
            if (kind === 'tier') {
                // Soft demotion: what can change under a running frame does (the scale floor, the fog march, and
                // whatever listens to 'tier'); pools, shadow maps and the post graph need the reload.
                const lower = TIERS[arg]
                if (!lower || lower.level >= tier.level) return false
                scaler.min = Math.min(scaler.min, lower.renderScaleMin)
                setFogSteps(() => lower.fogSteps)
                ctx.events.emit('tier', {
                    name: lower.name,
                    level: lower.level,
                    from: tier.name,
                    live: true,
                    tier: { ...lower }, // a copy: the table itself is not for mutating
                })
                const key = TIER_KEYS.indexOf(lower.name)
                ctx.toast(
                    `Still over the ${Math.round(targetFps)} fps budget on ${tier.name}: ` +
                        `${reloadHow(key)} to reload on the ${lower.name} tier.`,
                    'warn',
                )
                return true
            }
            return false
        }
        /** The scaler advanced one step; steps whose feature is absent are passed over at once. */
        function takeStep() {
            for (;;) {
                const id = scaler.ladder[scaler.step - 1]
                let applied = false
                try {
                    applied = applyStep(id)
                } catch (error) {
                    console.error(`[profiler] ladder step ${id} failed`, error)
                }
                if (applied) {
                    if (STEP_LABELS[id]) ctx.toast(`Holding ${Math.round(targetFps)} fps: ${STEP_LABELS[id]}.`, 'info')
                    return
                }
                if (scaler.step >= scaler.ladder.length) return
                scaler.step++
            }
        }

        // --- The other direction: detection is conservative, so say when the tier above would fit. Only GPU time
        // can show that (vsync hides headroom in the frame time), and only a reload can apply it.
        const above = tier.name === 'phone' ? undefined : TIERS[TIER_ORDER[tier.level + 1]]
        let canPromote = auto && above !== undefined && tier.detected !== 'override' && ctx.backend === 'webgpu'
        let headroomS = 0
        const reloadHow = (key) =>
            ctx.input?.mode === 'keys' ? `open the profiler (\`) and press ${key}` : 'pause and tap its button'

        function watchHeadroom(frameMs) {
            const roomy =
                scaler.step === 0 &&
                scaler.scale >= scaler.max - 1e-6 &&
                stats.gpuMs > 0.2 &&
                stats.gpuMs < budgetMs * HEADROOM_GPU &&
                stats.cpuMs < budgetMs * 0.5
            headroomS = roomy ? headroomS + frameMs / 1000 : 0
            if (headroomS < HEADROOM_AFTER_S) return
            canPromote = false
            ctx.toast(
                `This GPU has room to spare on ${tier.name}: ` +
                    `${reloadHow(tier.level + 2)} to reload on the ${above.name} tier.`,
                'info',
            )
        }

        // --- Overlay ----------------------------------------------------------------------------------------------
        let besidePhotoPanel = false
        function show(on) {
            visible = on === true
            if (visible && !panel) panel = buildPanel(ctx.ui ?? document.body)
            if (panel) panel.root.style.display = visible ? 'block' : 'none'
            lastTextMs = -1e9
        }

        function drawGraph() {
            const g = panel.g
            if (!g) return
            const fullMs = budgetMs * 3
            g.clearRect(0, 0, GRAPH_W, GRAPH_H)
            g.fillStyle = 'rgba(255,255,255,0.04)'
            g.fillRect(0, 0, GRAPH_W, GRAPH_H)
            let color = ''
            for (let i = 0; i < GRAPH_FRAMES; i++) {
                const ms = history[(head + i) % GRAPH_FRAMES]
                if (ms <= 0) continue
                const next = ms <= budgetMs * 1.12 ? COLOR.ok : ms <= budgetMs * 2.05 ? COLOR.late : COLOR.bad
                if (next !== color) {
                    color = next
                    g.fillStyle = color
                }
                const h = Math.min(GRAPH_H, (ms / fullMs) * GRAPH_H)
                g.fillRect(i, GRAPH_H - h, 1, h)
            }
            // The budget, and the display's own refresh interval where that is a different line.
            const budgetY = Math.round(GRAPH_H - (budgetMs / fullMs) * GRAPH_H) + 0.5
            g.fillStyle = COLOR.line
            g.fillRect(0, budgetY, GRAPH_W, 1)
            if (stats.refreshHz > 0 && Math.abs(1000 / stats.refreshHz - budgetMs) > budgetMs * 0.1) {
                const refreshY = Math.round(GRAPH_H - (1000 / stats.refreshHz / fullMs) * GRAPH_H) + 0.5
                g.fillStyle = COLOR.dim
                g.fillRect(0, refreshY, GRAPH_W, 1)
            }
        }

        const order = []
        function drawText() {
            const info = renderer.info
            const canvas = renderer.domElement
            const lines = []
            lines.push(
                `frame ${pad(fix(stats.frameMs), 6)} ms ${pad(fix(stats.fps, 0), 4)} fps  budget ${fix(budgetMs)}`,
                `cpu   ${pad(fix(stats.cpuMs), 6)} ms  update ${fix(stats.updateMs, 2)} ms`,
            )
            if (stats.gpuMs >= 0) {
                lines.push(
                    `gpu   ${pad(fix(stats.gpuMs), 6)} ms  render ${fix(stats.gpuRenderMs)}` +
                        (stats.gpuComputeMs >= 0 ? `  comp ${fix(stats.gpuComputeMs, 2)}` : ''),
                )
            } else lines.push(`gpu       -- ms  ${gpuOn ? 'waiting for timestamps' : 'no timestamp queries'}`)

            const instancing = ctx.api.instancing?.stats
            lines.push(
                `draws ${pad(count(stats.drawCalls), 6)}  tris ${count(stats.triangles)}  ` +
                    `compute ${info.compute.frameCalls}`,
            )
            if (instancing) {
                // Indirect draws carry their counts on the GPU, so renderer.info cannot add them to "tris".
                const indirect = instancing.mode === 'gpu'
                lines.push(
                    `inst  ${pad(count(stats.instancesVisible), 6)} of ${count(stats.instances)}  ` +
                        `${indirect ? '+' : ''}${count(stats.instanceTriangles)} tris ` +
                        (indirect ? 'indirect' : 'cpu cull'),
                )
            }
            lines.push(
                `parts ${pad(count(stats.particles), 6)}  display ${stats.refreshHz > 0 ? stats.refreshHz : '--'} Hz`,
                `scale ${pad(fix(ctx.renderScale, 2), 6)} [${fix(scaler.min, 2)}-${fix(scaler.max, 2)}]  ` +
                    `${canvas.width}x${canvas.height}`,
            )
            let hdr = ctx.caps.hdr ? 'HDR' : 'SDR'
            let aa = ''
            try {
                const post = ctx.api.post?.info
                if (post) {
                    if (post.hdr === true) hdr = `HDR ${fix(post.peak, 0)}`
                    if (post.aa) aa = `  ${post.aa}`
                }
            } catch {
                // post is mid-rebuild: the next refresh will have it
            }
            lines.push(`tier  ${tier.name} (${tier.detected ?? 'set'})  ${ctx.backend}  ${hdr}${aa}`)
            lines.push(
                auto
                    ? `auto  ${scaler.reason}  load ${fix(scaler.load, 2)}  cut ${scaler.step}/${scaler.ladder.length}`
                    : `auto  off (${autoOffWhy})`,
            )

            // The most expensive feature updates, by smoothed time (a tiny insertion sort over ~20 entries).
            const entries = ctx.features?.list?.() ?? []
            order.length = 0
            for (let i = 0; i < entries.length; i++) {
                if (entries[i].state !== 'ok' || !(entries[i].updateMs > 0)) continue
                let at = order.length
                while (at > 0 && order[at - 1].updateMs < entries[i].updateMs) at--
                order.splice(at, 0, entries[i])
            }
            let row = 'upd  '
            for (let i = 0; i < Math.min(TOP_FEATURES, order.length); i++) {
                const cell = ` ${order[i].id} ${fix(order[i].updateMs, 2)}`
                if (row.length + cell.length > 40) {
                    lines.push(row)
                    row = '     '
                }
                row += cell
            }
            if (row.trim().length > 3) lines.push(row)
            let failed = 0
            for (let i = 0; i < entries.length; i++) if (entries[i].state === 'failed') failed++
            if (failed > 0) lines.push(`${failed} feature${failed > 1 ? 's' : ''} failed (see toasts)`)
            if (!ctx.capture) lines.push('` hide   1 low  2 high  3 ultra (reload)')
            panel.text.textContent = lines.join('\n')
        }

        function onKeyDown(event) {
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return
            if (event.code === 'Backquote' || event.code === 'F3') {
                event.preventDefault() // F3 is the browser's find-next
                if (!event.repeat) show(!visible)
                return
            }
            const name = event.code.startsWith('Digit') ? TIER_KEYS[event.code.slice(5)] : undefined
            // Only while the overlay is open, so the digits stay free for the game the rest of the time.
            if (!name || !visible || ctx.capture || event.repeat) return
            if (event.ctrlKey || event.metaKey || event.altKey) return
            if (name === tier.name && params.get('tier') === name) return
            const next = new URLSearchParams(location.search)
            next.set('tier', name)
            location.search = next.toString()
        }
        window.addEventListener('keydown', onKeyDown)

        this.state = {
            /** Called by update(): one frame of measuring, scaling and drawing. */
            frame(dt) {
                const nowMs = performance.now()
                const frameMs = lastNowMs < 0 ? 0 : nowMs - lastNowMs
                lastNowMs = nowMs
                frames++

                const timing = ctx.features?.timing
                frameStartMs = timing ? timing.startMs : nowMs
                queueMicrotask(endOfFrame)
                if (timing) stats.updateMs = timing.smoothedUpdateMs

                if (frameMs > 0) {
                    stats.lastFrameMs = frameMs
                    history[head] = frameMs
                    head = (head + 1) % GRAPH_FRAMES
                    // Frames longer than this are pauses (a hidden tab), not frames to average.
                    if (frameMs < 5000) {
                        stats.frameMs =
                            stats.frameMs <= 0 ? frameMs : stats.frameMs + (frameMs - stats.frameMs) * SMOOTH
                        stats.fps = 1000 / stats.frameMs
                        // The fastest sustained interval is the display's refresh (or the best this machine does).
                        if (fastestMs <= 0 || stats.frameMs < fastestMs) fastestMs = stats.frameMs
                        else fastestMs += (stats.frameMs - fastestMs) * 0.0005
                        if (frames > 30) stats.refreshHz = nearestHz(fastestMs)
                    }
                }

                // renderer.info still holds the previous frame here: main.js resets it just before the render.
                const info = renderer.info
                stats.drawCalls = info.render.drawCalls
                stats.triangles = info.render.triangles
                stats.computeCalls = info.compute.frameCalls
                const instancing = ctx.api.instancing?.stats
                if (instancing) {
                    stats.instances = instancing.instances ?? 0
                    stats.instancesVisible = instancing.visible ?? 0
                    stats.instanceTriangles = instancing.trianglesSubmitted ?? 0
                }
                const particleStats = ctx.api.particles?.stats
                const particles = typeof particleStats === 'function' ? particleStats() : particleStats
                if (particles) {
                    stats.particles =
                        (particles.rain ?? 0) +
                        (particles.fx ?? 0) +
                        (particles.debris ?? 0) +
                        (particles.mist ?? 0) +
                        (particles.drips ?? 0)
                }

                if (gpuOn && (frames % GPU_EVERY_FRAMES === 0 || frames === 2)) pollGpu()
                stats.gpuMs = stats.gpuRenderMs < 0 ? -1 : stats.gpuRenderMs + Math.max(0, stats.gpuComputeMs)

                if (auto) {
                    const paused = dt === 0 || (ctx.time.scale ?? 1) !== 1 || ctx.api.photomode?.active === true
                    const hold = paused || document.hidden
                    const action = scalerStep(scaler, frameMs, budgetMs, stats.cpuMs, stats.gpuMs, hold)
                    if (action === SCALER_STEP) takeStep()
                    // The scaler owns the scale while the game runs; photo mode may borrow it while paused.
                    if (!hold && ctx.renderScale !== scaler.scale) ctx.renderScale = scaler.scale
                    stats.load = scaler.load
                    stats.ladderStep = scaler.step
                    if (canPromote && !hold) watchHeadroom(frameMs)
                }
                stats.renderScale = ctx.renderScale

                if (!visible) return
                // The photo panel owns the top right corner while photo mode is on: stand to its left.
                const photo = ctx.api.photomode?.active === true
                if (photo !== besidePhotoPanel) {
                    besidePhotoPanel = photo
                    panel.root.style.right = photo ? 'calc(min(304px, 50% - 18px) + 22px)' : '10px'
                }
                drawGraph()
                if (ctx.capture || nowMs - lastTextMs >= TEXT_EVERY_MS) {
                    lastTextMs = nowMs
                    drawText()
                }
            },
            /** The X-ray toggle: off hides the panel (update stops with it), on brings back what was showing. */
            setEnabled(on) {
                if (panel) panel.root.style.display = on && visible ? 'block' : 'none'
                lastNowMs = -1
            },
            dispose() {
                window.removeEventListener('keydown', onKeyDown)
                panel?.root.remove()
            },
        }

        ctx.api.profiler = {
            show,
            toggle: () => show(!visible),
            get visible() {
                return visible
            },
            stats,
            /** The scaler's live state (core/tiers.js createScaler): scale, min, max, step, ladder, reason. */
            scaler,
            /** The graph's ring of frame times in ms (0 = empty), for tools and the preview harness. */
            history,
            budgetMs,
        }

        if (params.get('profiler') === '1') show(true)
    },

    update(ctx, dt) {
        this.state?.frame(dt)
    },

    /** Off: the overlay hides, and measuring and scaling stop because the registry stops calling update. */
    setEnabled(on) {
        this.state?.setEnabled(on)
    },
}
