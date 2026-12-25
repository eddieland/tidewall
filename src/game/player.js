// The first-person controller: a walking body against the level's boxes, and the camera feel layered on top.
//
// Body: a vertical cylinder (radius 0.35 m, 1.8 m tall, eye at 1.65 m) against ctx.api.colliders.boxes. Walls are
// resolved as circle-against-rectangle in XZ, floors as "the highest top under the feet within a step", so stairs
// are just boxes and thin floors cannot be fallen through at any speed. Movement is cut into substeps shorter than
// half the radius, so nothing tunnels at sprint speed or at the frame-time cap.
//
// Feel (research/art-direction.md section 9): head bob tied to the stride, landing dip and recoil springs at a
// fixed 120 Hz, strafe roll, sprint FOV kick, trauma-model shake. All of it is a visual offset on the camera; the
// body never bobs, so collision and aim stay exact.
//
// This file imports nothing, on purpose: the physics below (createBoxGrid, createBody, simulateBody) is pure and
// runs in Node for the scripted-walk test, and the feature takes its vectors from ctx.camera.
//
//   ctx.api.player = {
//     position   Vector3, the feet            eye        Vector3, the head (no bob, no shake)
//     velocity   Vector3, m/s                 forward    Vector3, unit view direction
//     yaw, pitch radians (yaw 0 looks down -Z, like a three camera); onGround, health, maxHealth, dead, noclip,
//     swimming, crouching, depth (m of water over the feet), speed (m/s, horizontal), enabled   (live getters)
//     damage(n, fromPos)       hurt the player; fromPos is optional { x, y, z } for the hit direction
//     heal(n)                  restore health
//     teleport(pos, yaw)       pos is the feet: [x, y, z] or { x, y, z }
//     setSpawn(pos, yaw)       checkpoint used by the next respawn
//     setEnabled(on)           off: input ignored, body frozen, the camera is left to whoever is driving it
//     shake(amount)            add trauma (0..1); see the shake budget in the art direction
//     kick(pitchRad, yawRad)   recoil: a sprung camera kick that returns by itself
//     impulse(x, y, z)         a shove in m/s (knockback, the surge)
//     setCurrent(x, z)         the current that carries a swimmer, m/s (the flood); 0, 0 takes it away
//     setFov(deg)              base field of view (the sprint kick is added on top); pass null to restore
//     settings                 { sensitivity, bob, shake, reducedMotion } live, for an options panel
//   }
//
// Events out: 'step' { pos, surface: 'water' | 'concrete' | 'metal', speed }, 'player:land' { pos, speed, surface },
// 'player:jump' { pos }, 'player:hurt' { amount, health, fromPos, bearing }, 'player:dead' { pos },
// 'player:respawn' { pos }, 'player:flashlight' { on }, 'player:noclip' { on }, and 'splash' { pos, power } when a
// fall ends in water. Payload objects are reused: copy what you keep.
// Events in: 'explode' { pos, power } and 'lightning' { power } add shake.

// --- Tunables (meters, seconds, radians) -------------------------------------------------------------------------

export const RADIUS_M = 0.35
export const HEIGHT_M = 1.8
export const EYE_M = 1.65
export const STEP_UP_M = 0.45
const CROUCH_HEIGHT_M = 1.1
const CROUCH_EYE_M = 1.0
const AIR_STEP_M = 0.15 // a ledge this far above the feet is still mounted in the air
const SNAP_DOWN_M = 0.3 // stay glued to the ground down a stair; more than this is a fall
const FOOT_RADIUS_M = 0.22 // what counts as standing on something; smaller than the body so stairs do not float
const GRAVITY = 20
const JUMP_M_S = 6.5
const WALK_M_S = 4.2
const SPRINT_M_S = 6.5
const ACCEL = 40
const FRICTION = 30
const AIR_ACCEL = 9
const TERMINAL_M_S = 45
const SWIM_DEPTH_M = 1.4 // deeper than this the body floats, eyes 0.2 m over the surface
const SWIM_EXIT_M = 1.25 // and it stands again when the water is shallower than this
const MAX_SUBSTEPS = 24

const LOOK_RAD_PER_PX = 0.0022
const PITCH_LIMIT = 1.55
const FLY_M_S = 9
const FLY_SPRINT = 4

const MAX_HEALTH = 100
const REGEN_DELAY_S = 4
const REGEN_PER_S = 9
const RESPAWN_S = 2.8
const FALL_HURT_M_S = 14 // about a 5 m drop; the 6 m catwalk stings, it does not kill
const KILL_PLANE_Y = -30

const DEG = Math.PI / 180
const SPRING_HZ = 120

// --- Pure physics ------------------------------------------------------------------------------------------------

/**
 * A uniform XZ grid over the boxes so a moving body tests only its neighbours. Boxes that cover many cells
 * (floors, walls) and boxes that move (`dynamic`) sit in a short list that is always tested.
 *
 * @param {{ min: number[], max: number[], enabled?: boolean, dynamic?: boolean }[]} boxes
 */
export function createBoxGrid(boxes, cellM = 4) {
    let x0 = Infinity
    let z0 = Infinity
    let x1 = -Infinity
    let z1 = -Infinity
    for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i]
        if (!box || !box.min || !box.max || box.dynamic) continue
        x0 = Math.min(x0, box.min[0])
        z0 = Math.min(z0, box.min[2])
        x1 = Math.max(x1, box.max[0])
        z1 = Math.max(z1, box.max[2])
    }
    if (!(x1 > x0) || !(z1 > z0)) {
        x0 = z0 = -1
        x1 = z1 = 1
    }
    const nx = Math.min(512, Math.max(1, Math.ceil((x1 - x0) / cellM)))
    const nz = Math.min(512, Math.max(1, Math.ceil((z1 - z0) / cellM)))
    const sx = (x1 - x0) / nx
    const sz = (z1 - z0) / nz
    const cells = Array.from({ length: nx * nz }, () => [])
    const always = []
    const cellX = (x) => Math.min(nx - 1, Math.max(0, Math.floor((x - x0) / sx)))
    const cellZ = (z) => Math.min(nz - 1, Math.max(0, Math.floor((z - z0) / sz)))
    const largeCells = 36

    for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i]
        if (!box || !box.min || !box.max) continue
        const cx0 = cellX(box.min[0])
        const cx1 = cellX(box.max[0])
        const cz0 = cellZ(box.min[2])
        const cz1 = cellZ(box.max[2])
        if (box.dynamic || (cx1 - cx0 + 1) * (cz1 - cz0 + 1) > largeCells) {
            always.push(box)
            continue
        }
        for (let z = cz0; z <= cz1; z++) for (let x = cx0; x <= cx1; x++) cells[z * nx + x].push(i)
    }
    const stamps = new Uint32Array(boxes.length + 1)
    let stamp = 0

    return {
        source: boxes,
        count: boxes.length,
        cells: nx * nz,
        always: always.length,
        /** Every box whose cell touches the XZ rectangle, written into `out` (reused). Returns out. */
        query(minX, minZ, maxX, maxZ, out) {
            out.length = 0
            for (let i = 0; i < always.length; i++) out.push(always[i])
            if (++stamp === 0xffffffff) {
                stamps.fill(0)
                stamp = 1
            }
            const cx0 = cellX(minX)
            const cx1 = cellX(maxX)
            const cz0 = cellZ(minZ)
            const cz1 = cellZ(maxZ)
            for (let z = cz0; z <= cz1; z++) {
                for (let x = cx0; x <= cx1; x++) {
                    const list = cells[z * nx + x]
                    for (let i = 0; i < list.length; i++) {
                        const index = list[i]
                        if (stamps[index] === stamp) continue
                        stamps[index] = stamp
                        out.push(boxes[index])
                    }
                }
            }
            return out
        },
    }
}

/** The body: feet position, velocity and what the last step found. Plain numbers, so it runs anywhere. */
export function createBody(x = 0, y = 0, z = 0) {
    return {
        x,
        y,
        z,
        vx: 0,
        vy: 0,
        vz: 0,
        height: HEIGHT_M, // collision height: shorter while crouched
        onGround: false,
        ground: null, // the box under the feet
        airS: 0, // seconds since the feet left the ground
        landed: 0, // downward speed of a landing that happened in the last step, else 0
        jumped: false, // a jump started in the last step
        hitWall: false,
        swimming: false,
        depth: 0, // meters of water over the feet
        stepOffset: 0, // what the eye still has to catch up after a stair step (visual only)
        near: [], // scratch: the boxes around the body this step
    }
}

/** Speed multiplier for wading: x0.72 at 0.45 m (the art direction's number), leveling off near waist depth. */
export function wadeFactor(depthM) {
    if (!(depthM > 0)) return 1
    return 1 - 0.28 * Math.min(depthM / 0.45, 2)
}

function collideWalls(b, boxes) {
    const lo = b.y + (b.onGround ? STEP_UP_M : AIR_STEP_M) + 1e-4
    const hi = b.y + b.height
    for (let pass = 0; pass < 4; pass++) {
        let any = false
        for (let i = 0; i < boxes.length; i++) {
            const box = boxes[i]
            if (box.enabled === false) continue
            const min = box.min
            const max = box.max
            if (max[1] <= lo || min[1] >= hi) continue
            const cx = b.x < min[0] ? min[0] : b.x > max[0] ? max[0] : b.x
            const cz = b.z < min[2] ? min[2] : b.z > max[2] ? max[2] : b.z
            const dx = b.x - cx
            const dz = b.z - cz
            const d2 = dx * dx + dz * dz
            if (d2 >= RADIUS_M * RADIUS_M) continue
            let nx = 0
            let nz = 0
            let push = 0
            if (d2 > 1e-12) {
                const d = Math.sqrt(d2)
                nx = dx / d
                nz = dz / d
                push = RADIUS_M - d
            } else {
                // The center is inside the rectangle (a teleport, a moving box): leave by the nearest side.
                const left = b.x - min[0]
                const right = max[0] - b.x
                const back = b.z - min[2]
                const front = max[2] - b.z
                const least = Math.min(left, right, back, front)
                if (least === left) nx = -1
                else if (least === right) nx = 1
                else if (least === back) nz = -1
                else nz = 1
                push = least + RADIUS_M
            }
            b.x += nx * push
            b.z += nz * push
            const vn = b.vx * nx + b.vz * nz
            if (vn < 0) {
                b.vx -= vn * nx
                b.vz -= vn * nz
            }
            b.hitWall = true
            any = true
        }
        if (!any) break
    }
}

/** Is there anything in the space a crouched body needs to stand up into? */
function blockedAbove(b, boxes) {
    const lo = b.y + b.height
    const hi = b.y + HEIGHT_M
    for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i]
        if (box.enabled === false) continue
        const min = box.min
        const max = box.max
        if (max[1] <= lo || min[1] >= hi) continue
        const cx = b.x < min[0] ? min[0] : b.x > max[0] ? max[0] : b.x
        const cz = b.z < min[2] ? min[2] : b.z > max[2] ? max[2] : b.z
        const dx = b.x - cx
        const dz = b.z - cz
        if (dx * dx + dz * dz < RADIUS_M * RADIUS_M) return true
    }
    return false
}

function overFoot(b, box) {
    const min = box.min
    const max = box.max
    const cx = b.x < min[0] ? min[0] : b.x > max[0] ? max[0] : b.x
    const cz = b.z < min[2] ? min[2] : b.z > max[2] ? max[2] : b.z
    const dx = b.x - cx
    const dz = b.z - cz
    return dx * dx + dz * dz < FOOT_RADIUS_M * FOOT_RADIUS_M
}

function moveVertical(b, boxes, h, waterLevel) {
    const prevY = b.y
    const wasOnGround = b.onGround
    b.depth = waterLevel - b.y
    b.swimming = b.depth > (b.swimming ? SWIM_EXIT_M : SWIM_DEPTH_M)
    if (b.swimming) {
        // Buoyancy: a damped spring toward floating with the eyes just above the surface. No gravity.
        const targetY = waterLevel - (EYE_M - 0.2)
        b.vy += ((targetY - b.y) * 18 - b.vy * 5) * h
    } else {
        b.vy = Math.max(b.vy - GRAVITY * h, -TERMINAL_M_S)
    }
    b.y += b.vy * h

    // Head against a ceiling.
    if (b.vy > 0) {
        for (let i = 0; i < boxes.length; i++) {
            const box = boxes[i]
            if (box.enabled === false) continue
            const under = box.min[1]
            if (under < prevY + b.height - 1e-3 || under >= b.y + b.height) continue
            if (!overFoot(b, box)) continue
            b.y = under - b.height
            b.vy = 0
        }
    }

    // The highest top under the feet that is no more than a step above where the feet were. Testing against the
    // old height is what makes thin floors safe: anything the feet passed this step is still a candidate.
    const reach = prevY + (wasOnGround ? STEP_UP_M : AIR_STEP_M) + 1e-3
    let top = -Infinity
    let ground = null
    for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i]
        if (box.enabled === false) continue
        const y = box.max[1]
        if (y > reach || y <= top) continue
        if (!overFoot(b, box)) continue
        top = y
        ground = box
    }

    let grounded = false
    if (ground) {
        if (b.y <= top) {
            if (b.vy <= 0) {
                grounded = true
            } else {
                // Rising past a lip: mount it, keep the jump.
                b.y = top
            }
        } else if (wasOnGround && b.vy <= 0 && b.y - top <= SNAP_DOWN_M) {
            grounded = true
        }
    }
    if (grounded) {
        if (!wasOnGround && b.vy < 0) b.landed = Math.max(b.landed, -b.vy)
        // The eye follows a stair step smoothly; a landing from the air is not smoothed.
        // Nor is a ride on something that moves (the lift): the eye stays locked to the deck.
        if (wasOnGround && !ground.dynamic) b.stepOffset += prevY - top
        b.y = top
        b.vy = 0
        b.onGround = true
        b.ground = ground
    } else {
        b.onGround = false
        if (!b.swimming) b.ground = null
    }
}

/**
 * Advance the body by dt: steer, jump, move, collide. Pure: no clock, no randomness, no allocation after the
 * first call. `cmd` is { wishX, wishZ, speed, jump, crouch }: a unit (or shorter) XZ direction, the speed asked
 * for on dry ground, and whether jump and crouch are held this frame.
 *
 * @param grid a createBoxGrid result, or null for an empty world (the body then stands on the plane y = floorY)
 */
export function simulateBody(b, grid, cmd, dt, waterLevel = -Infinity, floorY = -Infinity) {
    b.landed = 0
    b.jumped = false
    b.hitWall = false
    if (!(dt > 0)) return b

    // Steering. Ground: snap toward the wished velocity (40 m/s2), brake at 30 m/s2. Air: a little control.
    const depth = Math.max(0, waterLevel - b.y)
    const wishing = cmd.wishX !== 0 || cmd.wishZ !== 0
    const crouched = b.height < HEIGHT_M
    const speed = cmd.speed * (b.swimming ? 0.5 : wadeFactor(depth)) * (crouched && b.onGround ? 0.5 : 1)
    if (b.onGround || b.swimming || wishing) {
        const rate = (b.onGround || b.swimming ? (wishing ? ACCEL : FRICTION) : AIR_ACCEL) * dt
        // A swimmer goes with the water as well: the current of the flood (api.setCurrent).
        const wantX = cmd.wishX * speed + (b.swimming ? (b.currentX ?? 0) : 0)
        const wantZ = cmd.wishZ * speed + (b.swimming ? (b.currentZ ?? 0) : 0)
        const dx = wantX - b.vx
        const dz = wantZ - b.vz
        const d = Math.hypot(dx, dz)
        if (d <= rate) {
            b.vx = wantX
            b.vz = wantZ
        } else {
            b.vx += (dx / d) * rate
            b.vz += (dz / d) * rate
        }
    }

    // Jump, with a short grace period after walking off an edge.
    if (cmd.jump && !b.swimming && (b.onGround || b.airS < 0.1) && b.vy <= 0.01) {
        b.vy = JUMP_M_S * (1 - 0.35 * Math.min(depth / 0.9, 1))
        b.onGround = false
        b.airS = 1
        b.jumped = true
    } else if (cmd.jump && b.swimming) {
        b.vy = Math.max(b.vy, 1.6)
    }

    // Substeps: no longer than 45% of the radius sideways or 25 cm down, so nothing thin is skipped.
    const sideM = Math.hypot(b.vx, b.vz) * dt
    const dropM = (Math.abs(b.vy) + GRAVITY * dt) * dt
    const steps = Math.min(MAX_SUBSTEPS, Math.max(1, Math.ceil(Math.max(sideM / (RADIUS_M * 0.45), dropM / 0.25))))
    const h = dt / steps

    const boxes = b.near
    if (grid) {
        const pad = RADIUS_M + sideM + 0.1
        grid.query(b.x - pad, b.z - pad, b.x + pad, b.z + pad, boxes)
    } else {
        boxes.length = 0
    }

    // Crouch at once; stand again only when there is room for the head.
    if (cmd.crouch === true && !b.swimming) b.height = CROUCH_HEIGHT_M
    else if (crouched && !blockedAbove(b, boxes)) b.height = HEIGHT_M

    for (let s = 0; s < steps; s++) {
        b.x += b.vx * h
        b.z += b.vz * h
        collideWalls(b, boxes)
        moveVertical(b, boxes, h, waterLevel)
        // An empty world (a feature preview with no level) still has a floor.
        if (b.y < floorY) {
            if (!b.onGround && b.vy < 0) b.landed = Math.max(b.landed, -b.vy)
            b.y = floorY
            b.vy = 0
            b.onGround = true
            b.ground = null
        }
    }
    b.airS = b.onGround ? 0 : b.airS + dt
    b.depth = waterLevel - b.y
    return b
}

// --- Small deterministic helpers ---------------------------------------------------------------------------------

function hash1(n) {
    let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b)
    x ^= x >>> 13
    x = Math.imul(x, 0xc2b2ae35)
    x ^= x >>> 16
    return (x >>> 0) / 2147483648 - 1
}

/** Smooth value noise in [-1, 1]; `channel` picks an independent stream. */
function noise1(t, channel) {
    const i = Math.floor(t)
    const f = t - i
    const u = f * f * (3 - 2 * f)
    return hash1(i * 8 + channel) * (1 - u) + hash1((i + 1) * 8 + channel) * u
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)
/** Frame-rate independent approach: `rate` per second. */
const damp = (from, to, rate, dt) => from + (to - from) * (1 - Math.exp(-rate * dt))

function readPoint(value, out) {
    if (Array.isArray(value)) {
        out.x = value[0] ?? 0
        out.y = value[1] ?? 0
        out.z = value[2] ?? 0
        return true
    }
    if (value && typeof value === 'object' && Number.isFinite(value.x)) {
        out.x = value.x
        out.y = value.y ?? 0
        out.z = value.z ?? 0
        return true
    }
    return false
}

// --- The feature -------------------------------------------------------------------------------------------------

/** One critically-ish damped spring, x'' = -w^2 x - 2 z w x', stepped at 120 Hz. */
function stepSpring(spring, w, z, h) {
    spring.v += (-w * w * spring.x - 2 * z * w * spring.v) * h
    spring.x += spring.v * h
}

/** Peak excursion of a spring given a unit velocity impulse, so kick(angle) peaks at the angle asked for. */
function impulsePeak(w, z) {
    const spring = { x: 0, v: 1 }
    let peak = 0
    for (let i = 0; i < SPRING_HZ; i++) {
        stepSpring(spring, w, z, 1 / SPRING_HZ)
        peak = Math.max(peak, spring.x)
    }
    return peak
}
const KICK_W = 18
const KICK_Z = 0.85
const KICK_GAIN = 1 / impulsePeak(KICK_W, KICK_Z)

let state = null

function surfaceOf(s) {
    const b = s.body
    if (b.depth > 0.04) return 'water'
    const kind = b.ground?.kind
    return kind === 'metal' ? 'metal' : 'concrete'
}

function respawn(ctx, s) {
    const b = s.body
    b.x = s.spawn.x
    b.y = s.spawn.y
    b.z = s.spawn.z
    b.vx = b.vy = b.vz = 0
    b.onGround = false
    b.airS = 1 // no coyote jump out of a respawn
    b.height = HEIGHT_M
    b.stepOffset = 0
    s.yaw = s.spawnYaw
    s.pitch = 0
    s.health = MAX_HEALTH
    s.dead = false
    s.deadS = 0
    s.trauma = 0
    s.dip.x = s.dip.v = 0
    s.kickPitch.x = s.kickPitch.v = 0
    s.kickYaw.x = s.kickYaw.v = 0
    s.position.set(b.x, b.y, b.z)
    ctx.events.emit('player:respawn', s.respawnEvent)
}

function refreshGrid(ctx, s) {
    const boxes = ctx.api.colliders?.boxes
    if (!Array.isArray(boxes) || boxes.length === 0) {
        s.grid = null
        return
    }
    // Rebuilt only when the box list changes (a zone added, another world); enabled flags are read live.
    if (!s.grid || s.grid.source !== boxes || s.grid.count !== boxes.length) s.grid = createBoxGrid(boxes)
}

/**
 * A phone held upright shows 44 degrees across at the usual 70 up and down, which is like looking through a tube:
 * open up to 56 across, as far as 88 up and down allow.
 */
function portraitFov(fov, aspect) {
    if (aspect >= 1) return fov
    const half = Math.max(Math.tan((fov * Math.PI) / 360), Math.min(0.966, 0.53 / aspect))
    return (Math.atan(half) * 360) / Math.PI
}

function writeCamera(ctx, s, eyeX, eyeY, eyeZ, pitch, yaw, roll, fov) {
    const camera = ctx.camera
    if (camera.rotation.order !== 'YXZ') camera.rotation.order = 'YXZ'
    camera.position.set(eyeX, eyeY, eyeZ)
    camera.rotation.set(pitch, yaw, roll)
    fov = portraitFov(fov, camera.aspect)
    if (Math.abs(camera.fov - fov) > 0.01) {
        camera.fov = fov
        camera.updateProjectionMatrix()
    }
}

function updateFly(ctx, s, dt) {
    const input = ctx.input
    const b = s.body
    const { x: r, y: f } = input.readMove(s.move)
    const lift = (input.down('KeyE') || input.down('Space') ? 1 : 0) - (input.down('KeyQ') ? 1 : 0)
    const sprint = input.down('ShiftLeft') || input.down('ShiftRight') ? FLY_SPRINT : 1
    const cp = Math.cos(s.pitch)
    const fx = -Math.sin(s.yaw) * cp
    const fy = Math.sin(s.pitch)
    const fz = -Math.cos(s.yaw) * cp
    const rx = Math.cos(s.yaw)
    const rz = -Math.sin(s.yaw)
    const len = Math.max(1, Math.hypot(f, r))
    const step = FLY_M_S * sprint * dt
    b.vx = ((fx * f + rx * r) / len) * FLY_M_S * sprint
    b.vy = ((fy * f) / len + lift) * FLY_M_S * sprint
    b.vz = ((fz * f + rz * r) / len) * FLY_M_S * sprint
    b.x += ((fx * f + rx * r) / len) * step
    b.y += ((fy * f) / len + lift) * step
    b.z += ((fz * f + rz * r) / len) * step
    b.onGround = false
    b.airS = 1
    b.stepOffset = 0
}

export const feature = {
    id: 'player',
    label: 'Player',
    describe: 'First-person body: collision, stairs, wading, and the camera feel (bob, dip, roll, shake)',

    async init(ctx) {
        const camera = ctx.camera
        const spawn = { x: 0, y: 0, z: 0 }
        if (!readPoint(ctx.layout?.spawn?.pos, spawn)) {
            // No level data: start where the skeleton left the camera.
            spawn.x = camera.position.x
            spawn.y = camera.position.y - EYE_M
            spawn.z = camera.position.z
        }
        const spawnYaw = ctx.layout?.spawn?.yaw ?? 0

        const s = {
            body: createBody(spawn.x, spawn.y, spawn.z),
            grid: null,
            spawn,
            spawnYaw,
            yaw: spawnYaw,
            pitch: 0,
            enabled: true,
            noclip: false,
            health: MAX_HEALTH,
            hurtS: 99, // seconds since the last damage
            dead: false,
            deadS: 0,
            trauma: 0,
            stride: 0.5, // in steps; a footfall each time it passes an integer
            bobAmount: 0,
            sprintAmount: 0,
            roll: 0,
            dip: { x: 0, v: 0 },
            kickPitch: { x: 0, v: 0 },
            kickYaw: { x: 0, v: 0 },
            springClock: 0,
            fovBase: camera.fov,
            fovDefault: camera.fov,
            dragX: 0,
            dragY: 0,
            wasLocked: false,
            lockSettleS: 0,
            cmd: { wishX: 0, wishZ: 0, speed: WALK_M_S, jump: false, crouch: false },
            crouchAmount: 0,
            move: { x: 0, y: 0 },
            settings: { sensitivity: 1, bob: 0.6, shake: 1, reducedMotion: false },
            // Published vectors, made from the camera's so this file needs no import.
            position: camera.position.clone().set(spawn.x, spawn.y, spawn.z),
            eye: camera.position.clone().set(spawn.x, spawn.y + EYE_M, spawn.z),
            velocity: camera.position.clone().set(0, 0, 0),
            forward: camera.position.clone().set(-Math.sin(spawnYaw), 0, -Math.cos(spawnYaw)),
            scratch: camera.position.clone(),
            up: camera.position.clone().set(0, 1, 0),
            stepEvent: { pos: camera.position.clone(), surface: 'concrete', speed: 0 },
            landEvent: { pos: camera.position.clone(), surface: 'concrete', speed: 0 },
            splashEvent: { pos: camera.position.clone(), power: 1 },
            hurtEvent: { amount: 0, health: MAX_HEALTH, fromPos: null, bearing: 0 },
            deadEvent: { pos: camera.position.clone() },
            respawnEvent: { pos: camera.position.clone().set(spawn.x, spawn.y, spawn.z) },
            jumpEvent: { pos: camera.position.clone() },
            toggleEvent: { on: false },
            burstOpts: { speed: 2, spread: 0.8, life: 0.55 },
            listeners: [],
        }

        const api = {
            position: s.position,
            eye: s.eye,
            velocity: s.velocity,
            forward: s.forward,
            settings: s.settings,
            maxHealth: MAX_HEALTH,
            radius: RADIUS_M,
            eyeHeight: EYE_M,
            get yaw() {
                return s.yaw
            },
            /** For the director's slow turn on the lift; anything else that wants a heading uses teleport. */
            set yaw(value) {
                if (!Number.isFinite(value)) return
                s.yaw = value
                if (s.yaw > Math.PI) s.yaw -= Math.PI * 2
                else if (s.yaw < -Math.PI) s.yaw += Math.PI * 2
            },
            get pitch() {
                return s.pitch
            },
            get onGround() {
                return s.body.onGround
            },
            get health() {
                return s.health
            },
            get dead() {
                return s.dead
            },
            get noclip() {
                return s.noclip
            },
            get swimming() {
                return s.body.swimming
            },
            get crouching() {
                return s.body.height < HEIGHT_M
            },
            get depth() {
                return Math.max(0, s.body.depth)
            },
            get speed() {
                return Math.hypot(s.body.vx, s.body.vz)
            },
            get enabled() {
                return s.enabled
            },
            damage(amount, fromPos) {
                const n = Number(amount)
                if (!(n > 0) || s.dead || s.noclip || ctx.capture) return
                s.health = Math.max(0, s.health - n)
                s.hurtS = 0
                s.trauma = Math.min(1, s.trauma + 0.3)
                const hurt = s.hurtEvent
                hurt.amount = n
                hurt.health = s.health
                hurt.fromPos = fromPos ?? null
                // Bearing of the attacker relative to the view, radians, 0 ahead and positive to the right.
                hurt.bearing = 0
                if (fromPos && Number.isFinite(fromPos.x) && Number.isFinite(fromPos.z)) {
                    const dx = fromPos.x - s.body.x
                    const dz = fromPos.z - s.body.z
                    const fx = -Math.sin(s.yaw)
                    const fz = -Math.cos(s.yaw)
                    hurt.bearing = Math.atan2(dx * -fz + dz * fx, dx * fx + dz * fz)
                }
                ctx.events.emit('player:hurt', hurt)
                if (s.health <= 0) {
                    s.dead = true
                    s.deadS = 0
                    s.deadEvent.pos.copy(s.position)
                    ctx.events.emit('player:dead', s.deadEvent)
                }
            },
            heal(amount) {
                if (!s.dead && amount > 0) s.health = Math.min(MAX_HEALTH, s.health + amount)
            },
            teleport(pos, yaw) {
                const b = s.body
                if (!readPoint(pos, b)) return
                b.vx = b.vy = b.vz = 0
                b.onGround = false
                b.airS = 1
                b.stepOffset = 0
                if (Number.isFinite(yaw)) s.yaw = yaw
                s.position.set(b.x, b.y, b.z)
                s.eye.set(b.x, b.y + EYE_M, b.z)
                s.velocity.set(0, 0, 0)
            },
            setSpawn(pos, yaw) {
                if (!readPoint(pos, s.spawn)) return
                if (Number.isFinite(yaw)) s.spawnYaw = yaw
                s.respawnEvent.pos.set(s.spawn.x, s.spawn.y, s.spawn.z)
            },
            setEnabled(on) {
                s.enabled = on !== false
            },
            shake(amount) {
                if (amount > 0) s.trauma = Math.min(1, s.trauma + amount)
            },
            impulse(x = 0, y = 0, z = 0) {
                // A shove in m/s: knockback, the bore of the surge. Ground friction eats it within a few frames.
                if (s.dead || s.noclip || !Number.isFinite(x + y + z)) return
                const b = s.body
                b.vx += x
                b.vy += y
                b.vz += z
                if (y > 0) b.onGround = false
            },
            /** The current a swimmer is carried by, m/s. Whoever sets it takes it away again. */
            setCurrent(x = 0, z = 0) {
                s.body.currentX = Number.isFinite(x) ? x : 0
                s.body.currentZ = Number.isFinite(z) ? z : 0
            },
            kick(pitchRad = 0, yawRad = 0) {
                // An impulse into the recoil springs: they peak at the asked angle, then return.
                s.kickPitch.v += pitchRad * KICK_GAIN
                s.kickYaw.v += yawRad * KICK_GAIN
            },
            setFov(deg) {
                s.fovBase = Number.isFinite(deg) ? clamp(deg, 10, 120) : s.fovDefault
            },
        }
        state = s
        ctx.api.player = api
        refreshGrid(ctx, s)

        const listen = (name, fn) => {
            ctx.events.on(name, fn)
            s.listeners.push(name, fn)
        }
        // Shake budget (art direction): a blast at distance d adds 0.45 / (1 + d^2 / 64); thunder adds 0.12.
        listen('explode', (e) => {
            if (!e?.pos) return
            const dx = e.pos.x - s.body.x
            const dy = e.pos.y - (s.body.y + EYE_M)
            const dz = e.pos.z - s.body.z
            const d2 = dx * dx + dy * dy + dz * dz
            if (Number.isFinite(d2)) api.shake(((e.power ?? 1) * 0.45) / (1 + d2 / 64))
        })
        listen('lightning', (e) => api.shake(0.12 * clamp(e?.power ?? 1, 0, 1)))

        // A capture pins the camera to its shot: no listeners, no pointer lock, no toast in the frame.
        if (ctx.capture) return

        const canvas = ctx.canvas
        if (ctx.params?.get?.('nolock') !== '1') canvas?.addEventListener?.('click', () => ctx.input.requestLock())

        // Drag to look, for when pointer lock is refused or not wanted (headless runs, an embedded frame).
        let dragging = false
        let lastX = 0
        let lastY = 0
        canvas?.addEventListener?.('mousedown', (event) => {
            dragging = true
            lastX = event.clientX
            lastY = event.clientY
        })
        globalThis.addEventListener?.('mouseup', () => {
            dragging = false
        })
        globalThis.addEventListener?.('blur', () => {
            dragging = false
        })
        globalThis.addEventListener?.('mousemove', (event) => {
            if (!dragging || ctx.input.locked) return
            s.dragX += event.clientX - lastX
            s.dragY += event.clientY - lastY
            lastX = event.clientX
            lastY = event.clientY
        })

        // On a phone the title card needs the room: say it when it helps.
        if (ctx.input.mode === 'touch') {
            ctx.events.on('enter', () => {
                if (ctx.input.mode !== 'touch') return
                ctx.toast?.('Left thumb walks, right thumb looks. The pause button has the controls.', 'info')
            })
        } else {
            ctx.toast?.(
                'Click to look. WASD, Shift sprint, Space jump, C crouch, F flashlight, V free camera.',
                'info',
            )
        }
    },

    update(ctx, dt) {
        const s = state
        if (!s) return
        const b = s.body
        const camera = ctx.camera

        // A capture owns the camera; keep the published position in step with it so enemies and the HUD see a
        // player standing where the shot is.
        if (ctx.capture) {
            s.eye.copy(camera.position)
            s.position.set(camera.position.x, camera.position.y - EYE_M, camera.position.z)
            b.x = s.position.x
            b.y = s.position.y
            b.z = s.position.z
            return
        }

        const input = ctx.input
        const photo = ctx.api.photomode?.active === true
        const control = s.enabled && !photo
        const realDt = ctx.time?.realDt ?? dt
        const dragX = s.dragX
        const dragY = s.dragY
        s.dragX = 0
        s.dragY = 0
        if (!s.enabled) return

        if (control) {
            if (input.pressed('KeyF')) {
                const on = ctx.u.flashlight.value > 0.5 ? 0 : 1
                ctx.u.flashlight.value = on
                s.toggleEvent.on = on === 1
                ctx.events.emit('player:flashlight', s.toggleEvent)
            }
            if (input.pressed('KeyV')) {
                s.noclip = !s.noclip
                b.vx = b.vy = b.vz = 0
                s.toggleEvent.on = s.noclip
                ctx.events.emit('player:noclip', s.toggleEvent)
                ctx.toast?.(s.noclip ? 'Free camera: WASD, Q/E down/up, Shift fast. V to walk.' : 'Walking.', 'info')
            }
            // Browsers can report one huge movement as pointer lock engages (the cursor is recentered): drop the
            // look input for a moment around every lock change instead of spinning the view.
            if (input.locked !== s.wasLocked) {
                s.wasLocked = input.locked
                s.lockSettleS = 0.1
            }
            s.lockSettleS = Math.max(0, s.lockSettleS - realDt)
            if (!s.dead && s.lockSettleS === 0) {
                const lookX = input.lookX + dragX
                const lookY = input.lookY + dragY
                if (lookX !== 0 || lookY !== 0) {
                    const k = LOOK_RAD_PER_PX * s.settings.sensitivity * (s.fovBase / s.fovDefault)
                    s.yaw -= lookX * k
                    s.pitch = clamp(s.pitch - lookY * k, -PITCH_LIMIT, PITCH_LIMIT)
                    if (s.yaw > Math.PI) s.yaw -= Math.PI * 2
                    else if (s.yaw < -Math.PI) s.yaw += Math.PI * 2
                }
            }
        }

        const fx = -Math.sin(s.yaw)
        const fz = -Math.cos(s.yaw)
        const rx = -fz
        const rz = fx

        if (s.noclip) {
            if (control) updateFly(ctx, s, realDt)
            s.position.set(b.x, b.y, b.z)
            s.eye.set(b.x, b.y + EYE_M, b.z)
            s.velocity.set(b.vx, b.vy, b.vz)
            const cp = Math.cos(s.pitch)
            s.forward.set(fx * cp, Math.sin(s.pitch), fz * cp)
            if (!photo) writeCamera(ctx, s, b.x, b.y + EYE_M, b.z, s.pitch, s.yaw, 0, s.fovBase)
            return
        }

        // --- Intent ---
        const cmd = s.cmd
        let moveF = 0
        let moveR = 0
        let sprinting = false
        cmd.jump = false
        cmd.crouch = false
        if (control && !s.dead) {
            input.readMove(s.move)
            moveF = s.move.y
            moveR = s.move.x
            cmd.crouch = input.down('KeyC')
            // Sprint is forward only, as in every shooter since the nineties.
            sprinting = moveF > 0.3 && !cmd.crouch && (input.down('ShiftLeft') || input.down('ShiftRight'))
            // pressed() too: a tap shorter than one frame is still a jump.
            cmd.jump = input.down('Space') || input.pressed('Space')
        }
        const len = Math.hypot(moveF, moveR) || 1
        cmd.wishX = (fx * moveF + rx * moveR) / len
        cmd.wishZ = (fz * moveF + rz * moveR) / len
        // A stick half way is half the pace; keys are all or nothing.
        cmd.speed = sprinting ? SPRINT_M_S : WALK_M_S * Math.min(1, len)

        // --- Body ---
        refreshGrid(ctx, s)
        // The surface where the body stands: the bore is a step in it (src/sim/flood.js).
        const waterLevel = ctx.flood?.levelAt?.(b.x, b.z) ?? ctx.u?.waterLevel?.value ?? -Infinity
        const beforeX = b.x
        const beforeZ = b.z
        // With no level at all the spawn height is the floor, so a preview without the world still walks.
        simulateBody(b, s.grid, cmd, dt, waterLevel, s.grid ? -Infinity : s.spawn.y)
        if (b.y < KILL_PLANE_Y) respawn(ctx, s)

        const movedM = Math.hypot(b.x - beforeX, b.z - beforeZ)
        const speed = Math.hypot(b.vx, b.vz)
        s.position.set(b.x, b.y, b.z)
        s.velocity.set(b.vx, b.vy, b.vz)

        // --- Footsteps, landings ---
        if (b.jumped) {
            s.jumpEvent.pos.copy(s.position)
            ctx.events.emit('player:jump', s.jumpEvent)
        }
        if (b.landed > 2.5) {
            const surface = surfaceOf(s)
            const land = s.landEvent
            land.pos.copy(s.position)
            land.surface = surface
            land.speed = b.landed
            ctx.events.emit('player:land', land)
            s.dip.v -= Math.min(b.landed, 16) * 0.11
            s.trauma = Math.min(1, s.trauma + clamp((b.landed - 6) * 0.03, 0, 0.3))
            s.stride = 0.5
            if (surface === 'water') {
                const splash = s.splashEvent
                splash.pos.set(b.x, waterLevel, b.z)
                splash.power = clamp(b.landed / 6, 0.3, 2.5)
                ctx.events.emit('splash', splash)
                ctx.api.particles?.burst?.('splash', splash.pos, s.up, Math.round(12 + b.landed * 4))
            }
            // Water breaks a fall; dry concrete does not.
            const hurtFrom = FALL_HURT_M_S + (surface === 'water' ? 3 : 0)
            // A hard landing hurts and shows; nothing in this hall kills.
            if (b.landed > hurtFrom) ctx.api.player.damage(Math.min((b.landed - hurtFrom) * 8, s.health - 1), null)
        }
        if (b.onGround && movedM > 0) {
            // Stride length grows with speed: 2.6 steps a second walking, 3.6 sprinting.
            const before = Math.floor(s.stride)
            s.stride += movedM / (1.35 + 0.07 * speed)
            if (Math.floor(s.stride) !== before && speed > 0.8) {
                const surface = surfaceOf(s)
                const step = s.stepEvent
                step.pos.copy(s.position)
                step.surface = surface
                step.speed = speed
                if (surface === 'water') {
                    step.pos.y = waterLevel
                    ctx.api.water?.impulse?.(b.x + fx * 0.15, b.z + fz * 0.15, 0.32, 0.7 + speed * 0.18)
                    // A few droplets kicked forward off the shin.
                    s.burstOpts.speed = 1.2 + speed * 0.3
                    s.scratch.set(b.vx * 0.12, 1, b.vz * 0.12)
                    ctx.api.particles?.burst?.('splash', step.pos, s.scratch, Math.round(5 + speed * 1.5), s.burstOpts)
                }
                ctx.events.emit('step', step)
            }
        }

        // --- Health ---
        s.hurtS += dt
        if (s.dead) {
            s.deadS += dt
            if (s.deadS > RESPAWN_S) respawn(ctx, s)
        } else if (s.health < MAX_HEALTH && s.hurtS > REGEN_DELAY_S) {
            s.health = Math.min(MAX_HEALTH, s.health + REGEN_PER_S * dt)
        }

        // --- Feel: everything below is a visual offset; the body is untouched ---
        const motion = s.settings.reducedMotion ? 0 : 1
        const sprintTarget = sprinting && b.onGround ? clamp((speed - WALK_M_S * 0.7) / (SPRINT_M_S * 0.5), 0, 1) : 0
        s.sprintAmount = damp(s.sprintAmount, sprintTarget, 7, dt)
        s.bobAmount = damp(s.bobAmount, b.onGround ? clamp(speed / WALK_M_S, 0, 1) : 0, 9, dt)
        const strafe = clamp((b.vx * rx + b.vz * rz) / WALK_M_S, -1, 1)
        s.roll = damp(s.roll, -strafe * 1.2 * DEG * motion, 9, dt)
        // The eye catches up with a stair step at just under the stair's own slope (0.18 rise on 0.3 run), which
        // turns a flight into a ramp with no hitch; the exponential term settles what is left when the player
        // stops on a tread.
        const settleM = Math.max(0.585 * movedM, Math.abs(b.stepOffset) * (1 - Math.exp(-8 * dt)))
        b.stepOffset = b.stepOffset > 0 ? Math.max(0, b.stepOffset - settleM) : Math.min(0, b.stepOffset + settleM)
        b.stepOffset = clamp(b.stepOffset, -0.6, 0.6)

        // Springs at a fixed 120 Hz so the feel does not change with the frame rate.
        s.springClock = Math.min(s.springClock + dt, 0.1)
        const h = 1 / SPRING_HZ
        while (s.springClock >= h) {
            s.springClock -= h
            stepSpring(s.dip, 13, 0.55, h)
            stepSpring(s.kickPitch, KICK_W, KICK_Z, h)
            stepSpring(s.kickYaw, KICK_W, KICK_Z, h)
        }
        s.dip.x = clamp(s.dip.x, -0.28, 0.1)
        s.kickPitch.x = clamp(s.kickPitch.x, -6 * DEG, 6 * DEG)

        const bobScale = s.settings.bob * s.bobAmount * motion
        const bobUp = (0.025 + 0.02 * s.sprintAmount) * bobScale
        const phase = s.stride * Math.PI
        // Lowest at the footfall (integer stride), one cycle a step; the sideways sway takes two steps.
        const bobY = -bobUp * Math.cos(phase * 2)
        const bobSide = 0.015 * bobScale * Math.sin(phase)

        // Trauma shake: shake = trauma squared, decays 1.2 a second, noise at 18 Hz. Mostly rotation.
        s.trauma = Math.max(0, s.trauma - 1.2 * dt)
        const shake = s.trauma * s.trauma * s.settings.shake * motion
        const nt = (ctx.time?.t ?? 0) * 18
        const shakeYaw = shake * 1.2 * DEG * noise1(nt, 1)
        const shakePitch = shake * 1.2 * DEG * noise1(nt, 2)
        const shakeRoll = shake * 2 * DEG * noise1(nt, 3)
        const shakeX = shake * 0.03 * noise1(nt, 4)
        const shakeY = shake * 0.03 * noise1(nt, 5)

        // Death: the view sinks to the floor and tips over.
        let deadDrop = 0
        let deadRoll = 0
        if (s.dead) {
            const k = clamp(s.deadS / 0.7, 0, 1)
            const ease = k * k * (3 - 2 * k)
            deadDrop = -(EYE_M - 0.35) * ease
            deadRoll = 0.55 * ease
        }

        s.crouchAmount = damp(s.crouchAmount, b.height < HEIGHT_M ? 1 : 0, 14, dt)
        const eyeY = b.y + EYE_M - (EYE_M - CROUCH_EYE_M) * s.crouchAmount
        s.eye.set(b.x, eyeY, b.z)
        const cp = Math.cos(s.pitch)
        s.forward.set(fx * cp, Math.sin(s.pitch), fz * cp)

        if (photo) return
        const side = bobSide + shakeX
        writeCamera(
            ctx,
            s,
            b.x + rx * side,
            eyeY + b.stepOffset + bobY + s.dip.x + shakeY + deadDrop,
            b.z + rz * side,
            clamp(s.pitch + s.kickPitch.x + shakePitch, -1.57, 1.57),
            s.yaw + s.kickYaw.x + shakeYaw,
            s.roll + shakeRoll + deadRoll,
            s.fovBase + 5 * s.sprintAmount * motion,
        )
    },

    /** The X-ray toggle: off hands the camera to whoever else is driving it. */
    setEnabled(on) {
        if (state) state.enabled = on !== false
    },
}
