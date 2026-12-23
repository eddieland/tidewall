// Renderer bootstrap with a fallback chain: WebGPU (HDR canvas if asked) -> WebGPU -> WebGL 2 -> fatal panel.
// GPU errors never pass silently: uncaptured device errors, device loss and everything three reports through its
// console router are counted in ctx.health, logged once per distinct message, and shown as a toast.

import * as THREE from 'three/webgpu'

import { showFatal } from '../core/toast.js'

/**
 * Ask the browser what GPU is there, before the renderer exists (the tier and the HDR choice depend on it and
 * HDR is a constructor option). Returns null without WebGPU.
 */
export async function probeAdapter() {
    if (typeof navigator === 'undefined' || !navigator.gpu) return null
    try {
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
        if (!adapter) return null
        const info = adapter.info ?? {}
        return {
            vendor: info.vendor ?? '',
            architecture: info.architecture ?? '',
            device: info.device ?? '',
            description: info.description ?? '',
            fallback: adapter.isFallbackAdapter === true || info.isFallbackAdapter === true,
        }
    } catch {
        return null
    }
}

/** True when the display and the browser can show values above SDR white. */
export function displayIsHdr() {
    return typeof matchMedia === 'function' && matchMedia('(dynamic-range: high)').matches
}

/**
 * @param {object} options
 * @param {HTMLCanvasElement} options.canvas
 * @param {URLSearchParams} options.params        ?backend=webgl forces WebGL 2, ?timestamps=0 turns GPU timing off
 * @param {boolean} options.hdr                   ask for an extended-range (rgba16float) canvas
 * @param {object} options.health                 see createHealth() in core/context.js
 * @param {(text: string, level?: string) => void} options.toast
 * @returns {Promise<{ renderer: THREE.WebGPURenderer, canvas: HTMLCanvasElement, backend: 'webgpu' | 'webgl2',
 *     caps: { compute: boolean, timestamp: boolean, hdr: boolean, float32Filterable: boolean } }>}
 */
export async function createRenderer({ canvas, params, hdr, health, toast }) {
    const forceWebGL = params.get('backend') === 'webgl'
    const attempts = []
    if (!forceWebGL && hdr) attempts.push({ webgl: false, hdr: true })
    if (!forceWebGL) attempts.push({ webgl: false, hdr: false })
    attempts.push({ webgl: true, hdr: false })

    routeThreeConsole(health, toast)

    const failures = []
    for (const attempt of attempts) {
        try {
            const renderer = new THREE.WebGPURenderer({
                canvas,
                antialias: false, // post owns anti-aliasing; MSAA on the canvas would be paid for and thrown away
                alpha: false,
                powerPreference: 'high-performance',
                forceWebGL: attempt.webgl,
                trackTimestamp: params.get('timestamps') !== '0',
                outputType: attempt.hdr ? THREE.HalfFloatType : undefined,
            })
            await renderer.init()
            return finish(renderer, canvas, attempt, health, toast)
        } catch (error) {
            const label = attempt.webgl ? 'WebGL 2' : attempt.hdr ? 'WebGPU (HDR)' : 'WebGPU'
            failures.push(`${label}: ${error?.message ?? error}`)
            // A canvas that has handed out one kind of context can never hand out another: start clean.
            canvas = replaceCanvas(canvas)
        }
    }

    // main.js shows the fatal panel for anything boot throws; these two fields give it the words.
    const error = new Error(`renderer: every backend failed\n${failures.join('\n')}`)
    error.fatalText = 'No graphics backend could be created.'
    error.fatalDetail = failures.join('\n')
    throw error
}

function finish(renderer, canvas, attempt, health, toast) {
    const isWebGPU = renderer.backend.isWebGPUBackend === true
    const backend = isWebGPU ? 'webgpu' : 'webgl2'

    let hdr = false
    if (isWebGPU && attempt.hdr) {
        // Reading the context configures it; trust what the browser says it accepted, not what was asked for.
        const mode = renderer.backend.context?.getConfiguration?.()?.toneMapping?.mode
        hdr = mode === 'extended'
    }

    const caps = {
        compute: isWebGPU,
        timestamp: renderer.backend.trackTimestamp === true,
        hdr,
        float32Filterable: renderer.hasFeature('float32-filterable'),
    }

    // A sane default for the plain render path; the post feature takes tone mapping over.
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = THREE.PCFShadowMap
    // Several passes make one frame; main.js resets the counters once per frame so they read as frame totals.
    renderer.info.autoReset = false

    const report = (text) => reportGpuError(health, toast, text)

    // three owns device.onuncapturederror (do not assign that property) and forwards every uncaptured GPUError
    // to renderer.onError; its default only logs. Ours counts, logs once per distinct message, and toasts.
    renderer.onError = (info) => report(`${info.api} ${info.type}: ${info.message}`)

    const baseLost = renderer.onDeviceLost
    renderer.onDeviceLost = (info) => {
        baseLost.call(renderer, info) // marks the renderer lost so later render() calls are no-ops
        health.deviceLost = true
        report(`${info.api} device lost: ${info.message}`)
        showFatal('The GPU device was lost. Reload the page to continue.', `${info.reason ?? ''} ${info.message}`)
    }

    if (!isWebGPU) {
        // WebGL 2 has no uncaptured-error stream; a failed GLSL program is the equivalent.
        renderer.debug.onShaderError = (gl, program, vertexShader, fragmentShader) => {
            const log =
                gl.getProgramInfoLog(program) ||
                gl.getShaderInfoLog(fragmentShader) ||
                gl.getShaderInfoLog(vertexShader)
            report(`WebGL shader error: ${log || 'unknown'}`)
        }
    }

    return { renderer, canvas, backend, caps }
}

const clip = (text) => (text.length > 220 ? `${text.slice(0, 220)}…` : text)

/** Count a GPU error; log and toast it once per distinct message, after that only count. */
function reportGpuError(health, toast, text) {
    health.gpuErrors++
    const seen = health.gpuErrorLog.get(text) ?? 0
    health.gpuErrorLog.set(text, seen + 1)
    if (seen > 0) return
    console.error(`[gpu] ${text}`)
    toast(`GPU error: ${clip(text)}`, 'error')
}

/**
 * three logs TSL build failures and failed pipelines through its own console functions and then carries on
 * (the object draws with a default material, or is skipped). Route those through here so they are counted and
 * shown; the message still reaches the real console.
 */
function routeThreeConsole(health, toast) {
    THREE.setConsoleFunction((type, message, ...rest) => {
        const text = String(message)
        if (type === 'error') {
            const seen = health.threeErrorLog.get(text) ?? 0
            health.threeErrorLog.set(text, seen + 1)
            health.threeErrors++
            if (seen > 0) return
            toast(`Renderer error: ${clip(text)}`, 'error')
        } else if (type === 'warn') {
            const seen = health.threeWarnLog.get(text) ?? 0
            health.threeWarnLog.set(text, seen + 1)
            if (seen > 0) return
        }
        const stack = rest[0]?.isStackTrace ? rest[0].getError(text) : null
        const log = type === 'error' ? console.error : type === 'warn' ? console.warn : console.log
        if (stack) log(stack)
        else log(text, ...rest)
    })
}

/**
 * three's render() is not exception-safe in r187 (Renderer._renderScene): when a draw throws, the call depth, the
 * current render context and the render target stay as they were mid-frame, and every later render() is treated
 * as a nested one that never reaches the canvas. That turns one exception into a permanently black screen.
 * save() before the frame's render remembers the public state; recover() after a throw puts it back and clears
 * the private fields. Private names are safe to touch only because three is pinned to 0.187.0: recheck on upgrade.
 */
export function createRenderGuard(renderer) {
    const state = {}
    return {
        save() {
            THREE.RendererUtils.saveRendererState(renderer, state)
        },
        recover() {
            renderer._callDepth = -1
            renderer._currentRenderContext = null
            renderer._currentRenderObjectFunction = null
            renderer._handleObjectFunction = renderer._renderObjectDirect
            renderer._currentRenderBundle = null
            THREE.RendererUtils.restoreRendererState(renderer, state)
        },
    }
}

function replaceCanvas(old) {
    const fresh = document.createElement('canvas')
    fresh.id = old.id
    fresh.tabIndex = old.tabIndex
    old.replaceWith(fresh)
    return fresh
}
