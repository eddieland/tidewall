// Boot: params -> adapter probe -> renderer -> tier -> ctx -> features -> loop.
//
// URL parameters the skeleton reads:
//   backend=webgl        force the WebGL 2 backend          tier=ultra|high|low|phone   override tier detection
//   only=a,b / off=a,b   feature filters (core/features.js)  hdr=0|1              force the HDR canvas off or on
//   scale=0.5            override ctx.renderScale            timestamps=0         no GPU timestamp queries
//   prepare=0|<ms>       leave compiling the shaders to the first frame, or limit the step ahead of it
//   touch=1|0            on-screen controls on or off, whatever the device looks like
//   arc=turn|run|ride|dawn   start at that beat of the three minutes (game/director.js)
//   warp=N               N sim steps of 1/30 s per drawn frame (tests on a software adapter; 1 to 16)
//   shot=name            start the camera at a shot from world/shots.js
//   capture=1            capture mode: fixed 1/30 s step, time starts at the shot's t, camera pinned to the shot,
//                        after frames=N (default 4) frames sets window.__captureReady and window.__stats

import * as THREE from 'three/webgpu'

import { createContext, createHealth, loadLayout, readVec3 } from './core/context.js'
import { createFeatures } from './core/features.js'
import { createGamepad } from './core/gamepad.js'
import { createReport, describeError } from './core/report.js'
import { bootSucceeded, reloadStalledBoot } from './core/resume.js'
import { canvasPixelRatio, detectTier } from './core/tiers.js'
import { bootProgress, bootStatus, bootStep, createToaster, hideBoot, nextPaint, showFatal } from './core/toast.js'
import {
    createRenderGuard,
    createRenderer,
    displayIsHdr,
    probeAdapter,
    restoreCanvasDepth,
} from './render/renderer.js'
import { touchSettings } from './ui/touch-settings.js'

const MAX_DT = 1 / 20
const CAPTURE_DT = 1 / 30
const BLANK_CHECK_FRAMES = [4, 90] // the first may still be compiling; reading back costs a stall, so only twice
const BLANK_VARIANCE = 1e-9 // of luma in 0..1: grain and dither alone are above this
const ALIVE_EVERY_FRAMES = 150
const PREPARE_TIMEOUT_MS = 45_000
const DEFAULT_SHOT = { name: 'default', pos: [0, 7, 80], look: [0, 6, 0], fov: 70, t: 0, note: 'skeleton default' }

// From here on failures are ours to report (boot().catch below); index.html's last-resort handler stands down.
window.__mainStarted = true

const params = new URLSearchParams(location.search)
const capture = params.get('capture') === '1'
const report = createReport()

boot().catch((error) => {
    showFatal(error?.fatalText ?? 'The demo failed to start.', error?.fatalDetail ?? describeError(error))
    // Tell the capture tool now instead of letting it wait for its timeout.
    if (capture) {
        window.__stats = { fatal: error?.message ?? String(error), features: [] }
        window.__captureReady = true
    }
})

async function boot() {
    const health = createHealth()
    const toast = createToaster({ health, report })
    if (!capture) reloadStalledBoot(health, report)

    // The tier decides whether to ask for an HDR canvas, and that is a renderer constructor option: probe first.
    bootStatus('Station 9 · finding a GPU')
    bootStep('Looking for a graphics chip', 0, 1)
    // Two visits in a row that died on their own: do not walk into the same wall a third time.
    const deaths = report.previous?.deaths ?? 0
    const avoidWebGPU = deaths >= 2 && !params.has('backend')
    const adapter = params.get('backend') === 'webgl' || avoidWebGPU ? null : await probeAdapter()
    report.facts('adapter', () => {
        if (adapter) return describeAdapter(adapter)
        if (avoidWebGPU) return 'WebGPU not tried: the last two visits died'
        return params.get('backend') === 'webgl' ? 'WebGPU not tried (?backend=webgl)' : 'no WebGPU adapter'
    })
    const wanted = detectTier({ backend: adapter ? 'webgpu' : 'webgl2', adapter, params })
    const hdr = params.get('hdr') === '1' || (params.get('hdr') !== '0' && wanted.hdr && displayIsHdr())

    const made = await createRenderer({
        canvas: document.getElementById('view'),
        params,
        webgpu: adapter !== null,
        hdr,
        timestamps: params.has('timestamps') ? params.get('timestamps') !== '0' : wanted.timestamps !== false,
        health,
        toast,
    })
    const { renderer, canvas, backend, caps } = made
    // Detect again with the backend that really came up: a WebGPU adapter that failed to give a device is 'low'.
    const tier = detectTier({ backend, adapter, params })

    const layout = await loadLayout().catch((error) => {
        console.error('[boot] world/layout.js failed to load', error)
        toast(`Level data failed to load: ${error?.message ?? error}`, 'error')
        return null
    })
    const shot = await loadShot(params.get('shot'), toast)

    const ctx = createContext({ renderer, canvas, backend, caps, tier, params, health, toast, layout, capture, shot })
    const { scene, camera } = ctx
    ctx.report = report
    window.__ctx = ctx // for the console, for tools and for the buttons on the fatal panel
    if (navigator.gpu && adapter && backend === 'webgl2') {
        toast('WebGPU did not start here: running on WebGL 2, with plainer water and rain.', 'warn')
    }
    if (report.previous && !capture) {
        const again = deaths > 1 ? ` (${deaths} times in a row)` : ''
        const now = avoidWebGPU ? ' Trying WebGL 2 this time.' : ''
        toast(`The last visit stopped by itself at "${report.previous.stage}"${again}.${now}`, 'warn')
    }

    const scaleParam = Number.parseFloat(params.get('scale') ?? '')
    if (Number.isFinite(scaleParam)) ctx.renderScale = scaleParam
    // A capture is judged at the size that was asked for, whatever the tier would scale it to.
    else if (capture) ctx.renderScale = 1
    // The last visit may have run out of memory: start small and let the scaler find out what fits.
    else if (deaths > 0 && tier.name === 'phone') ctx.renderScale = tier.renderScaleMin

    if (shot) applyShot(camera, shot)
    if (capture && shot) ctx.time.t = shot.t ?? 0

    let appliedScale = -1
    function resize() {
        const width = Math.max(1, canvas.clientWidth || window.innerWidth)
        const height = Math.max(1, canvas.clientHeight || window.innerHeight)
        ctx.renderScale = Math.min(2, Math.max(0.25, ctx.renderScale))
        appliedScale = ctx.renderScale
        const pixelRatio = canvasPixelRatio(tier, width, height) * appliedScale
        renderer.setPixelRatio(pixelRatio)
        renderer.setSize(width, height, false)
        camera.aspect = width / height
        camera.updateProjectionMatrix()
        ctx.events.emit('resize', { width, height, pixelRatio })
    }
    resize()
    window.addEventListener('resize', resize)
    // Turning an iPhone fires 'resize' before the page has its new shape; the canvas knows when it does.
    let seenWidth = canvas.clientWidth
    let seenHeight = canvas.clientHeight
    if (!capture && typeof ResizeObserver === 'function') {
        new ResizeObserver(() => {
            if (canvas.clientWidth === seenWidth && canvas.clientHeight === seenHeight) return
            seenWidth = canvas.clientWidth
            seenHeight = canvas.clientHeight
            resize()
        }).observe(canvas)
    }

    if (!capture) {
        ctx.gamepad = createGamepad(ctx.input, {
            screen() {
                if (ctx.api.photomode?.active) return 'photo'
                const { hud } = ctx.api
                return hud && hud.visible && (!hud.entered || hud.paused) ? 'menu' : 'play'
            },
            lookScale: () => touchSettings.look,
        })
    }

    // The plain path: what draws when there is no post feature, and what is left when post throws.
    const plainRender = ctx.renderFrame

    bootStatus(`Station 9 · ${backend} · ${tier.name}${caps.hdr ? ' · HDR' : ''}`)
    const features = createFeatures(ctx)
    ctx.features = features
    await features.loadAll()
    ensureLight(ctx)
    // Compiling the scene's shaders is the longest wait on a new device. A driver may never finish one of them, and
    // the first frame can do without, so this step has a limit. A capture stays as it was: frame by frame.
    // Past the limit it goes on beside the running frames: see frame() for what that asks of them.
    if (!capture && ctx.api.post?.prepare && params.get('prepare') !== '0') {
        bootStep('Preparing the materials', 0, 1)
        await nextPaint()
        const ms = Number(params.get('prepare')) || PREPARE_TIMEOUT_MS
        const limit = new Promise((resolve) => setTimeout(resolve, ms))
        const job = {
            late: false,
            onProgress(n, of) {
                if (!job.late) bootProgress(`Preparing the materials: ${n} of ${of}`, n / of)
            },
        }
        await Promise.race([limit, ctx.api.post.prepare(job)])
        job.late = true
    }
    bootStep('Last step: drawing the first frame', 1, 1)
    if (!capture) await nextPaint()

    const guard = createRenderGuard(renderer)
    let renderError = null

    function tryPlain() {
        try {
            plainRender()
            return true
        } catch (error) {
            renderError = error
            guard.recover()
            return false
        }
    }

    function render() {
        guard.save()
        if (ctx.renderFrame !== plainRender) {
            try {
                ctx.renderFrame()
                return
            } catch (error) {
                health.renderFailures++
                guard.recover()
                console.error('[render] ctx.renderFrame threw; falling back to the plain render', error)
                toast('The post pipeline failed; showing the plain render.', 'error')
                ctx.renderFrame = plainRender
                // Post had taken tone mapping over; give the plain path its default back.
                renderer.toneMapping = THREE.ACESFilmicToneMapping
                restoreCanvasDepth(renderer)
                renderer.outputColorSpace = THREE.SRGBColorSpace
                guard.save()
            }
        }
        if (tryPlain()) return
        health.renderFailures++
        console.error('[render] the plain render threw', renderError)
        if (quarantine()) return
        renderer.setAnimationLoop(null)
        showFatal('Rendering failed.', describeError(renderError))
        if (capture) finishCapture(null)
    }

    /**
     * Something in the scene makes the renderer throw. Hide top-level objects until a frame draws again, then
     * show every one that was not to blame. Costs up to two renders per object, once, on a path that was black.
     */
    function quarantine() {
        const hidden = []
        let drawing = false
        for (const child of scene.children) {
            if (drawing) break
            if (!child.visible || child === camera) continue
            child.visible = false
            hidden.push(child)
            drawing = tryPlain()
        }
        for (const child of hidden) {
            child.visible = true
            if (!drawing || tryPlain()) continue
            child.visible = false
            console.error(`[render] "${child.name}" makes the renderer throw; hidden`, renderError)
            toast(`"${child.name}" broke rendering and was hidden.`, 'error')
        }
        // The last attempt above may have been a failing one: leave a good frame on the canvas.
        return drawing && tryPlain()
    }

    const captureFrames = Math.max(1, Number.parseInt(params.get('frames') ?? '4', 10) || 4)
    const warp = capture ? 1 : Math.min(16, Math.max(1, Number.parseInt(params.get('warp') ?? '1', 10) || 1))
    let rendered = 0
    let lastMs = -1

    function frame(timeMs) {
        if (health.deviceLost) return
        if (typeof timeMs !== 'number') timeMs = performance.now()
        let dt = CAPTURE_DT
        if (!capture) dt = lastMs < 0 ? 1 / 60 : Math.min(Math.max((timeMs - lastMs) / 1000, 1e-4), MAX_DT)
        lastMs = timeMs

        // A frame starts at the canvas. three leaves the scene's target set while it still compiles beside us.
        renderer.setRenderTarget(null)
        renderer.setMRT(null)

        const time = ctx.time
        // ?warp=N: N steps of 1/30 s for each frame drawn, for a test that plays the whole arc on a slow machine.
        if (warp > 1) dt = CAPTURE_DT
        for (let step = 0; step < warp; step++) {
            // Photo mode pauses or slows the sim with time.scale; time.realDt keeps its own camera moving.
            time.realDt = dt
            const simDt = dt * (time.scale ?? 1)
            time.dt = simDt
            time.t += simDt
            time.frame++
            ctx.u.time.value = time.t

            ctx.gamepad?.poll(time.realDt)
            features.update(simDt)
            // A key press is one step's event, not N.
            if (step < warp - 1) ctx.input.endFrame()
        }

        // The shot owns the camera in a capture, whatever the player feature did this frame.
        if (capture && shot) applyShot(camera, shot)
        camera.updateMatrixWorld()
        ctx.u.playerPos.value.setFromMatrixPosition(camera.matrixWorld)

        if (ctx.renderScale !== appliedScale) resize()
        renderer.info.reset()
        render()
        ctx.input.endFrame()

        rendered++
        if (rendered === 1) {
            window.__booted = true
            hideBoot()
            bootSucceeded()
            report.stage('running')
        }
        if (!capture && (rendered === BLANK_CHECK_FRAMES[0] || rendered === BLANK_CHECK_FRAMES[1])) checkBlank()
        if (rendered % ALIVE_EVERY_FRAMES === 0) report.alive()
        // Same task as the render: the WebGPU canvas still holds this frame.
        if (capture && rendered === captureFrames) finishCapture(measureLuma(renderer.domElement))
    }

    let blankFrames = 0
    /** A frame of exactly one color is a picture that never arrived (a driver that drops our shaders). Say so. */
    function checkBlank() {
        const luma = measureLuma(renderer.domElement)
        if (!luma) return
        const seen = `frame ${rendered}: mean luma ${luma.mean.toFixed(4)}, variance ${luma.variance.toExponential(1)}`
        report.facts('picture', () => seen)
        if (luma.variance > BLANK_VARIANCE || health.deviceLost) return
        // One empty frame can be a pipeline that is still compiling, and without the world there is nothing to see.
        if (++blankFrames < BLANK_CHECK_FRAMES.length || !ctx.api.world) return
        showFatal(
            'The demo is running, but the graphics chip shows an empty picture.',
            `backend ${backend}, tier ${tier.name}, mean ${luma.mean.toFixed(4)}`,
            {
                title: 'Nothing to see',
                advice: 'The other graphics mode often works where this one does not. Please copy the report too.',
                dismiss: true,
            },
        )
    }

    function finishCapture(luma) {
        renderer.setAnimationLoop(null)
        window.__stats = collectStats(ctx, luma)
        window.__captureReady = true
    }

    // Feature updates and the render are guarded one by one above; this catches the loop's own mistakes.
    let loopFailures = 0
    void renderer.setAnimationLoop((timeMs) => {
        try {
            frame(timeMs)
            loopFailures = 0
        } catch (error) {
            console.error('[loop] frame threw', error)
            if (++loopFailures < 3) return
            renderer.setAnimationLoop(null)
            showFatal('The frame loop failed.', describeError(error))
            if (capture) finishCapture(null)
        }
    })
}

function describeAdapter(a) {
    const name = [a.vendor, a.architecture, a.device, a.description].filter(Boolean).join(' ') || 'unnamed'
    return [
        `${name}${a.fallback ? ' (software)' : ''}, textures to ${a.maxTexture}, buffers to ${a.maxBufferMB} MB`,
        `features: ${a.features || 'none'}`,
    ]
}

/** If no feature brought a light (shading off or failed), add one so lit materials are not black. */
function ensureLight(ctx) {
    let found = false
    ctx.scene.traverse((object) => {
        if (object.isLight) found = true
    })
    if (found) return
    const light = new THREE.HemisphereLight(0xb8d4e6, 0x2a2622, 1.6)
    light.name = 'fallback-light'
    ctx.scene.add(light)
    ctx.toast('No lighting feature is running: using a flat fallback light.', 'warn')
}

const scratchLook = new THREE.Vector3()

function applyShot(camera, shot) {
    readVec3(shot.pos, camera.position)
    camera.lookAt(readVec3(shot.look, scratchLook))
    const fov = shot.fov ?? 70
    if (camera.fov !== fov) {
        camera.fov = fov
        camera.updateProjectionMatrix()
    }
}

/** The shot named in the URL, from world/shots.js if that file exists yet (see loadLayout for the glob). */
async function loadShot(name, toast) {
    if (!name) return capture ? DEFAULT_SHOT : null
    if (name === DEFAULT_SHOT.name) return DEFAULT_SHOT
    try {
        const load = import.meta.glob('./world/shots.js')['./world/shots.js']
        const module = load ? await load() : null
        const shots = module?.shots ?? module?.SHOTS ?? module?.default ?? null
        const list = Array.isArray(shots) ? shots : shots ? Object.values(shots) : []
        const shot = list.find((entry) => entry?.name === name)
        if (shot) return shot
        console.warn(`[boot] no shot named "${name}" in world/shots.js; using the default pose`)
        toast(`No shot named "${name}"; using the default pose.`, 'warn')
    } catch (error) {
        console.error('[boot] world/shots.js failed to load', error)
    }
    return DEFAULT_SHOT
}

/** Mean and variance of luma (0..1) of what the canvas shows, from a 64 x 36 copy. Null if it cannot be read. */
function measureLuma(source) {
    try {
        const width = 64
        const height = 36
        const small = document.createElement('canvas')
        small.width = width
        small.height = height
        const context = small.getContext('2d', { willReadFrequently: true })
        context.drawImage(source, 0, 0, width, height)
        const data = context.getImageData(0, 0, width, height).data
        let sum = 0
        let sumSquares = 0
        for (let i = 0; i < data.length; i += 4) {
            const luma = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255
            sum += luma
            sumSquares += luma * luma
        }
        const count = data.length / 4
        const mean = sum / count
        return { mean, variance: Math.max(0, sumSquares / count - mean * mean) }
    } catch (error) {
        console.warn('[capture] could not read the canvas back', error)
        return null
    }
}

function collectStats(ctx, luma) {
    const info = ctx.renderer.info
    return {
        backend: ctx.backend,
        tier: ctx.tier.name,
        caps: ctx.caps,
        features: ctx.features.list().map((entry) => ({
            id: entry.id,
            state: entry.state,
            ok: entry.ok,
            ms: entry.ms,
            error: entry.error,
        })),
        drawCalls: info.render.drawCalls,
        triangles: info.render.triangles,
        computeCalls: info.compute.frameCalls,
        gpuErrors: ctx.health.gpuErrors,
        threeErrors: ctx.health.threeErrors,
        renderFailures: ctx.health.renderFailures,
        errors: [...ctx.health.gpuErrorLog.keys(), ...ctx.health.threeErrorLog.keys()],
        toasts: ctx.health.toasts,
        meanLuma: luma ? luma.mean : null,
        lumaVariance: luma ? luma.variance : null,
        time: ctx.time.t,
        frame: ctx.time.frame,
    }
}
