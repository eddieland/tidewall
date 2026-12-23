// GPU particles: rain, mist, drips and the burst pools (sparks, debris, splash, dust, embers).
//
// Budget: ctx.tier.particles, split below (SPLIT). Three kinds of system live here:
//
//   compute     rain (one vec4 per drop: position + box id + splash phase) and two ring-buffer burst pools.
//               Each kernel invocation writes only its own element, so the same kernels would port to the
//               WebGL 2 transform-feedback path; that path is not exercised here (see "no compute" below).
//   stateless   mist and drips are pure functions of a seed and ctx.u.time in the vertex shader: no buffers to
//               simulate, nothing to read back, identical on both backends.
//   no compute  (WebGL 2) rain falls back to the stateless form, bursts are a no-op with one toast.
//
// Everything draws as instanced quads on plain Meshes at identity (so positionNode is world space) with one
// premultiplied blend state: additive particles write alpha 0, veiling ones write their coverage.
//
// Rain is emitted from a list of boxes (setRainBoxes). Indoors each ceiling opening is one box and the drops fall
// along -ctx.u.lightningDir, so streaks, shafts and shadows line up (NOTES.md). A box with `follow: true` is
// centered on the camera and wraps in XZ: that is the open-sky emitter for the exterior zones.

import {
    Fn,
    If,
    Loop,
    attribute,
    cameraFar,
    cameraNear,
    cameraPosition,
    cos,
    cross,
    dot,
    exp,
    float,
    floor,
    fract,
    hash,
    instanceIndex,
    instancedArray,
    int,
    length,
    max,
    min,
    mix,
    normalize,
    perspectiveDepthToViewZ,
    positionGeometry,
    positionView,
    positionWorld,
    pow,
    select,
    sin,
    smoothstep,
    sqrt,
    texture,
    uint,
    uniform,
    uniformArray,
    uv,
    varying,
    vec2,
    vec3,
    vec4,
    viewportDepthTexture,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

// --- Tuning (scene-linear, pre-exposure: NOTES.md "Light units") -------------------------------------------------

const SPLIT = { fx: 0.12, debris: 0.03 } // of ctx.tier.particles; rain takes the rest
const MIST_COUNT = [72, 160, 280] // by tier level; fill rate, not vertex count, is what mist costs
const DRIP_SITES = [80, 160, 260]
const BURST_SCALE = [0.35, 0.6, 1] // requested burst counts are scaled by tier
const IMPULSES_PER_FRAME = [2, 4, 6] // rain -> ctx.api.water.impulse calls from the CPU mirror

const RAIN_SPEED_MPS = 16 // faster than real drops (9 m/s): a 1/30 s film shutter wants long streaks
const RAIN_SHUTTER_S = 0.03 // streak length = speed * shutter, about 0.5 m
const RAIN_WIDTH_M = 0.008 // at the ultra density; widened as the tier thins the rain out
const RAIN_REF_COUNT = 336_000
const RAIN_SPLASH_S = 0.28
const RAIN_SPLASH_FRACTION = 0.4
const RAIN_GLOW = 0.22 // streak radiance in the always-on storm glow
const RAIN_FLASH = 6 // multiplies the glow at ctx.u.lightning = 1; tuned for post's dark-adapted exposure
// Ceiling on one streak's storm radiance, about twice the shaft's own in-scatter (volumetrics: stormGlow 1.8 and
// flashGain 9 through some 6 m of 0.006 /m haze): above that a flash turns the rain into clipped popcorn.
const RAIN_CAP = 0.6
const RAIN_CAP_FLASH = 0.4 // added to the cap at ctx.u.lightning = 1
// Soft edge of a rain column: base + per meter of fall, matched to the shaft's penumbra in volumetrics.
const RAIN_EDGE_M = [0.3, 0.12]
// Mirrors of the fog's ground layer (volumetrics.js params.groundDensity, groundHeightM): rain is drawn after the
// fog composite, so it has to dim itself by the same transmittance.
const FOG_GROUND_DENSITY = 0.035
const FOG_GROUND_HEIGHT_M = 2.5
const RAIN_LAMP = 0.9 // how strongly rain picks up the light grid (lamps, searchlights)
const RAIN_LAMP_FADE_M = [30, 70] // lamp-lit rain loses 60% over this range: a veil at distance, not glitter
const STORM_COLOR = [0.62, 0.72, 0.84]
const FALLBACK_AMBIENT = [0.035, 0.045, 0.06] // used only when the light grid is not loaded

const MAX_BOXES = 16
const MAX_EMITTERS = 8 // burst emitters applied per pool per frame; the rest wait in the queue
const QUEUE = 64
const GRAVITY = 9.8
const MAP_CELL_M = 0.5
const DRIP_HANG_S = 0.6
const DRIP_RING_S = 0.5

const KIND = { sparks: 0, debris: 1, splash: 2, dust: 3, embers: 4 }
// Per kind: launch speed (m/s), cone half-angle (rad), life (s), size (m: half-width of a streak, radius of a
// sprite or chunk), slowest particle as a fraction of speed, spawn radius (m).
const KIND_DEFAULTS = [
    { speed: 11, spread: 0.55, life: 0.95, size: 0.006, speedMin: 0.2, radius: 0.02 },
    { speed: 5.5, spread: 0.9, life: 10, size: 0.03, speedMin: 0.3, radius: 0.08 },
    { speed: 4.2, spread: 0.6, life: 1.1, size: 0.011, speedMin: 0.35, radius: 0.1 },
    { speed: 1.4, spread: 1.2, life: 2.8, size: 0.35, speedMin: 0.2, radius: 0.15 },
    { speed: 1.2, spread: 1.5, life: 3.6, size: 0.011, speedMin: 0.2, radius: 0.2 },
]
// Per kind: gravity (negative rises), drag per second, restitution, friction on a bounce.
const KIND_GRAVITY = [GRAVITY, GRAVITY, GRAVITY, -0.12, -0.7]
const KIND_DRAG = [0.5, 0.25, 0.6, 2.2, 1.1]
const KIND_BOUNCE = [0.42, 0.3, 0, 0, 0]
const KIND_FRICTION = [0.75, 0.55, 0, 0, 0]

// --- Small helpers ----------------------------------------------------------------------------------------------

const byKind = (kind, values) => {
    let node = float(values[4])
    for (let i = 3; i >= 0; i--) node = select(kind.lessThan(i + 0.5), float(values[i]), node)
    return node
}
const wrap = (value, size) => value.sub(floor(value.div(size)).mul(size))
// Decorrelated per-attribute randoms: a big odd stride per channel keeps neighbors from sharing values.
const rnd = (seed, channel) => hash(seed.add(uint((channel * 1000003) >>> 0)))
const HIDDEN = vec3(0, -9999, 0)

function readXYZ(value, out, offset, fx, fy, fz) {
    if (Array.isArray(value)) {
        out[offset] = value[0] ?? fx
        out[offset + 1] = value[1] ?? fy
        out[offset + 2] = value[2] ?? fz
    } else if (value && typeof value === 'object') {
        out[offset] = value.x ?? fx
        out[offset + 1] = value.y ?? fy
        out[offset + 2] = value.z ?? fz
    } else {
        out[offset] = fx
        out[offset + 1] = fy
        out[offset + 2] = fz
    }
}

/** One blend state for everything: rgb is premultiplied, alpha is coverage (0 = purely additive). */
function fxMaterial(name) {
    const material = new THREE.MeshBasicNodeMaterial()
    material.name = name
    material.transparent = true
    material.depthWrite = false
    material.side = THREE.DoubleSide
    material.fog = false
    material.blending = THREE.CustomBlending
    material.blendEquation = THREE.AddEquation
    material.blendSrc = THREE.OneFactor
    material.blendDst = THREE.OneMinusSrcAlphaFactor
    material.blendSrcAlpha = THREE.OneFactor
    material.blendDstAlpha = THREE.OneMinusSrcAlphaFactor
    return material
}

function fxMesh(name, geometry, material, count, renderOrder) {
    const mesh = new THREE.Mesh(geometry, material)
    mesh.name = name
    mesh.count = count
    mesh.frustumCulled = false
    mesh.castShadow = false
    mesh.receiveShadow = false
    mesh.renderOrder = renderOrder
    mesh.matrixAutoUpdate = false
    return mesh
}

// --- The hall floor map: tops of everything that stands on the floor, for collisions without readback ----------

function buildFloorMap(layout) {
    const hall = layout?.hall ?? { min: [-42, 0, -84], max: [42, 22, 84] }
    const minX = hall.min[0]
    const minZ = hall.min[2]
    const sizeX = hall.max[0] - minX
    const sizeZ = hall.max[2] - minZ
    const w = Math.max(1, Math.round(sizeX / MAP_CELL_M))
    const h = Math.max(1, Math.round(sizeZ / MAP_CELL_M))
    const heights = new Float32Array(w * h).fill(hall.min[1])

    const raise = (x0, z0, x1, z1, top) => {
        const ix0 = Math.max(0, Math.floor((x0 - minX) / MAP_CELL_M))
        const ix1 = Math.min(w - 1, Math.ceil((x1 - minX) / MAP_CELL_M) - 1)
        const iz0 = Math.max(0, Math.floor((z0 - minZ) / MAP_CELL_M))
        const iz1 = Math.min(h - 1, Math.ceil((z1 - minZ) / MAP_CELL_M) - 1)
        for (let iz = iz0; iz <= iz1; iz++) {
            for (let ix = ix0; ix <= ix1; ix++) {
                const i = iz * w + ix
                if (top > heights[i]) heights[i] = top
            }
        }
    }
    // Only solids that reach the floor: a heightfield cannot hold a catwalk, and sparks passing through a
    // grating deck is the lesser lie.
    for (const solid of layout?.solids ?? []) {
        if (!solid?.min || !solid?.max || solid.kind === 'ceiling' || solid.dynamic) continue
        if (solid.min[1] > hall.min[1] + 1) continue
        raise(solid.min[0], solid.min[2], solid.max[0], solid.max[2], Math.min(solid.max[1], hall.max[1]))
    }
    for (const pillar of layout?.pillars ?? []) {
        const [x, , z] = pillar.pos
        const [sx, sy, sz] = pillar.size
        raise(x - sx / 2, z - sz / 2, x + sx / 2, z + sz / 2, Math.min(sy, hall.max[1]))
    }

    const half = new Uint16Array(w * h)
    for (let i = 0; i < half.length; i++) half[i] = THREE.DataUtils.toHalfFloat(heights[i])
    const tex = new THREE.DataTexture(half, w, h, THREE.RedFormat, THREE.HalfFloatType)
    tex.name = 'particles-floor-map'
    tex.magFilter = THREE.NearestFilter
    tex.minFilter = THREE.NearestFilter
    tex.generateMipmaps = false
    tex.needsUpdate = true

    const sample = (x, z) => {
        const ix = Math.floor((x - minX) / MAP_CELL_M)
        const iz = Math.floor((z - minZ) / MAP_CELL_M)
        if (ix < 0 || iz < 0 || ix >= w || iz >= h) return hall.min[1]
        return heights[iz * w + ix]
    }
    return { tex, sample, min: new THREE.Vector2(minX, minZ), size: new THREE.Vector2(sizeX, sizeZ) }
}

/** Tileable value-noise fbm in two decorrelated channels: the wisps inside a mist sprite. */
function buildNoise(rng) {
    const size = 128
    const data = new Uint8Array(size * size * 4)
    const octaves = [8, 16, 32]
    const lattices = [0, 1].map(() => octaves.map((n) => Float32Array.from({ length: n * n }, () => rng())))
    const smooth = (t) => t * t * (3 - 2 * t)
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            for (let c = 0; c < 2; c++) {
                let sum = 0
                let amp = 0.55
                for (let o = 0; o < octaves.length; o++) {
                    const n = octaves[o]
                    const lattice = lattices[c][o]
                    const fx = (x / size) * n
                    const fy = (y / size) * n
                    const x0 = Math.floor(fx)
                    const y0 = Math.floor(fy)
                    const tx = smooth(fx - x0)
                    const ty = smooth(fy - y0)
                    const x1 = (x0 + 1) % n
                    const y1 = (y0 + 1) % n
                    const a = lattice[y0 * n + x0] * (1 - tx) + lattice[y0 * n + x1] * tx
                    const b = lattice[y1 * n + x0] * (1 - tx) + lattice[y1 * n + x1] * tx
                    sum += (a * (1 - ty) + b * ty) * amp
                    amp *= 0.5
                }
                data[(y * size + x) * 4 + c] = Math.round(Math.min(1, sum / 0.9625) * 255)
            }
            data[(y * size + x) * 4 + 3] = 255
        }
    }
    const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType)
    tex.name = 'particles-mist-noise'
    tex.wrapS = THREE.RepeatWrapping
    tex.wrapT = THREE.RepeatWrapping
    tex.magFilter = THREE.LinearFilter
    tex.minFilter = THREE.LinearMipmapLinearFilter
    tex.generateMipmaps = true
    tex.needsUpdate = true
    return tex
}

function buildChunkGeometry(rng) {
    const geometry = new THREE.IcosahedronGeometry(1, 0)
    const position = geometry.getAttribute('position')
    // The icosahedron is non-indexed: shared corners must get the same push or the chunk cracks open.
    const pushes = new Map()
    for (let i = 0; i < position.count; i++) {
        const key = `${position.getX(i).toFixed(3)},${position.getY(i).toFixed(3)},${position.getZ(i).toFixed(3)}`
        if (!pushes.has(key)) pushes.set(key, 0.55 + rng() * 0.6)
        const push = pushes.get(key)
        position.setXYZ(i, position.getX(i) * push, position.getY(i) * push, position.getZ(i) * push)
    }
    geometry.computeVertexNormals()
    geometry.name = 'particles-chunk'
    return geometry
}

// ----------------------------------------------------------------------------------------------------------------

let state = null

export const feature = {
    id: 'particles',
    label: 'GPU particles',
    describe: 'Rain, splashes, mist, drips, sparks and debris: simulated in compute, drawn as instanced quads',

    async init(ctx) {
        const { renderer, tier } = ctx
        const level = Math.min(2, Math.max(0, tier.level ?? 0))
        const budget = Math.max(2000, tier.particles ?? 30_000)
        const compute = ctx.caps?.compute === true
        const soft = level >= 1 && ctx.backend === 'webgpu' && ctx.params?.get('psoft') !== '0'

        const root = new THREE.Group()
        root.name = 'particles'

        const quad = new THREE.PlaneGeometry(1, 1)
        quad.name = 'particles-quad'
        const floorMap = buildFloorMap(ctx.layout)
        const uTime = ctx.u.time
        const uWater = ctx.u.waterLevel
        const uLightning = ctx.u.lightning
        const uDt = uniform(1 / 60)
        const uFrame = uniform(1, 'uint')
        const uPixelK = uniform(0.001) // world meters per pixel at 1 m
        const uMapMin = uniform(floorMap.min)
        const uMapSize = uniform(floorMap.size)
        const lightDir = ctx.u.lightningDir.value
        const uRainDir = uniform(new THREE.Vector3().copy(lightDir).negate().normalize())
        const stormColor = vec3(...STORM_COLOR)

        // Light for a particle, evaluated once per instance in the vertex stage.
        const sampleFog = typeof ctx.api.lightgrid?.sampleFog === 'function' ? ctx.api.lightgrid.sampleFog : null
        const gridLight = (posNode) => {
            if (sampleFog) {
                try {
                    const node = sampleFog(posNode)
                    if (node?.isNode) return vec3(node)
                } catch (error) {
                    console.info('[particles] lightgrid.sampleFog threw; using the flat ambient', error)
                }
            }
            return vec3(...FALLBACK_AMBIENT)
        }
        // The hall lifts as a whole in a flash, even away from the shafts.
        const flashAmbient = stormColor.mul(uLightning).mul(0.9)

        const hallFloorAt = (xz, fallback) => {
            const muv = xz.sub(uMapMin).div(uMapSize)
            const inside = muv.x.greaterThan(0).and(muv.x.lessThan(1)).and(muv.y.greaterThan(0)).and(muv.y.lessThan(1))
            return select(inside, max(texture(floorMap.tex, muv).r, fallback), fallback)
        }

        // Quads narrower than a pixel are widened to one and dimmed by the same factor: no shimmer, same energy.
        const pixelClamp = (halfWidth, dist) => {
            const minHalf = dist.mul(uPixelK).mul(0.6)
            const used = max(halfWidth, minHalf)
            return { used, gain: halfWidth.div(used) }
        }
        const softFade = (distanceM) => {
            if (!soft) return float(1)
            const sceneZ = perspectiveDepthToViewZ(viewportDepthTexture(), cameraNear, cameraFar)
            return positionView.z.sub(sceneZ).div(distanceM).saturate()
        }

        // --- Rain -----------------------------------------------------------------------------------------------

        const mistCount = MIST_COUNT[level]
        const dripSiteCount = DRIP_SITES[level]
        const fxCount = compute ? Math.floor(budget * SPLIT.fx) : 0
        const debrisCount = compute ? Math.floor(budget * SPLIT.debris) : 0
        const rainCount = Math.max(1000, budget - fxCount - debrisCount - mistCount - dripSiteCount * 2)
        const density = rainCount / RAIN_REF_COUNT
        const rainWidthM = RAIN_WIDTH_M * Math.pow(density, -0.3)
        const rainGain = Math.min(3.5, Math.pow(density, -0.5))

        const boxMin = uniformArray(
            Array.from({ length: MAX_BOXES }, () => new THREE.Vector4()),
            'vec4',
        ) // xyz, w = cumulative weight
        const boxMax = uniformArray(
            Array.from({ length: MAX_BOXES }, () => new THREE.Vector4()),
            'vec4',
        ) // xyz, w = flags: 1 water below, 2 follows the camera
        const uBoxCount = uniform(0, 'int')
        const uRainSpeed = uniform(RAIN_SPEED_MPS)
        /** CPU mirror of the emitter boxes: [minX, minY, minZ, maxX, maxY, maxZ, cumulative, flags] each. */
        const boxes = new Float32Array(MAX_BOXES * 8)
        const boxRel = new Float32Array(MAX_BOXES * 4) // follow boxes: XZ extents relative to the camera
        let boxCount = 0

        const rainVelOf = (index) => {
            const jitter = vec3(rnd(index, 11).sub(0.5), 0, rnd(index, 12).sub(0.5)).mul(0.07)
            return normalize(uRainDir.add(jitter)).mul(uRainSpeed.mul(rnd(index, 13).mul(0.45).add(0.8)))
        }

        let rainPos = null
        let rainInit = null
        let rainUpdate = null
        let rainSeeds = null
        let rainCenter
        let rainSplash
        let rainBox

        if (compute) {
            rainPos = instancedArray(rainCount, 'vec4') // xyz, w = box id + splash phase (0 = falling)

            const pickBox = Fn(([r]) => {
                const b = int(0).toVar()
                Loop({ start: int(0), end: uBoxCount, type: 'int', condition: '<' }, ({ i }) => {
                    If(r.greaterThan(boxMin.element(i).w), () => {
                        b.assign(i.add(1))
                    })
                })
                return min(b, uBoxCount.sub(1))
            })

            const respawn = (p, seed) => {
                const b = pickBox(rnd(seed, 1)).toVar()
                const lo = boxMin.element(b)
                const hi = boxMax.element(b)
                // Spread over one frame of fall, or every frame's respawns start as a visible band.
                const y = hi.y.sub(rnd(seed, 4).mul(uRainSpeed).mul(uDt))
                p.assign(vec4(mix(lo.x, hi.x, rnd(seed, 2)), y, mix(lo.z, hi.z, rnd(seed, 3)), float(b)))
            }

            rainInit = Fn(() => {
                const seed = instanceIndex.add(uint(0x51ed27))
                const b = pickBox(rnd(seed, 1)).toVar()
                const lo = boxMin.element(b)
                const hi = boxMax.element(b)
                const y = mix(max(lo.y, uWater), hi.y, rnd(seed, 4))
                const slide = uRainDir.xz.div(uRainDir.y.negate()).mul(hi.y.sub(y))
                const x = mix(lo.x, hi.x, rnd(seed, 2)).add(slide.x)
                const z = mix(lo.z, hi.z, rnd(seed, 3)).add(slide.y)
                rainPos.element(instanceIndex).assign(vec4(x, y, z, float(b)))
            })()
                .compute(rainCount)
                .setName('particles-rain-init')

            rainUpdate = Fn(() => {
                const cell = rainPos.element(instanceIndex)
                const p = vec4(cell).toVar()
                const boxF = floor(p.w).toVar()
                const b = int(boxF).toVar()
                const phase = fract(p.w).toVar()
                const seed = instanceIndex.add(uFrame)

                If(b.greaterThanEqual(uBoxCount), () => {
                    respawn(p, seed)
                })
                    .ElseIf(phase.greaterThan(0.0005), () => {
                        phase.addAssign(uDt.div(RAIN_SPLASH_S))
                        If(phase.greaterThanEqual(0.995), () => {
                            respawn(p, seed)
                        }).Else(() => {
                            p.w.assign(boxF.add(phase))
                        })
                    })
                    .Else(() => {
                        const lo = boxMin.element(b)
                        const hi = boxMax.element(b)
                        const flags = hi.w
                        const next = p.xyz.add(rainVelOf(instanceIndex).mul(uDt)).toVar()
                        If(flags.greaterThan(1.5), () => {
                            next.x.assign(lo.x.add(wrap(next.x.sub(lo.x), hi.x.sub(lo.x))))
                            next.z.assign(lo.z.add(wrap(next.z.sub(lo.z), hi.z.sub(lo.z))))
                        })
                        const wet = wrap(flags, 2).greaterThan(0.5)
                        const ground = hallFloorAt(next.xz, lo.y).toVar()
                        ground.assign(select(wet, max(ground, uWater), ground))
                        If(next.y.lessThanEqual(ground), () => {
                            // A top far above where the drop was is a wall or a pillar side, not a landing.
                            const side = ground.sub(p.y).greaterThan(0.7)
                            If(side.or(rnd(seed, 5).greaterThan(RAIN_SPLASH_FRACTION)), () => {
                                respawn(p, seed)
                            }).Else(() => {
                                p.assign(vec4(next.x, ground.add(0.02), next.z, boxF.add(0.002)))
                            })
                        }).Else(() => {
                            p.assign(vec4(next, boxF))
                        })
                    })
                cell.assign(p)
            })()
                .compute(rainCount)
                .setName('particles-rain-update')

            const cellAttr = rainPos.toAttribute()
            rainCenter = cellAttr.xyz
            rainSplash = fract(cellAttr.w)
            rainBox = int(floor(cellAttr.w))
        } else {
            // Stateless rain: each drop loops down its own line; no splashes, no floor map.
            rainSeeds = instancedArray(new Float32Array(rainCount * 4), 'vec4') // fx, fz, phase, box
            const seedAttr = rainSeeds.toAttribute()
            const b = int(seedAttr.w)
            const lo = boxMin.element(b)
            const hi = boxMax.element(b)
            const vel = rainVelOf(instanceIndex)
            const bottom = select(wrap(hi.w, 2).greaterThan(0.5), max(lo.y, uWater), lo.y)
            const fallS = max(hi.y.sub(bottom), 0.5).div(vel.y.negate())
            const tau = fract(uTime.div(fallS).add(seedAttr.z)).mul(fallS)
            const size = hi.xz.sub(lo.xz)
            const start = lo.xz.add(seedAttr.xy.mul(size))
            const moved = start.add(vel.xz.mul(tau))
            const wrapped = lo.xz.add(vec2(wrap(moved.x.sub(lo.x), size.x), wrap(moved.y.sub(lo.z), size.y)))
            const xz = select(hi.w.greaterThan(1.5), wrapped, moved)
            rainCenter = vec3(xz.x, hi.y.add(vel.y.mul(tau)), xz.y)
            rainSplash = float(0)
            rainBox = b
        }

        const rainMaterial = fxMaterial('particles-rain')
        {
            const vel = rainVelOf(instanceIndex)
            const speed = length(vel)
            const axis = vel.div(speed)
            const toCam = cameraPosition.sub(rainCenter)
            const dist = length(toCam)
            const viewDir = toCam.div(max(dist, 1e-4))
            const isSplash = rainSplash.greaterThan(0.0005)
            const fat = rnd(instanceIndex, 13).mul(0.8).add(0.6) // the same random as the speed: big drops fall fast
            const clampW = pixelClamp(float(rainWidthM * 0.5).mul(fat), dist)
            const side = normalize(cross(axis, viewDir).add(vec3(1e-5, 0, 0)))
            const corner = positionGeometry.xy
            // No two drops alike: length +/-30% and radiance +/-40%, or the field reads as dashes on a card.
            const lengthK = rnd(instanceIndex, 16).mul(0.6).add(0.7)
            const radianceK = rnd(instanceIndex, 15).mul(0.8).add(0.6)
            const streak = rainCenter
                .add(side.mul(corner.x).mul(clampW.used.mul(2)))
                .sub(axis.mul(corner.y.add(0.5)).mul(speed.mul(RAIN_SHUTTER_S).mul(lengthK)))
            const ringR = mix(0.03, 0.2, pow(rainSplash, 0.6)).mul(fat)
            const ring = rainCenter.add(vec3(corner.x, 0, corner.y).mul(ringR.mul(2)))
            rainMaterial.positionNode = select(isSplash, ring, streak)

            // Backlit rain is far brighter than front-lit rain: looking up a shaft toward the storm it glitters.
            const toward = dot(viewDir.negate(), ctx.u.lightningDir).saturate()
            const scatter = mix(0.55, 2.6, pow(toward, 3))
            // A few drops catch the light head on: glints over a dim veil read as depth, a uniform veil as a sheet.
            const glint = mix(0.5, 3.2, pow(rnd(instanceIndex, 14), 5))
            const stormPower = uLightning.mul(RAIN_FLASH).add(1).mul(RAIN_GLOW).mul(scatter).mul(glint).mul(rainGain)
            const stormCap = uLightning.mul(RAIN_CAP_FLASH).add(RAIN_CAP)
            const storm = stormColor.mul(min(stormPower, stormCap))
            // Lamp-lit rain takes the storm ceiling, scaled as a whole color so the lamp's hue survives: uncapped,
            // a streak a meter from a sodium lamp clips to white and the veil outshines the storm shaft.
            const lampRaw = gridLight(rainCenter).mul(RAIN_LAMP * rainGain)
            const lampPeak = max(max(lampRaw.x, lampRaw.y), max(lampRaw.z, 1e-4))
            const lampFade = float(1).sub(smoothstep(RAIN_LAMP_FADE_M[0], RAIN_LAMP_FADE_M[1], dist).mul(0.6))
            const lamps = lampRaw.mul(min(float(1), float(RAIN_CAP).div(lampPeak))).mul(lampFade)
            const light = varying(storm.add(lamps).mul(radianceK), 'vRainLight')
            const near = smoothstep(0.35, 1.6, dist)
            // Fog transmittance to the camera: the thin haze plus the ground layer, integrated over the height
            // the sight line spans (the same closed form the fog uses), so far streaks sink into the murk.
            const hCam = max(cameraPosition.y.sub(uWater), 0).div(FOG_GROUND_HEIGHT_M)
            const hDrop = max(rainCenter.y.sub(uWater), 0).div(FOG_GROUND_HEIGHT_M)
            const hLo = min(hCam, hDrop)
            const hSpan = max(hCam, hDrop).sub(hLo)
            const layerMean = select(
                hSpan.lessThan(0.01),
                exp(hLo.negate()),
                exp(hLo.negate())
                    .sub(exp(hLo.add(hSpan).negate()))
                    .div(max(hSpan, 0.01)),
            )
            const sigma = ctx.u.fogDensity.mul(1.5).add(layerMean.mul(FOG_GROUND_DENSITY))
            const far = exp(dist.mul(sigma).negate())
            // The column's edge is a penumbra, not a box: follow the drop back up the storm direction to the
            // opening it came through and fade by its distance inside, over a width that grows with the fall.
            const boxI = min(max(rainBox, int(0)), int(MAX_BOXES - 1))
            const eLo = boxMin.element(boxI)
            const eHi = boxMax.element(boxI)
            const fallM = max(eHi.y.sub(rainCenter.y), 0)
            const top = rainCenter.xz.sub(uRainDir.xz.div(max(uRainDir.y.negate(), 0.05)).mul(fallM))
            const inside = min(min(top.x.sub(eLo.x), eHi.x.sub(top.x)), min(top.y.sub(eLo.z), eHi.z.sub(top.y)))
            const edgeM = fallM.mul(RAIN_EDGE_M[1]).add(RAIN_EDGE_M[0])
            const edge = select(eHi.w.greaterThan(1.5), float(1), smoothstep(edgeM.negate(), edgeM, inside))
            const gain = varying(clampW.gain.mul(near).mul(far).mul(edge), 'vRainGain')
            const splashV = varying(rainSplash, 'vRainSplash')

            const st = uv()
            const across = st.x.sub(0.5).abs().mul(2)
            const streakI = float(1)
                .sub(across.mul(across))
                .mul(smoothstep(0, 0.1, st.y))
                .mul(pow(float(1).sub(st.y), 1.4))
            const d = length(st.sub(0.5)).mul(2)
            const band = d.sub(0.78).div(0.16)
            const ringI = exp(band.mul(band).negate())
                .mul(float(1).sub(splashV))
                .mul(0.55)
                .add(exp(d.mul(d).mul(-14)).mul(float(1).sub(splashV).pow(4)).mul(1.5))
            const intensity = select(
                splashV.greaterThan(0.0005),
                ringI.mul(varying(near.mul(far).mul(edge), 'vRainFar')),
                streakI.mul(gain),
            )
            rainMaterial.colorNode = light.mul(intensity)
            rainMaterial.opacityNode = float(0)
        }
        const rainMesh = fxMesh('particles-rain', quad, rainMaterial, rainCount, 20)
        root.add(rainMesh)

        function writeBoxes() {
            for (let i = 0; i < MAX_BOXES; i++) {
                const o = i * 8
                boxMin.array[i].set(boxes[o], boxes[o + 1], boxes[o + 2], boxes[o + 6])
                boxMax.array[i].set(boxes[o + 3], boxes[o + 4], boxes[o + 5], boxes[o + 7])
            }
            uBoxCount.value = boxCount
        }

        function placeFollowBoxes(camera) {
            for (let i = 0; i < boxCount; i++) {
                const o = i * 8
                if (boxes[o + 7] < 1.5) continue
                boxes[o] = camera.x + boxRel[i * 4]
                boxes[o + 2] = camera.z + boxRel[i * 4 + 1]
                boxes[o + 3] = camera.x + boxRel[i * 4 + 2]
                boxes[o + 5] = camera.z + boxRel[i * 4 + 3]
                boxMin.array[i].x = boxes[o]
                boxMin.array[i].z = boxes[o + 2]
                boxMax.array[i].x = boxes[o + 3]
                boxMax.array[i].z = boxes[o + 5]
            }
        }

        let rainNeedsInit = true
        /**
         * Replace the rain emitters. Each box: { min: [x, y, z], max: [x, y, z], water = true, follow = false,
         * weight = volume }. Drops spawn on the top face and fall along the storm direction to min.y, the hall
         * floor map, or the water. `follow` boxes give min/max XZ relative to the camera and wrap. Drops migrate
         * to the new set as they respawn (about 1.5 s); pass reset = true to redistribute at once.
         */
        function setRainBoxes(list, reset = false) {
            boxCount = Math.min(MAX_BOXES, list?.length ?? 0)
            let total = 0
            for (let i = 0; i < boxCount; i++) {
                const box = list[i]
                const o = i * 8
                readXYZ(box.min, boxes, o, 0, 0, 0)
                readXYZ(box.max, boxes, o + 3, 0, 0, 0)
                boxRel[i * 4] = boxes[o]
                boxRel[i * 4 + 1] = boxes[o + 2]
                boxRel[i * 4 + 2] = boxes[o + 3]
                boxRel[i * 4 + 3] = boxes[o + 5]
                const volume = (boxes[o + 3] - boxes[o]) * (boxes[o + 4] - boxes[o + 1]) * (boxes[o + 5] - boxes[o + 2])
                total += Math.max(1e-3, box.weight ?? volume)
                boxes[o + 6] = total
                boxes[o + 7] = (box.water === false ? 0 : 1) + (box.follow ? 2 : 0)
            }
            for (let i = 0; i < boxCount; i++) boxes[i * 8 + 6] /= total
            if (boxCount > 0) boxes[(boxCount - 1) * 8 + 6] = 1
            placeFollowBoxes(ctx.camera.position)
            writeBoxes()
            rainMesh.visible = boxCount > 0
            if (reset) rainNeedsInit = true
            if (rainSeeds) fillRainSeeds()
        }

        function fillRainSeeds() {
            const rng = ctx.rng(0x7a11)
            const array = rainSeeds.value.array
            for (let i = 0; i < rainCount; i++) {
                const r = rng()
                let b = 0
                while (b < boxCount - 1 && r > boxes[b * 8 + 6]) b++
                array[i * 4] = rng()
                array[i * 4 + 1] = rng()
                array[i * 4 + 2] = rng()
                array[i * 4 + 3] = b
            }
            rainSeeds.value.needsUpdate = true
        }

        const hallFloorY = ctx.layout?.hall?.min?.[1] ?? 0
        const grates = ctx.layout?.grates ?? []
        setRainBoxes(
            grates.map((g) => ({
                min: [g.min[0] + 0.25, hallFloorY, g.min[1] + 0.25],
                max: [g.max[0] - 0.25, g.y ?? 22, g.max[1] - 0.25],
                water: true,
            })),
        )

        // --- Mist (stateless) -----------------------------------------------------------------------------------

        const MIST_WRAP_M = 76
        const noiseTex = buildNoise(ctx.rng(0x3157))
        const mistSeedData = new Float32Array(mistCount * 4)
        const mistAuxData = new Float32Array(mistCount * 4)
        {
            const rng = ctx.rng(0x3158)
            const curls = grates.length > 0 ? Math.floor(mistCount * 0.34) : 0
            const slideX = (-lightDir.x / lightDir.y) * ((grates[0]?.y ?? 22) - uWater.value)
            const slideZ = (-lightDir.z / lightDir.y) * ((grates[0]?.y ?? 22) - uWater.value)
            for (let i = 0; i < mistCount; i++) {
                const o = i * 4
                if (i < curls) {
                    // Spray mist turning slowly where a rain column meets the water.
                    const g = grates[i % grates.length]
                    mistSeedData[o] = (g.min[0] + g.max[0]) / 2 + slideX + (rng() - 0.5) * 3
                    mistSeedData[o + 1] = 0.6 + rng() * 4.2 // orbit radius
                    mistSeedData[o + 2] = (g.min[1] + g.max[1]) / 2 + slideZ + (rng() - 0.5) * 3
                    mistSeedData[o + 3] = 1
                    mistAuxData[o] = 2.6 + rng() * 3.2 // half size
                    mistAuxData[o + 1] = 0.75 + rng() * 0.5 // aspect (height / width)
                } else {
                    // The ground layer: wide flat banks drifting downwind over the water.
                    mistSeedData[o] = rng() * MIST_WRAP_M
                    mistSeedData[o + 1] = 0.25 + rng() * rng() * 2.2 // height over the water
                    mistSeedData[o + 2] = rng() * MIST_WRAP_M
                    mistSeedData[o + 3] = 0
                    mistAuxData[o] = 4 + rng() * 5
                    mistAuxData[o + 1] = 0.3 + rng() * 0.22
                }
                mistAuxData[o + 2] = rng() // phase
                mistAuxData[o + 3] = 0.6 + rng() * 0.8 // speed
            }
        }
        const mistSeed = instancedArray(mistSeedData, 'vec4')
        const mistAux = instancedArray(mistAuxData, 'vec4')
        const mistMaterial = fxMaterial('particles-mist')
        {
            const seed = mistSeed.toAttribute()
            const aux = mistAux.toAttribute()
            const isCurl = seed.w.greaterThan(0.5)
            const phase = aux.z
            const half = MIST_WRAP_M / 2
            const wind = vec2(uRainDir.x, uRainDir.z).normalize().mul(0.32)

            // Ground layer: wrapped around the camera, faded out toward the wrap edge so nothing pops.
            const drift = wind.mul(uTime).mul(aux.w)
            const rel = vec2(
                wrap(seed.x.add(drift.x).sub(cameraPosition.x).add(half), MIST_WRAP_M).sub(half),
                wrap(seed.z.add(drift.y).sub(cameraPosition.z).add(half), MIST_WRAP_M).sub(half),
            )
            const edge = smoothstep(half, half * 0.72, rel.x.abs()).mul(smoothstep(half, half * 0.72, rel.y.abs()))
            const bob = sin(uTime.mul(0.21).add(phase.mul(6.283))).mul(0.12)
            const layerPos = vec3(cameraPosition.x.add(rel.x), uWater.add(seed.y).add(bob), cameraPosition.z.add(rel.y))

            // Shaft curls: rise and widen over a slow cycle, fading in and out at its ends.
            const cycle = fract(uTime.mul(0.045).mul(aux.w).add(phase))
            const angle = phase.mul(6.283).add(cycle.mul(2.4))
            const orbit = seed.y.mul(cycle.mul(0.6).add(0.8))
            const curlPos = vec3(
                seed.x.add(cos(angle).mul(orbit)),
                uWater.add(0.5).add(cycle.mul(5.5)),
                seed.z.add(sin(angle).mul(orbit)),
            )
            const center = select(isCurl, curlPos, layerPos)
            const life = select(isCurl, sin(cycle.mul(3.1416)), edge)

            const toCam = cameraPosition.sub(center)
            const dist = length(toCam)
            const viewDir = toCam.div(max(dist, 1e-4))
            const right = normalize(cross(vec3(0, 1, 0), viewDir).add(vec3(1e-5, 0, 0)))
            const up = cross(viewDir, right)
            const corner = positionGeometry.xy
            const sizeM = aux.x.mul(select(isCurl, cycle.mul(0.5).add(0.8), float(1)))
            mistMaterial.positionNode = center
                .add(right.mul(corner.x).mul(sizeM.mul(2)))
                .add(up.mul(corner.y).mul(sizeM.mul(2)).mul(aux.y))

            const stormLit = stormColor.mul(uLightning.mul(RAIN_FLASH * 0.5).add(1)).mul(RAIN_GLOW * 0.45)
            const lit = gridLight(center)
                .add(flashAmbient.mul(0.35))
                .add(select(isCurl, stormLit, vec3(0)))
            const light = varying(lit, 'vMistLight')
            // Never a hard card in the face: gone before the camera reaches it.
            const fade = varying(life.mul(smoothstep(1.5, 7, dist)).mul(select(isCurl, 0.13, 0.085)), 'vMistFade')
            const scroll = varying(vec3(drift.mul(0.02), phase), 'vMistScroll')

            const st = uv()
            const d = length(st.sub(0.5)).mul(2)
            const falloff = pow(float(1).sub(d.mul(d)).saturate(), 1.6)
            const wA = texture(noiseTex, positionWorld.xz.mul(0.045).add(scroll.xy).add(scroll.z)).r
            const wB = texture(noiseTex, st.mul(0.7).add(scroll.z.mul(7)).add(scroll.xy.mul(-1.7))).g
            const wisp = smoothstep(0.18, 0.85, wA.mul(wB).mul(2.4))
            const overWater = smoothstep(0, 0.45, positionWorld.y.sub(uWater))
            const alpha = falloff.mul(wisp).mul(fade).mul(overWater).mul(softFade(1.6))
            mistMaterial.colorNode = light.mul(alpha).mul(1.6)
            mistMaterial.opacityNode = alpha.mul(0.55)
        }
        const mistMesh = fxMesh('particles-mist', quad, mistMaterial, mistCount, 18)
        root.add(mistMesh)

        // --- Drips (stateless) ----------------------------------------------------------------------------------

        // CPU copy of the sites for the water impulses: x, top y, z, seed, floor y, period.
        const dripSites = new Float32Array(dripSiteCount * 6)
        let dripCount = 0
        {
            const rng = ctx.rng(0xd217)
            const hall = ctx.layout?.hall
            const inHall = (x, z) =>
                !hall ||
                (x > hall.min[0] + 0.3 && x < hall.max[0] - 0.3 && z > hall.min[2] + 0.3 && z < hall.max[2] - 0.3)
            const candidates = []
            for (const pillar of ctx.layout?.pillars ?? []) {
                const [px, py, pz] = pillar.pos
                const [sx, sy, sz] = pillar.size
                const lipY = py + sy - (pillar.capitalH ?? 3.2)
                for (let k = 0; k < 4; k++) {
                    const sideX = rng() < 0.5 ? -1 : 1
                    candidates.push([px + sideX * (sx / 2 + 0.08), lipY + rng() * 0.4, pz + (rng() - 0.5) * sz * 0.9])
                }
            }
            for (const pipe of ctx.layout?.pipes ?? []) {
                const points = pipe.points ?? []
                for (let s = 0; s + 1 < points.length; s++) {
                    const a = points[s]
                    const b = points[s + 1]
                    const lengthM = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
                    if (Math.abs(b[1] - a[1]) > lengthM * 0.5) continue // risers do not drip from a low point
                    const n = Math.floor(lengthM / 7)
                    for (let k = 0; k < n; k++) {
                        const t = (k + rng()) / n
                        const y = a[1] + (b[1] - a[1]) * t - (pipe.radius ?? 0.3)
                        candidates.push([a[0] + (b[0] - a[0]) * t, y, a[2] + (b[2] - a[2]) * t])
                    }
                }
            }
            for (const g of grates) {
                for (let k = 0; k < 6; k++) {
                    const along = rng()
                    const edgeIndex = Math.floor(rng() * 4)
                    const x =
                        edgeIndex < 2 ? g.min[0] + (g.max[0] - g.min[0]) * along : edgeIndex === 2 ? g.min[0] : g.max[0]
                    const z =
                        edgeIndex >= 2
                            ? g.min[1] + (g.max[1] - g.min[1]) * along
                            : edgeIndex === 0
                              ? g.min[1]
                              : g.max[1]
                    candidates.push([x, (g.y ?? 22) - 0.05, z])
                }
            }
            // Deterministic shuffle, then keep what fits the tier.
            for (let i = candidates.length - 1; i > 0; i--) {
                const j = Math.floor(rng() * (i + 1))
                const swap = candidates[i]
                candidates[i] = candidates[j]
                candidates[j] = swap
            }
            for (const [x, y, z] of candidates) {
                if (dripCount >= dripSiteCount) break
                const floorY = floorMap.sample(x, z)
                if (!inHall(x, z) || y - floorY < 2) continue
                const o = dripCount * 6
                dripSites[o] = x
                dripSites[o + 1] = y
                dripSites[o + 2] = z
                dripSites[o + 3] = rng()
                dripSites[o + 4] = floorY
                dripSites[o + 5] = 3.4 + rng() * 5.5
                dripCount++
            }
        }
        const dripAData = new Float32Array(Math.max(1, dripCount) * 2 * 4)
        const dripBData = new Float32Array(Math.max(1, dripCount) * 2 * 4)
        for (let i = 0; i < dripCount * 2; i++) {
            const o = (i >> 1) * 6
            dripAData.set([dripSites[o], dripSites[o + 1], dripSites[o + 2], dripSites[o + 3]], i * 4)
            dripBData.set([dripSites[o + 4], dripSites[o + 5], i & 1, 0], i * 4)
        }
        const dripA = instancedArray(dripAData, 'vec4')
        const dripB = instancedArray(dripBData, 'vec4')
        const dripMaterial = fxMaterial('particles-drips')
        {
            const a = dripA.toAttribute()
            const b = dripB.toAttribute()
            const isRing = b.z.greaterThan(0.5)
            const tau = fract(uTime.div(b.y).add(a.w)).mul(b.y)
            const fallT = max(tau.sub(DRIP_HANG_S), 0)
            const landY = max(b.x, uWater)
            const landT = sqrt(max(a.y.sub(landY), 0.01).mul(2 / GRAVITY))
            const y = a.y.sub(fallT.mul(fallT).mul(GRAVITY * 0.5))
            const speed = fallT.mul(GRAVITY)
            const airborne = fallT.lessThan(landT)
            const ringT = fallT.sub(landT).div(DRIP_RING_S)
            const dropPos = vec3(a.x, max(y, landY), a.z)
            const center = select(isRing, vec3(a.x, landY.add(0.02), a.z), dropPos)
            const toCam = cameraPosition.sub(center)
            const dist = length(toCam)
            const viewDir = toCam.div(max(dist, 1e-4))
            const right = normalize(cross(vec3(0, 1, 0), viewDir).add(vec3(1e-5, 0, 0)))
            const corner = positionGeometry.xy
            // The bead swells at the lip, lets go, and stretches with its speed.
            const bead = smoothstep(0, DRIP_HANG_S, tau).mul(0.011).add(0.003)
            const clampW = pixelClamp(bead, dist)
            const lengthM = max(bead.mul(2.4), speed.mul(0.014))
            const drop = dropPos
                .add(right.mul(corner.x).mul(clampW.used.mul(2)))
                .add(vec3(0, 1, 0).mul(corner.y.add(0.5)).mul(lengthM))
            const ringR = mix(0.05, 0.42, pow(ringT.saturate(), 0.6))
            const ring = center.add(vec3(corner.x, 0, corner.y).mul(ringR.mul(2)))
            const ringOn = ringT.greaterThan(0).and(ringT.lessThan(1))
            dripMaterial.positionNode = select(isRing, select(ringOn, ring, HIDDEN), select(airborne, drop, HIDDEN))

            // A drip is a lens: it flares as it passes a lamp, and the whole hall's drips flash with the storm.
            const lit = gridLight(center).mul(5).add(flashAmbient.mul(2)).add(stormColor.mul(0.02))
            const light = varying(lit, 'vDripLight')
            const fade = varying(clampW.gain.mul(smoothstep(0.3, 1.2, dist)), 'vDripGain')
            const ringV = varying(vec2(b.z, ringT.saturate()), 'vDripRing')
            const st = uv()
            const across = st.x.sub(0.5).abs().mul(2)
            const dropI = float(1)
                .sub(across.mul(across))
                .mul(smoothstep(0, 0.25, st.y))
                .mul(float(1).sub(st.y).pow(0.7))
                .mul(fade)
            const d = length(st.sub(0.5)).mul(2)
            const band = d.sub(0.8).div(0.12)
            const ringI = exp(band.mul(band).negate()).mul(float(1).sub(ringV.y).pow(2)).mul(0.5)
            dripMaterial.colorNode = light.mul(select(ringV.x.greaterThan(0.5), ringI, dropI))
            dripMaterial.opacityNode = float(0)
        }
        const dripMesh = fxMesh('particles-drips', quad, dripMaterial, dripCount * 2, 21)
        dripMesh.visible = dripCount > 0
        root.add(dripMesh)

        // --- Burst pools ----------------------------------------------------------------------------------------

        function makePool(name, count) {
            const bufA = instancedArray(count, 'vec4') // xyz, age
            const bufB = instancedArray(count, 'vec4') // velocity, life
            const bufC = instancedArray(count, 'vec4') // kind, size, seed, floor outside the map
            const bufD = instancedArray(count, 'vec4') // spin angle, at rest, spare, spare
            const emit = ['A', 'B', 'C', 'D'].map(() =>
                uniformArray(
                    Array.from({ length: MAX_EMITTERS }, () => new THREE.Vector4()),
                    'vec4',
                ),
            ) // A: pos, kind · B: dir, speed · C: start, count, spread, life · D: size, floor, speedMin, radius
            const uEmitCount = uniform(0, 'int')

            const update = Fn(() => {
                const cellA = bufA.element(instanceIndex)
                const cellB = bufB.element(instanceIndex)
                const cellC = bufC.element(instanceIndex)
                const cellD = bufD.element(instanceIndex)
                const pos = vec3(cellA.xyz).toVar()
                const age = float(cellA.w).toVar()
                const vel = vec3(cellB.xyz).toVar()
                const life = float(cellB.w).toVar()
                const meta = vec4(cellC).toVar()
                const spin = float(cellD.x).toVar()
                const rest = float(cellD.y).toVar()
                const seed = instanceIndex.add(uFrame)

                Loop({ start: int(0), end: uEmitCount, type: 'int', condition: '<' }, ({ i }) => {
                    const eA = emit[0].element(i)
                    const eB = emit[1].element(i)
                    const eC = emit[2].element(i)
                    const eD = emit[3].element(i)
                    const slot = instanceIndex.add(uint(count)).sub(uint(eC.x)).mod(uint(count))
                    If(slot.lessThan(uint(eC.y)), () => {
                        const dir = eB.xyz
                        const helper = select(dir.y.abs().lessThan(0.99), vec3(0, 1, 0), vec3(1, 0, 0))
                        const t1 = normalize(cross(dir, helper))
                        const t2 = cross(dir, t1)
                        const cone = eC.z.mul(pow(rnd(seed, 21), 0.7))
                        const turn = rnd(seed, 22).mul(6.2832)
                        const aim = dir.mul(cos(cone)).add(
                            t1
                                .mul(cos(turn))
                                .add(t2.mul(sin(turn)))
                                .mul(sin(cone)),
                        )
                        // Squared: most particles are slow, a few are very fast, which is what a grinder throws.
                        const fast = rnd(seed, 23)
                        vel.assign(aim.mul(eB.w).mul(mix(eD.z, float(1), fast.mul(fast))))
                        const offset = vec3(rnd(seed, 24), rnd(seed, 25), rnd(seed, 26)).sub(0.5).mul(2)
                        pos.assign(eA.xyz.add(offset.mul(eD.w)))
                        age.assign(0)
                        life.assign(eC.w.mul(mix(0.45, 1, rnd(seed, 27))))
                        meta.assign(vec4(eA.w, eD.x.mul(mix(0.6, 1.4, rnd(seed, 28))), rnd(seed, 29), eD.y))
                        spin.assign(rnd(seed, 30).mul(6.2832))
                        rest.assign(0)
                    })
                })

                If(age.lessThan(life), () => {
                    const kind = meta.x
                    If(rest.lessThan(0.5), () => {
                        const bouncy = kind.lessThan(1.5)
                        vel.y.subAssign(byKind(kind, KIND_GRAVITY).mul(uDt))
                        // Embers and dust wander: a cheap turbulence from their own position.
                        const wander = vec3(
                            sin(pos.y.mul(2.9).add(meta.z.mul(40)).add(uTime.mul(1.7))),
                            0,
                            cos(pos.x.mul(2.3).add(meta.z.mul(31)).add(uTime.mul(1.3))),
                        )
                        vel.addAssign(wander.mul(byKind(kind, [0, 0, 0, 0.5, 1.8])).mul(uDt))
                        vel.mulAssign(float(1).sub(byKind(kind, KIND_DRAG).mul(uDt)).max(0))
                        const next = pos.add(vel.mul(uDt)).toVar()
                        const ground = hallFloorAt(next.xz, meta.w)
                        const flooded = uWater.greaterThan(ground)
                        If(next.y.lessThan(ground), () => {
                            If(ground.sub(pos.y).greaterThan(0.3), () => {
                                // Ran into the side of a step, a plinth or a pillar.
                                next.x.assign(pos.x)
                                next.z.assign(pos.z)
                                vel.x.mulAssign(byKind(kind, KIND_BOUNCE).negate())
                                vel.z.mulAssign(byKind(kind, KIND_BOUNCE).negate())
                                If(kind.greaterThan(1.5).and(kind.lessThan(2.5)), () => {
                                    age.assign(life)
                                })
                            })
                                .ElseIf(bouncy, () => {
                                    next.y.assign(ground.add(0.004))
                                    vel.y.assign(vel.y.abs().mul(byKind(kind, KIND_BOUNCE)))
                                    vel.x.mulAssign(byKind(kind, KIND_FRICTION))
                                    vel.z.mulAssign(byKind(kind, KIND_FRICTION))
                                    If(kind.greaterThan(0.5).and(length(vel).lessThan(0.55)), () => {
                                        rest.assign(1)
                                        vel.assign(vec3(0))
                                    })
                                    // A spark loses heat every time it hits something.
                                    If(kind.lessThan(0.5), () => {
                                        age.addAssign(life.mul(0.1))
                                    })
                                })
                                .ElseIf(kind.greaterThan(2.5).and(kind.lessThan(3.5)), () => {
                                    next.y.assign(ground)
                                    vel.y.assign(0)
                                })
                                .Else(() => {
                                    age.assign(life)
                                })
                        }).ElseIf(flooded.and(next.y.lessThan(uWater)).and(vel.y.lessThan(0)), () => {
                            If(kind.greaterThan(0.5).and(kind.lessThan(1.5)), () => {
                                // Debris sinks: heavy drag, then it comes to rest on the bed.
                                vel.mulAssign(float(1).sub(uDt.mul(7)).max(0))
                            })
                                .ElseIf(kind.greaterThan(2.5).and(kind.lessThan(3.5)), () => {
                                    next.y.assign(uWater)
                                    vel.y.assign(0)
                                })
                                .Else(() => {
                                    age.assign(life)
                                })
                        })
                        pos.assign(next)
                        spin.addAssign(uDt.mul(meta.z.mul(14).add(4)).mul(length(vel).mul(0.4).min(1)))
                    })
                    age.addAssign(uDt)
                })

                cellA.assign(vec4(pos, age))
                cellB.assign(vec4(vel, life))
                cellC.assign(meta)
                cellD.assign(vec4(spin, rest, 0, 0))
            })()
                .compute(count)
                .setName(`particles-${name}-update`)

            return {
                name,
                count,
                bufA,
                bufB,
                bufC,
                bufD,
                emit,
                uEmitCount,
                update,
                head: 0,
                queue: new Float32Array(QUEUE * 16),
                queueHead: 0,
                queueSize: 0,
                aliveUntil: -1,
                mesh: null,
            }
        }

        let fxPool = null
        let debrisPool = null
        if (compute) {
            fxPool = makePool('fx', Math.max(256, fxCount))
            debrisPool = makePool('debris', Math.max(128, debrisCount))

            // Sparks, splash droplets, dust and embers: one quad per particle, the shape picked by kind.
            const fxMat = fxMaterial('particles-fx')
            {
                const a = fxPool.bufA.toAttribute()
                const b = fxPool.bufB.toAttribute()
                const c = fxPool.bufC.toAttribute()
                const kind = c.x
                const t = a.w.div(max(b.w, 1e-3)).saturate()
                const alive = a.w.lessThan(b.w)
                const speed = length(b.xyz)
                const toCam = cameraPosition.sub(a.xyz)
                const dist = length(toCam)
                const viewDir = toCam.div(max(dist, 1e-4))
                const corner = positionGeometry.xy
                const isStreak = kind.lessThan(2.5)
                const isSpark = kind.lessThan(0.5)

                const axis = select(speed.greaterThan(1e-3), b.xyz.div(max(speed, 1e-3)), vec3(0, 1, 0))
                const side = normalize(cross(axis, viewDir).add(vec3(1e-5, 0, 0)))
                const clampW = pixelClamp(c.y, dist)
                const shutter = select(isSpark, float(0.04), float(0.022))
                const trail = max(speed.mul(shutter), clampW.used.mul(2))
                const streak = a.xyz
                    .add(side.mul(corner.x).mul(clampW.used.mul(2)))
                    .sub(axis.mul(corner.y.add(0.5)).mul(trail))

                const right = normalize(cross(vec3(0, 1, 0), viewDir).add(vec3(1e-5, 0, 0)))
                const up = cross(viewDir, right)
                const isDust = kind.lessThan(3.5)
                const clampE = pixelClamp(c.y, dist)
                const radius = select(isDust, c.y.mul(pow(t, 0.6).mul(2.4).add(0.45)), clampE.used.mul(2.2))
                const sprite = a.xyz.add(right.mul(corner.x).add(up.mul(corner.y)).mul(radius.mul(2)))
                fxMat.positionNode = select(alive, select(isStreak, streak, sprite), HIDDEN)

                const lit = varying(gridLight(a.xyz).add(flashAmbient), 'vFxLight')
                const info = varying(vec4(kind, t, c.z, select(isStreak, clampW.gain, clampE.gain)), 'vFxInfo')
                const st = uv()
                const kindV = info.x
                const tV = info.y
                const across = st.x.sub(0.5).abs().mul(2)
                const d = length(st.sub(0.5)).mul(2)
                const core = float(1).sub(across.mul(across))

                // Sparks: white-hot at the head and at birth, through orange to a dull red, then out.
                const heat = float(1)
                    .sub(tV)
                    .mul(mix(1, 0.55, st.y))
                const hot = vec3(1, 0.8, 0.5).mul(34)
                const warm = vec3(1, 0.42, 0.1).mul(13)
                const cool = vec3(0.8, 0.12, 0.02).mul(2.6)
                const sparkColor = mix(cool, mix(warm, hot, smoothstep(0.55, 0.95, heat)), smoothstep(0.08, 0.55, heat))
                const sparkI = core
                    .mul(smoothstep(0, 0.06, st.y))
                    .mul(pow(float(1).sub(st.y), 0.8))
                    .mul(info.w)
                const spark = vec4(sparkColor.mul(sparkI).mul(smoothstep(0, 0.12, float(1).sub(tV))), 0)

                // Splash droplets: bright beads of water, lit by whatever is around them.
                const dropA = core
                    .mul(float(1).sub(st.y).pow(0.5))
                    .mul(info.w)
                    .mul(float(1).sub(tV.mul(tV)))
                    .mul(0.85)
                const grey = vec3(dot(lit, vec3(0.2126, 0.7152, 0.0722)))
                const droplet = vec4(
                    mix(lit, grey, 0.65).mul(2.2).add(stormColor.mul(0.03)).mul(dropA),
                    dropA.mul(0.25),
                )

                // Dust: a soft puff that swells and thins.
                const puff = pow(float(1).sub(d.mul(d)).saturate(), 1.5)
                const billow = texture(
                    noiseTex,
                    st
                        .mul(0.55)
                        .add(info.z.mul(9))
                        .add(vec2(0, tV.mul(-0.12))),
                ).r
                const dustA = puff
                    .mul(smoothstep(0.2, 0.75, billow))
                    .mul(smoothstep(0, 0.07, tV))
                    .mul(pow(float(1).sub(tV), 1.3))
                    .mul(0.26)
                    .mul(softFade(0.5))
                const dust = vec4(
                    mix(lit, grey, 0.45)
                        .mul(vec3(0.62, 0.58, 0.53))
                        .mul(dustA)
                        .mul(1.3),
                    dustA.mul(0.8),
                )

                // Embers: small, slow, flickering.
                const flicker = sin(uTime.mul(23).add(info.z.mul(90)))
                    .mul(0.3)
                    .add(0.7)
                const emberI = exp(d.mul(d).mul(-5)).mul(float(1).sub(tV).pow(0.6)).mul(flicker).mul(info.w)
                const ember = vec4(vec3(1, 0.38, 0.07).mul(16).mul(emberI), 0)

                const out = select(
                    kindV.lessThan(0.5),
                    spark,
                    select(kindV.lessThan(2.5), droplet, select(kindV.lessThan(3.5), dust, ember)),
                )
                fxMat.colorNode = out.rgb
                fxMat.opacityNode = out.a
            }
            fxPool.mesh = fxMesh('particles-fx', quad, fxMat, fxPool.count, 22)
            fxPool.mesh.visible = false
            root.add(fxPool.mesh)

            // Debris: real little chunks, opaque and depth-written, tumbling until they come to rest.
            const debrisMat = new THREE.MeshBasicNodeMaterial()
            debrisMat.name = 'particles-debris'
            debrisMat.fog = false
            {
                const a = debrisPool.bufA.toAttribute()
                const b = debrisPool.bufB.toAttribute()
                const c = debrisPool.bufC.toAttribute()
                const dAttr = debrisPool.bufD.toAttribute()
                const alive = a.w.lessThan(b.w)
                const seed = c.z
                const k = normalize(vec3(sin(seed.mul(91.7)), cos(seed.mul(57.3)), sin(seed.mul(33.1).add(1.3))))
                const turn = (v) => {
                    const cs = cos(dAttr.x)
                    const sn = sin(dAttr.x)
                    return v
                        .mul(cs)
                        .add(cross(k, v).mul(sn))
                        .add(k.mul(dot(k, v)).mul(float(1).sub(cs)))
                }
                // Shards, not marbles: a different squash per chunk; they sink into the floor as they expire.
                const squash = vec3(
                    1,
                    fract(seed.mul(7.31)).mul(0.6).add(0.3),
                    fract(seed.mul(3.17)).mul(0.5).add(0.55),
                )
                const fadeOut = smoothstep(0, 0.8, b.w.sub(a.w))
                const local = turn(positionGeometry.mul(squash)).mul(c.y).mul(fadeOut)
                debrisMat.positionNode = select(alive, a.xyz.add(local).add(vec3(0, c.y.mul(0.3), 0)), HIDDEN)

                const normalW = normalize(turn(attribute('normal', 'vec3').div(squash)))
                let irradiance = null
                if (sampleFog) {
                    try {
                        const sampled = ctx.api.lightgrid.sample(a.xyz, normalW)
                        if (sampled?.irradiance?.isNode) irradiance = vec3(sampled.irradiance)
                    } catch (error) {
                        console.info('[particles] lightgrid.sample threw; debris uses the fog light', error)
                    }
                }
                // Faces turned down go nearly black: without that contrast tumbling chunks read as confetti.
                const facing = normalW.y.mul(0.5).add(0.5).saturate().mul(0.8).add(0.2)
                const lightD = (irradiance ?? gridLight(a.xyz)).mul(facing).add(flashAmbient.mul(facing))
                const albedo = mix(vec3(0.1, 0.1, 0.095), vec3(0.3, 0.29, 0.27), fract(seed.mul(13.7)))
                const wetDark = mix(1, 0.6, ctx.u.wetness)
                debrisMat.colorNode = varying(lightD.mul(albedo).mul(wetDark), 'vDebrisColor')
            }
            debrisPool.mesh = fxMesh(
                'particles-debris',
                buildChunkGeometry(ctx.rng(0xdeb7)),
                debrisMat,
                debrisPool.count,
                0,
            )
            debrisPool.mesh.visible = false
            root.add(debrisPool.mesh)
        }

        // --- Burst API ------------------------------------------------------------------------------------------

        const stats = {
            compute,
            budget,
            rain: rainCount,
            fx: fxPool?.count ?? 0,
            debris: debrisPool?.count ?? 0,
            mist: mistCount,
            drips: dripCount,
            rainBoxes: boxCount,
            bursts: 0,
            dropped: 0,
            total: rainCount + (fxPool?.count ?? 0) + (debrisPool?.count ?? 0) + mistCount + dripCount * 2,
        }
        const UP = [0, 1, 0]
        let warnedNoCompute = false

        /**
         * Emit `count` particles (scaled by tier) of `kind` at `pos`, thrown in a cone around `dir`.
         * opts: { speed, spread (rad), life (s), size (m), radius (m), floorY (floor outside the hall) }.
         */
        function burst(kind, pos, dir, count = 16, opts) {
            const id = KIND[kind]
            if (id === undefined) return
            const pool = id === KIND.debris ? debrisPool : fxPool
            if (!pool) {
                if (!warnedNoCompute)
                    ctx.toast('Sparks and debris need WebGPU compute; rain, mist and drips only.', 'info')
                warnedNoCompute = true
                return
            }
            if (pool.queueSize >= QUEUE) {
                stats.dropped++
                return
            }
            const defaults = KIND_DEFAULTS[id]
            const n = Math.min(pool.count >> 2, Math.max(1, Math.round(count * BURST_SCALE[level])))
            const q = pool.queue
            const o = ((pool.queueHead + pool.queueSize) % QUEUE) * 16
            readXYZ(pos, q, o, 0, 0, 0)
            q[o + 3] = id
            readXYZ(dir ?? UP, q, o + 4, 0, 1, 0)
            const len = Math.hypot(q[o + 4], q[o + 5], q[o + 6])
            if (len > 1e-5) {
                q[o + 4] /= len
                q[o + 5] /= len
                q[o + 6] /= len
            } else {
                q[o + 4] = 0
                q[o + 5] = 1
                q[o + 6] = 0
            }
            q[o + 7] = opts?.speed ?? defaults.speed
            q[o + 8] = 0 // start, filled when the emitter is taken off the queue
            q[o + 9] = n
            q[o + 10] = opts?.spread ?? defaults.spread
            q[o + 11] = opts?.life ?? defaults.life
            q[o + 12] = opts?.size ?? defaults.size
            q[o + 13] = opts?.floorY ?? q[o + 1] - 3
            q[o + 14] = defaults.speedMin
            q[o + 15] = opts?.radius ?? defaults.radius
            pool.queueSize++
            stats.bursts++
        }

        function stepPool(pool, time) {
            let taken = 0
            while (taken < MAX_EMITTERS && pool.queueSize > 0) {
                const q = pool.queue
                const o = pool.queueHead * 16
                const n = q[o + 9]
                pool.emit[0].array[taken].set(q[o], q[o + 1], q[o + 2], q[o + 3])
                pool.emit[1].array[taken].set(q[o + 4], q[o + 5], q[o + 6], q[o + 7])
                pool.emit[2].array[taken].set(pool.head, n, q[o + 10], q[o + 11])
                pool.emit[3].array[taken].set(q[o + 12], q[o + 13], q[o + 14], q[o + 15])
                pool.head = (pool.head + n) % pool.count
                pool.aliveUntil = Math.max(pool.aliveUntil, time + q[o + 11] + 0.2)
                pool.queueHead = (pool.queueHead + 1) % QUEUE
                pool.queueSize--
                taken++
            }
            pool.uEmitCount.value = taken
            const live = taken > 0 || time < pool.aliveUntil
            pool.mesh.visible = live
            if (live) renderer.compute(pool.update)
        }

        // --- Boot: compile every kernel behind the loading screen -----------------------------------------------

        if (compute) {
            await renderer.computeAsync(rainInit)
            rainNeedsInit = false
            await renderer.computeAsync(rainUpdate)
            await renderer.computeAsync(fxPool.update)
            await renderer.computeAsync(debrisPool.update)
        }

        ctx.scene.add(root)
        // Readable both ways: ctx.api.particles.stats() and ctx.api.particles.stats.rain give the live numbers.
        const readStats = () => stats
        for (const key of Object.keys(stats)) Object.defineProperty(readStats, key, { get: () => stats[key] })
        ctx.api.particles = { burst, stats: readStats, setRainBoxes }

        // Mist, drips and the burst pools stay out of the water's planar pass (cost, and sprites that face the
        // real camera are wrong in the mirror); rain stays in, for the cold column under a shaft. The layer is
        // taken only once the main camera can see it, or a failed water feature would hide them all.
        let mirrorPending = true
        function leaveMirror(camera) {
            const layer = ctx.api.water?.noReflectLayer
            if (typeof layer !== 'number' || !camera.layers.isEnabled(layer)) return
            mistMesh.layers.set(layer)
            dripMesh.layers.set(layer)
            fxPool?.mesh.layers.set(layer)
            debrisPool?.mesh.layers.set(layer)
            mirrorPending = false
        }

        const impulseRng = ctx.rng(0x1a9f)
        const size = new THREE.Vector2()
        state = {
            enabled: true,
            root,
            step(ctx2, dt) {
                const camera = ctx2.camera
                if (mirrorPending) leaveMirror(camera)
                uDt.value = Math.min(dt, 1 / 20)
                uFrame.value = (Math.imul(ctx2.time.frame, 7919) + 104729) >>> 0
                renderer.getDrawingBufferSize(size)
                uPixelK.value = (2 * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(1, size.y)
                placeFollowBoxes(camera.position)
                stats.rainBoxes = boxCount

                if (compute) {
                    if (boxCount > 0) {
                        if (rainNeedsInit) {
                            renderer.compute(rainInit)
                            rainNeedsInit = false
                        }
                        renderer.compute(rainUpdate)
                    }
                    stepPool(fxPool, ctx2.time.t)
                    stepPool(debrisPool, ctx2.time.t)
                }

                const impulse = ctx2.api.water?.impulse
                if (typeof impulse !== 'function') return
                const water = uWater.value
                const t = ctx2.time.t
                // Rain: a few landings a frame, drawn from the same boxes the GPU uses.
                if (boxCount > 0) {
                    for (let i = 0; i < IMPULSES_PER_FRAME[level]; i++) {
                        const r = impulseRng()
                        let b = 0
                        while (b < boxCount - 1 && r > boxes[b * 8 + 6]) b++
                        const o = b * 8
                        if (boxes[o + 7] % 2 < 0.5) continue
                        const drop = boxes[o + 4] - water
                        const x =
                            boxes[o] +
                            (boxes[o + 3] - boxes[o]) * impulseRng() +
                            (uRainDir.value.x / -uRainDir.value.y) * drop
                        const z =
                            boxes[o + 2] +
                            (boxes[o + 5] - boxes[o + 2]) * impulseRng() +
                            (uRainDir.value.z / -uRainDir.value.y) * drop
                        if (floorMap.sample(x, z) < water) impulse(x, z, 0.14, 0.22 + impulseRng() * 0.2)
                    }
                }
                // Drips: the one that just landed, if it landed in water.
                for (let i = 0; i < dripCount; i++) {
                    const o = i * 6
                    const period = dripSites[o + 5]
                    const phase = t / period + dripSites[o + 3]
                    const tau = (phase - Math.floor(phase)) * period
                    const floorY = dripSites[o + 4]
                    if (floorY >= water) continue
                    const landS = DRIP_HANG_S + Math.sqrt(((dripSites[o + 1] - water) * 2) / GRAVITY)
                    if (tau >= landS && tau - dt < landS) impulse(dripSites[o], dripSites[o + 2], 0.22, 0.7)
                }
            },
        }
    },

    update(ctx, dt) {
        if (state?.enabled) state.step(ctx, dt)
    },

    setEnabled(on) {
        if (!state) return
        state.enabled = on
        state.root.visible = on
    },
}
