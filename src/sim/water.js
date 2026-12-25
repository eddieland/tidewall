// The water: forty pillars standing in knee-deep black water is the image of this demo.
//
// Three layers, cheapest first, so every tier and the WebGL 2 fallback get water that reads as water:
//
//   1. Analytic (all tiers, far field, no-compute fallback): two scrolling taps of a baked, mipmapped, tileable
//      ripple-gradient tile (wind) plus two lattices of procedural rain rings, dense under the ceiling openings.
//   2. Compute (WebGPU): a heightfield wave equation in a camera-following window of ctx.tier.waterRes cells,
//      scrolled in whole cells so it never swims, with an obstacle mask rasterized from the layout, seeded rain
//      drops and a queue of impulses (footsteps, debris). Ping-pong between two rgba16f storage
//      textures, two substeps a frame, so the surface always samples the same texture with one filtered tap.
//   3. Shading: fresnel mix of (a) a planar reflection whose lookup is displaced by the true change of the
//      reflected ray, which is what smears lamps into long vertical streaks, and (b) the scene behind the surface,
//      refracted and absorbed to black-green within a meter. Lamp glints from the eight nearest lamps, a
//      light-grid lobe, storm glints under the openings, contact foam and a dark meniscus.
//
// Units: meters, scene-linear radiance (NOTES.md "Light units").

import {
    Fn,
    If,
    Loop,
    cameraFar,
    cameraNear,
    cameraPosition,
    cameraViewMatrix,
    clamp,
    dot,
    exp,
    float,
    floor,
    fract,
    hash,
    instanceIndex,
    int,
    ivec2,
    length,
    log2,
    max,
    min,
    mix,
    normalize,
    perspectiveDepthToViewZ,
    positionLocal,
    positionView,
    positionWorld,
    pow,
    reflect,
    reflector,
    saturate,
    screenSize,
    screenUV,
    select,
    sin,
    smoothstep,
    texture,
    textureLoad,
    textureStore,
    transformNormalToView,
    uint,
    uniform,
    uniformArray,
    uvec2,
    vec2,
    vec3,
    vec4,
    viewportDepthTexture,
    viewportSharedTexture,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

import { BORE_RAMP_M, boreNodes } from './flood.js'

// ---------------------------------------------------------------------------------------------------------------
// Tunables. Lengths in meters, rates per second.

const MASK_CELL_M = 0.125 // world-space obstacle/rain/proximity mask resolution
const SUBSTEP_S = 1 / 120 // fixed sim substep; two substeps (one ping-pong pair) per 1/60 s
const WAVE_SPEED_MPS = 1.7 // a little under the shallow-water speed for 0.55 m, which reads as heavy water
const DAMPING = 0.9935 // velocity kept per substep: rings live about a second and a half
const REST_PULL = 0.998 // height kept per substep: stops the mean level drifting, too slow to damp a ripple
const RAIN_LATTICE = 4 // sim drops are placed on a lattice of this many cells
const RAIN_HEAVY = 9 // sim drops per square meter per second under an opening
const RAIN_DRIP = 0.12 // and everywhere else: the ceiling leaks
const MAX_IMPULSES = 8 // impulses applied per frame; the rest wait in the queue
const QUEUE_SIZE = 48
const GLINT_LAMPS = 8 // nearest lamps evaluated analytically per pixel
const PREWARM_PAIRS = 100 // substep pairs run behind the loading screen so frame one is already raining
const GLINT_BLOCKED = 0.1 // weight kept by a lamp whose mirror image is behind a pillar or baffle
const GLINT_EASE_PER_S = 5 // how fast that weight follows the ray test
const REFLECTION_MAX = 4 // reflected radiance cap (x white): a lamp core must not alias into 1 px sparks
const NO_REFLECT_LAYER = 1 // objects on this layer are skipped by the planar reflection (published in the API)

/** Sim cell size per tier: finer cells near the camera on better hardware, the same wave speed on all. */
const cellSizeM = (tier) => (tier.level >= 2 ? 0.075 : tier.level === 1 ? 0.11 : 0.16)

/** Resolution of the planar reflection as a fraction of the drawing buffer; 0 = no planar pass. */
function planarScaleFor(ctx) {
    const asked = Number.parseFloat(ctx.params?.get('planar') ?? '')
    if (Number.isFinite(asked)) return Math.min(Math.max(asked, 0), 1)
    const planar = ctx.tier.planar
    if (typeof planar === 'number') return planar
    if (planar === true) return 0.5
    // Ultra says "SSR covers it", but SSR cannot see a transparent surface and cannot reflect a lamp that is
    // off screen, and the lamp streaks are the shot. A half-resolution planar pass is small change on that GPU.
    return ctx.tier.level >= 2 ? 0.5 : 0
}

// ---------------------------------------------------------------------------------------------------------------
// CPU bakes (once, seeded)

/**
 * A tileable ripple tile: rg = height gradient (scaled so its rms is 1/3 of full range), b = height. Sums of
 * integer-frequency sines, so it wraps exactly and mipmaps to "calm" with distance instead of to noise.
 */
function bakeRippleTile(rng, wind) {
    const size = 256
    const waves = []
    for (let i = 0; i < 40; i++) {
        // Directions cluster around the wind but cover every heading, so two scrolled taps never line up.
        const spread = (rng() - 0.5) * (rng() < 0.6 ? 1.6 : 6.28)
        const heading = Math.atan2(wind.z, wind.x) + spread
        const freq = 2 + Math.floor(rng() ** 1.6 * 26)
        const kx = Math.round(Math.cos(heading) * freq)
        const kz = Math.round(Math.sin(heading) * freq)
        const k = Math.hypot(kx, kz) || 1
        waves.push({ kx, kz, amp: k ** -1.45, phase: rng() * Math.PI * 2 })
    }
    const gx = new Float32Array(size * size)
    const gz = new Float32Array(size * size)
    const h = new Float32Array(size * size)
    let sumG = 0
    let maxH = 1e-6
    for (let j = 0; j < size; j++) {
        for (let i = 0; i < size; i++) {
            let hx = 0
            let dx = 0
            let dz = 0
            for (const w of waves) {
                const a = (Math.PI * 2 * (w.kx * i + w.kz * j)) / size + w.phase
                hx += w.amp * Math.sin(a)
                const c = w.amp * Math.cos(a)
                dx += c * w.kx
                dz += c * w.kz
            }
            const o = j * size + i
            h[o] = hx
            gx[o] = dx
            gz[o] = dz
            sumG += dx * dx + dz * dz
            maxH = Math.max(maxH, Math.abs(hx))
        }
    }
    const rms = Math.sqrt(sumG / (2 * size * size)) || 1
    const data = new Uint8Array(size * size * 4)
    const pack = (v) => Math.max(0, Math.min(255, Math.round((v * 0.5 + 0.5) * 255)))
    for (let o = 0; o < size * size; o++) {
        data[o * 4] = pack(gx[o] / (3 * rms))
        data[o * 4 + 1] = pack(gz[o] / (3 * rms))
        data[o * 4 + 2] = pack(h[o] / maxH)
        data[o * 4 + 3] = 255
    }
    const tile = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType)
    tile.name = 'water-ripple-tile'
    tile.wrapS = THREE.RepeatWrapping
    tile.wrapT = THREE.RepeatWrapping
    tile.magFilter = THREE.LinearFilter
    tile.minFilter = THREE.LinearMipmapLinearFilter
    tile.generateMipmaps = true
    tile.anisotropy = 8 // the surface is always seen at a grazing angle
    tile.colorSpace = THREE.NoColorSpace
    tile.needsUpdate = true
    return tile
}

/**
 * The world-space mask over the hall, MASK_CELL_M per texel: r = solid at the water line (pillars and solids that
 * cross it), g = rain and storm light reach the water here (the openings, slid down the storm direction),
 * b = proximity to a solid (0.5 on the edge, fading to 0 half a meter out), a = 255.
 */
function createMask(layout, stormDir) {
    const hallMin = layout?.hall?.min ?? [-42, 0, -84]
    const hallMax = layout?.hall?.max ?? [42, 22, 84]
    const width = Math.round((hallMax[0] - hallMin[0]) / MASK_CELL_M)
    const height = Math.round((hallMax[2] - hallMin[2]) / MASK_CELL_M)
    const data = new Uint8Array(width * height * 4)
    const a = new Float32Array(width * height)
    const b = new Float32Array(width * height)

    const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.UnsignedByteType)
    tex.name = 'water-mask'
    tex.magFilter = THREE.LinearFilter
    tex.minFilter = THREE.LinearFilter
    tex.generateMipmaps = false
    tex.colorSpace = THREE.NoColorSpace

    const toI = (x) => (x - hallMin[0]) / MASK_CELL_M
    const toJ = (z) => (z - hallMin[2]) / MASK_CELL_M
    const fillRect = (field, x0, z0, x1, z1, value) => {
        const i0 = Math.max(0, Math.floor(toI(x0)))
        const i1 = Math.min(width, Math.ceil(toI(x1)))
        const j0 = Math.max(0, Math.floor(toJ(z0)))
        const j1 = Math.min(height, Math.ceil(toJ(z1)))
        for (let j = j0; j < j1; j++) field.fill(value, j * width + i0, j * width + Math.max(i0, i1))
    }
    // Separable box blur of `src` into `dst` through `tmp`-free two-pass running sums; radius in texels.
    const blur = (src, dst, radius) => {
        const norm = 1 / (radius * 2 + 1)
        for (let j = 0; j < height; j++) {
            const row = j * width
            let sum = 0
            for (let i = -radius; i <= radius; i++) sum += src[row + Math.min(width - 1, Math.max(0, i))]
            for (let i = 0; i < width; i++) {
                dst[row + i] = sum * norm
                sum += src[row + Math.min(width - 1, i + radius + 1)] - src[row + Math.max(0, i - radius)]
            }
        }
        for (let i = 0; i < width; i++) {
            let sum = 0
            for (let j = -radius; j <= radius; j++) sum += dst[Math.min(height - 1, Math.max(0, j)) * width + i]
            for (let j = 0; j < height; j++) {
                src[j * width + i] = sum * norm
                sum += dst[Math.min(height - 1, j + radius + 1) * width + i] - dst[Math.max(0, j - radius) * width + i]
            }
        }
    }

    /** Rasterize for a water level. Allocation-free, so the set piece can call it again as the hall floods. */
    function rebuild(levelM) {
        // r: solids at the water line
        a.fill(0)
        for (const s of layout?.solids ?? []) {
            if (!s?.min || !s?.max || s.dynamic) continue
            if (s.min[1] < levelM - 0.02 && s.max[1] > levelM + 0.02) {
                fillRect(a, s.min[0], s.min[2], s.max[0], s.max[2], 1)
            }
        }
        for (const p of layout?.pillars ?? []) {
            const hx = (p.size?.[0] ?? 2.2) / 2
            const hz = (p.size?.[2] ?? 7) / 2
            const top = (p.pos[1] ?? 0) + (p.size?.[1] ?? 22)
            if (levelM > top) continue
            // A stadium inside the pillar's box: never larger than the real lozenge, so the sim and the foam
            // never claim water that can be seen.
            const i0 = Math.max(0, Math.floor(toI(p.pos[0] - hx)))
            const i1 = Math.min(width, Math.ceil(toI(p.pos[0] + hx)))
            const j0 = Math.max(0, Math.floor(toJ(p.pos[2] - hz)))
            const j1 = Math.min(height, Math.ceil(toJ(p.pos[2] + hz)))
            for (let j = j0; j < j1; j++) {
                const dz = Math.abs(hallMin[2] + (j + 0.5) * MASK_CELL_M - p.pos[2])
                const over = Math.max(0, dz - (hz - hx))
                for (let i = i0; i < i1; i++) {
                    const dx = hallMin[0] + (i + 0.5) * MASK_CELL_M - p.pos[0]
                    if (dx * dx + over * over <= hx * hx) a[j * width + i] = 1
                }
            }
        }
        for (let o = 0; o < a.length; o++) data[o * 4] = a[o] > 0.5 ? 255 : 0
        // b: proximity = the solid mask blurred over half a meter
        blur(a, b, 4)
        for (let o = 0; o < a.length; o++) data[o * 4 + 2] = Math.round(Math.min(1, a[o]) * 255)

        // g: where rain and storm light land. The storm comes down along -stormDir, so the footprint of an
        // opening at height y is slid by the slant over the drop to the water.
        a.fill(0)
        for (const g of layout?.grates ?? []) {
            if (!g?.min || !g?.max) continue
            const drop = (g.y ?? hallMax[1]) - levelM
            const sx = (-stormDir.x / stormDir.y) * drop
            const sz = (-stormDir.z / stormDir.y) * drop
            fillRect(a, g.min[0] + sx, g.min[1] + sz, g.max[0] + sx, g.max[1] + sz, 1)
        }
        blur(a, b, 7)
        for (let o = 0; o < a.length; o++) {
            data[o * 4 + 1] = Math.round(Math.min(1, a[o]) * 255)
            data[o * 4 + 3] = 255
        }
        tex.needsUpdate = true
        return levelM
    }

    return { tex, width, height, hallMin, hallMax, rebuild }
}

/**
 * One mesh for the whole hall: a uniform patch over the sim window (two cells per quad), then rings that double
 * out to the far walls. The vertex shader clamps it to the hall, so the outer rings cost a few hundred triangles.
 */
function buildSurfaceGeometry(halfM, quadM) {
    const coords = []
    const inner = Math.round((halfM * 2) / quadM)
    for (let i = 0; i <= inner; i++) coords.push(-halfM + i * quadM)
    let edge = halfM
    let step = quadM * 4
    while (edge < 260) {
        edge += step
        step *= 1.7
        coords.unshift(-edge)
        coords.push(edge)
    }
    const n = coords.length
    const positions = new Float32Array(n * n * 3)
    for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
            const o = (j * n + i) * 3
            positions[o] = coords[i]
            positions[o + 1] = 0
            positions[o + 2] = coords[j]
        }
    }
    const indices = new Uint32Array((n - 1) * (n - 1) * 6)
    let k = 0
    for (let j = 0; j < n - 1; j++) {
        for (let i = 0; i < n - 1; i++) {
            const p = j * n + i
            indices[k++] = p
            indices[k++] = p + n
            indices[k++] = p + 1
            indices[k++] = p + 1
            indices[k++] = p + n
            indices[k++] = p + n + 1
        }
    }
    const geometry = new THREE.BufferGeometry()
    geometry.name = 'water-surface-geometry'
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geometry.setIndex(new THREE.BufferAttribute(indices, 1))
    // The shader moves and clamps it; three must never cull it by this box.
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e5)
    return geometry
}

// ---------------------------------------------------------------------------------------------------------------

const scratch = new THREE.Vector3()
const forward = new THREE.Vector3()

/** 1 below `lo`, 0 above `hi` (smoothstep with its edges the right way round, which WGSL insists on). */
const fall = (lo, hi, x) => smoothstep(lo, hi, x).oneMinus()

/** Everything update() needs, set by init. */
let S = null

export const feature = {
    id: 'water',
    label: 'Compute water',
    describe:
        'Heightfield wave sim in compute around the camera, planar reflections smeared by its normals, ' +
        'absorbing refraction, lamp and storm glints, contact foam',

    async init(ctx) {
        const { renderer, scene, camera, tier, layout } = ctx
        const u = ctx.u
        const state = {}
        S = null
        const rng = ctx.rng((layout?.seed ?? 9) ^ 0x77a7e4)
        const stormDir = u.lightningDir.value
        const wind = new THREE.Vector3(-stormDir.x, 0, -stormDir.z).normalize()

        const hallMin = layout?.hall?.min ?? [-42, 0, -84]
        const hallMax = layout?.hall?.max ?? [42, 22, 84]
        const N = tier.waterRes
        const cellM = cellSizeM(tier)
        const windowM = N * cellM
        const quadM = cellM * 2
        const simOn = ctx.backend === 'webgpu' && ctx.caps.compute === true && ctx.params?.get('watersim') !== '0'
        const planarScale = planarScaleFor(ctx)
        const refract = tier.level >= 1

        const rippleTile = bakeRippleTile(rng, wind)
        const mask = createMask(layout, stormDir)
        state.maskLevelM = mask.rebuild(u.waterLevel.value)

        // ---- uniforms ----------------------------------------------------------------------------------------
        const uOrigin = uniform(new THREE.Vector2()).setName('uWaterOrigin') // world xz of the window's min corner
        const uOriginCell = uniform(new THREE.Vector2()).setName('uWaterOriginCell') // the same, in whole cells
        const uShift = uniform(new THREE.Vector2()).setName('uWaterShift') // cells the window moved this frame
        const uStep = uniform(0).setName('uWaterStep')
        const uImpulseCount = uniform(0).setName('uWaterImpulseCount')
        const uRain = uniform(1).setName('uWaterRain')
        const uMeshPos = uniform(new THREE.Vector2()).setName('uWaterMeshPos')
        const uProj = uniform(new THREE.Vector2(1, 1)).setName('uWaterProj') // projection [0][0], [1][1]
        const uHallMin = vec2(hallMin[0], hallMin[2])
        const uHallSize = vec2(hallMax[0] - hallMin[0], hallMax[2] - hallMin[2])
        const impulseVecs = Array.from({ length: MAX_IMPULSES }, () => new THREE.Vector4(0, 0, 1, 0))
        const uImpulses = uniformArray(impulseVecs, 'vec4')
        const lampPosVecs = Array.from({ length: GLINT_LAMPS }, () => new THREE.Vector4(0, -100, 0, 1))
        const lampColVecs = Array.from({ length: GLINT_LAMPS }, () => new THREE.Vector4(0, 0, 0, 0))
        const uLampPos = uniformArray(lampPosVecs, 'vec4')
        const uLampCol = uniformArray(lampColVecs, 'vec4')

        // ---- compute sim -------------------------------------------------------------------------------------
        let simTex = null
        let kernels = null
        if (simOn) {
            const makeTex = (name) => {
                const t = new THREE.StorageTexture(N, N)
                t.name = name
                t.type = THREE.HalfFloatType
                t.magFilter = THREE.LinearFilter
                t.minFilter = THREE.LinearFilter
                t.generateMipmaps = false
                return t
            }
            const texA = makeTex('water-sim-a')
            const texB = makeTex('water-sim-b')
            const alpha = ((WAVE_SPEED_MPS * SUBSTEP_S) / cellM) ** 2 // Courant number squared, well under 0.5
            const dropChance = (rate) => rate * (RAIN_LATTICE * cellM) ** 2 * SUBSTEP_S

            // r = height (m), g = velocity (m per substep), ba = height gradient (dh/dx, dh/dz).
            const makeStep = (readTex, writeTex, scrolls, stepOffset) =>
                Fn(() => {
                    const ix = int(instanceIndex.mod(uint(N)))
                    const iz = int(instanceIndex.div(uint(N)))
                    // Scrolling: this cell's old state lives `shift` cells away in the texture being read.
                    const src = scrolls ? ivec2(ix, iz).add(ivec2(uShift)) : ivec2(ix, iz)
                    const lo = ivec2(0, 0)
                    const hi = ivec2(N - 1, N - 1)
                    const inside = float(
                        src.x
                            .greaterThanEqual(0)
                            .and(src.x.lessThan(N))
                            .and(src.y.greaterThanEqual(0))
                            .and(src.y.lessThan(N)),
                    )
                    const load = (dx, dz) => textureLoad(readTex, min(max(src.add(ivec2(dx, dz)), lo), hi))
                    const center = load(0, 0)
                    const h = center.x.mul(inside)
                    const v = center.y.mul(inside).toVar()
                    const hE = load(1, 0).x.mul(inside)
                    const hW = load(-1, 0).x.mul(inside)
                    const hS = load(0, 1).x.mul(inside)
                    const hN = load(0, -1).x.mul(inside)

                    const cellF = vec2(float(ix), float(iz)).add(uOriginCell) // whole world cells
                    const world = cellF.add(0.5).mul(cellM)
                    const maskCoord = ivec2(floor(world.sub(uHallMin).div(MASK_CELL_M)))
                    const inHall = float(
                        maskCoord.x
                            .greaterThanEqual(0)
                            .and(maskCoord.x.lessThan(mask.width))
                            .and(maskCoord.y.greaterThanEqual(0))
                            .and(maskCoord.y.lessThan(mask.height)),
                    )
                    const m = textureLoad(mask.tex, min(max(maskCoord, lo), ivec2(mask.width - 1, mask.height - 1)))
                    const free = inHall.mul(select(m.x.greaterThan(0.5), float(0), float(1)))

                    // Rain: at most one drop per lattice cell per substep, seeded by the world cell and the step.
                    const lattice = floor(cellF.div(RAIN_LATTICE))
                    const seed = uint(lattice.x.add(8192))
                        .add(uint(lattice.y.add(8192)).mul(uint(16384)))
                        .add(uint(uStep.add(stepOffset)).mul(uint(2654435761)))
                    const chance = mix(dropChance(RAIN_DRIP), dropChance(RAIN_HEAVY), m.y).mul(uRain)
                    If(hash(seed).lessThan(chance), () => {
                        const jitter = vec2(hash(seed.add(uint(7919))), hash(seed.add(uint(104729))))
                        const dropAt = lattice.add(jitter.mul(0.5).add(0.25)).mul(RAIN_LATTICE)
                        const d = cellF.add(0.5).sub(dropAt)
                        const size = hash(seed.add(uint(15485863)))
                            .mul(0.6)
                            .add(0.7)
                        // (1 - k d^2) exp(-k d^2) integrates to zero over the plane: a dent with a raised rim, so
                        // rain never drains the mean level.
                        const q = dot(d, d).mul(0.75)
                        v.subAssign(q.oneMinus().mul(exp(q.negate())).mul(0.0046).mul(size))
                    })

                    // Impulses from the game: a push down (or up, for a negative strength) under a gaussian.
                    Loop(MAX_IMPULSES, ({ i }) => {
                        If(float(i).lessThan(uImpulseCount), () => {
                            const imp = uImpulses.element(i)
                            const d = world.sub(imp.xy).div(imp.z)
                            const q = dot(d, d).mul(2.5)
                            v.subAssign(q.oneMinus().mul(exp(q.negate())).mul(imp.w))
                        })
                    })

                    v.addAssign(hE.add(hW).add(hS).add(hN).sub(h.mul(4)).mul(alpha))
                    v.mulAssign(DAMPING)
                    // The window's rim soaks waves up, so nothing reflects off an edge that is not there.
                    const rim = min(min(ix, iz), min(int(N - 1).sub(ix), int(N - 1).sub(iz)))
                    const soak = mix(0.86, 1, smoothstep(0, 12, float(rim)))
                    const hNew = h.add(v).mul(REST_PULL).mul(soak).mul(free)
                    const grad = vec2(hE.sub(hW), hS.sub(hN))
                        .mul(0.5 / cellM)
                        .mul(free)
                    textureStore(writeTex, uvec2(uint(ix), uint(iz)), vec4(hNew, v.mul(soak).mul(free), grad))
                })()
                    .compute(N * N)
                    .setName(scrolls ? 'water-step-a-to-b' : 'water-step-b-to-a')

            kernels = [makeStep(texA, texB, true, 0), makeStep(texB, texA, false, 1)]
            simTex = texA
            state.texA = texA
            state.texB = texB
        }

        // ---- the surface function: world xz -> slopes and sim state -------------------------------------------
        const worldXZ = positionWorld.xz
        const toCamera = cameraPosition.sub(positionWorld)
        const viewDist = length(toCamera)
        const V = toCamera.div(viewDist)
        const maskUV = worldXZ.sub(uHallMin).div(uHallSize)
        const maskS = texture(mask.tex, maskUV).toVar('waterMask')
        const rainHere = maskS.y
        const t = u.time

        const windTap = (periodM, vel) => texture(rippleTile, worldXZ.div(periodM).add(vec2(vel.x, vel.z).mul(t)))
        const tapA = windTap(5.3, wind.clone().multiplyScalar(0.11 / 5.3))
        const tapB = windTap(
            1.9,
            new THREE.Vector3(wind.z * 0.6 + wind.x * 0.5, 0, -wind.x * 0.6 + wind.z * 0.5).multiplyScalar(0.17 / 1.9),
        )
        // Near field (inside about 6 m): the long ripple at full height reads as gel from wading height, so it is
        // halved there and its energy goes into wind chop and capillaries, which mip away by themselves farther out.
        const nearField = fall(2.5, 6, viewDist).toVar('waterNear')
        const tapC = windTap(
            0.61,
            new THREE.Vector3(wind.x * 0.8 - wind.z * 0.3, 0, wind.z * 0.8 + wind.x * 0.3).multiplyScalar(0.21 / 0.61),
        )
        const tapD = windTap(
            0.23,
            new THREE.Vector3(-wind.z * 0.5 + wind.x * 0.2, 0, wind.x * 0.5 + wind.z * 0.2).multiplyScalar(0.12 / 0.23),
        )
        const windSlope = tapA.xy
            .sub(0.5)
            .mul(mix(2 * 0.085, 0.085, nearField))
            .add(tapB.xy.sub(0.5).mul(2 * 0.1))
            .add(
                tapC.xy
                    .sub(0.5)
                    .mul(2 * 0.05)
                    .add(tapD.xy.sub(0.5).mul(2 * 0.03))
                    .mul(nearField),
            )
        const breakup = tapA.z.mul(0.6).add(tapB.z.mul(0.4)) // free noise, 0..1, for foam

        // The bore (./flood.js): its face and crest over this pixel, and the torn water it leaves behind.
        const boreS = boreNodes(ctx, worldXZ.x, worldXZ.y)
        const boreFace = boreS.face.mul(boreS.face.oneMinus()).mul(4) // 1 half way up the face, 0 at toe and lip
        const boreWake = smoothstep(0, 3, boreS.behind)
            .mul(exp(max(boreS.behind, 0).div(-24)))
            .mul(smoothstep(0.3, 0.7, breakup))
            .mul(u.bore.w)
        // Torn, not painted: the lip is mostly white, the face is dark water with streaks of it.
        const boreTorn = smoothstep(0.3, 0.68, breakup)
        const boreFoam = saturate(
            boreS.crest
                .mul(boreTorn.mul(1.25).add(0.3))
                .add(boreFace.mul(smoothstep(0.42, 0.8, breakup)).mul(0.85))
                .add(boreWake.mul(0.7)),
        ).toVar('waterBoreFoam')

        // Procedural rain rings: one expanding ring per lattice cell, on two offset lattices.
        const ringLayer = (cellSize, offset, rate) => {
            const g = worldXZ.div(cellSize).add(offset)
            const id = floor(g)
            const rnd = fract(
                sin(vec3(dot(id, vec2(127.1, 311.7)), dot(id, vec2(269.5, 183.3)), dot(id, vec2(419.2, 371.9)))).mul(
                    43758.5453,
                ),
            )
            const phase = fract(t.mul(rate).add(rnd.z))
            const live = rainHere
                .mul(0.93)
                .add(0.07)
                .mul(uRain)
                .greaterThan(fract(rnd.z.mul(7.31).add(rnd.x)))
            const d = fract(g).sub(0.5).sub(rnd.xy.sub(0.5).mul(0.5))
            const dist = length(d).add(1e-4)
            const w = dist.sub(phase.mul(0.42)).mul(26)
            // Derivative of a gaussian bump across the ring front, fading as the ring opens.
            const profile = w
                .mul(exp(w.mul(w).negate()))
                .mul(phase.oneMinus().pow(2))
                .mul(fall(0.36, 0.5, dist))
            return d
                .div(dist)
                .mul(profile)
                .mul(select(live, float(1), float(0)))
        }
        const ringFade = fall(14, 48, viewDist)
        const rings = ringLayer(0.46, vec2(0.13, 0.71), 1.15)
            .add(ringLayer(0.71, vec2(0.57, 0.29), 0.83))
            .mul(ringFade)
            .mul(0.6)

        let simS = vec4(0, 0, 0, 0)
        if (simTex) {
            const simUV = worldXZ.sub(uOrigin).div(windowM)
            const rimX = smoothstep(0, 0.05, simUV.x).mul(fall(0.95, 1, simUV.x))
            const rimZ = smoothstep(0, 0.05, simUV.y).mul(fall(0.95, 1, simUV.y))
            const one = texture(simTex, simUV).toVar('waterSimTap')
            // Near the camera a sim cell covers many pixels and the stored central-difference gradient shows as
            // flat facets: four taps half a cell out are a 3x3 tent over the gradient. Farther out it is unchanged.
            const h = 0.5 / N
            const smoothGrad = texture(simTex, simUV.add(vec2(h, h)))
                .zw.add(texture(simTex, simUV.add(vec2(h, -h))).zw)
                .add(texture(simTex, simUV.add(vec2(-h, h))).zw)
                .add(texture(simTex, simUV.add(vec2(-h, -h))).zw)
                .mul(0.25)
            simS = vec4(one.xy, mix(one.zw, smoothGrad, fall(4, 9, viewDist))).mul(rimX.mul(rimZ))
        }
        simS = simS.toVar('waterSim')

        // Calm the surface in the lee of a wall or pillar, where the meniscus holds it.
        const calm = fall(0.22, 0.5, maskS.z)
        const slope = windSlope
            .mul(mix(0.55, 1, fall(10, 90, viewDist)))
            .add(rings)
            .mul(calm)
            .add(simS.zw.mul(1.6))
            // The face of the bore leans toward +Z, the way it travels; its height falls as z grows.
            .add(vec2(0, boreFace.mul(u.bore.y.div(BORE_RAMP_M)).mul(-1.5)))
        const slopeV = slope.toVar('waterSlope')
        const nW = normalize(vec3(slopeV.x.negate(), 1, slopeV.y.negate())).toVar('waterNormal')

        // ---- reflection --------------------------------------------------------------------------------------
        // The lookup moves by the true change of the reflected ray: R' - R0, mirrored back through the plane
        // (that is the view ray the planar pass rendered it under), projected to the screen. A tilt toward the
        // viewer moves the lookup vertically by twice the tilt, a sideways tilt hardly at all at a grazing
        // angle, and that anisotropy is the long vertical streak under every lamp.
        const R0 = vec3(V.x.negate(), V.y, V.z.negate())
        const Rp = reflect(V.negate(), nW).toVar('waterReflDir')
        const fresnel = float(0.02)
            .add(float(0.98).mul(pow(saturate(dot(nW, V)).oneMinus(), 5)))
            .toVar('waterFresnel')

        const grid = (() => {
            try {
                const s = ctx.api.lightgrid?.sample?.(positionWorld.add(vec3(0, 0.35, 0)), vec3(0, 1, 0))
                if (s?.irradiance && s?.dir) return s
            } catch (error) {
                console.warn('[water] light grid sample failed; continuing without it', error)
            }
            return { irradiance: vec3(0, 0, 0), dir: vec3(0, 1, 0) }
        })()
        const irradiance = vec3(grid.irradiance).toVar('waterIrradiance')
        const stormLight = vec3(0.55, 0.7, 1.0).mul(float(0.05).add(u.lightning.mul(9)))
        // The flash reaches the water only under the openings (stormLight below); the ambient term barely moves, or
        // the whole sheet goes pale gray and outshines the ceiling.
        const ambient = vec3(0.012, 0.019, 0.027).mul(u.lightning.mul(1).add(1))

        let reflection
        let refl = null
        if (planarScale > 0) {
            refl = reflector({ resolutionScale: planarScale, generateMipmaps: true, bounces: false, depth: false })
            refl.target.name = 'water-reflector-target'
            refl.target.rotateX(-Math.PI / 2)
            refl.target.position.y = u.waterLevel.value
            scene.add(refl.target)
            const dW = Rp.sub(R0)
            const dView = cameraViewMatrix.mul(vec4(dW.x, dW.y.negate(), dW.z, 0)).xy
            const depthish = max(positionView.z.negate().div(viewDist), 0.25)
            const dUV = clamp(
                dView
                    .div(depthish)
                    .mul(uProj)
                    .mul(-0.5 * 0.85),
                vec2(-0.22, -0.3),
                vec2(0.22, 0.3),
            )
            if (ctx.params?.get('waterdebug') !== 'reflect') {
                refl.uvNode = clamp(refl.uvNode.add(dUV), vec2(0.002, 0.002), vec2(0.998, 0.998))
            }
            // A displaced lookup is a minified one: neighboring pixels read texels this far apart, so the mip
            // is chosen from the displacement (one level more at a grazing angle), or lamp cores turn into 1 px
            // sparks and lines that shimmer.
            const texels = length(dUV.mul(screenSize).mul(planarScale))
            const grazing = saturate(V.y.mul(3)).oneMinus()
            if (ctx.params?.get('waterdebug') !== 'reflect') {
                refl.levelNode = clamp(log2(max(texels, 1)).add(grazing), 0, 4)
            }
            const raw = refl.rgb
            const peak = max(max(raw.r, raw.g), max(raw.b, 1e-4))
            const capped = raw.mul(min(float(REFLECTION_MAX).div(peak), 1)) // hue kept
            // The planar pass has no fog in it (volumetrics live in post), so far reflections are faded here.
            // Nor does it have the storm shafts, the brightest thing in frame: their mirror image is put back under
            // the openings from the mask, with a small floor so an idle shaft still leaves a pale patch.
            reflection = capped
                .mul(exp(viewDist.mul(u.fogDensity).mul(-1.5)))
                .add(ambient.mul(0.5))
                .add(stormLight.mul(rainHere).mul(0.5))
                .add(vec3(0.55, 0.7, 1.0).mul(rainHere).mul(0.06))
        } else {
            // No planar pass: reflect what the light grid knows about the hall a few meters along the ray.
            let bounce = vec3(0, 0, 0)
            try {
                const hit = positionWorld.add(Rp.mul(vec3(7, 5, 7)))
                const s = ctx.api.lightgrid?.sample?.(hit, Rp.negate())
                if (s?.irradiance) bounce = vec3(s.irradiance).mul(0.16)
            } catch {
                bounce = vec3(0, 0, 0)
            }
            reflection = bounce.add(ambient.mul(0.9)).add(stormLight.mul(rainHere).mul(0.5))
        }

        // ---- the body of the water: refraction, absorption, turbidity -----------------------------------------
        const murk = vec3(0.022, 0.04, 0.03).mul(
            irradiance.mul(0.55).add(ambient.mul(1.4)).add(stormLight.mul(rainHere).mul(0.3)),
        )
        let body = murk
        let contactDepth = float(1)
        if (refract) {
            const sceneZ = (uv) => perspectiveDepthToViewZ(viewportDepthTexture(uv), cameraNear, cameraFar)
            const thick0 = positionView.z.sub(sceneZ(screenUV)).toVar('waterThick0')
            const bend = slopeV
                .mul(0.05)
                .mul(saturate(thick0.mul(1.5)))
                .div(max(viewDist.mul(0.25), 1))
            const uvR = clamp(screenUV.add(bend), vec2(0.001, 0.001), vec2(0.999, 0.999))
            const thick1 = positionView.z.sub(sceneZ(uvR))
            const ok = thick1.greaterThan(0)
            const uvFinal = select(ok, uvR, screenUV)
            const thick = max(select(ok, thick1, thick0), 0)
            // View-space depth difference to path length through the water along the view ray.
            const path = thick.mul(viewDist.div(max(positionView.z.negate(), 0.05)))
            const transmit = exp(path.mul(vec3(2.9, 1.75, 2.1)).negate())
            body = viewportSharedTexture(uvFinal).rgb.mul(transmit).add(murk.mul(transmit.oneMinus()))
            contactDepth = max(thick0, 0).mul(viewDist.div(max(positionView.z.negate(), 0.05)))
        }

        // ---- glints -------------------------------------------------------------------------------------------
        // Sub-texel sparkle of the real emitters: the eight nearest lamps, a lobe toward the light grid's
        // dominant direction, and the storm light where it reaches the water.
        const lobe = (L, power) => pow(saturate(dot(nW, normalize(L.add(V)))), power)
        const glints = Fn(() => {
            const sum = vec3(0, 0, 0).toVar('waterGlints')
            // Wider with distance: the micro-ripples that make the sparkle are below a pixel out there.
            const sharp = mix(700, 90, smoothstep(6, 70, viewDist))
            Loop(GLINT_LAMPS, ({ i }) => {
                const lp = uLampPos.element(i)
                const lc = uLampCol.element(i)
                const toL = lp.xyz.sub(positionWorld)
                const d = length(toL)
                // A mirror image does not dim with distance, it only shrinks: a gentle inverse square, cut off
                // well past the lamp's lighting range. The pick weight (in lc) fades a lamp before it is swapped.
                const reach = saturate(d.div(lp.w).oneMinus()).pow(2).div(d.mul(d).mul(0.006).add(1))
                sum.addAssign(lc.xyz.mul(lobe(toL.div(d), sharp)).mul(reach))
            })
            sum.mulAssign(planarScale > 0 ? 5 : 11)
            // Looking down from a landing the lobes foreshorten and the streaks all but vanish: views steeper
            // than about 8 degrees gain up to 2x. V.y is the downward sine of the view ray; wading views are flatter.
            sum.mulAssign(mix(1, 2, smoothstep(0.12, 0.3, V.y)))
            sum.addAssign(irradiance.mul(lobe(normalize(vec3(grid.dir).add(vec3(0, 1e-3, 0))), 70)).mul(1.2))
            sum.addAssign(stormLight.mul(lobe(u.lightningDir, 260)).mul(rainHere).mul(2.2))
            return sum
        })()

        // ---- contact: foam and meniscus -----------------------------------------------------------------------
        // The mask knows the pillars and solids; the depth buffer knows everything else that stands in the water.
        const nearSolid = max(smoothstep(0.2, 0.5, maskS.z), fall(0, 0.1, contactDepth))
        const meniscus = nearSolid.mul(0.6).oneMinus()
        const foamLine = smoothstep(0.34, 0.5, maskS.z.add(breakup.sub(0.5).mul(0.26)))
        const foamDepth = fall(0, 0.07, contactDepth.add(breakup.sub(0.5).mul(0.06)))
        const churn = smoothstep(0.004, 0.02, simS.y.abs()).mul(breakup).mul(0.35)
        const foam = saturate(
            max(foamLine, foamDepth)
                .mul(smoothstep(0.25, 0.7, breakup))
                .mul(0.55)
                .add(churn),
        )
        const foamLit = vec3(0.5, 0.52, 0.46).mul(
            irradiance.mul(0.3).add(ambient.mul(2)).add(stormLight.mul(rainHere).mul(0.4)),
        )

        // White water on the bore is seen by whatever light is left: the lamps it has not reached yet, a flash
        // anywhere in the hall, and a trace of sky so it is never lost in the dark. The lamp the player carries
        // lights it through the material's diffuse term below.
        const boreLit = vec3(0.4, 0.46, 0.46).mul(
            irradiance.mul(0.8).add(ambient.mul(5)).add(stormLight.mul(0.035)),
        )

        const surface = mix(body, reflection.mul(meniscus), fresnel).add(glints.mul(meniscus))
        const shaded = mix(surface, mix(foamLit, boreLit, boreFoam), max(foam, boreFoam))

        // ?waterdebug=reflect|normal|fresnel|body|sim|mask|foam shows one term alone (for the X-ray view and tuning).
        const debug = {
            reflect: () => reflection, // with ?waterdebug=reflect the lookup is left undistorted
            reflected: () => reflection,
            normal: () => vec3(slopeV.x, 0.2, slopeV.y).mul(2).add(0.5),
            fresnel: () => vec3(fresnel),
            body: () => body,
            sim: () => vec3(simS.x.mul(40).add(0.5), simS.y.mul(200).add(0.5), simS.z.add(0.5)),
            mask: () => maskS.xyz,
            foam: () => vec3(foam),
            glints: () => glints,
        }[ctx.params?.get('waterdebug') ?? '']

        // ---- material -----------------------------------------------------------------------------------------
        const material = new THREE.MeshStandardNodeMaterial()
        material.name = 'water'
        // All of the look is emissive; the standard lobes stay so the few real lights (flashlight, muzzle
        // flashes, the storm key) still put a highlight on the surface. No diffuse: water has none.
        // ... except on the bore's foam, which the flashlight and a muzzle of lightning have to find.
        material.colorNode = vec3(0.19, 0.22, 0.22).mul(boreFoam)
        material.roughnessNode = mix(float(0.09), float(0.75), boreFoam)
        material.metalnessNode = float(0)
        material.normalNode = transformNormalToView(nW)
        material.emissiveNode = debug ? debug() : shaded
        // The hall is indoors: a sky environment must not double the planar reflection.
        if (planarScale > 0) material.envMapIntensity = 0
        // Transparent only to be drawn after the opaque scene exists for refraction; it covers what is behind.
        material.transparent = true
        material.depthWrite = true
        material.side = THREE.FrontSide

        material.positionNode = Fn(() => {
            const wx = clamp(positionLocal.x.add(uMeshPos.x), hallMin[0], hallMax[0])
            const wz = clamp(positionLocal.z.add(uMeshPos.y), hallMin[2], hallMax[2])
            const y = float(0).toVar()
            if (simTex) {
                const simUV = vec2(wx, wz).sub(uOrigin).div(windowM)
                const rim = smoothstep(0, 0.06, simUV.x)
                    .mul(fall(0.94, 1, simUV.x))
                    .mul(smoothstep(0, 0.06, simUV.y))
                    .mul(fall(0.94, 1, simUV.y))
                y.addAssign(texture(simTex, simUV).level(0).x.mul(rim))
            }
            // The surge makes the whole hall heave.
            const swell = sin(wx.mul(0.21).add(wz.mul(0.13)).add(t.mul(1.3))).add(
                sin(wz.mul(0.31).sub(wx.mul(0.17)).add(t.mul(1.9))),
            )
            y.addAssign(swell.mul(u.surge.mul(0.12).add(0.004)))
            // Behind the bore the water stands higher, with the crest on its lip (./flood.js).
            y.addAssign(boreNodes(ctx, wx, wz).rise)
            return vec3(wx.sub(uMeshPos.x), y, wz.sub(uMeshPos.y))
        })()

        const mesh = new THREE.Mesh(buildSurfaceGeometry(windowM / 2, quadM), material)
        mesh.name = 'water-surface'
        mesh.frustumCulled = false
        mesh.castShadow = false
        mesh.receiveShadow = false
        mesh.position.y = u.waterLevel.value
        scene.add(mesh)

        // Keep the planar pass to the world: anything on NO_REFLECT_LAYER is seen by the player, not by the mirror.
        if (refl) {
            camera.layers.enable(NO_REFLECT_LAYER)
            const virtualCamera = refl.reflector.getVirtualCamera(camera)
            virtualCamera.name = 'water-reflector-camera'
            virtualCamera.layers.disable(NO_REFLECT_LAYER)
        }

        // ---- state for update --------------------------------------------------------------------------------
        Object.assign(state, {
            mesh,
            refl,
            mask,
            kernels,
            N,
            cellM,
            windowM,
            quadM,
            uOrigin,
            uOriginCell,
            uShift,
            uStep,
            uImpulseCount,
            uMeshPos,
            uProj,
            impulseVecs,
            lampPosVecs,
            lampColVecs,
            queue: new Float32Array(QUEUE_SIZE * 4),
            queueHead: 0,
            queueCount: 0,
            originCellX: 0,
            originCellZ: 0,
            hasOrigin: false,
            step: 0,
            accumulatorS: 0,
            warmFrames: 0,
            aimX: 0,
            aimZ: -1,
            lastCamX: 0,
            lastCamZ: 0,
            hasLastCam: false,
            lamps: (layout?.lamps ?? []).filter((lamp) => lamp?.pos && (lamp.pos[1] ?? 0) > -5),
            lampDist: new Float32Array(GLINT_LAMPS),
            lampPick: new Int32Array(GLINT_LAMPS),
            blockers: buildBlockers(layout),
            lampPowerAt: ctx.flood?.lampPowerAt ?? null, // a lamp that lost its power leaves no glint
            lampSeen: null, // per lamp: eased 1 = its mirror image is in the clear, GLINT_BLOCKED = hidden; -1 = unknown
            maskTimerS: 0,
        })
        state.lampSeen = new Float32Array(state.lamps.length).fill(-1)

        const api = {
            /** Push the surface down at (x, z): radius in meters, strength 1 = a footstep, 4 = a grenade. */
            impulse(x, z, radius = 0.4, strength = 1) {
                const s = state
                if (s.queueCount >= QUEUE_SIZE) return
                const o = ((s.queueHead + s.queueCount) % QUEUE_SIZE) * 4
                s.queue[o] = x
                s.queue[o + 1] = z
                s.queue[o + 2] = Math.max(radius, s.cellM * 1.5)
                s.queue[o + 3] = strength
                s.queueCount++
            },
            /** CPU estimate of the surface height: the rest level (ripples are centimeters). */
            heightAt: () => u.waterLevel.value,
            level: () => u.waterLevel.value,
            /** Put an Object3D on this layer to keep it out of the planar reflection (the camera still sees it). */
            noReflectLayer: NO_REFLECT_LAYER,
            stats: { simRes: simOn ? N : 0, cellM, windowM, planarScale, refract },
        }
        ctx.api.water = api

        state.onSplash = (e) => {
            const p = e?.pos
            if (!p) return
            const x = p.x ?? p[0]
            const z = p.z ?? p[2]
            if (Number.isFinite(x) && Number.isFinite(z)) api.impulse(x, z, 0.5, e.power ?? 1)
        }
        state.onImpact = (e) => {
            if (e?.kind !== 'water') return
            state.onSplash(e)
        }
        ctx.events.on('splash', state.onSplash)
        ctx.events.on('impact', state.onImpact)

        // ---- first placement and prewarm -----------------------------------------------------------------------
        const startPos = ctx.shot?.pos ?? null
        if (startPos) {
            scratch.set(startPos[0], startPos[1], startPos[2])
            const look = ctx.shot?.look
            if (look) forward.set(look[0] - startPos[0], 0, look[2] - startPos[2]).normalize()
            else forward.set(0, 0, -1)
        } else {
            camera.getWorldPosition(scratch)
            camera.getWorldDirection(forward)
        }
        state.aimX = forward.x
        state.aimZ = forward.z
        placeWindow(state, scratch.x, scratch.z)
        pickLamps(state, scratch.x, scratch.y, scratch.z, forward.x, forward.z, u.waterLevel.value, 0)
        if (kernels) {
            uShift.value.set(0, 0)
            for (let i = 0; i < PREWARM_PAIRS; i++) {
                uStep.value = state.step
                renderer.compute(kernels)
                state.step += 2
            }
        }
        S = state
    },

    update(ctx, dt) {
        const s = S
        if (!s) return
        const { camera, renderer } = ctx
        const levelM = ctx.u.waterLevel.value

        if (ctx.capture && ctx.shot?.pos && ctx.shot?.look) {
            // main.js pins the camera to the shot after the features update; read the pose the frame will use.
            const { pos, look } = ctx.shot
            scratch.set(pos[0], pos[1], pos[2])
            forward.set(look[0] - pos[0], look[1] - pos[1], look[2] - pos[2]).normalize()
        } else {
            camera.getWorldPosition(scratch)
            camera.getWorldDirection(forward)
        }
        const camX = scratch.x
        const camZ = scratch.z

        // The window leads the view a little; the lead direction is smoothed so a flick of the mouse does not
        // throw away the ripples in front of the player.
        const blend = Math.min(1, dt * 1.5)
        s.aimX += (forward.x - s.aimX) * blend
        s.aimZ += (forward.z - s.aimZ) * blend
        const shifted = placeWindow(s, camX, camZ)

        s.mesh.position.y = levelM
        if (s.refl) s.refl.target.position.y = levelM
        s.uProj.value.set(camera.projectionMatrix.elements[0], camera.projectionMatrix.elements[5])

        // A wading player leaves a wake without anyone having to call impulse().
        if (s.hasLastCam && !ctx.capture && dt > 0) {
            const speed = Math.hypot(camX - s.lastCamX, camZ - s.lastCamZ) / dt
            if (speed > 0.4 && speed < 30 && scratch.y < levelM + 2.4 && scratch.y > levelM) {
                ctx.api.water.impulse(camX, camZ, 0.45, Math.min(speed, 6) * 0.22)
            }
        }
        s.lastCamX = camX
        s.lastCamZ = camZ
        s.hasLastCam = true

        pickLamps(s, camX, scratch.y, camZ, forward.x, forward.z, levelM, dt)

        // The set piece raises the level: obstacles and the rain footprint change with it.
        s.maskTimerS -= dt
        if (s.maskTimerS <= 0 && Math.abs(levelM - s.maskLevelM) > 0.35) {
            s.maskLevelM = s.mask.rebuild(levelM)
            s.maskTimerS = 0.75
        }

        if (!s.kernels) return
        // Fixed step: whole ping-pong pairs, so the surface always reads texture A.
        s.accumulatorS = Math.min(s.accumulatorS + dt, 4 / 60)
        let pairs = Math.floor(s.accumulatorS * 60 + 1e-6)
        s.accumulatorS -= pairs / 60
        if (shifted > s.N / 2) s.warmFrames = 20 // teleported: refill the window quickly
        if (s.warmFrames > 0) {
            s.warmFrames--
            pairs = Math.max(pairs, 1) + 4
        }
        if (pairs === 0 && shifted > 0) pairs = 1 // a scroll must be consumed by a step

        // Impulses for this frame; each pair applies them once in each of its two substeps.
        const count = pairs > 0 ? Math.min(s.queueCount, MAX_IMPULSES) : 0
        for (let i = 0; i < count; i++) {
            const o = s.queueHead * 4
            s.impulseVecs[i].set(s.queue[o], s.queue[o + 1], s.queue[o + 2], s.queue[o + 3] * 0.0035)
            s.queueHead = (s.queueHead + 1) % QUEUE_SIZE
        }
        s.queueCount -= count
        s.uImpulseCount.value = count

        for (let i = 0; i < pairs; i++) {
            s.uStep.value = s.step
            renderer.compute(s.kernels)
            s.step = (s.step + 2) % 1048576
            s.uShift.value.set(0, 0)
            s.uImpulseCount.value = 0
        }
    },

    setEnabled(on) {
        if (S) S.mesh.visible = on
    },
}

/**
 * Center the sim window and the mesh on the camera (led a fifth of the window along the smoothed view direction),
 * snapped to whole quads so neither the sim nor the displaced vertices swim. Returns how many cells it moved.
 */
function placeWindow(s, camX, camZ) {
    const lead = s.windowM * 0.2
    const snap = s.quadM
    const centerX = Math.round((camX + s.aimX * lead) / snap) * snap
    const centerZ = Math.round((camZ + s.aimZ * lead) / snap) * snap
    const cellX = Math.round((centerX - s.windowM / 2) / s.cellM)
    const cellZ = Math.round((centerZ - s.windowM / 2) / s.cellM)
    let moved = 0
    if (s.hasOrigin) {
        const dx = cellX - s.originCellX
        const dz = cellZ - s.originCellZ
        // Accumulate: a shift not yet consumed by a step (no pair ran this frame) must not be lost.
        s.uShift.value.x += dx
        s.uShift.value.y += dz
        moved = Math.max(Math.abs(dx), Math.abs(dz))
    }
    s.hasOrigin = true
    s.originCellX = cellX
    s.originCellZ = cellZ
    s.uOriginCell.value.set(cellX, cellZ)
    s.uOrigin.value.set(cellX * s.cellM, cellZ * s.cellM)
    s.uMeshPos.value.set(centerX, centerZ)
    s.mesh.position.x = centerX
    s.mesh.position.z = centerZ
    return moved
}

/**
 * The GLINT_LAMPS lamps that matter most to the view from (x, z) looking along (fx, fz), written into the uniform
 * arrays: near ones, and far ones close to the view axis (the lamp at the end of the aisle is the one whose streak
 * runs toward the player). Scored every frame with an allocation-free insertion sort; each lamp is weighted so
 * the last one picked has weight zero, which means the set can change without a pop.
 */
function pickLamps(s, x, y, z, fx, fz, levelM, dt) {
    const n = s.lampDist.length
    const fl = Math.hypot(fx, fz) || 1
    s.lampDist.fill(Infinity)
    s.lampPick.fill(-1)
    // From a landing the eight slots all went to the landing's own short-range tubes and markers, whose glints sit
    // under the deck, and no hall lamp got a streak. Eyes 2 to 6 m above the water rank short-range fixtures last.
    const ht = Math.min(1, Math.max(0, (y - levelM - 2) / 4))
    const high = ht * ht * (3 - 2 * ht)
    for (let i = 0; i < s.lamps.length; i++) {
        const p = s.lamps[i].pos
        const dx = p[0] - x
        const dz = p[2] - z
        const along = (dx * fx + dz * fz) / fl
        const across = Math.abs(dx * fz - dz * fx) / fl
        const d =
            across + (along > 0 ? along * 0.22 : -along * 1.5) + high * Math.max(0, 12 - (s.lamps[i].range ?? 20)) * 5
        if (d >= s.lampDist[n - 1]) continue
        let k = n - 1
        while (k > 0 && s.lampDist[k - 1] > d) {
            s.lampDist[k] = s.lampDist[k - 1]
            s.lampPick[k] = s.lampPick[k - 1]
            k--
        }
        s.lampDist[k] = d
        s.lampPick[k] = i
    }
    const worst = s.lampDist[n - 1]
    for (let k = 0; k < n; k++) {
        const lamp = s.lampPick[k] >= 0 ? s.lamps[s.lampPick[k]] : null
        if (!lamp) {
            s.lampColVecs[k].set(0, 0, 0, 0)
            continue
        }
        const c = lamp.color ?? [1, 0.6, 0.3]
        const keep = Number.isFinite(worst) ? Math.min(1, (worst - s.lampDist[k]) / (worst * 0.3 + 1e-3)) : 1
        // The glint of a lamp sits where the line from the eye's mirror image to the lamp crosses the water. If a
        // pillar or baffle stands between that point and the lamp, the lamp does not shine on that water at all.
        const li = s.lampPick[k]
        const clear = glintBlocked(s.blockers, x, y, z, lamp.pos, levelM) ? GLINT_BLOCKED : 1
        const was = s.lampSeen[li]
        s.lampSeen[li] = was < 0 || !(dt > 0) ? clear : was + (clear - was) * Math.min(1, dt * GLINT_EASE_PER_S)
        const power = (lamp.intensity ?? 1) * keep * s.lampSeen[li] * (s.lampPowerAt?.(lamp.pos[0], lamp.pos[2]) ?? 1)
        s.lampPosVecs[k].set(lamp.pos[0], lamp.pos[1], lamp.pos[2], Math.max(lamp.range ?? 20, 1) * 6)
        s.lampColVecs[k].set(c[0] * power, c[1] * power, c[2] * power, 0)
    }
}

/** Pillar boxes first, then solid boxes, six floats each (min xyz, max xyz), for the glint occlusion rays. */
function buildBlockers(layout) {
    const boxes = []
    const pillarFloats = (layout?.pillars?.length ?? 0) * 6
    for (const p of layout?.pillars ?? []) {
        // A hair inside the box: the lamp brackets sit 0.45 m off a face and must not be eaten by their own pillar.
        const hx = (p.size?.[0] ?? 2.2) / 2 - 0.05
        const hz = (p.size?.[2] ?? 7) / 2 - 0.05
        const y0 = p.pos[1] ?? 0
        boxes.push(p.pos[0] - hx, y0, p.pos[2] - hz, p.pos[0] + hx, y0 + (p.size?.[1] ?? 22), p.pos[2] + hz)
    }
    for (const s of layout?.solids ?? []) {
        if (!s?.min || !s?.max || s.dynamic || s.kind === 'floor' || s.kind === 'ceiling') continue
        boxes.push(s.min[0], s.min[1], s.min[2], s.max[0], s.max[1], s.max[2])
    }
    return { boxes: new Float32Array(boxes), pillarFloats }
}

/**
 * Is the water-to-lamp leg of the mirror ray blocked? The ray runs from the eye's mirror image (y reflected about
 * the water level) to the lamp; only the part above the water is tested, stopping short of the fixture. A box the
 * lamp is mounted in or on (within 0.3 m) is not a blocker. Allocation-free slab test.
 */
function glintBlocked(blockers, ex, ey, ez, lamp, levelM) {
    const { boxes, pillarFloats } = blockers
    const my = 2 * levelM - ey
    const lx = lamp[0]
    const ly = lamp[1]
    const lz = lamp[2]
    if (ey <= levelM || ly <= levelM + 0.05) return false
    const dx = lx - ex
    const dy = ly - my
    const dz = lz - ez
    const len = Math.hypot(dx, dy, dz)
    if (len < 1) return false
    const tStart = (levelM - my) / dy + 0.02 / len // where the ray leaves the water
    const tEnd = 1 - 0.7 / len
    if (tEnd <= tStart) return false
    for (let o = 0; o < boxes.length; o += 6) {
        // Only a pillar may hide the lamp bracketed on it; a wall or frame the fixture sits on does not.
        if (
            o >= pillarFloats &&
            lx > boxes[o] - 0.3 &&
            lx < boxes[o + 3] + 0.3 &&
            ly > boxes[o + 1] - 0.3 &&
            ly < boxes[o + 4] + 0.3 &&
            lz > boxes[o + 2] - 0.3 &&
            lz < boxes[o + 5] + 0.3
        ) {
            continue
        }
        let t0 = tStart
        let t1 = tEnd
        let hit = true
        for (let a = 0; a < 3 && hit; a++) {
            const e = a === 0 ? ex : a === 1 ? my : ez
            const d = a === 0 ? dx : a === 1 ? dy : dz
            const lo = boxes[o + a]
            const hi = boxes[o + 3 + a]
            if (Math.abs(d) < 1e-6) {
                hit = e >= lo && e <= hi
            } else {
                const ta = (lo - e) / d
                const tb = (hi - e) / d
                t0 = Math.max(t0, Math.min(ta, tb))
                t1 = Math.min(t1, Math.max(ta, tb))
                hit = t0 <= t1
            }
        }
        if (hit) return true
    }
    return false
}
