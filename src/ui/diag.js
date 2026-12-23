// The report on screen: what is running, how fast, and everything that went wrong, with a button that copies it.
// Hidden in play. It opens with a long press on the pause button of the touch controls, from the pause panel, or
// with ?diag=1, because a phone has no console and someone has to be able to say what they saw.

import { copyText } from '../core/report.js'

const REFRESH_MS = 500
const FRAME_SAMPLES = 120

const STYLE = `
.tw-diag { position: fixed; z-index: 40; display: none; flex-direction: column; box-sizing: border-box;
    left: max(8px, env(safe-area-inset-left)); right: max(8px, env(safe-area-inset-right));
    top: max(8px, env(safe-area-inset-top)); bottom: max(8px, env(safe-area-inset-bottom));
    max-width: 760px; margin: auto; padding: 10px 12px; gap: 8px; pointer-events: auto;
    color: #cfe3ea; background: rgba(4, 9, 13, 0.94); border: 1px solid rgba(95, 225, 255, 0.35);
    font: 11px/1.45 ui-monospace, 'SF Mono', Menlo, Consolas, monospace; }
.tw-diag.on { display: flex; }
.tw-diag pre { flex: 1; min-height: 0; margin: 0; overflow: auto; font: inherit; white-space: pre-wrap;
    overflow-wrap: anywhere; user-select: text; -webkit-user-select: text; -webkit-touch-callout: default;
    touch-action: pan-y; }
.tw-diag div { display: flex; gap: 8px; }
.tw-diag button { flex: 1; min-height: 44px; font: inherit; font-size: 12px; color: #5fe1ff; border-radius: 0;
    background: rgba(95, 225, 255, 0.07); border: 1px solid rgba(95, 225, 255, 0.45); touch-action: manipulation; }
`

/** Percentile p (0..1) of the first n values of a sorted array. */
const at = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]

export const feature = {
    id: 'diag',
    label: 'Report',
    describe: 'What is running and what went wrong, as text to copy: long press on pause, or ?diag=1',

    async init(ctx) {
        const { report, tier, renderer, health } = ctx
        const frames = new Float32Array(FRAME_SAMPLES)
        let frameCount = 0
        let root = null
        let pre = null
        let shownMs = -Infinity

        // --- the facts behind the report ---------------------------------------------------------------------
        report.facts('running', () => {
            const canvas = renderer.domElement
            const out = [
                `tier ${tier.name} (${tier.detected}), backend ${ctx.backend}, ` +
                    `${ctx.caps.compute ? 'compute' : 'no compute'}, ${ctx.caps.timestamp ? 'gpu timer' : 'no gpu timer'}`,
                `scale ${ctx.renderScale.toFixed(2)} of canvas ${canvas.width}x${canvas.height}, shown at ` +
                    `${canvas.clientWidth}x${canvas.clientHeight}`,
            ]
            const profiler = ctx.api.profiler
            const n = Math.min(frameCount, FRAME_SAMPLES)
            if (n > 0) {
                const sorted = Array.from(frames.subarray(0, n)).sort((a, b) => a - b)
                out.push(
                    `frame ms: median ${at(sorted, 0.5).toFixed(1)}, worst 5% ${at(sorted, 0.95).toFixed(1)}, ` +
                        `longest ${at(sorted, 1).toFixed(0)} (last ${n} frames)`,
                )
            }
            if (profiler) {
                const { stats, scaler } = profiler
                out.push(
                    `budget ${stats.budgetMs.toFixed(1)} ms, cpu ${stats.cpuMs.toFixed(1)}, gpu ` +
                        `${stats.gpuMs < 0 ? 'unknown' : stats.gpuMs.toFixed(1)}, scaler: ${scaler.reason}, ` +
                        `cuts ${scaler.step}/${scaler.ladder.length}`,
                    `draws ${stats.drawCalls}, triangles ${Math.round(stats.triangles / 1000)} k`,
                )
            }
            const memory = renderer.info.memory
            if (memory.total) {
                const mb = (bytes) => (bytes / 2 ** 20).toFixed(0)
                out.push(`gpu memory about ${mb(memory.total)} MB, textures ${mb(memory.texturesSize)} MB`)
            }
            return out
        })
        report.facts('features', () => {
            const all = ctx.features?.list() ?? []
            const odd = all.filter((entry) => entry.state === 'failed' || entry.state === 'skipped')
            const off = all.filter((entry) => entry.state === 'off').map((entry) => entry.id)
            const out = odd.map((entry) => `${entry.id} ${entry.state}: ${entry.error}`)
            if (off.length > 0) out.push(`off by ?only= or ?off=: ${off.join(' ')}`)
            return out.length > 0 ? out : 'all ok'
        })
        report.facts('gpu', () => {
            const post = ctx.api.post?.info
            return (
                `${health.gpuErrors} gpu errors, ${health.threeErrors} renderer errors, ` +
                `${health.renderFailures} failed frames${health.deviceLost ? ', DEVICE LOST' : ''}` +
                (post ? `, post ${post.safe ? 'SAFE CHAIN' : 'full'}, skipped ${post.skipped.join(' ') || 'none'}` : '')
            )
        })

        // --- the panel -----------------------------------------------------------------------------------------
        function build() {
            const style = document.createElement('style')
            style.textContent = STYLE
            root = document.createElement('section')
            root.className = 'tw-diag'
            root.setAttribute('aria-label', 'Report')
            pre = document.createElement('pre')
            const row = document.createElement('div')
            const button = (label, act) => {
                const node = document.createElement('button')
                node.type = 'button'
                node.textContent = label
                node.addEventListener('click', () => act(node))
                row.append(node)
            }
            button('Copy', async (node) => {
                const ok = await copyText(report.text())
                node.textContent = ok ? 'Copied' : 'Select the text instead'
                setTimeout(() => (node.textContent = 'Copy'), 2500)
            })
            const other = ctx.backend === 'webgpu' ? 'webgl' : 'webgpu'
            button(other === 'webgl' ? 'Use WebGL 2' : 'Use WebGPU', () => {
                const query = new URLSearchParams(location.search)
                query.set('backend', other)
                location.search = query.toString()
            })
            button('Close', () => show(false))
            root.append(style, pre, row)
            document.body.append(root) // over the toasts, which would cover the buttons
        }
        function show(on) {
            if (on && !root) build()
            root?.classList.toggle('on', on)
            shownMs = -Infinity
        }

        ctx.api.diag = {
            show,
            toggle: () => show(!ctx.api.diag.open),
            get open() {
                return root?.classList.contains('on') === true
            },
            /** Called every frame: remember its length, and refresh the text now and then while it is open. */
            frame(realDt) {
                const lastMs = ctx.api.profiler?.stats.lastFrameMs || realDt * 1000
                frames[frameCount++ % FRAME_SAMPLES] = lastMs
                if (!ctx.api.diag.open) return
                const nowMs = performance.now()
                // Text that is being selected must stay as it is.
                if (nowMs - shownMs < REFRESH_MS || !(document.getSelection()?.isCollapsed ?? true)) return
                shownMs = nowMs
                const text = report.text()
                if (pre.textContent !== text) pre.textContent = text
            },
        }
        if (ctx.params.get('diag') === '1' && !ctx.capture) show(true)
    },

    update(ctx) {
        ctx.api.diag.frame(ctx.time.realDt ?? ctx.time.dt)
    },
}
