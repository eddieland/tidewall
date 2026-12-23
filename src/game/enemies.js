// The Lamplighters: five hovering one-eyed maintenance drones that patrol layout.enemies between the pillars.
//
// Silhouette (read at 60 m in fog): a dark pagoda cap, a spinning three-panel shroud ring with gaps that open and
// close as it turns, a caged lantern body, one big gimballed eye slung underneath, and long cables that trail
// behind. Dark wet metal with brass trims; the only color is the eye (pale cyan on patrol, magenta-red on alert)
// and a faint magenta inspection glow in the lantern (#FF2BD6, reserved for enemies in art-direction.md).
//
// Draw calls for all five: cap+body, ring, eye, cables (four InstancedMesh of one metal), one additive mesh for
// the water pools and lens flares, one for the bolts. No real lights: the searchlight is a volumetric cone
// (ctx.api.volumetrics.addLight), an emissive lens, a flare and a lit pool where the beam lands.
//
// Behavior: patrol (bob, slow sweep) -> suspicion fills while the player is in the cone with line of sight ->
// alert (rise, beam snaps to the player, 'enemy:alert') -> wind up and fire slow bolts -> search when the player
// is lost -> back to patrol. Damage flinches and sparks; death flares the eye, flashes, tumbles into the water
// with a big impulse and splash ('enemy:death').
//
//   ctx.api.enemies.raycast(origin, dir, maxDist) -> { t, point, normal, id, index, weak } | null   (reused object)
//   ctx.api.enemies.damage(id | index, amount, pos) -> true when that hit killed it
//   ctx.api.enemies.list     [{ id, index, pos, eye, state, hp, alive }]  (live views; read, do not write)
//   ctx.api.enemies.alive()  how many still fly
//   ctx.api.enemies.alert(id | index | null, pos)   make one (or all) hunt toward pos
//
//   ?ll=alert | dying | dead | live   preview states for captures (in capture mode they do not hunt otherwise)

import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { attribute, cos, float, instanceIndex, normalView, positionLocal, sin, uniformArray, uv, vec3 } from 'three/tsl'
import * as THREE from 'three/webgpu'

// --- Tuning -------------------------------------------------------------------------------------------------
const PATROL = 0
const ALERT = 1
const SEARCH = 2
const DYING = 3
const DEAD = 4
const STATE_NAMES = ['patrol', 'alert', 'search', 'dying', 'dead']

const HP = 100
// The geometry is modeled at 1:1 (ring 2.4 m across) and drawn at SCALE: big enough to read at 60 m in fog.
const SCALE = 1.2
const EYE_DROP_M = 1.02 * SCALE // eyeball center below the body origin
const LENS_OUT_M = 0.5 * SCALE // lens apex in front of the eyeball center
const RING_Y_M = 0.38 // in model units, inside the scaled body
const BODY_RADIUS_M = 0.9 * SCALE
const EYE_RADIUS_M = 0.42 * SCALE
const BEAM_CONE_DEG = 6.5
const BEAM_MAX_M = 60
const BEAM_AIM_DROP_M = 0.7 // alert beam aims this far below the chest
const SEE_RANGE_M = 32
const COS_BEAM = Math.cos((5 * Math.PI) / 180) // caught in the beam itself
const COS_PERIPHERAL = Math.cos((24 * Math.PI) / 180) // the wider cone the eye notices movement in
const NEAR_SENSE_M = 5
const ALERT_RISE_M = 1.6
const LOST_AFTER_S = 5
const SEARCH_S = 7
const WINDUP_S = 0.65
const BOLT_COUNT = 12
const BOLT_SPEED_MPS = 15
const BOLT_LIFE_S = 4.5
const BOLT_DAMAGE = 14
const BOLT_HIT_RADIUS_M = 0.55
const HEAR_SHOT_M = 38

// Scene-linear colors. #FF2BD6 in linear light is about (1, 0.024, 0.67).
const CYAN = [0.6, 0.9, 1.0]
const MAGENTA = [1.0, 0.03, 0.67]
const HOT = [1.0, 0.035, 0.24] // alert: magenta pulled toward red
const LENS_GAIN = 38
// The pool on a solid against the pool on the water: black water scatters little of the beam back, so what shows is
// a faint turbid glow in the water's own blue-green with a small glint, never a white disc lying on the surface.
const POOL_GAIN = 2.6
const POOL_GAIN_WATER = 0.65
const WATER_TINT = [0.1, 0.42, 0.4]
const WATER_TINT_MIX = 0.7
const CORE_GAIN = 1.5

const DARK = [0.045, 0.05, 0.056]
const DARKER = [0.02, 0.022, 0.026]
const BRASS = [0.6, 0.4, 0.15]

// Sweep phases per drone. Drone 0's puts its beam a little to the side of its heading at t = 0 (the
// 'hall-lamplighter' shot looks straight at it there).
const PHASES = [0.3, 1.7, 3.1, 4.4, 5.5, 0.9]

const hash1 = (n) => {
    const s = Math.sin(n * 127.1 + 11.7) * 43758.5453
    return s - Math.floor(s)
}
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x)
const wrapAngle = (a) => {
    let x = (a + Math.PI) % (Math.PI * 2)
    if (x < 0) x += Math.PI * 2
    return x - Math.PI
}

// --- Paths ----------------------------------------------------------------------------------------------------

/**
 * A closed patrol loop through `points` ([x, y, z]...) with each corner rounded by a quadratic Bezier, resampled
 * at a constant arc-length step. Distance 0 is the middle of corner 0, which is the waypoint itself when the legs
 * either side of it are collinear.
 */
export function buildPath(points, cornerM = 3.5, stepM = 0.25) {
    const n = points.length
    const poly = []
    const corner = (i) => {
        const p0 = points[(i - 1 + n) % n]
        const p1 = points[i]
        const p2 = points[(i + 1) % n]
        const lenIn = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]) || 1
        const lenOut = Math.hypot(p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]) || 1
        const r = Math.min(cornerM, lenIn * 0.45, lenOut * 0.45)
        return {
            a: [0, 1, 2].map((k) => p1[k] + ((p0[k] - p1[k]) / lenIn) * r),
            p: p1,
            b: [0, 1, 2].map((k) => p1[k] + ((p2[k] - p1[k]) / lenOut) * r),
        }
    }
    const bezier = (c, t) => {
        const u = 1 - t
        for (let k = 0; k < 3; k++) poly.push(u * u * c.a[k] + 2 * u * t * c.p[k] + t * t * c.b[k])
    }
    const first = corner(0)
    for (let k = 4; k <= 8; k++) bezier(first, k / 8)
    for (let i = 1; i < n; i++) {
        const c = corner(i)
        for (let k = 0; k <= 8; k++) bezier(c, k / 8)
    }
    for (let k = 0; k <= 4; k++) bezier(first, k / 8)

    const pointCount = poly.length / 3
    const cumulative = new Float32Array(pointCount)
    for (let i = 1; i < pointCount; i++) {
        const o = i * 3
        cumulative[i] =
            cumulative[i - 1] + Math.hypot(poly[o] - poly[o - 3], poly[o + 1] - poly[o - 2], poly[o + 2] - poly[o - 1])
    }
    const lengthM = cumulative[pointCount - 1]
    const count = Math.max(8, Math.round(lengthM / stepM))
    const samples = new Float32Array((count + 1) * 3)
    let seg = 1
    for (let i = 0; i <= count; i++) {
        const s = (i / count) * lengthM
        while (seg < pointCount - 1 && cumulative[seg] < s) seg++
        const span = cumulative[seg] - cumulative[seg - 1]
        const f = span > 1e-9 ? (s - cumulative[seg - 1]) / span : 0
        for (let k = 0; k < 3; k++) {
            samples[i * 3 + k] = poly[(seg - 1) * 3 + k] + (poly[seg * 3 + k] - poly[(seg - 1) * 3 + k]) * f
        }
    }
    return { samples, count, lengthM, stepM: lengthM / count }
}

/** Position (and optionally the unit tangent) at distance s along a path from buildPath. Writes into `out`. */
export function pathAt(path, s, out, tangent) {
    let d = s % path.lengthM
    if (d < 0) d += path.lengthM
    const x = d / path.stepM
    let i = Math.floor(x)
    if (i >= path.count) i = path.count - 1
    const f = x - i
    const a = i * 3
    const p = path.samples
    out.x = p[a] + (p[a + 3] - p[a]) * f
    out.y = p[a + 1] + (p[a + 4] - p[a + 1]) * f
    out.z = p[a + 2] + (p[a + 5] - p[a + 2]) * f
    if (tangent) {
        const tx = p[a + 3] - p[a]
        const ty = p[a + 4] - p[a + 1]
        const tz = p[a + 5] - p[a + 2]
        const len = Math.hypot(tx, ty, tz) || 1
        tangent.x = tx / len
        tangent.y = ty / len
        tangent.z = tz / len
    }
    return out
}

// --- Geometry -------------------------------------------------------------------------------------------------

const partMatrix = new THREE.Matrix4()
const partQuat = new THREE.Quaternion()
const partEuler = new THREE.Euler()
const partPos = new THREE.Vector3()
const partScale = new THREE.Vector3()

/**
 * Place a primitive and tag every vertex: llAlbedo (rgb), llGlow (x eye, y lantern core, z blinking beacon) and
 * llSway (x how far down the cable 0..1, y phase, z cable length). uv is dropped so the parts merge.
 */
function part(list, geometry, options = {}) {
    const { pos = [0, 0, 0], rot = [0, 0, 0], scale = [1, 1, 1], albedo = DARK, glow = [0, 0, 0] } = options
    partEuler.set(rot[0], rot[1], rot[2])
    partQuat.setFromEuler(partEuler)
    partMatrix.compose(partPos.set(pos[0], pos[1], pos[2]), partQuat, partScale.set(scale[0], scale[1], scale[2]))
    geometry.applyMatrix4(partMatrix)
    geometry.deleteAttribute('uv')
    const count = geometry.attributes.position.count
    const albedoArray = new Float32Array(count * 3)
    const glowArray = new Float32Array(count * 3)
    for (let i = 0; i < count; i++) {
        albedoArray.set(albedo, i * 3)
        glowArray.set(glow, i * 3)
    }
    geometry.setAttribute('llAlbedo', new THREE.BufferAttribute(albedoArray, 3))
    geometry.setAttribute('llGlow', new THREE.BufferAttribute(glowArray, 3))
    geometry.setAttribute('llSway', new THREE.BufferAttribute(new Float32Array(count * 3), 3))
    list.push(geometry)
    return geometry
}

const lathe = (profile, segments, phiStart = 0, phiLength = Math.PI * 2) =>
    new THREE.LatheGeometry(
        profile.map(([r, y]) => new THREE.Vector2(r, y)),
        segments,
        phiStart,
        phiLength,
    )

function merged(list, name) {
    const geometry = mergeGeometries(list, false)
    if (!geometry) throw new Error(`lamplighter: could not merge ${name}`)
    geometry.name = name
    for (const piece of list) piece.dispose()
    return geometry
}

function buildHull() {
    const list = []
    const HALF_PI = Math.PI / 2
    // Pagoda cap: a shallow bell with an upturned lip, hollow underneath.
    part(
        list,
        lathe(
            [
                [0.001, 0.8],
                [0.07, 0.79],
                [0.13, 0.7],
                [0.24, 0.62],
                [0.44, 0.52],
                [0.62, 0.44],
                [0.72, 0.43],
                [0.74, 0.39],
                [0.6, 0.37],
                [0.36, 0.37],
                [0.001, 0.37],
            ],
            28,
        ),
    )
    part(list, new THREE.SphereGeometry(0.055, 10, 8), { pos: [0, 0.85, 0], albedo: BRASS })
    part(list, new THREE.CylinderGeometry(0.02, 0.03, 0.1, 8), { pos: [0, 0.8, 0], albedo: BRASS })
    // Bearing track the shroud ring rides on.
    part(list, new THREE.TorusGeometry(0.7, 0.028, 8, 36), {
        pos: [0, RING_Y_M, 0],
        rot: [HALF_PI, 0, 0],
        albedo: BRASS,
    })
    // Lantern: collars, cage ribs, hoops, and the glass core with the inspection glow inside.
    part(list, new THREE.CylinderGeometry(0.37, 0.37, 0.1, 24), { pos: [0, 0.31, 0], albedo: BRASS })
    part(list, new THREE.CylinderGeometry(0.25, 0.25, 0.74, 20), {
        pos: [0, -0.08, 0],
        albedo: DARKER,
        glow: [0, 0.035, 0],
    })
    part(list, new THREE.CylinderGeometry(0.1, 0.1, 0.5, 10), { pos: [0, -0.08, 0], albedo: DARKER, glow: [0, 1.5, 0] })
    for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2 + Math.PI / 8
        part(list, new THREE.BoxGeometry(0.035, 0.76, 0.07), {
            pos: [Math.sin(a) * 0.32, -0.08, Math.cos(a) * 0.32],
            rot: [0, a, 0],
        })
    }
    part(list, new THREE.TorusGeometry(0.335, 0.016, 6, 28), { pos: [0, 0.08, 0], rot: [HALF_PI, 0, 0], albedo: BRASS })
    part(list, new THREE.TorusGeometry(0.335, 0.016, 6, 28), { pos: [0, -0.2, 0], rot: [HALF_PI, 0, 0], albedo: BRASS })
    part(list, new THREE.CylinderGeometry(0.37, 0.24, 0.16, 24), { pos: [0, -0.52, 0], albedo: BRASS })
    // Neck and socket collar: the eye hangs from a ball joint, so it may look anywhere.
    part(list, new THREE.CylinderGeometry(0.09, 0.07, 0.2, 12), { pos: [0, -0.68, 0] })
    part(list, new THREE.TorusGeometry(0.17, 0.035, 8, 20), { pos: [0, -0.77, 0], rot: [HALF_PI, 0, 0] })
    // Battery pack and tank on the back, so the facing reads in silhouette.
    part(list, new THREE.BoxGeometry(0.34, 0.46, 0.2), { pos: [0, -0.02, -0.43] })
    part(list, new THREE.CylinderGeometry(0.085, 0.085, 0.52, 12), {
        pos: [0, 0.3, -0.5],
        rot: [0, 0, HALF_PI],
        albedo: BRASS,
    })
    part(list, new THREE.BoxGeometry(0.04, 0.3, 0.26), { pos: [0, 0.1, -0.3] })
    // Whip antennas with a blinking beacon.
    part(list, new THREE.CylinderGeometry(0.008, 0.014, 1.15, 5), { pos: [-0.3, 1.0, -0.26], rot: [0.1, 0, 0.08] })
    part(list, new THREE.SphereGeometry(0.035, 8, 6), { pos: [-0.346, 1.57, -0.317], albedo: DARKER, glow: [0, 0, 16] })
    part(list, new THREE.CylinderGeometry(0.006, 0.012, 0.6, 5), { pos: [0.34, 0.74, -0.2], rot: [0.16, 0, -0.14] })
    return merged(list, 'lamplighter-hull-geometry')
}

function buildRing() {
    const list = []
    const HALF_PI = Math.PI / 2
    part(list, new THREE.TorusGeometry(1.08, 0.032, 8, 48), { rot: [HALF_PI, 0, 0], albedo: BRASS })
    for (let k = 0; k < 3; k++) {
        const start = (k / 3) * Math.PI * 2
        // Shroud panel: a thin flared plate over 76 degrees of arc; the gaps between the three are the silhouette.
        part(
            list,
            lathe(
                [
                    [1.0, 0.16],
                    [1.17, -0.26],
                    [1.2, -0.26],
                    [1.035, 0.16],
                    [1.0, 0.16],
                ],
                10,
                start,
                1.33,
            ),
        )
        // Spoke from the bearing track to the ring, under the panel's leading edge.
        const a = start + 0.2
        part(list, new THREE.CylinderGeometry(0.016, 0.016, 0.4, 6), {
            pos: [Math.sin(a) * 0.89, 0, Math.cos(a) * 0.89],
            rot: [HALF_PI, a, 0],
            albedo: BRASS,
        })
        // A running light on each panel: three magenta points orbit the body.
        const b = start + 1.25
        part(list, new THREE.SphereGeometry(0.03, 8, 6), {
            pos: [Math.sin(b) * 1.2, -0.2, Math.cos(b) * 1.2],
            albedo: DARKER,
            glow: [0, 9, 0],
        })
    }
    return merged(list, 'lamplighter-ring-geometry')
}

function buildEye() {
    const list = []
    const HALF_PI = Math.PI / 2
    part(list, new THREE.SphereGeometry(0.3, 20, 14))
    // Barrel, bezel, lens dome, iris blades, pupil. +Z is where it looks.
    part(list, new THREE.CylinderGeometry(0.275, 0.3, 0.32, 24), { pos: [0, 0, 0.3], rot: [HALF_PI, 0, 0] })
    part(list, new THREE.TorusGeometry(0.272, 0.036, 10, 32), { pos: [0, 0, 0.46], albedo: BRASS })
    part(list, new THREE.SphereGeometry(0.3, 24, 8, 0, Math.PI * 2, 0, 0.95), {
        pos: [0, 0, 0.39],
        rot: [HALF_PI, 0, 0],
        scale: [1, 1, 0.36],
        albedo: DARKER,
        glow: [1, 0, 0],
    })
    part(list, new THREE.TorusGeometry(0.236, 0.011, 6, 32), { pos: [0, 0, 0.472], albedo: DARKER, glow: [0, 7, 0] })
    for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2 + 0.26
        part(list, new THREE.BoxGeometry(0.1, 0.03, 0.012), {
            pos: [Math.cos(a) * 0.19, Math.sin(a) * 0.19, 0.487],
            rot: [0, 0, a + 0.5],
            albedo: DARKER,
        })
    }
    part(list, new THREE.CylinderGeometry(0.06, 0.06, 0.012, 14), {
        pos: [0, 0, 0.497],
        rot: [HALF_PI, 0, 0],
        albedo: DARKER,
    })
    part(list, new THREE.TorusGeometry(0.075, 0.008, 5, 16), { pos: [0, 0, 0.497], albedo: BRASS })
    // Brow: a hood over the top half of the lens. It gives the eye its scowl and shows which way it looks.
    part(list, new THREE.CylinderGeometry(0.335, 0.36, 0.44, 18, 1, true, Math.PI * 0.56, Math.PI * 0.88), {
        pos: [0, 0, 0.4],
        rot: [HALF_PI, 0, 0],
    })
    // Sensor pods on the cheeks and a cable gland at the back.
    part(list, new THREE.SphereGeometry(0.07, 10, 8), { pos: [0.3, 0.02, 0.1], albedo: BRASS })
    part(list, new THREE.SphereGeometry(0.07, 10, 8), { pos: [-0.3, 0.02, 0.1], albedo: BRASS })
    part(list, new THREE.SphereGeometry(0.022, 6, 5), { pos: [0.35, 0.02, 0.15], albedo: DARKER, glow: [0, 6, 0] })
    part(list, new THREE.CylinderGeometry(0.1, 0.14, 0.16, 12), { pos: [0, 0, -0.32], rot: [HALF_PI, 0, 0] })
    return merged(list, 'lamplighter-eye-geometry')
}

function buildTendrils(rng) {
    const list = []
    // Roots around the bottom collar at the sides and back; the front is kept clear for the eye.
    const angles = [1.15, 1.95, 2.75, 3.55, 4.35, 5.15, 3.14]
    const rootY = -0.56
    for (let i = 0; i < angles.length; i++) {
        const lengthM = i === angles.length - 1 ? 3.1 : 1.5 + rng() * 1.3
        const rootR = i === angles.length - 1 ? 0.12 : 0.27
        const x = Math.sin(angles[i]) * rootR
        const z = Math.cos(angles[i]) * rootR
        const phase = rng() * 6.283
        const cable = part(list, new THREE.CylinderGeometry(0.028, 0.015, lengthM, 5, 14), {
            pos: [x, rootY - lengthM / 2, z],
            albedo: DARKER,
        })
        const tipGlow = i % 3 === 0 ? [0, 5, 0] : [0, 0, 0]
        const tip = part(list, new THREE.SphereGeometry(0.042, 6, 5), {
            pos: [x, rootY - lengthM, z],
            albedo: i % 3 === 0 ? DARKER : BRASS,
            glow: tipGlow,
        })
        for (const geometry of [cable, tip]) {
            const position = geometry.attributes.position
            const sway = geometry.attributes.llSway
            for (let v = 0; v < position.count; v++) {
                sway.setXYZ(v, clamp01((rootY - position.getY(v)) / lengthM), phase, lengthM)
            }
        }
    }
    return merged(list, 'lamplighter-tendrils-geometry')
}

/** rgb is premultiplied, alpha is coverage: alpha 0 is purely additive (the same blend the particles use). */
function additiveMaterial(name) {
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

// --- Scratch (nothing in update allocates) ------------------------------------------------------------------------
const UP = new THREE.Vector3(0, 1, 0)
const DOWN = new THREE.Vector3(0, -1, 0)
const ZERO = new THREE.Vector3(0, 0, 0)
const ONE = new THREE.Vector3(1, 1, 1)
const BODY_SCALE = new THREE.Vector3(SCALE, SCALE, SCALE)
const vA = new THREE.Vector3()
const vB = new THREE.Vector3()
const vC = new THREE.Vector3()
const vD = new THREE.Vector3()
const vTangent = new THREE.Vector3()
const vTarget = new THREE.Vector3()
const vTargetVel = new THREE.Vector3()
const vPrevTarget = new THREE.Vector3()
const qA = new THREE.Quaternion()
const eA = new THREE.Euler(0, 0, 0, 'YXZ')
const mBody = new THREE.Matrix4()
const mLocal = new THREE.Matrix4()
const mOut = new THREE.Matrix4()
const mZero = new THREE.Matrix4().makeScale(0, 0, 0)

const SPARK_HIT = { speed: 7, spread: 0.9, life: 0.7 }
const SPARK_DEATH = { speed: 11, spread: 3.1, life: 1.4 }
const SPARK_TRAIL = { speed: 3, spread: 1.2, life: 0.6 }
const DEBRIS_DEATH = { speed: 7, spread: 2.6, life: 4 }
const EMBER_DEATH = { speed: 2.5, spread: 3.1, life: 3 }
const SPLASH_BIG = { speed: 8.5, spread: 0.7, life: 1.5, radius: 0.9 }
const SPLASH_SMALL = { speed: 3.5, spread: 0.8, life: 0.7 }
const SPARK_BOLT = { speed: 5, spread: 1.2, life: 0.5 }

export const feature = {
    id: 'enemies',
    label: 'Lamplighters',
    describe: 'Five hovering one-eyed drones: instanced procedural bodies, volumetric searchlights, bolts, AI',

    async init(ctx) {
        const defs = (ctx.layout?.enemies ?? []).filter((e) => e?.kind === 'lamplighter' && e.path?.length >= 2)
        if (defs.length === 0) {
            ctx.api.enemies = { raycast: () => null, damage: () => false, list: [], alive: () => 0, alert() {} }
            return
        }
        const count = Math.min(defs.length, PHASES.length)
        const preview = ctx.params?.get('ll') ?? ''
        // A capture is a portrait: they hold their patrol unless a preview state is asked for.
        const hunting = !ctx.capture || preview === 'live' || preview === 'alert'
        const waterLevel = () => ctx.u?.waterLevel?.value ?? ctx.layout?.hall?.waterLevel ?? 0.55

        // --- Per-instance shader state ---
        const eyeColors = Array.from({ length: count }, () => new THREE.Vector4())
        const coreColors = Array.from({ length: count }, () => new THREE.Vector4())
        const tendrilState = Array.from({ length: count }, () => new THREE.Vector4(0, 0, 1, 0))
        const fxColors = Array.from({ length: count * 2 }, () => new THREE.Vector4())
        const uEye = uniformArray(eyeColors, 'vec4')
        const uCore = uniformArray(coreColors, 'vec4')
        const uTendril = uniformArray(tendrilState, 'vec4')
        const uFx = uniformArray(fxColors, 'vec4')

        // --- Materials ---
        const glow = attribute('llGlow', 'vec3')
        const albedo = attribute('llAlbedo', 'vec3')
        const metalSpec = (name) => {
            const eyeColor = uEye.element(instanceIndex).xyz.toVarying('vLlEye')
            const coreColor = uCore.element(instanceIndex).xyz.toVarying('vLlCore')
            const blink = sin(ctx.u.time.mul(2.4).add(float(instanceIndex).mul(1.9)))
                .mul(0.5)
                .add(0.5)
                .pow(10)
                .toVarying('vLlBlink')
            return {
                name,
                color: albedo,
                roughness: 0.32,
                metalness: 0.9,
                emissive: eyeColor.mul(glow.x).add(coreColor.mul(glow.y.add(glow.z.mul(blink)))),
                space: 'local',
                side: THREE.DoubleSide,
                wet: 1,
            }
        }
        const metal = ctx.api.surface(metalSpec('lamplighter-metal'))
        const cableMaterial = ctx.api.surface(metalSpec('lamplighter-cable'))
        {
            // Cables sway on their own and trail behind the drone's motion; the weight grows down the cable.
            const sway = attribute('llSway', 'vec3')
            const state = uTendril.element(instanceIndex)
            const t = ctx.u.time
            const weight = sway.x.mul(sway.x).mul(sway.z)
            const wiggleX = sin(t.mul(1.7).add(sway.y).add(sway.x.mul(2.6)))
                .mul(0.09)
                .add(sin(t.mul(0.83).add(sway.y.mul(1.7))).mul(0.06))
            const wiggleZ = cos(t.mul(1.35).add(sway.y.mul(1.3)).add(sway.x.mul(2.2)))
                .mul(0.09)
                .add(cos(t.mul(0.71).add(sway.y.mul(2.1))).mul(0.06))
            const dx = wiggleX.mul(state.z).add(state.x).mul(weight)
            const dz = wiggleZ.mul(state.z).add(state.y).mul(weight)
            const lift = state.xy.length().mul(0.22).add(state.w).mul(weight)
            cableMaterial.positionNode = positionLocal.add(vec3(dx, lift, dz))
        }

        const fxMaterial = additiveMaterial('lamplighter-fx')
        {
            const fx = uFx.element(instanceIndex).toVarying('vLlFx')
            const soft = uv().sub(0.5).mul(2).length().oneMinus().saturate()
            fxMaterial.colorNode = fx.xyz.mul(soft.pow(2.2).mul(0.55).add(soft.pow(9).mul(fx.w)))
            fxMaterial.opacityNode = float(0)
        }
        const boltMaterial = additiveMaterial('lamplighter-bolt')
        {
            const facing = normalView.z.abs().saturate()
            boltMaterial.colorNode = vec3(HOT[0], HOT[1], HOT[2])
                .mul(facing.pow(1.6).mul(26))
                .add(vec3(1, 0.75, 0.9).mul(facing.pow(7).mul(46)))
            boltMaterial.opacityNode = float(0)
        }

        // --- Meshes ---
        const group = new THREE.Group()
        group.name = 'lamplighters'
        const instanced = (name, geometry, material, instances) => {
            const mesh = new THREE.InstancedMesh(geometry, material, instances)
            mesh.name = name
            mesh.frustumCulled = false // five moving instances: the bounding sphere would need rebuilding each frame
            mesh.castShadow = false
            mesh.receiveShadow = true
            mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
            for (let i = 0; i < instances; i++) mesh.setMatrixAt(i, mZero)
            group.add(mesh)
            return mesh
        }
        const geometryRng = ctx.rng(0x1a3b11)
        const hullMesh = instanced('lamplighter-hulls', buildHull(), metal, count)
        const ringMesh = instanced('lamplighter-rings', buildRing(), metal, count)
        const eyeMesh = instanced('lamplighter-eyes', buildEye(), metal, count)
        const tendrilMesh = instanced('lamplighter-cables', buildTendrils(geometryRng), cableMaterial, count)
        const fxMesh = instanced('lamplighter-pools-flares', new THREE.PlaneGeometry(2, 2), fxMaterial, count * 2)
        fxMesh.receiveShadow = false
        fxMesh.renderOrder = 6
        const boltGeometry = new THREE.SphereGeometry(1, 12, 8)
        boltGeometry.name = 'lamplighter-bolt-geometry'
        const boltMesh = instanced('lamplighter-bolts', boltGeometry, boltMaterial, BOLT_COUNT)
        boltMesh.receiveShadow = false
        boltMesh.renderOrder = 7
        ctx.scene.add(group)

        // --- Drones ---
        const rng = ctx.rng(0x1a3b17)
        const drones = []
        const list = []
        for (let i = 0; i < count; i++) {
            const def = defs[i]
            const path = buildPath(def.path)
            const view = {
                id: def.id ?? `lamplighter-${i + 1}`,
                index: i,
                pos: null,
                eye: null,
                state: 'patrol',
                hp: HP,
            }
            view.alive = true
            const drone = {
                index: i,
                id: view.id,
                view,
                path,
                speed: def.speed ?? 2.4,
                s: (def.phase ?? 0) * path.lengthM,
                phase: PHASES[i],
                pos: new THREE.Vector3(),
                prev: new THREE.Vector3(),
                vel: new THREE.Vector3(),
                eye: new THREE.Vector3(),
                lens: new THREE.Vector3(),
                beamDir: new THREE.Vector3(0, -0.6, 0.8).normalize(),
                beamEnd: new THREE.Vector3(),
                beamNormal: new THREE.Vector3(0, 1, 0),
                beamHit: false,
                beamOnWater: false,
                beamRange: BEAM_MAX_M,
                yaw: 0,
                rotX: 0,
                rotZ: 0,
                rise: 0,
                state: PATROL,
                stateT: 0,
                hp: HP,
                suspicion: 0,
                heat: 0, // 0 patrol color .. 1 alert color
                lastSeen: new THREE.Vector3(),
                lostT: 0,
                fireT: 1,
                windup: 0,
                flinch: 0,
                flinchVec: new THREE.Vector3(),
                ringAngle: rng() * 6.283,
                ringSpeed: 1.5,
                eyeGain: 1,
                coreGain: 1,
                pingT: 1.5 + rng() * 4,
                rippleT: rng() * 0.4,
                sparkT: 0,
                fallVel: new THREE.Vector3(),
                tumbleX: 0,
                tumbleZ: 0,
                spinY: 0,
                floorY: 0,
                overWater: true,
                restY: 0,
                restX: 0,
                restZ: 0,
                settled: false,
                dragX: 0,
                dragZ: 0,
                beamPower: 1,
                rngSeed: rng,
                light: {
                    pos: [0, 0, 0],
                    dir: [0, -1, 0],
                    color: [CYAN[0], CYAN[1], CYAN[2]],
                    range: 30,
                    cone: BEAM_CONE_DEG,
                    intensity: 1,
                    on: true,
                },
                handle: null,
            }
            view.pos = drone.pos
            view.eye = drone.eye
            try {
                drone.handle = ctx.api.volumetrics?.addLight?.(drone.light) ?? null
            } catch {
                drone.handle = null
            }
            drones.push(drone)
            list.push(view)
        }

        // --- Bolts: x, y, z, dx, dy, dz, life, age ---
        const bolts = new Float32Array(BOLT_COUNT * 8)
        let boltCursor = 0

        // --- Neighbors, each optional ---
        const audioOptions = { pos: new THREE.Vector3(), gain: 1, pitch: 1 }
        const play = (name, pos, gain = 1, pitch = 1) => {
            try {
                audioOptions.pos.copy(pos)
                audioOptions.gain = gain
                audioOptions.pitch = pitch
                ctx.api.audio?.play?.(name, audioOptions)
            } catch {
                // sound is never worth a frame
            }
        }
        const burst = (kind, pos, dir, n, options) => {
            try {
                ctx.api.particles?.burst?.(kind, pos, dir, n, options)
            } catch {
                // particles absent or mid-rewrite
            }
        }
        const flash = (pos, color, intensity, seconds) => {
            try {
                ctx.api.lights?.flash?.(pos, color, intensity, seconds)
            } catch {
                // no pooled lights
            }
        }
        const ripple = (x, z, radius, strength) => {
            try {
                ctx.api.water?.impulse?.(x, z, radius, strength)
            } catch {
                // no water sim
            }
        }
        const raycastWorld = (origin, dir, maxDist) => {
            try {
                return ctx.api.colliders?.raycast?.(origin, dir, maxDist) ?? null
            } catch {
                return null
            }
        }
        const eventPayload = {
            id: '',
            index: 0,
            pos: new THREE.Vector3(),
            normal: new THREE.Vector3(),
            kind: 'bolt',
            power: 1,
        }
        const emit = (name, drone, pos, power = 1, normal = UP) => {
            eventPayload.id = drone ? drone.id : ''
            eventPayload.index = drone ? drone.index : -1
            eventPayload.pos.copy(pos)
            eventPayload.normal.copy(normal)
            eventPayload.power = power
            try {
                ctx.events.emit(name, eventPayload)
            } catch {
                // a listener's bug is not ours
            }
        }
        const playerGone = () => {
            const p = ctx.api.player
            if (!p) return false
            if (p.dead === true || p.alive === false || p.noclip === true) return true
            return typeof p.isDead === 'function' ? p.isDead() === true : false
        }

        const setState = (drone, state) => {
            drone.state = state
            drone.stateT = 0
            drone.view.state = STATE_NAMES[state]
        }

        function goAlert(drone, seenAt) {
            if (drone.state >= DYING) return
            drone.lastSeen.copy(seenAt)
            drone.lostT = 0
            if (drone.state === ALERT) return
            setState(drone, ALERT)
            drone.suspicion = 1
            drone.fireT = 1.1
            drone.windup = 0
            play('lamplighter-alert', drone.pos, 1, 1)
            emit('enemy:alert', drone, drone.pos)
        }

        function kill(drone, hitPos) {
            setState(drone, DYING)
            drone.view.alive = false
            drone.hp = 0
            drone.view.hp = 0
            const r = drone.rngSeed
            vA.copy(drone.pos).sub(hitPos ?? vTarget)
            vA.y = 0
            if (vA.lengthSq() < 1e-6) vA.set(0, 0, 1)
            vA.normalize()
            drone.fallVel.copy(drone.vel).multiplyScalar(0.6).addScaledVector(vA, 2.4)
            drone.fallVel.y += 2.6
            drone.tumbleX = (r() - 0.5) * 5 + 1.2
            drone.tumbleZ = (r() - 0.5) * 4
            drone.spinY = (r() - 0.5) * 4
            const floor = raycastWorld(drone.pos, DOWN, 40)
            drone.floorY = floor ? floor.point.y : 0
            if (floor && floor.t < 1.2) drone.floorY = drone.pos.y - 1.2
            drone.overWater = drone.floorY < waterLevel() - 0.05
            drone.sparkT = 0
            flash(drone.pos, MAGENTA, 4, 0.5)
            burst('sparks', drone.pos, UP, 180, SPARK_DEATH)
            burst('debris', drone.pos, UP, 56, DEBRIS_DEATH)
            burst('embers', drone.pos, UP, 70, EMBER_DEATH)
            play('lamplighter-death', drone.pos, 1.2, 1)
            emit('enemy:death', drone, drone.pos, 1)
        }

        function damage(id, amount, pos) {
            const drone = typeof id === 'number' ? drones[id] : drones.find((d) => d.id === id)
            if (!drone || drone.state >= DYING) return false
            let at = vD.copy(drone.eye)
            if (pos && Number.isFinite(pos.x)) at = vD.set(pos.x, pos.y, pos.z)
            else if (Array.isArray(pos) && Number.isFinite(pos[0])) at = vD.set(pos[0], pos[1], pos[2])
            drone.hp -= Math.max(0, amount ?? 0)
            drone.view.hp = Math.max(0, drone.hp)
            drone.flinch = 1
            drone.flinchVec.copy(drone.pos).sub(at)
            if (drone.flinchVec.lengthSq() < 1e-6) drone.flinchVec.set(0, 0.2, 0)
            drone.flinchVec.normalize().multiplyScalar(0.45)
            drone.ringSpeed += 6
            vA.copy(at).sub(drone.pos).normalize()
            burst('sparks', at, vA, 28, SPARK_HIT)
            play('lamplighter-ping', drone.pos, 0.9, 1.6)
            if (drone.hp <= 0) {
                kill(drone, at)
                return true
            }
            goAlert(drone, vTarget)
            return false
        }

        // --- Ray against the drones (body sphere and eye sphere; the eye is the weak point) ---
        const rayHit = { t: 0, point: new THREE.Vector3(), normal: new THREE.Vector3(), id: '', index: -1, weak: false }
        const raySphere = (ox, oy, oz, dx, dy, dz, c, radius, cy) => {
            const lx = c.x - ox
            const ly = cy - oy
            const lz = c.z - oz
            const along = lx * dx + ly * dy + lz * dz
            const d2 = lx * lx + ly * ly + lz * lz - along * along
            const r2 = radius * radius
            if (d2 > r2) return -1
            const half = Math.sqrt(r2 - d2)
            if (along + half < 0) return -1
            return Math.max(0, along - half)
        }
        function raycast(origin, dir, maxDist = Infinity) {
            if (!origin || !dir) return null
            // { x, y, z } like the colliders, or [x, y, z].
            const ox = origin.x ?? origin[0]
            const oy = origin.y ?? origin[1]
            const oz = origin.z ?? origin[2]
            const dx = dir.x ?? dir[0]
            const dy = dir.y ?? dir[1]
            const dz = dir.z ?? dir[2]
            let best = maxDist
            let found = null
            let weak = false
            for (let i = 0; i < drones.length; i++) {
                const d = drones[i]
                if (d.state >= DYING) continue
                const tBody = raySphere(ox, oy, oz, dx, dy, dz, d.pos, BODY_RADIUS_M, d.pos.y + 0.1)
                if (tBody >= 0 && tBody < best) {
                    best = tBody
                    found = d
                    weak = false
                }
                // The eye hangs below the body sphere; a ray through both counts as the eye.
                const tEye = raySphere(ox, oy, oz, dx, dy, dz, d.eye, EYE_RADIUS_M, d.eye.y)
                if (tEye >= 0 && tEye < Math.min(maxDist, best + 0.25)) {
                    best = Math.min(best, tEye)
                    found = d
                    weak = true
                }
            }
            if (!found) return null
            rayHit.t = best
            rayHit.point.set(ox + dx * best, oy + dy * best, oz + dz * best)
            rayHit.normal.copy(rayHit.point).sub(weak ? found.eye : found.pos)
            if (rayHit.normal.lengthSq() < 1e-8) rayHit.normal.set(-dx, -dy, -dz)
            rayHit.normal.normalize()
            rayHit.id = found.id
            rayHit.index = found.index
            rayHit.weak = weak
            return rayHit
        }

        // --- Bolts ---
        function fireBolt(drone) {
            const o = boltCursor * 8
            boltCursor = (boltCursor + 1) % BOLT_COUNT
            // Lead the target a little: enough to punish standing still or running straight, easy to sidestep.
            const dist = vA.copy(vTarget).sub(drone.lens).length()
            vA.copy(vTarget).addScaledVector(vTargetVel, (dist / BOLT_SPEED_MPS) * 0.55)
            vA.sub(drone.lens).normalize()
            bolts[o] = drone.lens.x
            bolts[o + 1] = drone.lens.y
            bolts[o + 2] = drone.lens.z
            bolts[o + 3] = vA.x
            bolts[o + 4] = vA.y
            bolts[o + 5] = vA.z
            bolts[o + 6] = BOLT_LIFE_S
            bolts[o + 7] = 0
            flash(drone.lens, HOT, 0.9, 0.1)
            burst('sparks', drone.lens, vA, 10, SPARK_BOLT)
            play('lamplighter-shot', drone.lens, 1, 0.95 + hash1(ctx.time.frame) * 0.1)
        }

        function updateBolts(dt) {
            const level = waterLevel()
            let dirty = false
            for (let i = 0; i < BOLT_COUNT; i++) {
                const o = i * 8
                if (bolts[o + 6] <= 0) continue
                dirty = true
                const step = BOLT_SPEED_MPS * dt
                vA.set(bolts[o], bolts[o + 1], bolts[o + 2])
                vB.set(bolts[o + 3], bolts[o + 4], bolts[o + 5])
                let travel = step
                let end = 0 // 1 solid, 2 water, 3 player
                const hit = raycastWorld(vA, vB, step)
                if (hit && hit.t <= travel) {
                    travel = hit.t
                    end = 1
                    vC.set(hit.normal.x, hit.normal.y, hit.normal.z)
                }
                if (vB.y < -1e-4 && vA.y > level) {
                    const tWater = (level - vA.y) / vB.y
                    if (tWater <= travel) {
                        travel = tWater
                        end = 2
                    }
                }
                if (hunting && !playerGone()) {
                    // Closest approach of the player's chest to this step of the bolt.
                    const along = Math.min(Math.max(vD.copy(vTarget).sub(vA).dot(vB), 0), travel)
                    vD.copy(vA).addScaledVector(vB, along)
                    if (vD.distanceTo(vTarget) < BOLT_HIT_RADIUS_M) {
                        travel = along
                        end = 3
                    }
                }
                vA.addScaledVector(vB, travel)
                bolts[o] = vA.x
                bolts[o + 1] = vA.y
                bolts[o + 2] = vA.z
                bolts[o + 6] -= dt
                bolts[o + 7] += dt
                if (end === 1) {
                    burst('sparks', vA, vC, 26, SPARK_BOLT)
                    flash(vA, HOT, 1.1, 0.12)
                    emit('impact', null, vA, 0.6, vC)
                    bolts[o + 6] = 0
                } else if (end === 2) {
                    burst('splash', vA, UP, 34, SPLASH_SMALL)
                    emit('splash', null, vA, 1.4)
                    bolts[o + 6] = 0
                } else if (end === 3) {
                    try {
                        // The second argument is where the hit came from (for the damage direction cue).
                        ctx.api.player?.damage?.(BOLT_DAMAGE, vD.copy(vA).addScaledVector(vB, -4))
                    } catch {
                        // the player module is not ours to debug here
                    }
                    flash(vA, HOT, 1.4, 0.12)
                    burst('sparks', vA, vB, 14, SPARK_BOLT)
                    bolts[o + 6] = 0
                }
                if (bolts[o + 6] <= 0) {
                    boltMesh.setMatrixAt(i, mZero)
                    continue
                }
                // A stretched ellipsoid along the flight, pulsing a little.
                const pulse = 1 + Math.sin(bolts[o + 7] * 38 + i) * 0.12
                mOut.lookAt(vB, ZERO, Math.abs(vB.y) > 0.98 ? vC.set(1, 0, 0) : UP)
                qA.setFromRotationMatrix(mOut)
                mOut.compose(vA, qA, vC.set(0.11 * pulse, 0.11 * pulse, 0.62))
                boltMesh.setMatrixAt(i, mOut)
            }
            if (dirty) boltMesh.instanceMatrix.needsUpdate = true
        }

        // --- One drone, one frame ---
        let settling = false // true while settle() fast-forwards the eyes: nobody is spotted or pinged then
        function canSee(drone, dist) {
            // vA: unit direction from the eye to the target.
            const hit = raycastWorld(drone.eye, vA, dist)
            return !hit || hit.t >= dist - 0.4
        }

        function fly(drone, dt, t) {
            const level = waterLevel()
            const ph = drone.phase
            drone.stateT += dt

            // Where the player is, seen from this eye.
            vB.copy(vTarget).sub(drone.eye)
            const dist = vB.length() || 1
            vA.copy(vB).multiplyScalar(1 / dist)
            const facing = vA.dot(drone.beamDir)
            let visible = false
            if (hunting && !settling && !playerGone()) {
                const noticed = dist < NEAR_SENSE_M || (dist < SEE_RANGE_M && facing > COS_PERIPHERAL)
                if (drone.state === ALERT ? dist < SEE_RANGE_M * 1.5 : noticed) visible = canSee(drone, dist)
            }
            const dirToTargetX = vA.x
            const dirToTargetY = vA.y
            const dirToTargetZ = vA.z

            // Suspicion: instant in the beam, slower in the wider cone, quick up close.
            if (drone.state !== ALERT) {
                if (visible) {
                    const rate =
                        facing > COS_BEAM ? 5 : dist < NEAR_SENSE_M ? 2.2 : 0.5 + 1.3 * (1 - dist / SEE_RANGE_M)
                    drone.suspicion += rate * (drone.state === SEARCH ? 1.6 : 1) * dt
                    if (drone.suspicion >= 1) goAlert(drone, vTarget)
                } else {
                    drone.suspicion = Math.max(0, drone.suspicion - 0.35 * dt)
                }
            }

            // Movement along the patrol loop. Alert and search hold station, drifting a little along the loop,
            // which is always clear of the pillars.
            let advance = drone.speed * (1 - clamp01(drone.suspicion) * 0.85)
            let riseTarget = 0
            if (drone.state === ALERT) {
                advance = Math.sin(drone.stateT * 0.7 + ph) * 0.9
                riseTarget = ALERT_RISE_M
                if (visible) {
                    drone.lastSeen.copy(vTarget)
                    drone.lostT = 0
                } else {
                    drone.lostT += dt
                    if (drone.lostT > LOST_AFTER_S) {
                        setState(drone, SEARCH)
                        drone.suspicion = 0.4
                        play('lamplighter-ping', drone.pos, 0.8, 0.7)
                    }
                }
            } else if (drone.state === SEARCH) {
                advance = drone.speed * 0.25
                riseTarget = ALERT_RISE_M * 0.5
                if (drone.stateT > SEARCH_S) {
                    setState(drone, PATROL)
                    drone.suspicion = 0
                    emit('enemy:calm', drone, drone.pos)
                }
            }
            drone.s += advance * dt
            pathAt(drone.path, drone.s, vC, vTangent)
            drone.rise += (riseTarget - drone.rise) * (1 - Math.exp(-1.8 * dt))
            const bob = Math.sin(t * 1.1 + ph * 2) * 0.17 + Math.sin(t * 2.3 + ph) * 0.05
            drone.flinch = Math.max(0, drone.flinch - dt * 2.5)
            drone.flinchVec.multiplyScalar(Math.exp(-5 * dt))
            drone.prev.copy(drone.pos)
            drone.pos.set(vC.x, vC.y + drone.rise + bob, vC.z).add(drone.flinchVec)
            drone.vel
                .copy(drone.pos)
                .sub(drone.prev)
                .multiplyScalar(1 / dt)
            if (drone.vel.lengthSq() > 400) drone.vel.set(0, 0, 0) // the first frame, or a teleport

            // Where the eye wants to look.
            const heading = Math.atan2(vTangent.x, vTangent.z)
            let yawTarget = heading
            let follow = 2.6
            if (drone.state === ALERT) {
                // At the player's body (below the eyes, so the cone lights them without flooding their view), or
                // at where they were last seen.
                vB.copy(visible ? vTarget : drone.lastSeen).sub(drone.eye)
                vB.y -= BEAM_AIM_DROP_M
                vB.normalize()
                yawTarget = Math.atan2(vB.x, vB.z)
                follow = 9
            } else {
                const fast = drone.state === SEARCH ? 2.6 : 1
                let sweepYaw = Math.sin(t * 0.42 * fast + ph) * 0.85 + Math.sin(t * 0.19 * fast + ph * 2) * 0.3
                const pitchDown = 0.66 + 0.15 * Math.sin(t * 0.31 * fast + ph * 1.3)
                let base = heading
                if (drone.state === SEARCH) {
                    base = Math.atan2(drone.lastSeen.x - drone.eye.x, drone.lastSeen.z - drone.eye.z)
                    sweepYaw *= 0.7
                }
                const yaw = base + sweepYaw
                const c = Math.cos(pitchDown)
                vB.set(Math.sin(yaw) * c, -Math.sin(pitchDown), Math.cos(yaw) * c)
                // The tell: a suspicious eye drifts toward what it half saw.
                const pull = clamp01(drone.suspicion * 1.2) * (visible ? 0.85 : 0)
                vB.x += (dirToTargetX - vB.x) * pull
                vB.y += (dirToTargetY - vB.y) * pull
                vB.z += (dirToTargetZ - vB.z) * pull
                vB.normalize()
                yawTarget = base + sweepYaw * 0.4
                follow = drone.state === SEARCH ? 4 : 2.6
            }
            drone.beamDir.lerp(vB, 1 - Math.exp(-follow * dt)).normalize()
            drone.yaw += wrapAngle(yawTarget - drone.yaw) * (1 - Math.exp(-2.2 * dt))
            // Lean into the motion, wobble on a hit.
            const cy = Math.cos(drone.yaw)
            const sy = Math.sin(drone.yaw)
            const localVx = drone.vel.x * cy - drone.vel.z * sy
            const localVz = drone.vel.x * sy + drone.vel.z * cy
            const wobble = Math.sin(drone.stateT * 41) * drone.flinch * 0.22
            drone.rotX += (localVz * 0.035 - drone.rotX) * (1 - Math.exp(-3 * dt))
            drone.rotZ += (-localVx * 0.05 + wobble - drone.rotZ) * (1 - Math.exp(-4 * dt))
            drone.dragX += (-localVx * 0.2 - drone.dragX) * (1 - Math.exp(-2.5 * dt))
            drone.dragZ += (-localVz * 0.2 - drone.dragZ) * (1 - Math.exp(-2.5 * dt))
            drone.ringSpeed += ((drone.state === ALERT ? 4.2 : 1.5) - drone.ringSpeed) * (1 - Math.exp(-1.5 * dt))
            drone.ringAngle += drone.ringSpeed * dt

            // Fire: wind up with a brightening eye, then one slow bolt.
            drone.windup = 0
            if (drone.state === ALERT && visible && dist < SEE_RANGE_M * 1.4) {
                drone.fireT -= dt
                if (drone.fireT < WINDUP_S) drone.windup = clamp01(1 - drone.fireT / WINDUP_S)
                if (drone.fireT <= 0 && facing > 0.94) {
                    fireBolt(drone)
                    drone.fireT = 1.5 + drone.rngSeed() * 0.7
                    drone.windup = 0
                }
            } else if (drone.state === ALERT) {
                drone.fireT = Math.max(drone.fireT, WINDUP_S + 0.25)
            }

            // Colors: cyan on patrol, bleeding to magenta as suspicion grows, hot on alert.
            const heatTarget = drone.state === ALERT ? 1 : clamp01(drone.suspicion) * 0.6
            drone.heat += (heatTarget - drone.heat) * (1 - Math.exp(-(drone.state === ALERT ? 12 : 4) * dt))
            const flicker = drone.flinch > 0.6 ? 0.25 : 1
            drone.eyeGain = (1 + drone.windup * 2.2 + drone.heat * 0.45) * flicker
            drone.coreGain = 1 + drone.heat * 2.5 + drone.windup * 2

            // Patrol voice and the downdraft on the water.
            drone.pingT -= dt
            if (drone.pingT <= 0) {
                drone.pingT = drone.state === PATROL ? 4 + drone.rngSeed() * 3 : 1.6
                play('lamplighter-ping', drone.pos, 0.55, drone.state === PATROL ? 1 : 1.3)
            }
            drone.rippleT -= dt
            if (drone.rippleT <= 0) {
                drone.rippleT = 0.3
                const height = drone.pos.y - level
                if (height < 10) ripple(drone.pos.x, drone.pos.z, 1.3, 0.55 * (1 - height / 12))
            }
            drone.light.on = true
            drone.beamPower = (1 + drone.windup * 0.6) * (1 - drone.heat * 0.3)
        }

        function fall(drone, dt, t) {
            const level = waterLevel()
            drone.stateT += dt
            drone.fallVel.y = Math.max(-16, drone.fallVel.y - 9.8 * dt)
            drone.fallVel.x *= Math.exp(-0.6 * dt)
            drone.fallVel.z *= Math.exp(-0.6 * dt)
            drone.pos.addScaledVector(drone.fallVel, dt)
            drone.vel.copy(drone.fallVel)
            drone.rotX += drone.tumbleX * dt
            drone.rotZ += drone.tumbleZ * dt
            drone.yaw += drone.spinY * dt
            // The eye swings with the tumble, so the dying beam wheels through the fog.
            vA.set(Math.cos(drone.yaw), 0, -Math.sin(drone.yaw))
            drone.beamDir
                .applyAxisAngle(vA, drone.tumbleX * dt)
                .applyAxisAngle(UP, drone.spinY * dt)
                .normalize()
            drone.ringSpeed *= Math.exp(-1.4 * dt)
            drone.ringAngle += drone.ringSpeed * dt
            drone.dragX = drone.dragZ = 0
            // Flare, then a failing flicker.
            const alive = hash1(Math.floor(t * 28) + drone.index * 13) > 0.42 ? 1 : 0.04
            drone.heat = 1
            drone.eyeGain = drone.stateT < 0.22 ? 7 : 1.6 * alive * Math.max(0, 1 - drone.stateT / 2.6)
            drone.coreGain = drone.stateT < 0.22 ? 8 : 3 * alive
            drone.light.on = drone.stateT < 0.22 || alive > 0.5
            drone.beamPower = drone.stateT < 0.22 ? 2.5 : 1
            drone.sparkT -= dt
            if (drone.sparkT <= 0) {
                drone.sparkT = 0.1
                burst('sparks', drone.pos, UP, 6, SPARK_TRAIL)
            }

            const impactY = drone.overWater ? level + 0.35 : drone.floorY + 0.85
            if (drone.pos.y > impactY || drone.fallVel.y > 0) return
            // Down.
            setState(drone, DEAD)
            vA.set(drone.pos.x, drone.overWater ? level : drone.floorY, drone.pos.z)
            if (drone.overWater) {
                ripple(drone.pos.x, drone.pos.z, 2.6, 7)
                burst('splash', vA, UP, 190, SPLASH_BIG)
                burst('sparks', drone.pos, UP, 40, SPARK_HIT)
                emit('splash', drone, vA, 4)
                vA.y += 1
                flash(vA, CYAN, 1.3, 0.22)
            } else {
                burst('sparks', vA, UP, 90, SPARK_DEATH)
                burst('debris', vA, UP, 36, DEBRIS_DEATH)
                burst('dust', vA, UP, 30, null)
                emit('impact', drone, vA, 2)
            }
            // The wreck comes to rest on the floor, leaning, cap above the water.
            const r = drone.rngSeed
            const turn = Math.PI * 2
            drone.restY = Math.max(drone.floorY, 0) + 0.62 * SCALE
            drone.restX = Math.round(drone.rotX / turn) * turn + (r() > 0.5 ? 1 : -1) * (0.55 + r() * 0.5)
            drone.restZ = Math.round(drone.rotZ / turn) * turn + (r() - 0.5) * 0.8
            drone.sparkT = 0.6
        }

        function rest(drone, dt, t) {
            drone.stateT += dt
            const k = 1 - Math.exp(-3.2 * dt)
            drone.pos.y += (drone.restY - drone.pos.y) * k
            drone.rotX += (drone.restX - drone.rotX) * k
            drone.rotZ += (drone.restZ - drone.rotZ) * k
            drone.vel.set(0, 0, 0)
            drone.ringSpeed *= Math.exp(-3 * dt)
            drone.ringAngle += drone.ringSpeed * dt
            drone.light.on = false
            // A last few sputters from the eye, each with sparks.
            const fade = Math.max(0, 1 - drone.stateT / 7)
            const sputter = hash1(Math.floor(t * 18) + drone.index * 29) > 0.9 ? 1 : 0
            drone.eyeGain = 0.9 * sputter * fade
            drone.coreGain = 1.5 * sputter * fade
            drone.sparkT -= dt
            if (drone.sparkT <= 0 && fade > 0) {
                drone.sparkT = 0.7 + drone.rngSeed() * 1.4
                vA.copy(drone.pos)
                vA.y += 0.4
                burst('sparks', vA, UP, 9, SPARK_TRAIL)
            }
            // Cables go limp and splay on the water.
            drone.dragX += (0.9 - drone.dragX) * k
            drone.dragZ += (-0.6 - drone.dragZ) * k
            if (drone.stateT > 9) drone.settled = true
        }

        function trace(drone) {
            // The eyeball hangs under the body; the lens sits in front of it along the beam.
            eA.set(drone.rotX, drone.yaw, drone.rotZ)
            qA.setFromEuler(eA)
            mBody.compose(drone.pos, qA, BODY_SCALE)
            drone.eye.set(0, -EYE_DROP_M, 0).applyQuaternion(qA).add(drone.pos)
            drone.lens.copy(drone.eye).addScaledVector(drone.beamDir, LENS_OUT_M)

            // Where the beam ends: a solid, the water, or the fog.
            const level = waterLevel()
            let range = BEAM_MAX_M
            drone.beamHit = false
            drone.beamOnWater = false
            const hit = raycastWorld(drone.lens, drone.beamDir, BEAM_MAX_M)
            if (hit) {
                range = hit.t
                drone.beamHit = true
                drone.beamNormal.set(hit.normal.x, hit.normal.y, hit.normal.z)
            }
            if (drone.beamDir.y < -1e-3 && drone.lens.y > level) {
                const tWater = (level - drone.lens.y) / drone.beamDir.y
                if (tWater < range) {
                    range = tWater
                    drone.beamHit = true
                    drone.beamOnWater = true
                    drone.beamNormal.set(0, 1, 0)
                }
            }
            drone.beamRange = range
            drone.beamEnd.copy(drone.lens).addScaledVector(drone.beamDir, range)
        }

        function write(drone) {
            const i = drone.index
            hullMesh.setMatrixAt(i, mBody)
            tendrilMesh.setMatrixAt(i, mBody)
            // Ring: spinning on the bearing track, its axis a few degrees off so it wobbles like a gyroscope.
            eA.set(0.07, drone.ringAngle, 0)
            qA.setFromEuler(eA)
            mLocal.compose(vA.set(0, RING_Y_M, 0), qA, ONE)
            ringMesh.setMatrixAt(i, mOut.multiplyMatrices(mBody, mLocal))
            // Eye: +Z down the beam.
            mOut.lookAt(drone.beamDir, ZERO, Math.abs(drone.beamDir.y) > 0.985 ? vA.set(0, 0, 1) : UP)
            mOut.scale(BODY_SCALE)
            mOut.setPosition(drone.eye)
            eyeMesh.setMatrixAt(i, mOut)

            // Colors.
            const h = drone.heat
            const r = CYAN[0] + (HOT[0] - CYAN[0]) * h
            const g = CYAN[1] + (HOT[1] - CYAN[1]) * h
            const b = CYAN[2] + (HOT[2] - CYAN[2]) * h
            const lens = LENS_GAIN * drone.eyeGain
            eyeColors[i].set(r * lens, g * lens, b * lens, 1)
            const core = CORE_GAIN * drone.coreGain
            coreColors[i].set(MAGENTA[0] * core, MAGENTA[1] * core, MAGENTA[2] * core, 1)
            const limp = drone.state >= DEAD ? 0.1 : 1
            const streamUp = drone.state === DYING ? clamp01(-drone.fallVel.y * 0.12) : 0
            tendrilState[i].set(drone.dragX, drone.dragZ, limp, streamUp)

            // How squarely the beam points into the camera. A searchlight in the face should dazzle, not erase
            // the frame, so the fog cone is turned down as it lines up with the lens.
            const camera = ctx.camera
            vA.copy(camera.position).sub(drone.lens)
            const camDist = vA.length() || 1
            vA.multiplyScalar(1 / camDist)
            const toward = Math.max(0, vA.dot(drone.beamDir))
            const glare = clamp01((toward - 0.985) / 0.0145)

            // Searchlight in the fog.
            const light = drone.light
            light.intensity = drone.beamPower * (1 - 0.72 * glare)
            light.cone = BEAM_CONE_DEG - 1.5 * h
            light.pos[0] = drone.lens.x
            light.pos[1] = drone.lens.y
            light.pos[2] = drone.lens.z
            light.dir[0] = drone.beamDir.x
            light.dir[1] = drone.beamDir.y
            light.dir[2] = drone.beamDir.z
            light.color[0] = r
            light.color[1] = g
            light.color[2] = b
            light.range = Math.max(1, drone.beamRange + 0.3)

            // The pool where the beam lands: an ellipse stretched by the angle of incidence.
            const lit = light.on && drone.beamHit
            if (lit) {
                const n = drone.beamNormal
                const cosI = Math.max(0.24, Math.abs(drone.beamDir.dot(n)))
                const radius = Math.max(0.35, drone.beamRange * Math.tan((light.cone * Math.PI) / 360)) * 1.9
                vA.copy(drone.beamDir).addScaledVector(n, -drone.beamDir.dot(n))
                if (vA.lengthSq() < 1e-6) vA.set(1, 0, 0).addScaledVector(n, -n.x)
                vA.normalize()
                vB.crossVectors(n, vA)
                mOut.makeBasis(vA, vB, n)
                mOut.scale(vC.set(radius / cosI, radius, 1))
                mOut.setPosition(vC.copy(drone.beamEnd).addScaledVector(n, 0.06))
                fxMesh.setMatrixAt(i, mOut)
                const reach = (drone.beamPower * drone.eyeGain) / (1 + (drone.beamRange / 22) ** 2)
                if (drone.beamOnWater) {
                    const gain = POOL_GAIN_WATER * reach
                    const level = (r + g + b) / 3
                    fxColors[i].set(
                        (r + (WATER_TINT[0] * level - r) * WATER_TINT_MIX) * gain,
                        (g + (WATER_TINT[1] * level - g) * WATER_TINT_MIX) * gain,
                        (b + (WATER_TINT[2] * level - b) * WATER_TINT_MIX) * gain,
                        1.4,
                    )
                } else {
                    const gain = POOL_GAIN * reach
                    fxColors[i].set(r * gain, g * gain, b * gain, 1.4)
                }
            } else {
                fxMesh.setMatrixAt(i, mZero)
            }

            // The flare: a camera-facing glow on the lens, strongest when the beam points at you.
            vA.copy(camera.position)
                .sub(drone.lens)
                .multiplyScalar(1 / camDist)
            const dim = light.on || drone.state < DYING ? 1 : 0.3
            const flare = (0.06 + 0.5 * toward ** 6 + 0.8 * toward ** 48) * Math.min(drone.eyeGain, 4) * dim
            if (flare > 0.002) {
                const size = (0.55 + 1.0 * toward ** 10) * (1 + camDist * 0.012)
                mOut.compose(vB.copy(drone.lens).addScaledVector(vA, 0.12), camera.quaternion, vC.set(size, size, 1))
                fxMesh.setMatrixAt(count + i, mOut)
                fxColors[count + i].set(r * flare * 5, g * flare * 5, b * flare * 5, 4)
            } else {
                fxMesh.setMatrixAt(count + i, mZero)
            }
        }

        const markDirty = () => {
            hullMesh.instanceMatrix.needsUpdate = true
            ringMesh.instanceMatrix.needsUpdate = true
            eyeMesh.instanceMatrix.needsUpdate = true
            tendrilMesh.instanceMatrix.needsUpdate = true
            fxMesh.instanceMatrix.needsUpdate = true
        }

        const readTarget = () => {
            // The player's chest: the camera is the eye. main.js keeps ctx.u.playerPos at the camera.
            // The player's own eye when the player feature publishes one (a free photo camera is not the player).
            const eye = ctx.api.player?.eye
            const p = ctx.u?.playerPos?.value
            if (eye && Number.isFinite(eye.x) && (eye.x !== 0 || eye.y !== 0 || eye.z !== 0)) vTarget.copy(eye)
            else if (p && (p.x !== 0 || p.y !== 0 || p.z !== 0)) vTarget.copy(p)
            else vTarget.copy(ctx.camera.position)
            vTarget.y -= 0.45
        }

        /** Put every drone where the clock says it is, with no easing: the first frame and capture shots. */
        function settle() {
            readTarget()
            vPrevTarget.copy(vTarget)
            const t = ctx.time.t
            for (const drone of drones) {
                drone.s = (defs[drone.index].phase ?? 0) * drone.path.lengthM + drone.speed * t
                pathAt(drone.path, drone.s, vC, vTangent)
                drone.yaw = Math.atan2(vTangent.x, vTangent.z)
                drone.pos.copy(vC)
                // Run the eye to where its sweep is now.
                settling = true
                drone.pingT = 1e3
                for (let k = 0; k < 40; k++) fly(drone, 1 / 30, t)
                drone.s -= drone.speed * (40 / 30)
                fly(drone, 1e-3, t)
                settling = false
                drone.vel.set(0, 0, drone.speed).applyAxisAngle(UP, drone.yaw)
                drone.dragX = 0
                drone.dragZ = -drone.speed * 0.2
                drone.suspicion = 0
                drone.heat = 0
                drone.pingT = 1.5 + drone.rngSeed() * 4
                if (drone.state !== PATROL) setState(drone, PATROL)
                trace(drone)
                write(drone)
            }
            markDirty()
        }

        const state = {
            group,
            drones,
            enabled: true,
            first: true,
            onShot: (e) => {
                // A shot is heard: anything close enough turns to hunt.
                if (!hunting || !e?.origin) return
                for (const drone of drones) {
                    if (drone.state >= DYING) continue
                    const dx = drone.pos.x - e.origin.x
                    const dz = drone.pos.z - e.origin.z
                    if (dx * dx + dz * dz < HEAR_SHOT_M * HEAR_SHOT_M) goAlert(drone, vTarget)
                }
            },
            onExplode: (e) => {
                if (!e?.pos) return
                const power = e.power ?? 1
                for (const drone of drones) {
                    if (drone.state >= DYING) continue
                    const d = Math.hypot(drone.pos.x - e.pos.x, drone.pos.y - e.pos.y, drone.pos.z - e.pos.z)
                    const reach = 4 + power * 4
                    if (d < reach) damage(drone.index, 120 * power * (1 - d / reach), e.pos)
                }
            },
        }
        this.state = state
        this.step = (dt) => {
            const t = ctx.time.t
            readTarget()
            if (state.first) {
                state.first = false
                settle()
                if (preview === 'alert') {
                    for (const drone of drones) if (drone.pos.distanceTo(vTarget) < 30) goAlert(drone, vTarget)
                }
                if (preview === 'dying' || preview === 'dead') kill(drones[0], vTarget)
                if (preview === 'alert') {
                    // Skip the easing so a four-frame capture shows the alert pose.
                    for (const drone of drones) {
                        if (drone.state !== ALERT) continue
                        for (let k = 0; k < 45; k++) fly(drone, 1 / 30, t)
                        trace(drone)
                        write(drone)
                    }
                }
                if (preview === 'dead') {
                    for (let k = 0; k < 400 && drones[0].state === DYING; k++) fall(drones[0], 1 / 30, t)
                    for (let k = 0; k < 90; k++) rest(drones[0], 1 / 30, t)
                    trace(drones[0])
                    write(drones[0])
                }
                markDirty()
                return
            }
            if (!(dt > 0)) return // photo mode pause: hold the pose
            vTargetVel
                .copy(vTarget)
                .sub(vPrevTarget)
                .multiplyScalar(1 / dt)
            if (vTargetVel.lengthSq() > 900) vTargetVel.set(0, 0, 0)
            vPrevTarget.copy(vTarget)
            for (let i = 0; i < drones.length; i++) {
                const drone = drones[i]
                if (drone.settled) continue
                if (drone.state === DEAD) rest(drone, dt, t)
                else if (drone.state === DYING) fall(drone, dt, t)
                else fly(drone, dt, t)
                trace(drone)
                write(drone)
            }
            markDirty()
            updateBolts(dt)
        }

        ctx.events.on('shot', state.onShot)
        ctx.events.on('explode', state.onExplode)

        ctx.api.enemies = {
            raycast,
            damage,
            list,
            alive: () => {
                let n = 0
                for (let i = 0; i < drones.length; i++) if (drones[i].state < DYING) n++
                return n
            },
            alert(id, pos) {
                readTarget()
                const at = pos && Number.isFinite(pos.x) ? vD.set(pos.x, pos.y, pos.z) : vD.copy(vTarget)
                for (const drone of drones) {
                    if (id == null || id === drone.id || id === drone.index) goAlert(drone, at)
                }
            },
            count,
            drawCalls: 6,
        }

        // Place them now, so the first rendered frame (and the shadow or grid bake of a neighbor) sees them.
        this.step(0)
    },

    update(ctx, dt) {
        if (!this.state?.enabled) return
        this.step(ctx.time.dt ?? dt)
    },

    setEnabled(on) {
        const state = this.state
        if (!state) return
        state.enabled = on
        state.group.visible = on
        for (const drone of state.drones) drone.light.on = on && drone.state < DEAD
    },
}
