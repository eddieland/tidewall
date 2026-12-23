// Quality tiers (NOTES.md "Tiers"). Every module reads its budget from ctx.tier; no literal counts elsewhere.
// The numbers are reasoned, not measured: there is no GPU on the build machine. The profiler and the automatic
// scaler (P4) correct a wrong guess at runtime by moving ctx.renderScale and, if needed, stepping the tier down.

export const TIERS = {
    // RTX 5090 class on an OLED HDR monitor: native resolution, everything on.
    ultra: {
        name: 'ultra',
        level: 2,
        renderScale: 1.0, // fraction of the (capped) device pixel ratio the scene is rendered at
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
}

const SOFTWARE = /swiftshader|llvmpipe|lavapipe|softpipe|software|basic render|warp/i
const MOBILE_GPU = /qualcomm|adreno|\barm\b|mali|imagination|powervr|samsung|xclipse|broadcom/i
const INTEL_DISCRETE = /\barc\b|xe-?hpg|dg[12]|alchemist|battlemage/i

/**
 * Pick a tier name from what is known about the machine. Pure, so it can be reasoned about and tested.
 *
 * @param {object} facts
 * @param {'webgpu' | 'webgl2'} facts.backend
 * @param {{ vendor?: string, architecture?: string, description?: string, fallback?: boolean } | null} facts.adapter
 * @param {boolean} [facts.mobile] a phone or tablet user agent
 * @param {string | null} [facts.override] the ?tier= parameter
 * @returns {'ultra' | 'high' | 'low'}
 */
export function pickTierName({ backend, adapter, mobile = false, override = null }) {
    if (override && Object.hasOwn(TIERS, override)) return override
    if (backend !== 'webgpu' || !adapter) return 'low'

    const text = `${adapter.vendor ?? ''} ${adapter.architecture ?? ''} ${adapter.description ?? ''}`.toLowerCase()
    if (adapter.fallback || SOFTWARE.test(text)) return 'low'
    if (mobile || MOBILE_GPU.test(text)) return 'low'
    if (text.includes('apple')) return 'high'
    if (text.includes('nvidia')) return 'ultra'
    // AMD ships integrated and discrete parts under one vendor string; assume discrete and let the automatic
    // scaler pull an APU down, since under-rating a desktop card wastes the showpiece.
    if (/\bamd\b|\bati\b|radeon/.test(text)) return 'ultra'
    if (text.includes('intel')) return INTEL_DISCRETE.test(text) ? 'ultra' : 'high'
    // Unknown or hidden vendor (some browsers blank it): the middle tier, then auto scaling.
    return 'high'
}

/**
 * The detection wrapper: reads ?tier=, the user agent and the adapter facts, returns a fresh copy of the tier
 * (modules may not mutate the table, and the auto scaler may tune the copy).
 */
export function detectTier({ backend, adapter, params }) {
    const override = params?.get('tier') ?? null
    const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent
    const mobile = /android|iphone|ipad|mobile/i.test(ua)
    const name = pickTierName({ backend, adapter, mobile, override })
    return { ...TIERS[name], detected: override && override === name ? 'override' : 'auto' }
}
