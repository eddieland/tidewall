// Painted, rusted and galvanised steel, plus the shared toolbox the other non-concrete materials import:
// CPU-built tiling data textures (no bake pass needed, so they work on the WebGL 2 backend too), a triplanar
// sampler, and makeSurface(), the one door to ctx.api.surface().
//
// Cost model: every material here is one or two RGBA8 tiles sampled triplanar (3 or 6 taps with trilinear +
// anisotropic filtering), a handful of mixes, no per-pixel procedural noise. The tiles total about 2.3 MB with mips.
//
// Registers: metal-painted, metal-rust, metal-galv, and -local twins of the first two for props that move
// (object-space mapping, so the rust does not swim when a barrel is kicked).

import {
    faceDirection,
    float,
    Fn,
    mix,
    normalGeometry,
    normalViewGeometry,
    normalWorldGeometry,
    positionGeometry,
    positionView,
    positionWorld,
    smoothstep,
    texture,
    vec3,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

// ---------------------------------------------------------------------------------------------------------------
// CPU noise, all periodic so the tiles repeat without a seam. Deterministic: integer hashes only.

/** Integer lattice hash -> [0, 1). */
export function hash2(ix, iy, seed) {
    let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed, 1442695041)
    h = Math.imul(h ^ (h >>> 13), 1274126177)
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

const wrap = (i, period) => ((i % period) + period) % period

/** Value noise at lattice coordinates (x, y), repeating every `period` cells. Returns 0..1. */
export function valueNoise(x, y, period, seed) {
    const ix = Math.floor(x)
    const iy = Math.floor(y)
    const fx = x - ix
    const fy = y - iy
    const sx = fx * fx * (3 - 2 * fx)
    const sy = fy * fy * (3 - 2 * fy)
    const x0 = wrap(ix, period)
    const x1 = wrap(ix + 1, period)
    const y0 = wrap(iy, period)
    const y1 = wrap(iy + 1, period)
    const a = hash2(x0, y0, seed)
    const b = hash2(x1, y0, seed)
    const c = hash2(x0, y1, seed)
    const d = hash2(x1, y1, seed)
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy
}

/** Fractal value noise over the unit square, tiling. `period` is the cell count of the first octave. */
export function fbm(u, v, period, octaves, seed) {
    let sum = 0
    let amp = 0.5
    let norm = 0
    let p = period
    for (let o = 0; o < octaves; o++) {
        sum += amp * valueNoise(u * p, v * p, p, seed + o * 17)
        norm += amp
        amp *= 0.5
        p *= 2
    }
    return sum / norm
}

const worleyOut = { f1: 0, f2: 0, id: 0 }
/** Tiling Worley noise over the unit square. Returns a shared scratch { f1, f2, id }: distances in cells. */
export function worley(u, v, period, seed) {
    const x = u * period
    const y = v * period
    const ix = Math.floor(x)
    const iy = Math.floor(y)
    let f1 = 9
    let f2 = 9
    let id = 0
    for (let j = -1; j <= 1; j++) {
        for (let i = -1; i <= 1; i++) {
            const cx = wrap(ix + i, period)
            const cy = wrap(iy + j, period)
            const px = ix + i + hash2(cx, cy, seed)
            const py = iy + j + hash2(cx, cy, seed + 7)
            const d = Math.hypot(px - x, py - y)
            if (d < f1) {
                f2 = f1
                f1 = d
                id = hash2(cx, cy, seed + 13)
            } else if (d < f2) f2 = d
        }
    }
    worleyOut.f1 = f1
    worleyOut.f2 = f2
    worleyOut.id = id
    return worleyOut
}

const sstep = (a, b, x) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)
}

/** Wrap a filled RGBA8 buffer as a repeating, mipmapped data texture (linear data, not color). */
export function dataTile(ctx, name, size, bytes) {
    const tile = new THREE.DataTexture(bytes, size, size, THREE.RGBAFormat, THREE.UnsignedByteType)
    tile.name = name
    tile.wrapS = THREE.RepeatWrapping
    tile.wrapT = THREE.RepeatWrapping
    tile.magFilter = THREE.LinearFilter
    tile.minFilter = THREE.LinearMipmapLinearFilter
    tile.generateMipmaps = true
    tile.anisotropy = ctx.tier.level >= 1 ? 8 : 2
    tile.colorSpace = THREE.NoColorSpace
    tile.needsUpdate = true
    return tile
}

/** Build a tile from a per-texel function fn(u, v, out) writing four values in 0..1 into out. */
export function makeTile(ctx, name, size, fn) {
    size *= ctx.tier.textureScale ?? 1
    const bytes = new Uint8Array(size * size * 4)
    const out = [0, 0, 0, 0]
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            fn((x + 0.5) / size, (y + 0.5) / size, out)
            const i = (y * size + x) * 4
            bytes[i] = Math.min(255, Math.max(0, out[0] * 255 + 0.5))
            bytes[i + 1] = Math.min(255, Math.max(0, out[1] * 255 + 0.5))
            bytes[i + 2] = Math.min(255, Math.max(0, out[2] * 255 + 0.5))
            bytes[i + 3] = Math.min(255, Math.max(0, out[3] * 255 + 0.5))
        }
    }
    return dataTile(ctx, name, size, bytes)
}

// ---------------------------------------------------------------------------------------------------------------
// The tiles. Row 0 is v = 0, and v maps to world Y on the two vertical projections, so "down" is toward row 0.

/**
 * Enamel wear, 512 px over 1.6 m. R: chip mask (paint gone). G: rust (bloom round a chip and the run below it).
 * B: grime and water staining. A: height (paint film above bare steel, orange peel, rust scale).
 */
function paintTile(ctx) {
    const size = 512 * (ctx.tier.textureScale ?? 1)
    const chip = new Float32Array(size * size)
    const run = new Float32Array(size * size)
    const wearField = new Float32Array(size * size)
    const cellDist = new Float32Array(size * size)
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const u = (x + 0.5) / size
            const v = (y + 0.5) / size
            // Chips cluster where the large-scale wear field is high: over half the panel is clean enamel. Most
            // are a centimeter across, a few are palm sized, and every edge is ragged.
            const wear = fbm(u, v, 3, 3, 11)
            const warp = (fbm(u, v, 12, 2, 5) - 0.5) * 0.06
            const w = worley(u + warp, v - warp, 17, 23)
            const gate = sstep(0.5, 0.62, wear + (w.id - 0.5) * 0.3)
            const radius = (0.07 + w.id * w.id * w.id * 0.4) * gate
            const ragged = (fbm(u, v, 56, 3, 31) - 0.5) * (0.14 + radius * 1.1)
            const flake = sstep(radius, radius - 0.03, w.f1 + ragged)
            // Pinhead chips pepper the worn areas.
            const speck = sstep(0.8, 0.88, valueNoise(u * 150, v * 150, 150, 37)) * sstep(0.52, 0.7, wear)
            chip[y * size + x] = Math.max(flake, speck * 0.85)
            wearField[y * size + x] = wear
            cellDist[y * size + x] = w.f1
        }
    }
    // Rust runs: each chip weeps downward. Two trips round the column so the streak wraps at the tile edge.
    for (let x = 0; x < size; x++) {
        const column = 0.45 + 0.55 * hash2(x, 3, 77)
        let carry = 0
        for (let pass = 0; pass < 2; pass++) {
            for (let y = size - 1; y >= 0; y--) {
                const i = y * size + x
                carry = Math.max(chip[i] * column, carry * 0.988)
                run[i] = Math.max(run[i], carry)
            }
        }
    }
    const bytes = new Uint8Array(size * size * 4)
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const u = (x + 0.5) / size
            const v = (y + 0.5) / size
            const i = y * size + x
            const c = chip[i]
            // Soften the run sideways with its neighbours so streaks are not one texel wide.
            const streak = (run[i] * 2 + run[y * size + wrap(x - 1, size)] + run[y * size + wrap(x + 1, size)]) / 4
            const halo = sstep(0.0, 1.0, c) // already soft at the rim
            const bloom = sstep(0.5, 0.05, cellDist[i]) * sstep(0.45, 0.62, wearField[i]) * fbm(u, v, 24, 2, 41)
            const rust = Math.min(1, Math.max(halo, bloom * 0.9, streak * streak * 0.75))
            const grime = fbm(u, v, 5, 3, 53) * 0.7 + valueNoise(u * 48, v * 48, 48, 59) * 0.3
            const peel = valueNoise(u * 128, v * 128, 128, 67)
            const scale = fbm(u, v, 64, 2, 71)
            const height = 0.72 + (peel - 0.5) * 0.08 - c * 0.55 + c * scale * 0.3 + rust * (1 - c) * 0.06
            const o = i * 4
            bytes[o] = c * 255
            bytes[o + 1] = rust * 255
            bytes[o + 2] = Math.min(1, grime) * 255
            bytes[o + 3] = Math.min(1, Math.max(0, height)) * 255
        }
    }
    return dataTile(ctx, 'tile-paint-wear', size, bytes)
}

/** Corrosion, 256 px over 0.9 m. R: hue (dark brown to orange). G: flaking scale. B: dark stain. A: height. */
function rustTile(ctx) {
    return makeTile(ctx, 'tile-rust', 256, (u, v, out) => {
        const big = fbm(u, v, 3, 4, 101)
        const fine = fbm(u, v, 28, 3, 103)
        const w = worley(u + (fine - 0.5) * 0.04, v, 18, 107)
        const flake = sstep(0.1, 0.02, w.f2 - w.f1) * 0.6 + sstep(0.55, 0.7, fbm(u, v, 9, 3, 109)) * 0.5
        const pits = sstep(0.62, 0.8, fbm(u, v, 56, 2, 113))
        out[0] = big * 0.65 + fine * 0.35
        out[1] = Math.min(1, flake)
        out[2] = sstep(0.45, 0.75, fbm(u, v, 5, 3, 127)) * 0.8 + pits * 0.2
        out[3] = 0.45 + (fine - 0.5) * 0.35 + w.id * 0.25 * sstep(0.02, 0.1, w.f2 - w.f1) - pits * 0.3
    })
}

/** Hot-dip zinc, 256 px over 0.45 m. R: spangle brightness per crystal. G: crystal edge. B: white rust. A: h. */
function galvTile(ctx) {
    return makeTile(ctx, 'tile-galv', 256, (u, v, out) => {
        const warp = (fbm(u, v, 10, 2, 201) - 0.5) * 0.06
        const w = worley(u + warp, v - warp, 11, 203)
        const w2 = worley(u - warp, v + warp, 29, 211)
        const edge = sstep(0.09, 0.0, w.f2 - w.f1)
        // Feathery crystals: a big spangle broken into shards that share most of its tone.
        out[0] = w.id * 0.7 + w2.id * 0.3
        out[1] = edge
        out[2] = sstep(0.56, 0.78, fbm(u, v, 4, 4, 223)) * (0.6 + 0.4 * fbm(u, v, 40, 2, 227))
        out[3] = 0.5 + (w.id - 0.5) * 0.25 - edge * 0.2
    })
}

const tileCache = new WeakMap()
const builders = { paint: paintTile, rust: rustTile, galv: galvTile }

/** The shared wear tiles, built on first use and cached per ctx: tiles(ctx).paint | .rust | .galv */
export function tiles(ctx) {
    let entry = tileCache.get(ctx)
    if (!entry) {
        entry = {}
        tileCache.set(ctx, entry)
    }
    return {
        get paint() {
            return (entry.paint ??= builders.paint(ctx))
        },
        get rust() {
            return (entry.rust ??= builders.rust(ctx))
        },
        get galv() {
            return (entry.galv ??= builders.galv(ctx))
        },
    }
}

// ---------------------------------------------------------------------------------------------------------------
// TSL helpers

/** Mapping frames: world space for the static level, object space for props that move. */
export function mappingSpace(space) {
    if (space === 'local') return { position: positionGeometry, normal: normalGeometry, space: 'local' }
    return { position: positionWorld, normal: normalWorldGeometry, space: 'world' }
}

/**
 * Triplanar sample of a tile with Y up on the two vertical projections (so runs and stains fall the right way).
 * Returns a vec4 node. `scale` is repeats per meter; `offset` shifts the lookup to decorrelate a second read.
 */
export function triplanar(tile, map, scale, offset = 0) {
    const p = map.position.mul(scale).add(offset)
    const w = map.normal.abs().pow(4).toVar()
    const sum = w.x.add(w.y).add(w.z)
    const x = texture(tile, p.zy)
    const y = texture(tile, p.xz)
    const z = texture(tile, p.xy)
    return x.mul(w.x).add(y.mul(w.y)).add(z.mul(w.z)).div(sum)
}

/**
 * View-space normal from a float height in meters, by screen-space derivatives (three's perturbNormalArb with
 * real units). Only used when the shading feature did not turn spec.height into a normal itself.
 */
const bumpFromHeight = Fn(([h]) => {
    const sx = positionView.dFdx()
    const sy = positionView.dFdy()
    const n = normalViewGeometry.normalize()
    const r1 = sy.cross(n)
    const r2 = n.cross(sx)
    const det = sx.dot(r1).mul(faceDirection)
    const grad = det.sign().mul(h.dFdx().mul(r1).add(h.dFdy().mul(r2)))
    return det.abs().mul(n).sub(grad).normalize()
})

/**
 * The one door to ctx.api.surface(). Passes the spec through and, if the surface that came back has no normal
 * of its own (the shading feature is absent or failed, so this is the skeleton's plain material), adds the
 * height as a derivative bump so the material still reads. `after(material)` sets plain Material properties
 * the spec has no field for (alphaTest, depthWrite).
 */
export function makeSurface(ctx, spec, after) {
    const material = ctx.api.surface(spec)
    material.name = spec.name
    if (!material.normalNode && spec.height !== undefined && spec.height.isNode === true) {
        material.normalNode = bumpFromHeight(spec.height.mul(spec.bumpScale ?? 0.002))
    }
    if (after) after(material)
    return material
}

// ---------------------------------------------------------------------------------------------------------------
// Materials

// Muted green-grey machine enamel (about sRGB #5c6e64), and what shows where it has gone.
const ENAMEL = vec3(0.107, 0.156, 0.127)
const RUST_ORANGE = vec3(0.21, 0.068, 0.02)
const RUST_BROWN = vec3(0.07, 0.03, 0.015)
const RUST_BLACK = vec3(0.022, 0.014, 0.011)
const STEEL = vec3(0.3, 0.3, 0.31)

/**
 * The painted-steel graph, exported so other owners can tint it (machinery in another color, a hazard coat).
 * `paint` is a vec3 node of the intact coat. Returns { color, roughness, metalness, height, chip, rust, grime }.
 */
export function paintedSteel(ctx, map, paint) {
    const t = triplanar(tiles(ctx).paint, map, 1 / 1.6).toVar()
    // A second, coarser read breaks the 1.6 m repeat: panels differ in how far gone they are.
    const far = triplanar(tiles(ctx).paint, map, 1 / 7.3, 0.37).toVar()
    // The coarse read gates the wear outright (critic round 1: every rail post carried the same rust): where it
    // is low a stretch of steel is clean, where it is high the chips are larger and the runs longer.
    const gone = smoothstep(0.4, 0.6, far.b).toVar()
    const chip = smoothstep(0.4, 0.6, t.r.mul(gone.mul(0.9).add(0.25)))
    const rust = t.g.mul(gone.mul(1.1).add(0.08)).saturate()
    const grime = t.b.mul(0.6).add(far.b.mul(0.4))

    const coat = paint.mul(grime.mul(0.55).add(0.62))
    const stain = mix(RUST_ORANGE, RUST_BROWN, grime)
    // Inside a scab: dark scale in the pits, orange bloom on the high flakes, never one flat brown.
    const scale = mix(RUST_BLACK, RUST_ORANGE, t.a.mul(2.2).sub(0.1).saturate()).mul(t.b.mul(0.7).add(0.6))
    // Fresh damage keeps a glint of steel in the middle of the scab.
    const scab = mix(scale, STEEL, smoothstep(0.85, 0.99, t.r).mul(far.r.oneMinus()).mul(0.45))
    const color = mix(mix(coat, stain, rust.mul(rust).mul(0.7)), scab, chip)

    return {
        color,
        // Wet enamel: about 0.35, so a tube's top edge catches a thin line of the nearest lamp.
        roughness: mix(mix(float(0.3), float(0.42), grime), float(0.88), chip.max(rust.mul(0.85))),
        metalness: chip.mul(0.35),
        height: t.a,
        chip,
        rust,
        grime,
    }
}

function rustedSteel(ctx, map) {
    const t = triplanar(tiles(ctx).rust, map, 1 / 0.9).toVar()
    const far = triplanar(tiles(ctx).rust, map, 1 / 5.1, 0.61).toVar()
    const hue = t.r.mul(0.6).add(far.r.mul(0.55)).sub(0.08).saturate()
    const body = mix(RUST_BROWN, RUST_ORANGE, smoothstep(0.3, 0.8, hue))
    const dark = t.b.mul(0.7).add(far.b.mul(0.5)).saturate()
    const flake = t.g
    const color = mix(body, RUST_BLACK, dark.mul(0.8)).mul(flake.mul(0.35).add(0.8))
    return {
        color,
        roughness: mix(float(0.78), float(0.96), hue),
        // Mill scale and worn patches still read as metal; the powdery orange does not.
        metalness: dark.mul(0.45).add(0.1),
        height: t.a.add(far.a.mul(0.5)),
    }
}

function galvanisedSteel(ctx, map) {
    const t = triplanar(tiles(ctx).galv, map, 1 / 0.45).toVar()
    const far = triplanar(tiles(ctx).galv, map, 1 / 3.7, 0.23).toVar()
    const whiteRust = smoothstep(0.35, 0.8, far.b.mul(0.8).add(t.b.mul(0.4)))
    // Weathered zinc: a dull pale grey patina, the spangle a faint change of tone and gloss from crystal to
    // crystal. Kept light so a railing or conduit still reads as a pale line at 20 m.
    const zinc = vec3(0.46, 0.49, 0.52).mul(t.r.mul(0.24).add(0.84)).mul(t.g.mul(-0.12).add(1))
    const color = mix(zinc, vec3(0.5, 0.52, 0.51), whiteRust)
    return {
        color,
        // Each crystal has its own gloss, which is what makes the spangle flash as you walk past.
        roughness: mix(t.r.mul(0.2).add(0.36), float(0.85), whiteRust),
        metalness: mix(float(0.7), float(0.1), whiteRust),
        height: t.a,
    }
}

export function register(ctx, add) {
    for (const space of ['world', 'local']) {
        const suffix = space === 'local' ? '-local' : ''
        const map = mappingSpace(space)

        const painted = paintedSteel(ctx, map, ENAMEL)
        add(
            `metal-painted${suffix}`,
            makeSurface(ctx, {
                name: `metal-painted${suffix}`,
                color: painted.color,
                roughness: painted.roughness,
                metalness: painted.metalness,
                height: painted.height,
                bumpScale: 0.0022,
                wet: 0.8,
                space,
            }),
        )

        const rusted = rustedSteel(ctx, map)
        add(
            `metal-rust${suffix}`,
            makeSurface(ctx, {
                name: `metal-rust${suffix}`,
                color: rusted.color,
                roughness: rusted.roughness,
                metalness: rusted.metalness,
                height: rusted.height,
                bumpScale: 0.003,
                wet: 0.9,
                space,
            }),
        )
    }

    const galv = galvanisedSteel(ctx, mappingSpace('world'))
    add(
        'metal-galv',
        makeSurface(ctx, {
            name: 'metal-galv',
            color: galv.color,
            roughness: galv.roughness,
            metalness: galv.metalness,
            height: galv.height,
            bumpScale: 0.0006,
            wet: 0.6,
        }),
    )
}
