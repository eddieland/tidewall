// The rivet driver: a flood-control technician's bolt gun, and everything a shot does.
//
//   view-model   procedural mesh parented to the camera (three draws, one material driven by vertex attributes):
//                piston drum on a chassis, slatted heat shroud over a barrel that glows as it heats, a brass
//                pressure cylinder with a red valve wheel on the left flank, and a charge window on top whose
//                twelve segments are the ammo counter. Sway, bob, recoil and reload are springs at a fixed 120 Hz.
//   shooting     hitscan with a small seeded spread against enemies, colliders and the water plane; nearest wins.
//   effects      muzzle flash (two additive sprites + a pooled real light), pooled tracer streaks, particle
//                bursts by surface kind, pooled lit bullet marks with a rivet head that cools from orange.
//
// Published: ctx.api.weapon = { fire(), reload(), ammo, ammoMax, name, reloading, heat, shots, setVisible(on) }.
// Events:    'shot' { origin, dir }, 'impact' { pos, normal, kind, power, ref } with kind one of the collider
//            kinds, 'water' or 'enemy'; 'reload' { pos, seconds }; 'weapon:dry' { pos }. The payload objects and
//            their vectors are reused for every shot: a listener that keeps one must copy it.
// Sound:     the audio feature plays 'shot', 'reload' and 'impact' from those events, so nothing here calls
//            ctx.api.audio.play (it would sound twice). Water likewise turns a 'water' impact into its impulse.
// Input:     left mouse (hold, 5 shots a second) and R, only while the pointer is locked (or with ?nolock=1).
// The view-model is hidden in capture mode unless ?weapon=1, and whenever ctx.api.photomode.active is true.

import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import {
    atan,
    attribute,
    exp,
    float,
    floor,
    fract,
    length,
    mix,
    mx_noise_float,
    normalView,
    positionLocal,
    positionViewDirection,
    smoothstep,
    step,
    uniform,
    uv,
    vec3,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

// --- Tuning -----------------------------------------------------------------------------------------------------
const CLIP = 12
const FIRE_INTERVAL_S = 0.2
const RELOAD_S = 1.55
const SPREAD_RAD = 0.0075
const RANGE_M = 320
const DAMAGE = 34
const WEAK_SPOT = 2.5 // a hit the enemy feature flags as `weak` (the Lamplighter's eye)
const FLASH_S = 0.075
const REF_FOV_DEG = 58.7 // the view-model is authored for this vertical fov and compensated for any other

// Rest pose of the gun in camera space (meters, radians) and the muzzle in gun space.
const REST_POS = [0.124, -0.134, -0.335]
const REST_YAW = 0.06
const REST_PITCH = 0.03
const AXIS_Y = 0.022 // height of the barrel axis over the gun origin
const MUZZLE_F = 0.38

// The charge window spans these gun-space z values (rear to front); the material turns them into twelve cells.
const WINDOW_F0 = -0.066
const WINDOW_F1 = 0.006
const WINDOW_Y = 0.0665

const SPRING_STEP_S = 1 / 120
const TRACERS = 8
const TRACER_SPEED_M_S = 240
const TRACER_HEAD_M = 7
const TRACER_FADE_S = 0.16
const MARKS = 48

// --- Surface looks: [r, g, b], roughness, metalness -----------------------------------------------------------------
const LOOK = {
    gunmetal: { color: [0.075, 0.08, 0.088], rough: 0.42, metal: 0.9 },
    cowl: { color: [0.1, 0.105, 0.115], rough: 0.5, metal: 0.85 },
    shroud: { color: [0.045, 0.046, 0.05], rough: 0.56, metal: 0.85 },
    steel: { color: [0.36, 0.37, 0.39], rough: 0.3, metal: 1 },
    barrel: { color: [0.2, 0.2, 0.215], rough: 0.36, metal: 1, heat: 1 },
    nose: { color: [0.11, 0.11, 0.12], rough: 0.4, metal: 1, heat: 0.45 },
    bore: { color: [0.01, 0.01, 0.01], rough: 0.9, metal: 0, heat: 0.8 },
    brass: { color: [0.83, 0.58, 0.23], rough: 0.3, metal: 1 },
    copper: { color: [0.74, 0.36, 0.2], rough: 0.34, metal: 1 },
    rubber: { color: [0.028, 0.028, 0.032], rough: 0.86, metal: 0 },
    hazard: { color: [0.86, 0.33, 0.03], rough: 0.5, metal: 0.05 },
    chevron: { color: [0.9, 0.42, 0.03], rough: 0.5, metal: 0.05, stripe: 1 },
    red: { color: [0.52, 0.035, 0.03], rough: 0.46, metal: 0.1 },
    dial: { color: [0.82, 0.8, 0.7], rough: 0.4, metal: 0, glow: 0.9 },
    window: { color: [0.015, 0.02, 0.024], rough: 0.12, metal: 0, emis: 1 },
}

// --- Geometry helpers. Gun space: +X right, +Y up, "f" = meters forward of the origin (so z = -f). ----------------

/** Give a part its look as vertex attributes, so the whole gun shares one material. Returns a non-indexed copy. */
function paint(geometry, look) {
    const geo = geometry.index ? geometry.toNonIndexed() : geometry
    if (geo.hasAttribute('uv')) geo.deleteAttribute('uv')
    geo.clearGroups()
    const count = geo.attributes.position.count
    const tint = new Float32Array(count * 3)
    const pbr = new Float32Array(count * 2)
    const fx = new Float32Array(count * 4)
    for (let i = 0; i < count; i++) {
        tint[i * 3] = look.color[0]
        tint[i * 3 + 1] = look.color[1]
        tint[i * 3 + 2] = look.color[2]
        pbr[i * 2] = look.rough
        pbr[i * 2 + 1] = look.metal
        fx[i * 4] = look.emis ?? 0
        fx[i * 4 + 1] = look.glow ?? -1 // -1: bake from the distance to the charge window (bakeGlow)
        fx[i * 4 + 2] = look.heat ?? 0
        fx[i * 4 + 3] = look.stripe ?? 0
    }
    geo.setAttribute('aTint', new THREE.BufferAttribute(tint, 3))
    geo.setAttribute('aPbr', new THREE.BufferAttribute(pbr, 2))
    geo.setAttribute('aFx', new THREE.BufferAttribute(fx, 4))
    return geo
}

/** A side silhouette given as [f, y] points, extruded across X to `widthM` with chamfered faces. */
function sideProfile(points, widthM, bevelM) {
    const shape = new THREE.Shape()
    for (let i = 0; i < points.length; i++) {
        if (i === 0) shape.moveTo(points[i][0], points[i][1])
        else shape.lineTo(points[i][0], points[i][1])
    }
    shape.closePath()
    const depth = Math.max(widthM - 2 * bevelM, 0.0005)
    const geo = new THREE.ExtrudeGeometry(shape, {
        depth,
        steps: 1,
        bevelEnabled: bevelM > 0,
        bevelThickness: bevelM,
        bevelSize: bevelM,
        bevelOffset: -bevelM,
        bevelSegments: 2,
    })
    geo.translate(0, 0, -depth / 2)
    geo.rotateY(Math.PI / 2) // (x, y, z) -> (z, y, -x): the extrusion runs along X, the profile's f along -Z
    return geo
}

/** A box with every edge chamfered: `w` across X, `h` up, `d` along the barrel, centered on the origin. */
function chamferBox(w, h, d, c) {
    const x = d / 2
    const y = h / 2
    return sideProfile(
        [
            [-x + c, -y],
            [x - c, -y],
            [x, -y + c],
            [x, y - c],
            [x - c, y],
            [-x + c, y],
            [-x, y - c],
            [-x, -y + c],
        ],
        w,
        c,
    )
}

/** A surface of revolution about the barrel direction: profile as [radius, f] points in increasing f. */
function lathe(profile, segments = 24) {
    const points = profile.map(([r, f]) => new THREE.Vector2(Math.max(r, 0.00001), f))
    const geo = new THREE.LatheGeometry(points, segments)
    geo.rotateX(-Math.PI / 2) // (x, y, z) -> (x, z, -y): the lathe's axis becomes "forward"
    return geo
}

/** A capped cylinder along the barrel direction from f0 to f1. */
function rod(radius, f0, f1, segments = 14) {
    const geo = new THREE.CylinderGeometry(radius, radius, f1 - f0, segments, 1)
    geo.rotateX(-Math.PI / 2)
    geo.translate(0, 0, -(f0 + f1) / 2)
    return geo
}

const at = (geo, x, y, f) => geo.translate(x, y, -f)

/** Fake bounce from the charge window, baked per vertex: how much of its glow each bit of the gun catches. */
function bakeGlow(geo, offsetX = 0, offsetY = 0, offsetZ = 0) {
    const pos = geo.attributes.position
    const nrm = geo.attributes.normal
    const fx = geo.attributes.aFx
    const z0 = -WINDOW_F0
    const z1 = -WINDOW_F1
    for (let i = 0; i < pos.count; i++) {
        if (fx.getY(i) >= 0) continue
        const x = pos.getX(i) + offsetX
        const y = pos.getY(i) + offsetY
        const z = pos.getZ(i) + offsetZ
        const cz = Math.min(z0, Math.max(z1, z)) // closest point on the window's center line
        const dx = -x
        const dy = WINDOW_Y - y
        const dz = cz - z
        const dist = Math.hypot(dx, dy, dz) + 1e-5
        const facing = Math.max(0, (nrm.getX(i) * dx + nrm.getY(i) * dy + nrm.getZ(i) * dz) / dist)
        fx.setY(i, facing / (1 + (dist / 0.03) ** 2))
    }
}

/** The three rigid pieces of the gun, in gun space. Pure geometry: no renderer needed. */
export function buildRivetDriver() {
    const frame = []
    const barrel = []
    const valve = []
    const add = (list, geo, look) => list.push(paint(geo, look))

    // Chassis under the drum, with a raked front.
    add(
        frame,
        sideProfile(
            [
                [-0.092, -0.034],
                [-0.1, -0.02],
                [-0.1, 0.018],
                [0.066, 0.018],
                [0.15, 0.002],
                [0.15, -0.02],
                [0.136, -0.034],
            ],
            0.05,
            0.004,
        ),
        LOOK.gunmetal,
    )
    // The piston drum: the gun's mass. A domed rear cap, one machined groove, a stepped front collar.
    add(
        frame,
        at(
            lathe(
                [
                    [0, -0.113],
                    [0.021, -0.113],
                    [0.0295, -0.106],
                    [0.034, -0.096],
                    [0.034, -0.062],
                    [0.0312, -0.059],
                    [0.0312, -0.052],
                    [0.034, -0.049],
                    [0.034, 0.022],
                ],
                32,
            ),
            0,
            AXIS_Y,
            0,
        ),
        LOOK.gunmetal,
    )
    add(
        frame,
        at(
            lathe(
                [
                    [0.034, 0.022],
                    [0.0366, 0.0245],
                    [0.0366, 0.043],
                    [0.031, 0.05],
                    [0, 0.05],
                ],
                32,
            ),
            0,
            AXIS_Y,
            0,
        ),
        LOOK.chevron,
    )
    // Rear cap: six bolt heads around a brass striker boss.
    for (let k = 0; k < 6; k++) {
        const a = (k / 6) * Math.PI * 2 + 0.26
        add(
            frame,
            at(rod(0.0036, -0.1165, -0.112, 6), Math.cos(a) * 0.0155, AXIS_Y + Math.sin(a) * 0.0155, 0),
            LOOK.steel,
        )
    }
    add(frame, at(rod(0.0075, -0.119, -0.112, 12), 0, AXIS_Y, 0), LOOK.brass)

    // Cowl on top of the drum carrying the charge window, and the rear sight ears.
    add(frame, at(chamferBox(0.027, 0.013, 0.088, 0.003), 0, 0.0595, -0.03), LOOK.cowl)
    add(
        frame,
        at(new THREE.BoxGeometry(0.0135, 0.0016, WINDOW_F1 - WINDOW_F0), 0, WINDOW_Y, (WINDOW_F0 + WINDOW_F1) / 2),
        LOOK.window,
    )
    add(frame, at(chamferBox(0.005, 0.008, 0.007, 0.0012), -0.0085, 0.07, -0.068), LOOK.shroud)
    add(frame, at(chamferBox(0.005, 0.008, 0.007, 0.0012), 0.0085, 0.07, -0.068), LOOK.shroud)

    // Grip, trigger guard, trigger.
    add(
        frame,
        sideProfile(
            [
                [0.004, -0.03],
                [-0.072, -0.03],
                [-0.108, -0.15],
                [-0.064, -0.16],
                [-0.036, -0.064],
                [-0.012, -0.05],
            ],
            0.034,
            0.006,
        ),
        LOOK.rubber,
    )
    const guard = new THREE.TorusGeometry(0.027, 0.0034, 6, 14, Math.PI)
    guard.rotateZ(Math.PI)
    guard.rotateY(Math.PI / 2)
    add(frame, at(guard, 0, -0.034, 0.022), LOOK.shroud)
    const trigger = chamferBox(0.006, 0.022, 0.006, 0.0015)
    trigger.rotateX(0.3)
    add(frame, at(trigger, 0, -0.045, 0.014), LOOK.brass)

    // Rivet strip magazine with a painted floor plate.
    add(
        frame,
        sideProfile(
            [
                [0.062, -0.03],
                [0.118, -0.03],
                [0.108, -0.104],
                [0.056, -0.097],
            ],
            0.03,
            0.004,
        ),
        LOOK.shroud,
    )
    add(
        frame,
        sideProfile(
            [
                [0.051, -0.096],
                [0.112, -0.104],
                [0.111, -0.113],
                [0.05, -0.105],
            ],
            0.035,
            0.002,
        ),
        LOOK.hazard,
    )

    // Brass pressure cylinder on the left flank: domed ends, two raised bands, clamp blocks to the chassis.
    const tankX = -0.057
    const tankY = 0.008
    add(
        frame,
        at(
            lathe(
                [
                    [0, -0.073],
                    [0.0095, -0.0715],
                    [0.0165, -0.065],
                    [0.0205, -0.054],
                    [0.0205, -0.04],
                    [0.0224, -0.038],
                    [0.0224, -0.031],
                    [0.0205, -0.029],
                    [0.0205, 0.098],
                    [0.0224, 0.1],
                    [0.0224, 0.107],
                    [0.0205, 0.109],
                    [0.0205, 0.123],
                    [0.0165, 0.134],
                    [0.0095, 0.1405],
                    [0, 0.142],
                ],
                24,
            ),
            tankX,
            tankY,
            0,
        ),
        LOOK.brass,
    )
    add(frame, at(chamferBox(0.03, 0.014, 0.011, 0.002), -0.036, -0.006, -0.0345), LOOK.gunmetal)
    add(frame, at(chamferBox(0.03, 0.014, 0.011, 0.002), -0.036, -0.006, 0.1035), LOOK.gunmetal)
    add(frame, at(rod(0.005, -0.09, -0.07, 10), tankX, tankY, 0), LOOK.brass)
    add(frame, at(rod(0.0068, 0.139, 0.146, 6), tankX, tankY, 0), LOOK.steel)
    // Copper feed pipe from the front dome back into the chassis.
    const pipe = new THREE.CatmullRomCurve3([
        new THREE.Vector3(tankX, tankY, -0.143),
        new THREE.Vector3(tankX, tankY - 0.001, -0.162),
        new THREE.Vector3(tankX + 0.009, tankY - 0.006, -0.172),
        new THREE.Vector3(tankX + 0.021, tankY - 0.011, -0.164),
        new THREE.Vector3(tankX + 0.031, tankY - 0.013, -0.142),
    ])
    add(frame, new THREE.TubeGeometry(pipe, 14, 0.0036, 7), LOOK.copper)
    // Pressure gauge on top of the cylinder, canted up and back toward the eye.
    const gaugeTilt = (geo) => {
        geo.rotateX(0.42)
        geo.rotateZ(0.7)
        return at(geo, tankX - 0.0172, tankY + 0.0205, 0.046)
    }
    add(frame, gaugeTilt(new THREE.CylinderGeometry(0.0122, 0.0122, 0.012, 18)), LOOK.steel)
    add(frame, gaugeTilt(new THREE.CylinderGeometry(0.0102, 0.0102, 0.001, 18).translate(0, 0.0066, 0)), LOOK.dial)
    add(frame, gaugeTilt(new THREE.BoxGeometry(0.0012, 0.0006, 0.0085).translate(0, 0.0074, -0.003)), LOOK.red)
    // Rivet heads along the chassis flank.
    for (let k = 0; k < 6; k++) {
        add(frame, at(new THREE.SphereGeometry(0.0031, 8, 6), -0.0252, -0.024, -0.082 + k * 0.042), LOOK.steel)
    }

    // --- Barrel assembly: reciprocates when the piston fires -------------------------------------------------
    add(barrel, at(rod(0.0105, 0.04, 0.345, 14), 0, AXIS_Y, 0), LOOK.barrel)
    for (let k = 0; k < 8; k++) {
        const slat = at(chamferBox(0.0078, 0.0046, 0.202, 0.0012), 0, 0.0232, 0.165)
        slat.rotateZ((k / 8) * Math.PI * 2 + Math.PI / 8)
        add(barrel, at(slat, 0, AXIS_Y, 0), LOOK.shroud)
    }
    add(
        barrel,
        at(
            lathe([
                [0.0105, 0.05],
                [0.03, 0.05],
                [0.03, 0.059],
                [0.0268, 0.067],
                [0.0105, 0.067],
            ]),
            0,
            AXIS_Y,
            0,
        ),
        LOOK.shroud,
    )
    add(
        barrel,
        at(
            lathe([
                [0.0105, 0.158],
                [0.0272, 0.159],
                [0.0272, 0.171],
                [0.0105, 0.172],
            ]),
            0,
            AXIS_Y,
            0,
        ),
        LOOK.shroud,
    )
    add(
        barrel,
        at(
            lathe([
                [0.0105, 0.262],
                [0.0272, 0.262],
                [0.029, 0.266],
                [0.029, 0.282],
                [0.0235, 0.291],
                [0.0105, 0.291],
            ]),
            0,
            AXIS_Y,
            0,
        ),
        LOOK.chevron,
    )
    // The driver nose: a flared crown around the bore.
    add(
        barrel,
        at(
            lathe([
                [0.0105, 0.291],
                [0.0172, 0.293],
                [0.0172, 0.338],
                [0.0222, 0.345],
                [0.0222, 0.368],
                [0.019, 0.374],
                [0.0088, 0.374],
            ]),
            0,
            AXIS_Y,
            0,
        ),
        LOOK.nose,
    )
    add(barrel, at(new THREE.CircleGeometry(0.009, 14).rotateY(Math.PI), 0, AXIS_Y, 0.366), LOOK.bore)
    add(barrel, at(chamferBox(0.0042, 0.011, 0.013, 0.0012), 0, AXIS_Y + 0.0325, 0.274), LOOK.shroud)

    // --- Valve wheel, authored around its own center so it can spin ------------------------------------------
    add(valve, new THREE.TorusGeometry(0.013, 0.0026, 6, 20), LOOK.red)
    for (let k = 0; k < 3; k++) {
        add(valve, new THREE.BoxGeometry(0.025, 0.003, 0.0028).rotateZ((k / 3) * Math.PI), LOOK.red)
    }
    add(valve, rod(0.0046, -0.004, 0.004, 8), LOOK.steel)

    const merged = {
        frame: mergeGeometries(frame, false),
        barrel: mergeGeometries(barrel, false),
        valve: mergeGeometries(valve, false),
    }
    const valvePos = [tankX, tankY, 0.0935] // gun-space position of the wheel's center (z = +0.0935: behind)
    bakeGlow(merged.frame)
    bakeGlow(merged.barrel)
    bakeGlow(merged.valve, valvePos[0], valvePos[1], valvePos[2])
    for (const geo of frame) geo.dispose()
    for (const geo of barrel) geo.dispose()
    for (const geo of valve) geo.dispose()
    return { ...merged, valvePos }
}

// --- Materials ---------------------------------------------------------------------------------------------------

function gunMaterial(ctx, uni) {
    const tint = attribute('aTint', 'vec3')
    const pbr = attribute('aPbr', 'vec2')
    const fx = attribute('aFx', 'vec4') // charge window, baked window bounce, heat, hazard stripes
    const p = positionLocal

    // Machining grain along the barrel and a slow blotch, so no part is one flat value.
    const grain = mx_noise_float(p.mul(vec3(300, 300, 34)))
    const blotch = mx_noise_float(p.mul(64))
    // Black hazard chevrons wound around the painted collars.
    const turn = atan(p.y.sub(AXIS_Y), p.x).div(Math.PI * 2)
    const wind = fract(turn.mul(9).add(p.z.mul(52)))
    const stripe = smoothstep(0.44, 0.5, wind)
        .sub(smoothstep(0.94, 1, wind))
        .mul(fx.w)
    const color = mix(tint, vec3(0.02, 0.02, 0.022), stripe).mul(blotch.mul(0.16).add(1))
    const roughness = pbr.x.add(grain.mul(0.08)).add(blotch.mul(0.05)).clamp(0.07, 1)

    // The charge window: twelve cells, lit from the rear for every rivet left; red when three or fewer remain.
    const cells = float(-WINDOW_F0)
        .sub(p.z)
        .div(WINDOW_F1 - WINDOW_F0)
        .mul(CLIP)
    const cellIndex = floor(cells)
    const cellFract = fract(cells)
    const cellShape = smoothstep(0.07, 0.22, cellFract).mul(smoothstep(0.07, 0.22, cellFract.oneMinus()))
    const lit = step(cellIndex.add(0.5), uni.ammo)
    const chargeColor = mix(vec3(1, 0.14, 0.04), vec3(0.2, 0.86, 1), smoothstep(3.2, 4.2, uni.ammo))
    const level = uni.charge.mul(0.65).add(0.35)
    const windowGlow = cellShape
        .mul(mix(float(0.045), float(1), lit))
        .mul(level)
        .mul(1.7)
    const bounce = fx.y.max(0).mul(level).mul(uni.ammo.div(CLIP).mul(0.8).add(0.2)).mul(1.1)
    // Heat: the bare barrel glows through the shroud slots after sustained fire.
    const heat = uni.heat.mul(uni.heat).mul(fx.z).mul(3.2)
    // No environment map in the hall: a faint grazing sheen stands in for the storm sky on polished metal, so
    // the silhouette reads against black water without adding a light.
    const facing = normalView.dot(positionViewDirection).saturate()
    const sheen = facing
        .oneMinus()
        .pow(3)
        .mul(roughness.oneMinus())
        .mul(mix(float(0.25), float(1), pbr.y))
    const sheenColor = mix(vec3(1, 1, 1), tint.mul(2.2).min(1.4), pbr.y).mul(vec3(0.05, 0.068, 0.09))
    const emissive = chargeColor
        .mul(fx.x.mul(windowGlow).add(tint.mul(0.5).add(0.12).mul(bounce)))
        .add(vec3(1, 0.27, 0.04).mul(heat))
        .add(sheenColor.mul(sheen))

    const material = ctx.api.surface({
        name: 'weapon-rivet-driver',
        space: 'local',
        color,
        roughness,
        metalness: pbr.y,
        emissive,
        wet: 0.55,
    })
    return material
}

function flashMaterial(uni, jet) {
    const material = new THREE.MeshBasicNodeMaterial()
    material.name = jet ? 'weapon-muzzle-jet' : 'weapon-muzzle-star'
    const c = uv().sub(0.5).mul(2)
    let shape
    if (jet) {
        // A tongue of gas along the barrel: v runs from the muzzle to the tip.
        const v = uv().y
        const width = float(1).sub(v).mul(0.75).add(0.1)
        const across = exp(c.x.mul(c.x).div(width.mul(width)).mul(-3.2))
        shape = across
            .mul(float(1).sub(v).pow(1.6))
            .mul(smoothstep(0, 0.06, v))
            .mul(1.4)
    } else {
        const r = length(c)
        const angle = atan(c.y, c.x)
        const rays = angle.mul(2.5).add(uni.flashSeed.mul(6.283)).sin().abs().pow(5)
        const rays2 = angle.mul(6.5).sub(uni.flashSeed.mul(17)).sin().abs().pow(3)
        const core = exp(r.mul(r).mul(-26)).mul(2.4)
        const spikes = exp(r.mul(-4.2)).mul(rays.mul(0.75).add(rays2.mul(0.25)).add(0.12))
        shape = core.add(spikes).mul(smoothstep(0, 0.25, float(1).sub(r)))
    }
    // 3000 K with a white-hot heart (research/art-direction.md: #FFB16E, never a clipped blob).
    const hot = mix(vec3(1, 0.42, 0.13), vec3(1, 0.86, 0.66), shape.mul(0.5).saturate())
    material.colorNode = hot
        .mul(shape)
        .mul(uni.flash)
        .mul(jet ? 7 : 9)
    material.transparent = true
    material.blending = THREE.AdditiveBlending
    material.depthWrite = false
    material.side = THREE.DoubleSide
    material.fog = false
    return material
}

function tracerMaterial() {
    const material = new THREE.MeshBasicNodeMaterial()
    material.name = 'weapon-tracer'
    const fade = attribute('aFade', 'float')
    const u = uv().x.sub(0.5).mul(2)
    const isTrail = step(1.5, uv().y)
    const v = uv().y.sub(isTrail.mul(2))
    const across = exp(u.mul(u).mul(-5))
    const head = v.mul(v).mul(across).mul(9)
    const trail = v.mul(0.6).add(0.1).mul(across).mul(0.9)
    const glow = mix(head, trail, isTrail).mul(fade)
    material.colorNode = mix(vec3(1, 0.36, 0.08), vec3(1, 0.8, 0.55), across.mul(v).saturate()).mul(glow)
    material.transparent = true
    material.blending = THREE.AdditiveBlending
    material.depthWrite = false
    material.side = THREE.DoubleSide
    material.fog = false
    return material
}

function markMaterial(ctx) {
    const mark = attribute('aMark', 'vec3') // birth time (s), seed, 1 on metal
    const c = uv().sub(0.5).mul(2)
    const r = length(c)
    const ragged = r.add(mx_noise_float(c.mul(3.4).add(mark.y.mul(19))).mul(0.17))
    const soot = float(1).sub(smoothstep(0.3, 0.93, ragged))
    const chip = smoothstep(0.15, 0.25, ragged).mul(float(1).sub(smoothstep(0.3, 0.52, ragged)))
    const head = float(1).sub(smoothstep(0.12, 0.165, r))
    const metal = mark.z
    const ring = mix(vec3(0.4, 0.38, 0.34), vec3(0.52, 0.52, 0.55), metal)
    const color = mix(
        mix(vec3(0.012, 0.011, 0.01), ring, chip.mul(mix(float(0.8), float(1), metal))),
        vec3(0.3, 0.3, 0.32),
        head,
    )
    const age = ctx.u.time.sub(mark.x).max(0)
    const ember = exp(age.mul(-1.5))
    const emissive = vec3(1, 0.3, 0.045)
        .mul(ember.mul(ember))
        .mul(head.mul(7).add(exp(r.mul(r).mul(-22)).mul(1.5)))
    const material = ctx.api.surface({
        name: 'weapon-bullet-mark',
        color,
        roughness: mix(float(0.95), float(0.32), head.max(chip.mul(metal))),
        metalness: head.max(chip.mul(metal)),
        emissive,
        opacity: soot.mul(0.88).max(head),
        transparent: true,
        wet: 0.4,
    })
    material.depthWrite = false
    material.polygonOffset = true
    material.polygonOffsetFactor = -2
    material.polygonOffsetUnits = -4
    return material
}

// --- Pools ---------------------------------------------------------------------------------------------------------

/** `quads` quads sharing one dynamic geometry: position (and whatever else) is rewritten in place. */
function quadPool(quads, uvOf) {
    const geo = new THREE.BufferGeometry()
    const position = new THREE.BufferAttribute(new Float32Array(quads * 12), 3)
    position.setUsage(THREE.DynamicDrawUsage)
    const uvs = new Float32Array(quads * 8)
    const index = new Uint16Array(quads * 6)
    for (let q = 0; q < quads; q++) {
        uvOf(q, uvs, q * 8)
        const v = q * 4
        index.set([v, v + 1, v + 2, v, v + 2, v + 3], q * 6)
    }
    geo.setAttribute('position', position)
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
    geo.setIndex(new THREE.BufferAttribute(index, 1))
    return geo
}

const UNIT_UV = [0, 0, 1, 0, 1, 1, 0, 1]

// --- Scratch (nothing below allocates per frame) -----------------------------------------------------------------
const vOrigin = new THREE.Vector3()
const vForward = new THREE.Vector3()
const vRight = new THREE.Vector3()
const vUp = new THREE.Vector3()
const vDir = new THREE.Vector3()
const vHit = new THREE.Vector3()
const vNormal = new THREE.Vector3()
const vMuzzle = new THREE.Vector3()
const vA = new THREE.Vector3()
const vB = new THREE.Vector3()
const vC = new THREE.Vector3()
const vT = new THREE.Vector3()
const vBi = new THREE.Vector3()
const eRig = new THREE.Euler(0, 0, 0, 'YXZ')
const shotEvent = { origin: new THREE.Vector3(), dir: new THREE.Vector3() }
const impactEvent = { pos: new THREE.Vector3(), normal: new THREE.Vector3(), kind: 'solid', power: 1, ref: null }
const weaponEvent = { pos: new THREE.Vector3(), seconds: RELOAD_S }
const burstOpts = { speed: 0, spread: 0 }

const num = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
const smooth01 = (x) => {
    const t = Math.min(1, Math.max(0, x))
    return t * t * (3 - 2 * t)
}

/** One damped spring, x'' = -w^2 x - 2 z w x', stepped at SPRING_STEP_S toward zero (or `target`). */
function stepSpring(spring, w, z, target = 0) {
    spring.v += (-w * w * (spring.x - target) - 2 * z * w * spring.v) * SPRING_STEP_S
    spring.x += spring.v * SPRING_STEP_S
}

let state = null

export const feature = {
    id: 'weapon',
    label: 'Rivet driver',
    describe: 'The sidearm: procedural view-model, hitscan shots, muzzle light, tracers, sparks and bullet marks',

    async init(ctx) {
        const { camera, scene } = ctx
        const uni = {
            ammo: uniform(CLIP),
            charge: uniform(1),
            heat: uniform(0),
            flash: uniform(0),
            flashSeed: uniform(0),
        }

        // --- View-model ---------------------------------------------------------------------------------------
        // holder: compensates the camera fov (scaling camera-space x and y is exactly a change of projection).
        // rig: rest pose plus sway, bob, recoil and the reload dip.
        const holder = new THREE.Group()
        holder.name = 'weapon-viewmodel'
        const rig = new THREE.Group()
        rig.name = 'weapon-rig'
        holder.add(rig)

        const parts = buildRivetDriver()
        const material = gunMaterial(ctx, uni)
        const noReflect = ctx.api.water?.noReflectLayer
        const makePart = (name, geometry) => {
            const mesh = new THREE.Mesh(geometry, material)
            mesh.name = name
            mesh.frustumCulled = false // it is always in view, and its bounds move with the camera
            mesh.receiveShadow = true
            if (typeof noReflect === 'number') mesh.layers.enable(noReflect)
            rig.add(mesh)
            return mesh
        }
        const frameMesh = makePart('weapon-frame', parts.frame)
        const barrelMesh = makePart('weapon-barrel', parts.barrel)
        const valveMesh = makePart('weapon-valve-wheel', parts.valve)
        valveMesh.position.set(parts.valvePos[0], parts.valvePos[1], parts.valvePos[2])

        const muzzle = new THREE.Group()
        muzzle.name = 'weapon-muzzle'
        muzzle.position.set(0, AXIS_Y, -MUZZLE_F)
        rig.add(muzzle)

        // Muzzle flash: a star facing the eye and two crossed tongues along the barrel. Always drawn (scaled to
        // nothing between shots) so the first shot does not stall on a pipeline compile.
        const star = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), flashMaterial(uni, false))
        star.name = 'weapon-muzzle-star'
        const jetGeo = mergeGeometries(
            [
                new THREE.PlaneGeometry(1, 1).translate(0, 0.5, 0).rotateX(-Math.PI / 2),
                new THREE.PlaneGeometry(1, 1)
                    .translate(0, 0.5, 0)
                    .rotateX(-Math.PI / 2)
                    .rotateZ(Math.PI / 2),
            ],
            false,
        )
        const jet = new THREE.Mesh(jetGeo, flashMaterial(uni, true))
        jet.name = 'weapon-muzzle-jet'
        for (const mesh of [star, jet]) {
            mesh.frustumCulled = false
            mesh.renderOrder = 20
            if (typeof noReflect === 'number') mesh.layers.enable(noReflect)
            mesh.scale.setScalar(1e-4)
            muzzle.add(mesh)
        }
        camera.add(holder)

        // --- Tracers: per tracer one head quad and one fading trail quad, rewritten on the CPU ---------------
        const tracerGeo = quadPool(TRACERS * 2, (q, out, o) => {
            out.set(UNIT_UV, o)
            if (q % 2 === 1) {
                out[o + 1] = 2
                out[o + 3] = 2
                out[o + 5] = 3
                out[o + 7] = 3
            }
        })
        const tracerFade = new THREE.BufferAttribute(new Float32Array(TRACERS * 8), 1)
        tracerFade.setUsage(THREE.DynamicDrawUsage)
        tracerGeo.setAttribute('aFade', tracerFade)
        const tracerMesh = new THREE.Mesh(tracerGeo, tracerMaterial())
        tracerMesh.name = 'weapon-tracers'
        tracerMesh.frustumCulled = false
        tracerMesh.renderOrder = 19
        scene.add(tracerMesh)
        const tracers = []
        for (let i = 0; i < TRACERS; i++) {
            tracers.push({ live: false, age: 0, dist: 0, from: new THREE.Vector3(), dir: new THREE.Vector3() })
        }

        // --- Bullet marks -------------------------------------------------------------------------------------
        const markGeo = quadPool(MARKS, (q, out, o) => out.set(UNIT_UV, o))
        const markNormal = new THREE.BufferAttribute(new Float32Array(MARKS * 12), 3)
        const markData = new THREE.BufferAttribute(new Float32Array(MARKS * 12), 3)
        for (let i = 0; i < MARKS * 4; i++) markNormal.setXYZ(i, 0, 1, 0)
        markNormal.setUsage(THREE.DynamicDrawUsage)
        markData.setUsage(THREE.DynamicDrawUsage)
        markGeo.setAttribute('normal', markNormal)
        markGeo.setAttribute('aMark', markData)
        const markMesh = new THREE.Mesh(markGeo, markMaterial(ctx))
        markMesh.name = 'weapon-bullet-marks'
        markMesh.frustumCulled = false
        markMesh.receiveShadow = true
        markMesh.renderOrder = 2
        scene.add(markMesh)

        const wantModel = !ctx.capture || ctx.params.get('weapon') === '1'
        state = {
            uni,
            holder,
            rig,
            frameMesh,
            barrelMesh,
            valveMesh,
            muzzle,
            star,
            jet,
            tracerMesh,
            tracerGeo,
            tracers,
            tracerNext: 0,
            markMesh,
            markGeo,
            markNext: 0,
            rng: ctx.rng(0xb017),
            wantModel,
            noLock: ctx.params?.get?.('nolock') === '1',
            userVisible: true,
            enabled: true,
            ammo: CLIP,
            cooldown: 0,
            cooldownCarry: 0,
            reloadT: -1, // seconds into the reload, or -1
            flashT: FLASH_S,
            heat: 0,
            springAcc: 0,
            kick: { x: 0, v: 0 },
            pitch: { x: 0, v: 0 },
            roll: { x: 0, v: 0 },
            slide: { x: 0, v: 0 },
            swayYaw: { x: 0, v: 0 },
            swayPitch: { x: 0, v: 0 },
            swayYawTarget: 0,
            swayPitchTarget: 0,
            bobPhase: 0,
            bobAmount: 0,
            lastCam: new THREE.Vector3().copy(camera.position),
            valveSpin: 0,
            shots: 0,
        }
        const s = state

        ctx.api.weapon = {
            /** Fire one shot now if there is a rivet in the clip (ignores the cadence). Returns true if it fired. */
            fire: () => fire(ctx, s),
            reload: () => startReload(ctx, s),
            setVisible(on) {
                s.userVisible = on !== false
            },
            get ammo() {
                return s.ammo
            },
            ammoMax: CLIP,
            name: 'Rivet driver',
            get reloading() {
                return s.reloadT >= 0
            },
            get heat() {
                return s.heat
            },
            get shots() {
                return s.shots
            },
        }
        holder.visible = wantModel
    },

    update(ctx, dt) {
        const s = state
        if (!s) return
        const { input, camera } = ctx
        const photo = ctx.api.photomode?.active === true
        // The title card is a clean plate: the gun comes up with the HUD on the click that enters the game.
        // (A HUD that is absent or switched off has no title card to dismiss.)
        const hud = ctx.api.hud
        const entered = !hud || hud.entered !== false || hud.visible === false
        const visible = s.enabled && s.wantModel && s.userVisible && !photo && entered
        s.holder.visible = visible

        // --- Trigger and reload -------------------------------------------------------------------------------
        // Timers run before the trigger, so a shot fired this frame is drawn at full flash.
        s.flashT += dt
        s.heat *= Math.exp(-0.55 * dt)
        // What the cooldown overshot zero by this frame is carried into the next interval, so a held trigger
        // keeps exactly five shots a second at any frame rate.
        const remaining = s.cooldown - dt
        s.cooldownCarry = remaining <= 0 && s.cooldown > 0 ? remaining : 0
        s.cooldown = Math.max(0, remaining)
        // ?nolock=1 (headless runs, an embedded frame) plays without pointer lock: the player looks by dragging,
        // so the trigger must not wait for a lock that never comes. Not before the title card is dismissed.
        // The same goes for thumbs and controllers, which have nothing to lock.
        const free = s.noLock || input.mode !== 'keys'
        const live = s.enabled && !ctx.capture && !photo && hud?.paused !== true && (input.locked || (free && entered))
        if (live) {
            if (input.pressed('KeyR')) startReload(ctx, s)
            // buttonPressed too: a tap shorter than a frame is still a shot.
            if ((input.button(0) || input.buttonPressed(0)) && s.cooldown <= 0 && s.reloadT < 0) {
                if (s.ammo > 0) fire(ctx, s)
                else {
                    // Empty: one dry click, then the reload starts by itself (reloadT gates this branch).
                    weaponEvent.pos.copy(camera.position)
                    ctx.events.emit('weapon:dry', weaponEvent)
                    startReload(ctx, s)
                }
            }
        }
        if (s.reloadT >= 0) {
            s.reloadT += dt
            const p = s.reloadT / RELOAD_S
            // The cells refill one by one through the middle of the move.
            s.uni.ammo.value = Math.min(CLIP, Math.max(0, Math.floor(((p - 0.3) / 0.5) * (CLIP + 1))))
            s.valveSpin = smooth01((p - 0.15) / 0.6) * Math.PI * 3
            if (s.reloadT >= RELOAD_S) {
                s.reloadT = -1
                s.ammo = CLIP
                s.uni.ammo.value = CLIP
                s.valveSpin = 0
            }
        } else {
            s.uni.ammo.value = s.ammo
        }

        // --- Look sway and walk bob inputs ---------------------------------------------------------------------
        if (live) {
            s.swayYawTarget = Math.max(-0.061, Math.min(0.061, s.swayYawTarget + input.lookX * 0.0005))
            s.swayPitchTarget = Math.max(-0.044, Math.min(0.044, s.swayPitchTarget + input.lookY * 0.0005))
        }
        const settle = Math.exp(-9 * dt)
        s.swayYawTarget *= settle
        s.swayPitchTarget *= settle

        const player = ctx.api.player
        const moved = Math.min(0.5, Math.hypot(camera.position.x - s.lastCam.x, camera.position.z - s.lastCam.z))
        s.lastCam.copy(camera.position)
        let speed = num(player?.speed, -1)
        if (speed < 0) speed = dt > 1e-4 ? moved / dt : 0
        const grounded = player?.onGround !== false && player?.swimming !== true
        const wantBob = grounded && !ctx.capture ? Math.min(1, speed / 4.2) : 0
        s.bobAmount += (wantBob - s.bobAmount) * (1 - Math.exp(-8 * dt))
        const playerPhase = num(player?.bobPhase, Number.NaN)
        if (Number.isFinite(playerPhase)) s.bobPhase = playerPhase
        else s.bobPhase += moved * 3.7 // one stride cycle every 1.7 m

        // --- Springs at a fixed step, so the feel does not change with frame rate --------------------------------
        s.springAcc = Math.min(s.springAcc + dt, SPRING_STEP_S * 10)
        while (s.springAcc >= SPRING_STEP_S) {
            s.springAcc -= SPRING_STEP_S
            stepSpring(s.kick, 28, 0.5)
            stepSpring(s.pitch, 28, 0.5)
            stepSpring(s.roll, 24, 0.45)
            stepSpring(s.slide, 44, 0.62)
            stepSpring(s.swayYaw, 14, 0.65, s.swayYawTarget)
            stepSpring(s.swayPitch, 14, 0.65, s.swayPitchTarget)
        }

        // --- Compose the rig ------------------------------------------------------------------------------------
        const t = ctx.time.t
        const idleA = Math.sin(t * 1.57) * 0.0044
        const idleB = Math.sin(t * 3.14 + 0.6) * 0.0044
        const bobX = Math.cos(s.bobPhase) * 0.0042 * s.bobAmount
        const bobY = -Math.abs(Math.sin(s.bobPhase)) * 0.0065 * s.bobAmount
        let dip = 0
        if (s.reloadT >= 0) {
            const p = s.reloadT / RELOAD_S
            dip = smooth01(p / 0.22) * (1 - smooth01((p - 0.78) / 0.22))
        }
        const rig = s.rig
        rig.position.set(
            REST_POS[0] + bobX + s.swayYaw.x * 0.22 - dip * 0.045,
            REST_POS[1] + bobY - s.swayPitch.x * 0.2 + dip * 0.012 + idleB * 0.25,
            REST_POS[2] + s.kick.x + dip * 0.02,
        )
        eRig.set(
            REST_PITCH + s.pitch.x - s.swayPitch.x + idleB + dip * 0.2,
            REST_YAW + s.swayYaw.x + idleA - dip * 0.1,
            s.roll.x + s.swayYaw.x * 0.5 + bobX * 2.5 + dip * 0.5,
        )
        rig.quaternion.setFromEuler(eRig)
        s.barrelMesh.position.z = Math.max(0, s.slide.x)
        s.valveMesh.rotation.z = s.valveSpin
        const k = Math.tan((camera.fov * Math.PI) / 360) / Math.tan((REF_FOV_DEG * Math.PI) / 360)
        s.holder.scale.set(k, k, 1)

        // --- Flash, heat, charge -----------------------------------------------------------------------------------
        applyFlash(s)
        updateTracers(ctx, s, dt)
    },

    setEnabled(on) {
        if (!state) return
        state.enabled = on
        state.holder.visible = on && state.wantModel
        state.tracerMesh.visible = on
        state.markMesh.visible = on
    },
}

/** Flash sprites, barrel heat and the charge window follow the timers. Also run by fire() for scripted shots. */
function applyFlash(s) {
    const f = 1 - Math.min(1, s.flashT / FLASH_S)
    const flash = f * f
    s.uni.flash.value = flash
    const on = flash > 0
    s.star.scale.setScalar(on ? 0.2 + 0.12 * (1 - f) : 1e-4)
    s.jet.scale.set(on ? 0.11 : 1e-4, on ? 0.11 : 1e-4, on ? 0.3 + 0.2 * (1 - f) : 1e-4)
    s.uni.heat.value = s.heat
    s.uni.charge.value = s.reloadT >= 0 ? 0.6 : 1 - Math.min(1, s.cooldown / FIRE_INTERVAL_S) * 0.85
}

function startReload(ctx, s) {
    if (s.reloadT >= 0 || s.ammo >= CLIP) return false
    s.reloadT = 0
    // The audio feature plays the reload from this event (as it plays 'shot' and 'impact' from theirs).
    weaponEvent.pos.copy(ctx.camera.position)
    ctx.events.emit('reload', weaponEvent)
    return true
}

function fire(ctx, s) {
    if (s.ammo <= 0 || s.reloadT >= 0) return false
    const { camera, api } = ctx
    s.ammo--
    s.shots++
    s.cooldown = FIRE_INTERVAL_S + s.cooldownCarry
    s.cooldownCarry = 0
    s.uni.ammo.value = s.ammo

    // Aim from the eye, not the muzzle, so shots land under the crosshair. The camera is a child of the scene.
    camera.updateWorldMatrix(true, false)
    vOrigin.setFromMatrixPosition(camera.matrixWorld)
    vRight.setFromMatrixColumn(camera.matrixWorld, 0).normalize()
    vUp.setFromMatrixColumn(camera.matrixWorld, 1).normalize()
    vForward.setFromMatrixColumn(camera.matrixWorld, 2).normalize().negate()
    const spreadR = Math.sqrt(s.rng()) * SPREAD_RAD
    const spreadA = s.rng() * Math.PI * 2
    vDir.copy(vForward)
        .addScaledVector(vRight, Math.cos(spreadA) * spreadR)
        .addScaledVector(vUp, Math.sin(spreadA) * spreadR)
        .normalize()
    s.muzzle.getWorldPosition(vMuzzle)

    shotEvent.origin.copy(vOrigin)
    shotEvent.dir.copy(vDir)
    ctx.events.emit('shot', shotEvent)

    // --- Nearest of: enemies, colliders, the water plane ----------------------------------------------------------
    let bestT = RANGE_M
    let kind = 'none'
    let ref = null
    let enemyId = null
    let weak = false
    vNormal.copy(vDir).negate()

    let enemyHit = null
    try {
        enemyHit = api.enemies?.raycast?.(vOrigin, vDir, RANGE_M) ?? null
    } catch (error) {
        console.error('[weapon] enemies.raycast threw', error)
    }
    if (enemyHit) {
        const t = num(enemyHit.t, num(enemyHit.dist, num(enemyHit.distance, -1)))
        if (t >= 0 && t < bestT) {
            bestT = t
            kind = 'enemy'
            enemyId = enemyHit.id ?? enemyHit.ref?.id ?? enemyHit.ref ?? null
            ref = enemyHit.ref ?? enemyId
            weak = enemyHit.weak === true
            const n = enemyHit.normal
            if (n) vNormal.set(num(n.x ?? n[0], 0), num(n.y ?? n[1], 1), num(n.z ?? n[2], 0))
        }
    }
    let solidHit = null
    try {
        solidHit = api.colliders?.raycast?.(vOrigin, vDir, bestT) ?? null
    } catch (error) {
        console.error('[weapon] colliders.raycast threw', error)
    }
    if (solidHit && num(solidHit.t, -1) >= 0 && solidHit.t < bestT) {
        bestT = solidHit.t
        kind = solidHit.kind ?? 'solid'
        ref = solidHit.ref ?? null
        enemyId = null
        const n = solidHit.normal
        if (n) vNormal.set(num(n.x ?? n[0], 0), num(n.y ?? n[1], 1), num(n.z ?? n[2], 0))
    }
    const waterY = ctx.u.waterLevel.value
    if (vDir.y < -1e-4 && vOrigin.y > waterY) {
        const t = (waterY - vOrigin.y) / vDir.y
        if (t < bestT) {
            bestT = t
            kind = 'water'
            ref = null
            enemyId = null
            vNormal.set(0, 1, 0)
        }
    }
    if (vNormal.lengthSq() < 1e-6) vNormal.copy(vDir).negate()
    vNormal.normalize()
    vHit.copy(vOrigin).addScaledVector(vDir, bestT)

    // --- Gun feel ------------------------------------------------------------------------------------------------
    s.kick.v += 1.8 // peaks about 3.5 cm back
    s.pitch.v += 2.2 // about 2.5 degrees
    s.roll.v += (s.rng() < 0.5 ? -1 : 1) * (0.5 + s.rng() * 0.5)
    s.slide.v += 2.3
    s.flashT = 0
    s.uni.flashSeed.value = s.rng()
    s.star.rotation.z = s.rng() * Math.PI * 2
    s.heat = Math.min(1, s.heat + 0.2)
    // The light sits ahead of the muzzle so it floods the room and only rims the gun.
    api.lights?.flash?.(vA.copy(vMuzzle).addScaledVector(vForward, 0.7).addScaledVector(vUp, 0.08), 0xffb16e, 1.4, 0.07)
    try {
        api.player?.shake?.(0.22)
        api.player?.kick?.(0.0157, (s.rng() - 0.5) * 0.0087) // +0.9 deg pitch, 0.25 deg of seeded yaw
    } catch (error) {
        console.error('[weapon] player feedback threw', error)
    }

    // --- Tracer ---------------------------------------------------------------------------------------------------
    const tracer = s.tracers[s.tracerNext]
    s.tracerNext = (s.tracerNext + 1) % TRACERS
    tracer.from.copy(vMuzzle)
    tracer.dir.copy(vHit).sub(vMuzzle)
    tracer.dist = tracer.dir.length()
    if (tracer.dist > 1e-3) tracer.dir.multiplyScalar(1 / tracer.dist)
    tracer.age = 0
    tracer.live = tracer.dist > 1.5
    // A shot fired from outside update() (a script, the harness) still shows its flash and streak this frame.
    applyFlash(s)
    updateTracers(ctx, s, 0)

    if (kind === 'none') return true

    // --- Impact -----------------------------------------------------------------------------------------------------
    impactEvent.pos.copy(vHit)
    impactEvent.normal.copy(vNormal)
    impactEvent.kind = kind
    impactEvent.power = 1
    impactEvent.ref = ref
    ctx.events.emit('impact', impactEvent)

    if (kind === 'enemy' && enemyId !== null) {
        try {
            api.enemies?.damage?.(enemyId, weak ? DAMAGE * WEAK_SPOT : DAMAGE, vHit)
        } catch (error) {
            console.error('[weapon] enemies.damage threw', error)
        }
    }

    const burst = api.particles?.burst
    // Sparks leave along the mirror direction, pulled toward the surface normal.
    vA.copy(vDir)
        .addScaledVector(vNormal, -2 * vDir.dot(vNormal))
        .addScaledVector(vNormal, 0.9)
        .normalize()
    vB.copy(vHit).addScaledVector(vNormal, 0.03)
    if (typeof burst === 'function') {
        if (kind === 'water') {
            burst('splash', vB, vNormal, 56)
        } else if (kind === 'metal' || kind === 'core' || kind === 'enemy') {
            burst('sparks', vB, vA, kind === 'enemy' ? 64 : 44)
            if (kind === 'enemy') burst('embers', vB, vNormal, 12)
        } else if (kind === 'glass') {
            burst('sparks', vB, vA, 10)
        } else {
            burstOpts.speed = 2.2
            burstOpts.spread = 0.9
            burst('dust', vB, vNormal, 14, burstOpts)
            burst('sparks', vB, vA, 12)
            if (kind !== 'rubber') burst('debris', vB, vNormal, 5)
        }
    }
    // Water gets no mark and no light; its feature turns the 'impact' event above into the surface impulse.
    if (kind !== 'water') {
        if (kind === 'metal' || kind === 'core' || kind === 'enemy') {
            api.lights?.flash?.(vB.addScaledVector(vNormal, 0.12), 0xff9a50, 0.5, 0.09)
        }
        if (kind !== 'enemy' && kind !== 'glass') addMark(ctx, s, vHit, vNormal, kind === 'metal' || kind === 'core')
    }
    return true
}

function addMark(ctx, s, pos, normal, onMetal) {
    const i = s.markNext
    s.markNext = (i + 1) % MARKS
    const geo = s.markGeo
    const position = geo.attributes.position
    const nrm = geo.attributes.normal
    const data = geo.attributes.aMark

    vT.set(0, 1, 0)
    if (Math.abs(normal.y) > 0.9) vT.set(1, 0, 0)
    vT.cross(normal).normalize()
    vBi.crossVectors(normal, vT)
    const angle = s.rng() * Math.PI * 2
    const half = onMetal ? 0.055 : 0.085 + s.rng() * 0.03
    const cos = Math.cos(angle) * half
    const sin = Math.sin(angle) * half
    // Rotated tangent and bitangent, scaled to the half size.
    vA.copy(vT).multiplyScalar(cos).addScaledVector(vBi, sin)
    vB.copy(vBi).multiplyScalar(cos).addScaledVector(vT, -sin)
    vC.copy(pos).addScaledVector(normal, 0.004)
    const seed = s.rng()
    const v = i * 4
    position.setXYZ(v, vC.x - vA.x - vB.x, vC.y - vA.y - vB.y, vC.z - vA.z - vB.z)
    position.setXYZ(v + 1, vC.x + vA.x - vB.x, vC.y + vA.y - vB.y, vC.z + vA.z - vB.z)
    position.setXYZ(v + 2, vC.x + vA.x + vB.x, vC.y + vA.y + vB.y, vC.z + vA.z + vB.z)
    position.setXYZ(v + 3, vC.x - vA.x + vB.x, vC.y - vA.y + vB.y, vC.z - vA.z + vB.z)
    for (let j = 0; j < 4; j++) {
        nrm.setXYZ(v + j, normal.x, normal.y, normal.z)
        data.setXYZ(v + j, ctx.time.t, seed, onMetal ? 1 : 0)
    }
    position.needsUpdate = true
    nrm.needsUpdate = true
    data.needsUpdate = true
}

function updateTracers(ctx, s, dt) {
    const position = s.tracerGeo.attributes.position
    const fade = s.tracerGeo.attributes.aFade
    const cam = ctx.camera.position
    let dirty = false
    for (let i = 0; i < TRACERS; i++) {
        const tr = s.tracers[i]
        if (!tr.live) continue
        dirty = true
        const v = i * 8
        const flightS = tr.dist / TRACER_SPEED_M_S
        // The first frame shows the streak already leaving the muzzle: age is advanced after drawing.
        const headD = Math.min(tr.dist, 1.2 + tr.age * TRACER_SPEED_M_S)
        const tailD = Math.max(0, headD - TRACER_HEAD_M)
        const over = tr.age - flightS
        const trailFade = 1 - Math.min(1, Math.max(0, over) / TRACER_FADE_S)
        const headFade = over > 0 ? Math.max(0, 1 - over / 0.03) : 1
        if (over > TRACER_FADE_S) {
            tr.live = false
            for (let j = 0; j < 8; j++) {
                position.setXYZ(v + j, 0, 0, 0)
                fade.setX(v + j, 0)
            }
            continue
        }
        // Head quad from tailD to headD, trail quad from the muzzle to headD, both turned to face the eye.
        vA.copy(tr.from).addScaledVector(tr.dir, tailD)
        vB.copy(tr.from).addScaledVector(tr.dir, headD)
        writeStreak(position, v, vA, vB, tr.dir, cam, 0.022)
        writeStreak(position, v + 4, tr.from, vB, tr.dir, cam, 0.011)
        for (let j = 0; j < 4; j++) {
            fade.setX(v + j, headFade)
            fade.setX(v + 4 + j, trailFade * trailFade)
        }
        tr.age += dt
    }
    if (dirty) {
        position.needsUpdate = true
        fade.needsUpdate = true
    }
}

// Thin beside the eye (the streak starts at the muzzle, half a meter away), full width by six meters, then
// growing with distance so it never thins below a pixel.
const streakWidth = (distM) => 0.12 + Math.min(1, distM / 6) * 0.88 + distM * 0.05

/** A quad from a to b, `halfWidth` wide (scaled by streakWidth), turned to face `eye`. */
function writeStreak(position, v, a, b, dir, eye, halfWidth) {
    vC.copy(a).sub(eye)
    const wa = halfWidth * streakWidth(vC.length())
    vT.crossVectors(dir, vC)
    if (vT.lengthSq() < 1e-10) vT.set(0, 1, 0)
    vT.normalize()
    position.setXYZ(v, a.x - vT.x * wa, a.y - vT.y * wa, a.z - vT.z * wa)
    position.setXYZ(v + 1, a.x + vT.x * wa, a.y + vT.y * wa, a.z + vT.z * wa)
    vC.copy(b).sub(eye)
    const wb = halfWidth * streakWidth(vC.length())
    vT.crossVectors(dir, vC)
    if (vT.lengthSq() < 1e-10) vT.set(0, 1, 0)
    vT.normalize()
    position.setXYZ(v + 2, b.x + vT.x * wb, b.y + vT.y * wb, b.z + vT.z * wb)
    position.setXYZ(v + 3, b.x - vT.x * wb, b.y - vT.y * wb, b.z - vT.z * wb)
}
