// Bake a TSL function of uv into a mipmapped, repeating texture at load (NOTES.md "Materials").
//
//   const tex = bakeTile(ctx, 'rust-detail', 512, (uv) => vec4(tileFbm(uv, 8, 5, 3), 0, 0, 1))
//   texture(tex, positionWorld.xz.mul(0.5))        // sample it like any repeating texture
//
// Why bake: per-pixel procedural noise costs tens of hashes a pixel and shimmers at distance, where a baked tile
// costs one filtered, mipmapped, anisotropic sample. The price is that the function must be PERIODIC in uv, which
// three's mx_* noises are not. The tile* helpers below are (integer lattice, wrapped), so use those.
//
// bakeTile never throws and never returns undefined: on any failure it returns a small flat fallback texture, so
// the material that samples it still draws.

import {
    Fn,
    float,
    floor,
    fract,
    mix,
    mod,
    mx_cell_noise_float,
    mx_cell_noise_vec3,
    uv,
    vec2,
    vec3,
    vec4,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

/** name -> texture, so two materials asking for the same tile share one bake. */
const cache = new Map()
/** Render targets kept so they can be disposed (disposeTiles). */
const targets = new Map()

function fallbackTexture(name, rgba) {
    const data = new Uint8Array(4 * 4)
    for (let i = 0; i < 4; i++) {
        for (let c = 0; c < 4; c++) data[i * 4 + c] = Math.round(Math.min(1, Math.max(0, rgba[c] ?? 0.5)) * 255)
    }
    const tex = new THREE.DataTexture(data, 2, 2, THREE.RGBAFormat, THREE.UnsignedByteType)
    tex.name = `tile-${name}-fallback`
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping
    tex.minFilter = tex.magFilter = THREE.LinearFilter
    tex.colorSpace = THREE.NoColorSpace
    tex.needsUpdate = true
    tex.userData.fallback = true
    return tex
}

/**
 * Bake `fn(uv) -> float | vec3 | vec4 node` into a size x size repeating, mipmapped texture. Linear values, no
 * tone mapping, no color space conversion: what the function returns is what a sample reads back.
 *
 * @param {object} ctx
 * @param {string} name   cache key and debug name; asking twice for the same name returns the first bake
 * @param {number} size   texels per side on the ultra and high tiers; the low tier bakes at half (min 256)
 * @param {(uv: object) => object} fn   must be periodic over uv 0..1 (use the tile* helpers)
 * @param {object} [opts]
 * @param {number} [opts.type]         THREE.HalfFloatType (default: smooth heights, values above 1) or
 *                                     THREE.UnsignedByteType (a quarter of the memory, fine for masks)
 * @param {number} [opts.anisotropy]   default by tier: 8 ultra, 4 high, 1 low
 * @param {number[]} [opts.fallback]   rgba 0..1 of the flat texture returned if the bake fails (default mid grey)
 * @param {boolean} [opts.exactSize]   true: do not halve on the low tier
 * @returns {THREE.Texture}
 */
export function bakeTile(ctx, name, size, fn, opts = {}) {
    const cached = cache.get(name)
    if (cached) return cached

    const fallback = opts.fallback ?? [0.5, 0.5, 0.5, 1]
    const renderer = ctx?.renderer
    let material = null
    let target = null
    let previousTarget = null
    let previousMrt = null
    let bound = false
    try {
        if (!renderer) throw new Error('no renderer')
        const level = ctx.tier?.level ?? 1
        const texels = opts.exactSize || level > 0 ? size : Math.max(256, size >> 1)
        const maxAniso = renderer.getMaxAnisotropy?.() ?? 1
        const anisotropy = Math.min(maxAniso, opts.anisotropy ?? (level >= 2 ? 8 : level === 1 ? 4 : 1))

        target = new THREE.RenderTarget(texels, texels, {
            type: opts.type ?? THREE.HalfFloatType,
            format: THREE.RGBAFormat,
            depthBuffer: false,
            colorSpace: THREE.NoColorSpace,
            generateMipmaps: true,
            minFilter: THREE.LinearMipmapLinearFilter,
            magFilter: THREE.LinearFilter,
            wrapS: THREE.RepeatWrapping,
            wrapT: THREE.RepeatWrapping,
            anisotropy,
        })
        target.texture.name = `tile-${name}`

        material = new THREE.NodeMaterial()
        material.name = `bake-${name}`
        // Fn gives the helpers a stack to declare variables in. The raw fragment output skips lighting and fog.
        material.fragmentNode = Fn(() => vec4(fn(uv())))()
        material.depthTest = false
        material.depthWrite = false

        const quad = new THREE.QuadMesh(material)
        quad.name = `bake-quad-${name}`

        previousTarget = renderer.getRenderTarget()
        previousMrt = renderer.getMRT?.() ?? null
        bound = true
        if (previousMrt) renderer.setMRT(null)
        renderer.setRenderTarget(target)
        quad.render(renderer)

        const tex = target.texture
        tex.userData.tile = { name, size: texels }
        cache.set(name, tex)
        targets.set(name, target)
        return tex
    } catch (error) {
        console.warn(`[bakeTile] "${name}" failed, using a flat texture:`, error)
        ctx?.toast?.(`Material tile "${name}" could not be baked: using a flat stand-in.`, 'warn')
        target?.dispose()
        const tex = fallbackTexture(name, fallback)
        cache.set(name, tex)
        return tex
    } finally {
        if (bound) {
            renderer.setRenderTarget(previousTarget)
            if (previousMrt) renderer.setMRT(previousMrt)
        }
        material?.dispose()
    }
}

/** Free every baked tile (for a level unload or a device-loss rebuild). */
export function disposeTiles() {
    for (const target of targets.values()) target.dispose()
    for (const tex of cache.values()) if (tex.userData.fallback) tex.dispose()
    targets.clear()
    cache.clear()
}

// ---------------------------------------------------------------------------------------------------------------
// Periodic noise for bake functions. `freq` is the number of lattice cells across the tile and must be an integer
// (a number, or [fx, fy] for stretched noise such as wood grain or drip streaks); the lattice wraps at the tile
// edge, so the result tiles seamlessly. `seed` is any number; different seeds give unrelated patterns. These are
// bake-time only (dozens of hashes a texel): never call them from a material's per-pixel graph.
// ---------------------------------------------------------------------------------------------------------------

const freq2 = (freq) => (Array.isArray(freq) ? vec2(freq[0], freq[1]) : vec2(freq, freq))

/** Random 0..1 per lattice cell, wrapped. `cell` is a vec2 of integers (as floats). */
const cellRandom = (cell, period, seed) => mx_cell_noise_float(vec3(mod(cell, period).add(0.5), float(seed).add(0.5)))
/** Random vec3 0..1 per lattice cell, wrapped. */
const cellRandom3 = (cell, period, seed) => mx_cell_noise_vec3(vec3(mod(cell, period).add(0.5), float(seed).add(0.5)))

/** Tileable value noise, 0..1, quintic interpolation. */
export function tileNoise(uvNode, freq, seed = 0) {
    const period = freq2(freq)
    const p = uvNode.mul(period).toVar()
    const i = floor(p).toVar()
    const f = fract(p).toVar()
    const w = f
        .mul(f)
        .mul(f)
        .mul(f.mul(f.mul(6).sub(15)).add(10))
        .toVar()
    const a = cellRandom(i, period, seed)
    const b = cellRandom(i.add(vec2(1, 0)), period, seed)
    const c = cellRandom(i.add(vec2(0, 1)), period, seed)
    const d = cellRandom(i.add(vec2(1, 1)), period, seed)
    return mix(mix(a, b, w.x), mix(c, d, w.x), w.y)
}

/** Tileable fBm of value noise, 0..1 (centered on 0.5). Each octave doubles the frequency. */
export function tileFbm(uvNode, freq, octaves = 4, seed = 0, gain = 0.5) {
    const base = Array.isArray(freq) ? freq : [freq, freq]
    let sum = null
    let amp = 1
    let total = 0
    for (let o = 0; o < octaves; o++) {
        const scale = 2 ** o
        const n = tileNoise(uvNode, [base[0] * scale, base[1] * scale], seed + o * 17.13).mul(amp)
        sum = sum ? sum.add(n) : n
        total += amp
        amp *= gain
    }
    return sum.div(total)
}

/** Tileable ridged fBm, 0..1: bright thin ridges (veins, scratches, crack-like lines). */
export function tileRidged(uvNode, freq, octaves = 4, seed = 0, gain = 0.5) {
    const base = Array.isArray(freq) ? freq : [freq, freq]
    let sum = null
    let amp = 1
    let total = 0
    for (let o = 0; o < octaves; o++) {
        const scale = 2 ** o
        const n = tileNoise(uvNode, [base[0] * scale, base[1] * scale], seed + o * 31.7)
        const ridge = n.mul(2).sub(1).abs().oneMinus()
        const r = ridge.mul(ridge).mul(amp)
        sum = sum ? sum.add(r) : r
        total += amp
        amp *= gain
    }
    return sum.div(total)
}

/**
 * Tileable Worley (cell) noise. Returns vec4(F1, F2, id, edge): distance to the nearest and second nearest
 * feature point in cell units, a random 0..1 id of the nearest cell, and F2 - F1 (0 on cell borders: cracks,
 * mortar lines, flake edges). `jitter` 0 gives a regular grid, 1 fully random points.
 */
export function tileWorley(uvNode, freq, seed = 0, jitter = 1) {
    const period = freq2(freq)
    const p = uvNode.mul(period).toVar()
    const i = floor(p).toVar()
    const f = fract(p).toVar()
    const f1 = float(8).toVar()
    const f2 = float(8).toVar()
    const id = float(0).toVar()
    for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
            const offset = vec2(ox, oy)
            const rnd = cellRandom3(i.add(offset), period, seed).toVar()
            const point = offset.add(mix(vec2(0.5, 0.5), rnd.xy, jitter)).sub(f)
            const d = point.length().toVar()
            const nearer = d.lessThan(f1)
            f2.assign(nearer.select(f1, f2.min(d)))
            id.assign(nearer.select(rnd.z, id))
            f1.assign(f1.min(d))
        }
    }
    return vec4(f1, f2, id, f2.sub(f1))
}

/** Random 0..1 per cell of an integer grid over the tile (plank tints, panel shades). Wraps. */
export function tileCell(uvNode, freq, seed = 0) {
    const period = freq2(freq)
    return cellRandom(floor(uvNode.mul(period)), period, seed)
}
