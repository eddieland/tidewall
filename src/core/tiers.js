// Quality tiers (NOTES.md "Tiers"). Every module reads its budget from ctx.tier; no literal counts elsewhere.
// The numbers are reasoned, not measured: there is no GPU on the build machine. The profiler (src/ui/profiler.js)
// measures on the real machine and the automatic scaler at the bottom of this file corrects a wrong guess at
// runtime: it moves ctx.renderScale between renderScaleMin and renderScaleMax, then walks a fixed ladder of
// feature cuts, then advises (and softly applies) the tier below.
//
// How the costs were reasoned. The frame budget is 16.7 ms (targetFps 60: on a faster display the demo takes
// what it gets above 60 and never trades image quality for 120+). Fill cost scales with pixels x work per pixel,
// so each tier fixes a pixel count for its reference machine and then spends per-pixel work to fit:
//
//   ultra  RTX 5090, 3840x2160 at scale 1.0 = 8.3 MP. Opaque pass with MRT (color, normal, velocity), two 3D
//          light-grid taps, a handful of real lights and one PCF shadow: 2.5 to 3.5 ms. SSGI at full resolution:
//          3 to 5 ms, the largest single item, so it is the first thing the ladder cuts. SSR: 1.5 to 2.5 ms.
//          Fog, 48 steps at full resolution = 400 M step evaluations: 2.5 to 4 ms. TRAA 0.5 ms, bloom + halation
//          + streak + grade about 1 ms, 400k particles 1 ms (0.2 compute, the rest small-quad fill), 512 x 512
//          water compute 0.1 ms. Sum 12 to 18 ms: at the edge on purpose. Expect the scaler to sit between 0.8
//          and 1.0 at 4K and at 1.0 at 1440p. Below 0.6 (2304x1296 on a 4K panel) upscaling softness costs more
//          than SSGI adds, so the floor is 0.6 and the ladder takes over from there.
//   high   M1 MacBook (8-core GPU, about 2.6 TFLOPS, roughly 1/25 of a 5090), 1440x900 at DPR 2 and scale 0.7 =
//          2016x1260 = 2.5 MP. A third of ultra's pixels on a twenty-fifth of the GPU means about 8x less work
//          per pixel: no SSGI or SSR (GTAO instead, 1.5 ms), fog at half resolution with 24 steps (0.64 M rays
//          x 24 = 15 M steps, 1.5 ms), a planar reflection pass in place of SSR (2 ms at reduced size), opaque
//          pass 5 ms, TRAA 1 ms, post 1.5 ms, 120k particles 1 ms. Sum 13 to 15 ms: tight, so the floor is 0.5
//          (1440x900, the panel's own "1x" grid, still clean under TRAA). The ceiling is 1.0 because this is
//          also where an unrecognized desktop card lands: the scaler gives it the pixels back.
//   low    Anything unknown or weak, a software adapter, and always the WebGL 2 backend. Pixel ratio capped at
//          1.5 and scale 0.55, 8 fog steps, no screen-space passes, no TRAA (so no velocity target), 30k
//          particles, 1k shadows: about a tenth of high's per-pixel work. Floor 0.4, below which text-sized
//          detail (hazard stripes, grating) turns to mush; ceiling 0.85 because without TRAA more pixels are the
//          only anti-aliasing this tier has.
//
//   phone  An iPhone 15 (A16, 5 GPU cores, about 1.8 TFLOPS on paper and well under half of that in a warm hand),
//          932x430 points in landscape. Budget 33 ms, because 30 steady frames beat 60 that melt after two minutes.
//          The canvas is capped at 1.5 pixels a point (0.9 MP) and the scene at 0.8 of it (0.58 MP). Per pixel
//          the opaque pass is about 2,500 scalar operations: 1.4 G. Fog at 0.4 of the scene, 6 steps of 500
//          operations: 0.2 G. Grade, fog resolve and FXAA at canvas size: 0.5 G. Bloom and streaks: under 0.1 G. Sum
//          2.2 G operations a frame, 9 to 13 ms at a sustained 0.2 G a millisecond, plus 2 to 4 ms for 450 k
//          triangles and 15 passes. That leaves half of the budget for what was guessed wrong.
//          A tile-based GPU pays for every pass that loads or stores a target, so there is no pass that reads
//          the frame it is drawing (no refraction, no soft particles), targets carry depth only where it is used,
//          the display-referred target is 8 bit, and culling runs in JavaScript: 3,000 sphere tests cost less than
//          a compute pass in front of every frame, and culled instances never reach the vertex stage.
//
// Memory scales the same way: the 4096 shadow map is 64 MB of depth, 2048 is 16 MB, 1024 is 4 MB; 400k particles
// at 48 bytes are 19 MB of storage buffers, 30k are 1.4 MB. Safari reloads a page that uses too much without a word,
// so the phone tier also shrinks some tiles and the sign atlas: about 55 MB on the GPU, 70 on low.

export const TIERS = {
    // RTX 5090 class on an OLED HDR monitor: native resolution, everything on.
    ultra: {
        name: 'ultra',
        level: 2,
        renderScale: 1.0, // fraction of the (capped) device pixel ratio the scene is rendered at
        renderScaleMin: 0.6, // the automatic scaler stays inside [min, max]; see the reasoning above
        renderScaleMax: 1.0,
        targetFps: 60, // the scaler's budget is 1000 / targetFps ms (?fps= overrides)
        maxPixelRatio: 2,
        particles: 400_000, // GPU particle pool (rain, spray, sparks, debris)
        fogSteps: 48, // volumetric raymarch steps per pixel
        fogScale: 1.0, // resolution of the volumetric buffer relative to the scene
        waterRes: 512, // compute water heightfield, cells per side
        shadowMapSize: 4096,
        ssgi: true,
        ssr: true,
        gtao: false, // SSGI already carries the ambient occlusion
        traa: true,
        planar: false, // planar water reflection pass; SSR covers it on this tier
        lodBias: 1.5, // multiplies LOD switch distances: above 1 keeps detail longer
        hdr: true, // ask for an extended-range canvas when the display reports HDR
    },
    // M1 MacBook class: integrated but capable.
    high: {
        name: 'high',
        level: 1,
        renderScale: 0.7,
        renderScaleMin: 0.5,
        renderScaleMax: 1.0,
        targetFps: 60,
        maxPixelRatio: 2,
        particles: 120_000,
        fogSteps: 24,
        fogScale: 0.5,
        waterRes: 256,
        shadowMapSize: 2048,
        ssgi: false,
        ssr: false,
        gtao: true,
        traa: true,
        planar: true,
        lodBias: 1.0,
        hdr: false,
    },
    // Everything else, and always the WebGL 2 backend: still has to look good.
    low: {
        name: 'low',
        level: 0,
        renderScale: 0.55,
        renderScaleMin: 0.4,
        renderScaleMax: 0.85,
        targetFps: 60,
        maxPixelRatio: 1.5,
        particles: 30_000,
        fogSteps: 8,
        fogScale: 0.5,
        waterRes: 128,
        shadowMapSize: 1024,
        ssgi: false,
        ssr: false,
        gtao: false,
        traa: false,
        planar: false,
        lodBias: 0.6,
        hdr: false,
    },
    // Phones and tablets, on either backend: low's shaders on fewer pixels, for 30 frames a second. It shares level
    // 0 with low, and a module that treats it differently reads one of the fields that only this tier has.
    phone: {
        name: 'phone',
        level: 0,
        renderScale: 0.8,
        renderScaleMin: 0.45,
        renderScaleMax: 0.8, // time to spare goes into more frames, not into pixels
        targetFps: 30,
        maxPixelRatio: 1.5,
        maxPixels: 1_000_000, // canvas pixels, whatever the ratio says: a tablet has three phones' worth
        particles: 10_000,
        fogSteps: 6,
        fogScale: 0.4,
        waterRes: 96,
        shadowMapSize: 1024,
        ssgi: false,
        ssr: false,
        gtao: false,
        traa: false,
        planar: false,
        lodBias: 0.45,
        hdr: false,
        cull: 'cpu', // instancing: cull in JavaScript on WebGPU too
        gridVoxelM: 2, // light grid: under half the voxels of low's 1.5 m to trace and store
        textureScale: 0.5, // tiles made in JavaScript, relative to low
        clutterScale: 0.15,
        bloomLevels: 4, // of the post chain's pyramid: two passes less than low
        smallTargets: true, // 8-bit display target
        timestamps: false, // timer queries split passes on a tile-based GPU, and Safari mostly has none
    },
}

/** Tier names from weakest to strongest; index = level. */
export const TIER_ORDER = ['low', 'high', 'ultra']
/** Every tier someone may ask for, in the order the panels show them; index = the digit key that reloads with it. */
export const TIER_KEYS = ['phone', ...TIER_ORDER]

/** Device pixel ratio of the canvas on this tier, for a canvas of this many CSS pixels. */
export function canvasPixelRatio(tier, width, height) {
    const ratio = Math.min(globalThis.devicePixelRatio || 1, tier.maxPixelRatio ?? 2)
    return tier.maxPixels ? Math.min(ratio, Math.sqrt(tier.maxPixels / Math.max(1, width * height))) : ratio
}

const SOFTWARE = /swiftshader|llvmpipe|lavapipe|softpipe|software|basic render|warp/i
const MOBILE_GPU = /qualcomm|adreno|\barm\b|mali|imagination|powervr|samsung|xclipse|broadcom/i
// NVIDIA generations (as the browser reports adapter.info.architecture, or as they appear in a description) that
// ultra was not costed for: everything before the RTX 40 series. A GTX 1060 is closer to an M1 than to a 5090,
// and Turing and Ampere span cards a tenth to a half of one; they start on high and may be promoted by hand.
const NVIDIA_OLD = /fermi|kepler|maxwell|pascal|turing|ampere|\bgtx\b|\bgt ?\d|quadro [kmp]\d|\bmx\d/i
// The top of the recent NVIDIA ranges, when a description names the card: x070 and up from the 30 series on.
const NVIDIA_FAST = /rtx ?(?:[3-9]0[7-9]0|a[456]000|[456]000 ada)/i
// AMD puts integrated and discrete parts under one vendor and architecture string; only a model name tells.
const AMD_FAST = /rx ?(?:6[89]\d\d|7[7-9]\d\d|90[67]0)/i
// Intel parts with their own memory, or the newest integrated ones (Meteor Lake on), which are about M1 class.
const INTEL_CAPABLE = /\barc\b|xe2?-?[hl]pg|gen-?12hp|dg[12]|alchemist|battlemage|meteor|lunar/i

/**
 * Pick a tier name from what is known about the machine. Pure, so it can be reasoned about and tested.
 *
 * Conservative on purpose: starting a tier too high shows a slideshow while pipelines compile, starting one too
 * low costs nothing lasting, because the scaler raises the render scale to renderScaleMax where there is
 * headroom and the profiler says how to reload a tier up (key 3). So ultra needs positive evidence of a fast
 * discrete card, an unknown machine gets high, and anything software, mobile, old or WebGL 2 gets low.
 *
 * @param {object} facts
 * @param {'webgpu' | 'webgl2'} facts.backend
 * @param {{ vendor?: string, architecture?: string, description?: string, fallback?: boolean } | null} facts.adapter
 * @param {boolean} [facts.phone] a phone or a tablet, by user agent or because a finger is its main pointer
 * @param {string | null} [facts.override] the ?tier= parameter
 * @returns {'ultra' | 'high' | 'low' | 'phone'}
 */
export function pickTierName({ backend, adapter, phone = false, override = null }) {
    if (override && Object.hasOwn(TIERS, override)) return override
    // Before the backend and the chip: Safari hides the chip's name, and the reasons hold for all of them.
    if (phone) return 'phone'
    if (backend !== 'webgpu' || !adapter) return 'low'

    const text = [adapter.vendor, adapter.architecture, adapter.device, adapter.description].join(' ').toLowerCase()
    if (adapter.fallback || SOFTWARE.test(text)) return 'low'
    if (MOBILE_GPU.test(text)) return 'low'
    // Every Apple silicon Mac reports the same strings; the base M1 is the reference machine for high.
    if (text.includes('apple')) return 'high'
    if (text.includes('nvidia')) {
        if (NVIDIA_FAST.test(text)) return 'ultra'
        if (NVIDIA_OLD.test(text)) return 'high'
        // Lovelace, or a generation newer than the browser's table (reported blank, as a 5090 is on a browser
        // that predates it). The small cards of those ranges ship with 1080p and 1440p panels, where the pixel
        // count falls about as fast as the GPU does; the scaler covers the rest.
        return 'ultra'
    }
    // Radeon: an RX 7900 and a laptop APU are indistinguishable without a model name, so only a named fast card
    // is ultra. A desktop card that lands on high gets full resolution from the scaler within seconds.
    if (/\bamd\b|\bati\b|radeon/.test(text)) return AMD_FAST.test(text) ? 'ultra' : 'high'
    // Intel: Arc and the newest integrated parts manage high; older integrated graphics (gen-9, gen-11, the low
    // power gen-12) do not, and a blank architecture is more often old than new.
    if (text.includes('intel')) return INTEL_CAPABLE.test(text) ? 'high' : 'low'
    // Unknown or hidden vendor (some browsers blank it): the middle tier, then auto scaling.
    return 'high'
}

/** A phone or tablet, by name, or by its main pointer where the name says nothing. */
export function isPhone() {
    if (typeof navigator === 'undefined') return false
    if (/android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent)) return true
    // With a trackpad an iPad has a precise pointer, but no Macintosh has a touch screen.
    if (/macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1) return true
    const coarse = typeof matchMedia === 'function' && matchMedia('(hover: none) and (pointer: coarse)').matches
    return coarse && navigator.maxTouchPoints > 1
}

/**
 * The detection wrapper: reads ?tier=, the user agent and the adapter facts, returns a fresh copy of the tier
 * (modules may not mutate the table, and the auto scaler may tune the copy).
 */
export function detectTier({ backend, adapter, params }) {
    const override = params?.get('tier') ?? null
    const name = pickTierName({ backend, adapter, phone: isPhone(), override })
    return { ...TIERS[name], detected: override && override === name ? 'override' : 'auto' }
}

// ---------------------------------------------------------------------------------------------------------------
// The automatic scaler: pure state and one step function, no DOM, no three, no clock of its own. The profiler
// feeds it one measured frame at a time and applies what it decides. Tested in node with synthetic traces
// (src/dev/profiler-scaler-test.mjs).
//
// Policy: hold the frame budget by moving the render scale, because resolution is the one knob that is cheap to
// turn, continuous and proportional (fill cost goes with scale squared). Down fast: half a second over budget is
// enough, and the step is sized from how far over. Up slow: one 0.05 step after seconds of clean frames, and a
// raise that fails doubles the wait before the next try, so a scene sitting on a boundary settles instead of
// pumping. Only when the scale is on its floor for several seconds does the ladder cut a feature.

export const SCALER = {
    warmupS: 4, // pipelines compile on first use: the first seconds say nothing about steady cost
    settleScaleS: 0.5, // after a scale change every render target is reallocated: ignore that hitch
    settleStepS: 2, // after a ladder step a pass may rebuild or recompile
    emaTauS: 0.4, // time constant of the frame-time average the decisions read
    spikeFactor: 2.5, // a frame this many times the average is a spike (GC, a compile) and is left out...
    spikeFrames: 3, // ...unless this many arrive in a row: then the load really changed
    stallMs: 250, // one frame this long is a hidden tab or a debugger pause, not a frame
    over: 1.12, // average / budget above this is a miss; vsync jitter and clock rounding live inside 12 %
    under: 1.04, // below this the budget is held; between the two nothing moves (the dead band)
    downAfterS: 0.5,
    upAfterS: 5, // clean seconds before a raise, doubled after each raise that fails...
    upAfterMaxS: 80, // ...up to this
    upSurviveS: 12, // a raise that lasts this long was right: the wait goes back to upAfterS
    upHeadroom: 0.85, // with GPU timing: raise only if the predicted work stays under this much of the budget
    ladderAfterS: 3, // seconds over budget at the minimum scale before a feature is cut
    gridStep: 0.05, // the scale moves on this grid, so targets are reallocated a bounded number of times
    displayLimited: 0.6, // measured CPU and GPU work under this much of the budget: the display is the limit
    limitedAfterS: 8, // seconds of "display limited" before it is tested, doubled after each confirmation...
    limitedMaxS: 300, // ...up to this
    probeS: 1.5, // how long the test holds the minimum scale
    probeGain: 0.85, // frames this much shorter at the minimum scale: the GPU was the limit after all
    cpuBound: 0.9, // CPU work alone above this much of the budget...
    cpuShare: 0.7, // ...and this much of the frame: fewer pixels cannot help
}

/** What scalerStep did. STEP means state.step advanced: apply state.ladder[state.step - 1]. */
export const SCALER_NONE = 0
export const SCALER_SCALE = 1
export const SCALER_STEP = 2

/**
 * The fixed order in which features are cut once the scale is on its floor: the most expensive screen-space
 * passes first (most milliseconds for the least visible loss while moving), then the fog march, then the tier
 * itself. Ids the profiler maps to actions; a step whose feature is absent is skipped there at no cost.
 */
export function scalerLadder(tierName) {
    // Few passes to begin with: the steps that count rebuild the post chain without some of them.
    if (tierName === 'phone') return ['post:lite', 'fog:0.66', 'post:bare']
    const ladder = ['post:ssgi', 'post:ssr', 'post:gtao', 'fog:0.66', 'fog:0.5', 'post:halation', 'post:streak']
    if (tierName === 'ultra') ladder.push('tier:high', 'tier:low')
    else if (tierName === 'high') ladder.push('tier:low')
    return ladder
}

/** Fresh scaler state for a tier (or any { scale, min, max, ladder }). Every field is a number or a string. */
export function createScaler({ scale, min, max, ladder }) {
    return {
        scale,
        min,
        max,
        ladder,
        step: 0, // ladder steps taken so far
        emaMs: 0, // smoothed frame time; 0 = not seeded
        load: 0, // emaMs / budget of the last step
        ageS: 0,
        settleS: 0,
        overS: 0,
        okS: 0,
        atMinS: 0,
        spikes: 0,
        stalls: 0,
        upWaitS: SCALER.upAfterS,
        sinceUpS: 0,
        raised: false, // a raise is on probation
        raisedFrom: 0, // the scale before that raise
        trustGpu: true, // false once the GPU timer was caught under-reporting
        limitedS: 0,
        limitedWaitS: SCALER.limitedAfterS,
        probing: false, // the display-limit test is running
        probeS: 0,
        probeFrom: 0,
        probeMs: 0,
        reason: 'warmup', // why the last step did what it did, for the overlay
    }
}

const snap = (value) => Math.round(value * 100) / 100

/**
 * Feed one frame. Mutates state, allocates nothing.
 *
 * @param {ReturnType<typeof createScaler>} s
 * @param {number} frameMs   wall time since the previous frame
 * @param {number} budgetMs  1000 / target fps
 * @param {number} cpuMs     main-thread work of the frame, or -1 if unknown
 * @param {number} gpuMs     GPU time of a recent frame from timestamp queries, or -1 if unknown
 * @param {boolean} hold     capture mode, photo mode, a paused sim: observe nothing, decide nothing
 * @returns {0 | 1 | 2} SCALER_NONE, SCALER_SCALE (state.scale changed) or SCALER_STEP (state.step advanced)
 */
export function scalerStep(s, frameMs, budgetMs, cpuMs, gpuMs, hold) {
    const K = SCALER
    const stalled = frameMs > K.stallMs
    // One very long frame is a pause (a hidden tab, a debugger). Several in a row are simply how slow this
    // machine is, and it needs the scaler more than any other.
    if (!stalled) s.stalls = 0
    if (hold || !(frameMs > 0) || (stalled && ++s.stalls < K.spikeFrames)) {
        // Whatever was being counted is stale after a pause.
        s.overS = 0
        s.okS = 0
        s.atMinS = 0
        s.spikes = 0
        s.emaMs = 0
        s.reason = hold ? 'hold' : 'stall'
        return SCALER_NONE
    }
    const dtS = frameMs / 1000
    s.ageS += dtS
    if (s.ageS < K.warmupS) {
        s.reason = 'warmup'
        return SCALER_NONE
    }
    if (s.settleS > 0) {
        s.settleS -= dtS
        s.emaMs = 0
        s.reason = 'settle'
        return SCALER_NONE
    }
    s.sinceUpS += dtS

    if (s.emaMs > 0 && frameMs > s.emaMs * K.spikeFactor && frameMs > budgetMs * K.over) {
        if (++s.spikes < K.spikeFrames) {
            s.reason = 'spike'
            return SCALER_NONE
        }
    } else {
        s.spikes = 0
    }
    if (s.emaMs <= 0) s.emaMs = frameMs
    else s.emaMs += (frameMs - s.emaMs) * (1 - Math.exp(-dtS / K.emaTauS))

    const load = s.emaMs / budgetMs
    s.load = load
    if (!s.trustGpu) gpuMs = -1
    const workMs = Math.max(cpuMs, gpuMs)
    // With GPU timing, long frames around little measured work mean the display (a 30 Hz cap in a low power
    // mode, a throttled window) sets the pace: cutting quality would change nothing. Without it we cannot tell.
    const displayLimited = gpuMs > 0.2 && workMs < budgetMs * K.displayLimited

    // ...and the GPU timer may be the one that is wrong (pass timestamps on a tile-based GPU can miss most of
    // the work). So "display limited" is tested now and then: drop to the minimum scale for a moment. If the
    // frames get shorter the timer lied and is ignored from then on; if not, the scale goes straight back and
    // the next test waits twice as long.
    if (s.probing) {
        s.probeS += dtS
        s.reason = 'testing the display limit'
        if (s.probeS < K.probeS) return SCALER_NONE
        s.probing = false
        s.limitedS = 0
        if (s.emaMs < s.probeMs * K.probeGain) {
            s.trustGpu = false
            s.reason = 'gpu timer ignored'
            return SCALER_NONE
        }
        s.scale = s.probeFrom
        s.limitedWaitS = Math.min(s.limitedWaitS * 2, K.limitedMaxS)
        s.settleS = K.settleScaleS
        s.reason = 'display limited'
        return SCALER_SCALE
    }
    if (displayLimited && load > K.over) {
        s.limitedS += dtS
        if (s.limitedS >= s.limitedWaitS && s.scale > s.min + 1e-6) {
            s.probing = true
            s.probeS = 0
            s.probeFrom = s.scale
            s.probeMs = s.emaMs
            s.scale = s.min
            s.raised = false
            s.okS = 0
            s.settleS = K.settleScaleS
            s.reason = 'testing the display limit'
            return SCALER_SCALE
        }
    } else {
        s.limitedS = 0
    }

    if (load > K.over && !displayLimited) {
        s.okS = 0
        // CPU bound only when the main thread both blows the budget and is most of the frame: on a software
        // adapter it does the first while the rasterizer, which fewer pixels do relieve, takes far longer.
        if (cpuMs > budgetMs * K.cpuBound && cpuMs > s.emaMs * K.cpuShare) {
            s.overS = 0
            s.atMinS = 0
            s.reason = 'cpu bound'
            return SCALER_NONE
        }
        s.overS += dtS
        if (s.scale > s.min + 1e-6) {
            s.atMinS = 0
            s.reason = 'over'
            const probing = s.raised && s.sinceUpS < K.upSurviveS
            // A raise on probation is judged twice as fast: it is the likeliest cause of the miss.
            if (s.overS < (probing ? K.downAfterS / 2 : K.downAfterS)) return SCALER_NONE
            let next
            if (probing) {
                // The last raise did not hold: take exactly that step back and wait twice as long to retry.
                next = s.raisedFrom
                s.upWaitS = Math.min(s.upWaitS * 2, K.upAfterMaxS)
            } else {
                // Fill cost goes with scale squared, so aim a little under the budget and bound the step. Vsync
                // rounds a frame that is 5 % late up to 100 % late; GPU time, when there is one, sizes it truly.
                const sized = gpuMs > 0.2 ? Math.min(load, Math.max(workMs / budgetMs, 1.03)) : load
                const factor = Math.min(0.95, Math.max(0.7, Math.sqrt(1 / sized) * 0.97))
                next = Math.floor((s.scale * factor) / K.gridStep + 1e-6) * K.gridStep
                if (next > s.scale - K.gridStep + 1e-6) next = s.scale - K.gridStep
            }
            s.raised = false
            s.scale = Math.max(s.min, snap(next))
            s.overS = 0
            s.settleS = K.settleScaleS
            s.reason = 'scale down'
            return SCALER_SCALE
        }
        s.atMinS += dtS
        s.reason = s.step < s.ladder.length ? 'over at min scale' : 'over, nothing left to cut'
        if (s.atMinS < K.ladderAfterS || s.step >= s.ladder.length) return SCALER_NONE
        s.step++
        s.atMinS = 0
        s.overS = 0
        s.settleS = K.settleStepS
        s.reason = 'ladder step'
        return SCALER_STEP
    }

    s.overS = 0
    s.atMinS = 0
    if (load > K.under && !displayLimited) {
        s.okS = 0
        s.reason = 'hold (dead band)'
        return SCALER_NONE
    }
    s.okS += dtS
    s.reason = displayLimited && load > K.under ? 'display limited' : 'ok'
    if (s.raised && s.sinceUpS >= K.upSurviveS) {
        s.raised = false
        s.upWaitS = K.upAfterS
    }
    if (s.scale > s.max - 1e-6 || s.okS < s.upWaitS) return SCALER_NONE
    const next = Math.min(s.max, snap(s.scale + K.gridStep))
    const ratio = next / s.scale
    s.okS = 0
    // Vsync hides headroom in the frame time; the GPU time shows it. Without GPU timing the raise is a probe.
    if (gpuMs > 0.2 && workMs * ratio * ratio > budgetMs * K.upHeadroom) {
        s.reason = 'ok (no headroom to raise)'
        return SCALER_NONE
    }
    s.raisedFrom = s.scale
    s.scale = next
    s.raised = true
    s.sinceUpS = 0
    s.settleS = K.settleScaleS
    s.reason = 'scale up'
    return SCALER_SCALE
}
