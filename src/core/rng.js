// Seeded randomness and value noise. Everything in the sim and in placement draws from here (never Math.random),
// so a capture of shot X is the same picture every run.

/** Hash a string to a 32-bit seed (xmur3). */
export function hashSeed(text) {
    let h = 1779033703 ^ text.length
    for (let i = 0; i < text.length; i++) {
        h = Math.imul(h ^ text.charCodeAt(i), 3432918353)
        h = (h << 13) | (h >>> 19)
    }
    h = Math.imul(h ^ (h >>> 16), 2246822507)
    h = Math.imul(h ^ (h >>> 13), 3266489909)
    return (h ^ (h >>> 16)) >>> 0
}

/** mulberry32: a generator `() => float in [0, 1)` from a number or string seed. */
export function createRng(seed = 1) {
    let a = typeof seed === 'string' ? hashSeed(seed) : seed >>> 0
    return function next() {
        a = (a + 0x6d2b79f5) | 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

/** Stateless integer hash to [0, 1): the lattice value behind the noise below. */
export function hash3(x, y, z, seed = 0) {
    let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(z | 0, 1274126177) ^ (seed | 0)
    h = Math.imul(h ^ (h >>> 13), 1103515245)
    h = Math.imul(h ^ (h >>> 15), 2246822519)
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

const fade = (t) => t * t * (3 - 2 * t)
const mix = (a, b, t) => a + (b - a) * t

/** Value noise in [0, 1], C1 continuous. */
export function valueNoise2(x, y, seed = 0) {
    const xi = Math.floor(x)
    const yi = Math.floor(y)
    const u = fade(x - xi)
    const v = fade(y - yi)
    return mix(
        mix(hash3(xi, yi, 0, seed), hash3(xi + 1, yi, 0, seed), u),
        mix(hash3(xi, yi + 1, 0, seed), hash3(xi + 1, yi + 1, 0, seed), u),
        v,
    )
}

/** Value noise in [0, 1], C1 continuous. */
export function valueNoise3(x, y, z, seed = 0) {
    const xi = Math.floor(x)
    const yi = Math.floor(y)
    const zi = Math.floor(z)
    const u = fade(x - xi)
    const v = fade(y - yi)
    const w = fade(z - zi)
    const plane = (k) =>
        mix(
            mix(hash3(xi, yi, k, seed), hash3(xi + 1, yi, k, seed), u),
            mix(hash3(xi, yi + 1, k, seed), hash3(xi + 1, yi + 1, k, seed), u),
            v,
        )
    return mix(plane(zi), plane(zi + 1), w)
}

/** Fractal value noise in [0, 1]: `octaves` layers, each twice the frequency and half the weight. */
export function fbm2(x, y, octaves = 4, seed = 0) {
    let sum = 0
    let amp = 0.5
    let norm = 0
    for (let i = 0; i < octaves; i++) {
        sum += amp * valueNoise2(x, y, seed + i * 101)
        norm += amp
        x *= 2
        y *= 2
        amp *= 0.5
    }
    return sum / norm
}

/** Fractal value noise in [0, 1]. */
export function fbm3(x, y, z, octaves = 4, seed = 0) {
    let sum = 0
    let amp = 0.5
    let norm = 0
    for (let i = 0; i < octaves; i++) {
        sum += amp * valueNoise3(x, y, z, seed + i * 101)
        norm += amp
        x *= 2
        y *= 2
        z *= 2
        amp *= 0.5
    }
    return sum / norm
}
