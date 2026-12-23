// Headless checks for the player body (src/game/player.js). Not a feature: run it with
//
//   node src/dev/player-test.mjs
//
// It rebuilds the hall's colliders from the layout the way world/build.js does (solids, pillars, rail legs), then
// walks layout.path both ways at walk and sprint speed and at three frame times, throws 400 sprinting bodies at the
// walls, and checks crouching, a crate, a moving lift and swimming on a small synthetic level. Exits 1 on a failure.

import { createBody, createBoxGrid, simulateBody, wadeFactor } from '../game/player.js'
import { layout, pillarBox } from '../world/layout.js'

let fails = 0
const check = (ok, text) => {
    console.log(ok ? 'ok  ' : 'FAIL', text)
    if (!ok) fails++
}
const f2 = (v) => v.toFixed(2)

// --- The hall ----------------------------------------------------------------------------------------------------

const boxes = []
for (const s of layout.solids) boxes.push({ id: s.id, min: s.min, max: s.max, dynamic: Boolean(s.dynamic) })
for (const p of layout.pillars) boxes.push({ id: p.id, ...pillarBox(p) })
for (const r of layout.rails ?? []) {
    for (let i = 0; i + 1 < r.points.length; i++) {
        const a = r.points[i]
        const b = r.points[i + 1]
        if (a[1] !== b[1]) continue
        boxes.push({
            id: `${r.id}-${i}`,
            min: [Math.min(a[0], b[0]) - 0.04, a[1], Math.min(a[2], b[2]) - 0.04],
            max: [Math.max(a[0], b[0]) + 0.04, a[1] + r.height, Math.max(a[2], b[2]) + 0.04],
        })
    }
}
const grid = createBoxGrid(boxes)
const WATER = layout.hall?.waterLevel ?? 0.55
console.log(`${boxes.length} boxes, ${grid.cells} grid cells, ${grid.always} always tested`)

function walkRoute(path, speed, dt, label) {
    const b = createBody(path[0][0], path[0][1], path[0][2])
    const cmd = { wishX: 0, wishZ: 0, speed, jump: false }
    let t = 0
    let maxNear = 0
    for (let i = 1; i < path.length; i++) {
        const p = path[i]
        const legM = Math.hypot(p[0] - path[i - 1][0], p[2] - path[i - 1][2])
        const budgetS = legM / (speed * 0.4) + 3
        let legS = 0
        let reached = false
        while (legS < budgetS) {
            const dx = p[0] - b.x
            const dz = p[2] - b.z
            const d = Math.hypot(dx, dz)
            if (d < 0.25) {
                reached = true
                break
            }
            cmd.wishX = dx / d
            cmd.wishZ = dz / d
            simulateBody(b, grid, cmd, dt, WATER)
            maxNear = Math.max(maxNear, b.near.length)
            legS += dt
            t += dt
            if (b.y < -0.001) return check(false, `${label}: fell through at ${f2(b.x)}, ${f2(b.y)}, ${f2(b.z)}`)
        }
        if (!reached) return check(false, `${label}: stuck on leg ${i} at ${f2(b.x)}, ${f2(b.y)}, ${f2(b.z)}`)
        if (Math.abs(b.y - p[1]) > 0.4) check(false, `${label}: waypoint ${i} expects y ${p[1]}, feet at ${f2(b.y)}`)
    }
    check(true, `${label}: ${t.toFixed(1)} s, at most ${maxNear} boxes tested a frame`)
}

const route = layout.path
const back = route.slice().reverse()
for (const dt of [1 / 60, 1 / 144, 1 / 20]) {
    const tag = `dt 1/${Math.round(1 / dt)}`
    walkRoute(route, 4.2, dt, `route, walk, ${tag}`)
    walkRoute(route, 6.5, dt, `route, sprint, ${tag}`)
    walkRoute(back, 4.2, dt, `route reversed, walk, ${tag}`)
    walkRoute(back, 6.5, dt, `route reversed, sprint, ${tag}`)
}

// Tunnelling: sprint (and hop) in a straight line into whatever is there. Nobody may end inside a box or outside.
{
    let seed = 12345
    const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296
    const inside = (b) => {
        const y = b.y + 0.9
        for (const box of boxes) {
            if (box.dynamic) continue
            const inX = b.x > box.min[0] + 0.05 && b.x < box.max[0] - 0.05
            const inZ = b.z > box.min[2] + 0.05 && b.z < box.max[2] - 0.05
            if (inX && inZ && y > box.min[1] + 0.05 && y < box.max[1] - 0.05) return box
        }
        return null
    }
    let bad = 0
    for (let n = 0; n < 400; n++) {
        const b = createBody(-38 + rnd() * 76, 0, -80 + rnd() * 160)
        if (inside(b)) continue
        const angle = rnd() * Math.PI * 2
        const cmd = { wishX: Math.cos(angle), wishZ: Math.sin(angle), speed: 6.5, jump: false }
        const dt = n % 2 ? 1 / 20 : 1 / 60
        for (let i = 0; i < 2400; i++) {
            cmd.jump = i % 50 === 0
            simulateBody(b, grid, cmd, dt, WATER)
            if (inside(b) || b.y < -0.001 || Math.abs(b.x) > 44 || Math.abs(b.z) > 86 || !Number.isFinite(b.x)) {
                bad++
                console.log('     escaped or embedded at', f2(b.x), f2(b.y), f2(b.z), inside(b)?.id ?? '')
                break
            }
        }
    }
    check(bad === 0, `400 sprint runs into the hall's walls and pillars: ${bad} tunnelled`)
}

// Numbers from the art direction.
{
    const [sx, sy, sz] = layout.spawn.pos
    const b = createBody(sx, sy, sz)
    const cmd = { wishX: 0, wishZ: 0, speed: 4.2, jump: false }
    for (let i = 0; i < 30; i++) simulateBody(b, grid, cmd, 1 / 120, WATER)
    check(b.onGround && Math.abs(b.y - sy) < 1e-6, `stands at the spawn: y ${b.y}`)
    cmd.jump = true
    let apex = 0
    for (let i = 0; i < 240; i++) {
        simulateBody(b, grid, cmd, 1 / 120, WATER)
        cmd.jump = false
        apex = Math.max(apex, b.y - sy)
    }
    check(Math.abs(apex - 1.06) < 0.06 && b.onGround, `jump apex ${apex.toFixed(3)} m (1.06 asked), lands again`)
    const w = createBody(7, 0, 50)
    const wade = { wishX: 0, wishZ: -1, speed: 4.2, jump: false }
    for (let i = 0; i < 120; i++) simulateBody(w, grid, wade, 1 / 60, WATER)
    const speed = Math.hypot(w.vx, w.vz)
    check(Math.abs(speed - 4.2 * wadeFactor(WATER)) < 1e-6, `wades at ${f2(speed)} m/s in ${f2(w.depth)} m of water`)
}

// --- A synthetic level: a tunnel to crouch through, a crate, a lift, deep water ------------------------------------

{
    const lift = { min: [10, 0, -1], max: [12, 0.2, 1], dynamic: true }
    const level = createBoxGrid([
        { min: [-50, -1, -50], max: [50, 0, 50] },
        { min: [2, 1.3, -1], max: [6, 3, 1] }, // a slab 1.3 m over the floor
        { min: [2, 0, -3], max: [6, 3, -1] },
        { min: [2, 0, 1], max: [6, 3, 3] },
        { min: [-4, 0, -0.45], max: [-3.1, 0.9, 0.45] }, // a crate
        lift,
    ])
    const run = (b, cmd, frames, water = -Infinity, each = null) => {
        for (let i = 0; i < frames; i++) {
            each?.(i)
            simulateBody(b, level, cmd, 1 / 60, water)
        }
    }

    const b = createBody(0, 0, 0)
    const cmd = { wishX: 1, wishZ: 0, speed: 4.2, jump: false, crouch: false }
    run(b, cmd, 180)
    check(Math.abs(b.x - 1.65) < 1e-3, `standing, the slab stops the body: x ${b.x.toFixed(3)}`)
    cmd.crouch = true
    run(b, cmd, 60)
    check(b.x > 2.5 && b.height < 1.8, `crouched, it goes under at half speed: x ${f2(b.x)}, ${f2(b.vx)} m/s`)
    cmd.crouch = false
    run(b, cmd, 30)
    check(b.height < 1.8, 'it cannot stand up under the slab')
    run(b, cmd, 120)
    check(b.height === 1.8 && b.x > 6.4, `it stands up past the slab: x ${f2(b.x)}`)

    const c = createBody(-1, 0, 0)
    const toCrate = { wishX: -1, wishZ: 0, speed: 4.2, jump: false }
    run(c, toCrate, 120)
    check(Math.abs(c.x + 2.75) < 1e-3 && c.y === 0, `a 0.9 m crate blocks a walk: x ${c.x.toFixed(3)}`)
    toCrate.wishX = 0
    run(c, toCrate, 20)
    toCrate.wishX = -1
    let top = 0
    run(c, toCrate, 40, -Infinity, (i) => {
        toCrate.jump = i === 0
        if (c.onGround) top = Math.max(top, c.y)
    })
    check(Math.abs(top - 0.9) < 1e-6, `a jump mounts the crate: stood at y ${f2(top)}`)

    const r = createBody(11, 0.2, 0)
    const still = { wishX: 0, wishZ: 0, speed: 4.2, jump: false }
    run(r, still, 10)
    let glued = r.onGround
    for (let i = 0; i < 300; i++) {
        const v = i < 150 ? 3 : -3
        lift.min[1] += v / 60
        lift.max[1] += v / 60
        simulateBody(r, level, still, 1 / 60)
        if (!r.onGround || Math.abs(r.y - lift.max[1]) > 1e-6) glued = false
    }
    check(glued, `rides a lift 7.5 m up and back down at 3 m/s without leaving the deck: y ${r.y.toFixed(3)}`)

    const s = createBody(-20, 0, -40)
    const swim = { wishX: 0, wishZ: 1, speed: 4.2, jump: false }
    run(s, swim, 600, 3)
    check(s.swimming && Math.abs(s.y + 1.65 - 3.2) < 0.03, `floats in 3 m of water, eye at ${f2(s.y + 1.65)} m`)
    swim.wishZ = 0
    run(s, swim, 300, 0.55)
    check(s.onGround && s.y === 0, 'stands on the floor again when the water drains')

    const z = createBody(0, 0, 10)
    const far = { wishX: 0.7, wishZ: 0.7, speed: 6.5, jump: false }
    for (let i = 0; i < 20; i++) simulateBody(z, level, far, 0.25)
    for (let i = 0; i < 5; i++) simulateBody(z, level, far, 0)
    check(Number.isFinite(z.x) && z.y === 0, 'a 250 ms frame and a 0 ms frame are both safe')
}

console.log(fails ? `${fails} FAILED` : 'ALL OK')
process.exit(fails ? 1 : 0)
