// The director: TIDEWALL is about three minutes with a shape, and this file is where the shape is written down.
//
//   arrive   the landing by the door. Quiet. One line of text, one flash that shows the hall, then the errand:
//            pump 9 is failing, go and look.
//   wade     down the stair and up the hero aisle toward the red light. The water climbs a hand's width at a time,
//            and the Lamplighters, who do nothing but watch, tell whoever they find to leave.
//   turn     thirty meters from the pump, or after TURN_AFTER_S wherever the player is: the pump stops, the lamps
//            brown out and go dark row by row, from the pump over the player's head to the door, until the storm
//            in the shafts, the lift and the lamp in the player's hand are all the light there is. Every
//            Lamplighter turns its beam on the pump, the water lets go of your legs and runs back toward it, the
//            hall goes quiet, the outfall groans, and for a second there is nothing at all.
//   run      the outfall gives way. A bore comes up the dark hall, seen in the lightning and in the lamp, paced to
//            stay on the player's heels (it catches whoever stands and watches: they are rolled under and
//            carried on, there is no death). The lift is the only light left.
//   ride     the lift climbs out of the hall with the water climbing after it.
//   dawn     through the roof onto the sea wall. The storm breaks; the card.
//
// The director owns the flood model's uniforms (src/sim/flood.js: ctx.u.waterLevel, bore, blackout) and
// ctx.u.surge, moves the lift (ctx.api.world.lift), and says what happens through two events so that sound,
// picture and HUD stay their own features and any of them may be missing:
//
//   'arc' { phase, from }          a phase began
//   'cue' { name, pos, value }     one thing happened: pump-stop, row-dark, lamp-on, watch, drawback, hush, groan,
//                                  burst, strike, caught, surfaced, board, wave-hit, top, end
//
// ctx.api.director = { phase, t, sinceBurst, waypoint, liftTopY, caught, ended, turn, pose(name), skip(name) };
// waypoint is { pos, label } or null.
//
// Everything is a function of ctx.time and where the player is: no wall clock, no Math.random.
//
// URL: ?arc=turn|run|ride|dawn starts the session at that beat (the player is put where the beat happens).
// In capture mode ?beat=dark|burst|bore|ride|dawn poses the hall for a still (a shot may name one: `beat`).

import { BORE_CURVE } from '../sim/flood.js'

// --- The script (seconds, meters) --------------------------------------------------------------------------------

const RISE_M = 0.25 // how far the water climbs between the stair and the pump
const RISE_S = 42
const RISE_STARTS_BY_S = 26 // the water starts to climb this long after entry even if nobody touched it
const TURN_AFTER_S = 150 // ... or after this long, wherever they are

/** The turn, in seconds after the pump stops. */
const TURN = {
    caption: 0.9,
    rowsFrom: 2.0,
    rowEvery: 0.6,
    lampOn: 4.3,
    watch: 4.5,
    drawFrom: 4.8,
    drawTo: 8.4,
    hush: 5.6,
    groan: 6.9,
    burst: 10.6,
}
const WADE_SAG = 0.3 // the lamps lose this much on the way up the aisle: the pump is failing, and the hall with it
const BROWNOUT = 0.5 // lamp power after the pump stops
// Dark has to be dark. The post's meter opens up by as much as a stop when the lamps die, which is what an eye
// does and what this scene must not do: the exposure comes down with the lamps and stays there until the dawn.
const DARK_EXPOSURE = 0.5
const DRAW_LEVEL_M = 0.2 // what is left on the floor when the water has run back to the outfall
const BORE_STEP_M = 2.4 // how much higher the water stands behind the bore: over a head
const BORE_CREST_M = 1.5
const BORE_MIN_MPS = 4.2
const BORE_MAX_MPS = 11
const BORE_GAP_M = 12 // the lead the bore leaves a player who runs
const BORE_AWAY_MPS = 10 // once it has passed the player, or they are on the lift
const BLACKOUT_LAG_M = 5 // lamps short out this far behind the front: the crest is lit, what follows is not
const BEACON_KEEP_M = 22 // around the lift the lamps hold
const CAUGHT_BEHIND_M = 0.6 // the front is this far past a player when it has them
const CAUGHT_DEEP_M = 0.7 // ... if the water there stands this far over their feet
const CAUGHT_UNDER_S = 1.3 // seconds under before they come up
const BOARD_INSET_M = 0.9 // aboard is this far inside the deck's edge
const CROSS_AISLE_HALF_M = 2.5 // the cross aisle to the lift is clear of pillars this far either side of its middle
const CURRENT_MPS = 4.5 // the flood carries a swimmer toward the lift this fast, on top of their own stroke
const FLOOD_IDLE_MPS = 0.3 // the hall fills at this rate while nobody is on the lift, up to layout.gate.floodLevel
const LIFT_MPS = 2.3
const LIFT_ACCEL = 1.6
const CHASE_GAP_M = 4.2 // the water follows the lift this far below the deck
const CHASE_MPS = 2.0
const FLOOD_TOP_M = 13.5
const DAWN_FROM_Y = 19.5 // the lift is this high when the storm starts to break
const DAWN_S = 13
const END_AFTER_S = 9 // the card, this long after the lift stops
const LAMP_DROWNED_S = 5 // the lamp is out this long after the bore has had it, and comes back with a stutter
const HOLD_OFF_M = 7.5 // the current holds a swimmer this far from the lift while its deck is out of their reach
const FACE_FROM_Y = 9 // from this height the ride turns an idle passenger toward where the light will come from
const FACE_RAD_PS = 0.42
const STRIKE_EVERY_S = 4.6 // lightning while the hall drowns (the sky enforces flash safety itself)

const LINES = {
    arrive: 'Station 9. Pump hall. Nobody has signed the log in eleven days.',
    errand: 'Pump 9 is failing. Go and look',
    mark: 'The water was at the first mark when you came in. It is not at the first mark now.',
    run: 'Run. Lift 2',
    top: 'Station 9 is under the sea. The wall is still standing.',
}
/** What a Lamplighter says the first, second, third time one of them finds the player. Dry on purpose. */
const UNIT_LINES = [
    (s) => `Hall closed. Water at ${s.level.toFixed(2)} m and rising.`,
    () => 'You are not on the roster. Lift 2 is behind you, east side.',
    () => 'Pump 9 at 31 percent. Nobody is coming to relieve us.',
]

const smooth = (x) => {
    const t = Math.min(1, Math.max(0, x))
    return t * t * (3 - 2 * t)
}
const lerp = (a, b, t) => a + (b - a) * t
/** The shortest turn from one yaw to another, in radians. */
const turnBy = (from, to) => {
    let d = (to - from) % (Math.PI * 2)
    if (d > Math.PI) d -= Math.PI * 2
    else if (d < -Math.PI) d += Math.PI * 2
    return d
}
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x))

let S = null

export const feature = {
    id: 'director',
    label: 'Director',
    describe: 'The three minutes: arrive, wade, the pump stops, the bore, the lift, dawn',

    async init(ctx) {
        const layout = ctx.layout
        const place = layout?.arc ?? {}
        const TURN_Z = place.turnZ ?? -50
        const SAG_FROM_Z = place.sagFromZ ?? 60
        const GALLERY_Y = place.galleryY ?? 3.5
        if (!layout?.heart || !layout?.lift) {
            ctx.api.director = { phase: 'none', t: 0, sinceBurst: -1, waypoint: null, liftTopY: 0, pose() {}, skip() {} }
            return
        }
        const hall = layout.hall
        const heart = layout.heart.pos
        const lift = layout.lift
        const liftHalf = [lift.size[0] / 2, lift.size[2] / 2]
        // High enough to float someone off the entry landing at the stair's top and over its handrail: a swimmer's
        // feet hang a meter and a half under the surface.
        const railM = layout.rails?.[0]?.height ?? 1.1
        const floodHallM = Math.max(layout.gate?.floodLevel ?? 7.5, (layout.spawn?.pos?.[1] ?? 6) + railM + 1.9)
        // The aisles run along z between the pillar columns; the lift stands in a cross aisle between two rows.
        const columns = [...new Set((layout.pillars ?? []).map((pillar) => pillar.pos[0]))].sort((a, b) => a - b)
        const pitch = columns.length > 1 ? columns[1] - columns[0] : 14
        const aisles = columns.length ? [columns[0] - pitch / 2, ...columns.map((x) => x + pitch / 2)] : [lift.pos[0]]
        const rest = hall.waterLevel ?? 0.55
        const u = ctx.u
        // The lamp rows, from the Heart toward the entry: a row is dark once the edge is past the gap beyond it.
        const rows = [...new Set((layout.pillars ?? []).map((p) => p.pos[2]))].sort((a, b) => a - b)
        const rowGap = rows.length > 1 ? rows[1] - rows[0] : 21
        const maxLagM = BORE_CURVE * Math.max(heart[0] - hall.min[0], hall.max[0] - heart[0]) ** 2

        const s = {
            ctx,
            phase: 'title',
            t: 0, // seconds in this phase
            sinceEnter: 0,
            cue: 0, // index into the running phase's cue list
            level: rest,
            riseT: -1, // seconds the water has been climbing; -1 = not yet
            markSaid: false,
            sag: 0, // 0..1, how far the lamps have sagged on the way to the pump
            exposure0: u.exposure.value,
            unitLines: 0,
            turnLevel: rest,
            darkStopZ: 0,
            rowsDark: 0,
            boreZ: hall.min[2],
            boreOn: false,
            boreLeft: false, // it has run the length of the hall and its step is part of the level
            caught: false,
            caughtS: 0,
            boreAge: 0, // seconds the bore has run
            hitLift: false,
            strikeS: 0,
            liftUp: false, // called to the gallery stop
            lampOutS: 0,
            faceYaw: null, // the yaw the ride last gave an idle passenger
            lookTaken: false, // they looked for themselves: the ride leaves their head alone
            liftTopY: lift.travel[0],
            liftV: 0,
            liftAtTop: false,
            dawnT: 0,
            ended: false,
            waypoint: null,
            wayHeart: { pos: [heart[0], 2.2, hall.min[2] + 6], label: 'Pump 9' },
            wayLift: { pos: [lift.pos[0], lift.travel[0] + 1.4, lift.pos[2]], label: 'Lift 2' },
            zoneTop: { label: 'Sea wall' }, // a label for the HUD only: no `name`, so the audio keeps its mix
            wayDawn: { pos: [0, 0, 0], label: 'First light', far: true }, // far: a direction, no distance to print
            event: { phase: '', from: '' },
            cueEvent: { name: '', pos: null, value: 0 },
            caption: { text: '', seconds: 6, speaker: '' },
            objective: { text: '' },
            heartPos: { x: heart[0], y: heart[1], z: heart[2] },
            liftPos: { x: lift.pos[0], y: lift.travel[0], z: lift.pos[2] },
            rowPos: { x: heart[0], y: 6, z: 0 },
            fogBase: u.fogDensity.value,
            spinBase: 0.35,
        }
        S = s

        const emitCue = (name, pos = null, value = 0) => {
            s.cueEvent.name = name
            s.cueEvent.pos = pos
            s.cueEvent.value = value
            ctx.events.emit('cue', s.cueEvent)
        }
        const say = (text, seconds = 6, speaker = '') => {
            s.caption.text = text
            s.caption.seconds = seconds
            s.caption.speaker = speaker
            ctx.events.emit('caption', s.caption)
        }
        const aim = (text, waypoint) => {
            s.objective.text = text
            ctx.events.emit('objective', s.objective)
            s.waypoint = waypoint
        }
        const enter = (phase) => {
            s.event.from = s.phase
            s.event.phase = phase
            s.phase = phase
            s.t = 0
            s.cue = 0
            ctx.events.emit('arc', s.event)
        }
        const player = () => ctx.api.player
        const strike = (power) => {
            try {
                ctx.api.sky?.strike?.(power)
            } catch {
                // the sky is its own feature
            }
            s.strikeS = 0
            emitCue('strike', null, power)
        }
        /** z of the dark edge when `count` rows at the Heart end have lost power. */
        const darkEdge = (count) => (count <= 0 ? -1000 : rows[Math.min(count, rows.length) - 1] + rowGap / 2)
        const unitName = (index) => `Unit ${index + 1}`
        const nearestUnit = () => {
            const list = ctx.api.enemies?.list ?? []
            const p = player()?.position
            let best = -1
            let bestD = Infinity
            for (let i = 0; i < list.length; i++) {
                if (!list[i].alive) continue
                const d = p ? Math.hypot(list[i].pos.x - p.x, list[i].pos.z - p.z) : i
                if (d < bestD) {
                    bestD = d
                    best = list[i].index ?? i
                }
            }
            return best
        }

        // --- The phases ---------------------------------------------------------------------------------------

        function startTurn() {
            s.turnLevel = s.level
            // Every row goes, the last one at the door. Around the lift the lamps hold.
            s.darkStopZ = hall.max[2] + rowGap
            u.blackout.value.z = BEACON_KEEP_M
            s.rowsDark = 0
            enter('turn')
            // Nothing to walk to any more: the errand and its marker go with the pump.
            aim('', null)
            emitCue('pump-stop', s.heartPos)
        }

        function startRun() {
            enter('run')
            s.boreOn = true
            s.boreLeft = false
            s.boreZ = hall.min[2]
            s.caught = false
            s.hitLift = false
            s.liftUp = false
            emitCue('burst', s.heartPos)
            strike(1.25)
            player()?.shake?.(0.75)
            // Its own light comes up over three frames, as the sky's does (flash safety).
            ctx.api.lights?.flash?.([heart[0], heart[1], heart[2] + 5], [0.7, 0.85, 1], 7, 0.7, 0.05)
        }

        /**
         * The lift comes to whoever needs it: up to the gallery stop for someone dry on the catwalks, down to the
         * floor for anyone else, a swimmer above all, who can only get aboard a deck that is under them. It never
         * comes down on somebody: true while they are below the deck, inside its square.
         */
        function callLift(dt, p) {
            const stops = lift.stops ?? []
            const pos = p?.position
            if (pos && stops.length > 1) {
                if (!p.swimming && pos.y > GALLERY_Y + 1) s.liftUp = true
                else if (p.swimming || pos.y < GALLERY_Y) s.liftUp = false
            }
            const below =
                pos !== undefined &&
                pos.y < s.liftTopY - 0.35 &&
                Math.abs(pos.x - lift.pos[0]) < liftHalf[0] + 0.5 &&
                Math.abs(pos.z - lift.pos[2]) < liftHalf[1] + 0.5
            const want = s.liftUp ? stops[1] : lift.travel[0]
            if (want !== s.liftTopY && !(below && want < s.liftTopY)) {
                const step = LIFT_MPS * dt
                s.liftTopY = want > s.liftTopY ? Math.min(want, s.liftTopY + step) : Math.max(want, s.liftTopY - step)
                ctx.api.world?.lift?.setTopY?.(s.liftTopY)
                s.wayLift.pos[1] = s.liftTopY + 1.4
            }
            return below
        }

        /**
         * The last picture is the sunrise, and everybody comes aboard facing the other way. On the way up the
         * ride turns a passenger toward it, slowly, for as long as they do not look anywhere themselves.
         */
        function faceDawn(dt) {
            const p = player()
            const sun = ctx.api.sky?.dawnDir
            if (!p || !sun || s.lookTaken || ctx.api.photomode?.active) return
            if (s.faceYaw !== null && Math.abs(turnBy(p.yaw, s.faceYaw)) > 0.004) {
                s.lookTaken = true
                return
            }
            const left = turnBy(p.yaw, Math.atan2(-sun.x, -sun.z))
            const rate = Math.min(FACE_RAD_PS, Math.abs(left) * 1.4 + 0.03) * dt
            p.yaw = p.yaw + Math.max(-rate, Math.min(rate, left))
            s.faceYaw = p.yaw
        }

        function startRide() {
            enter('ride')
            s.liftV = 0
            s.waypoint = null
            const p = player()
            p?.setCurrent?.(0, 0)
            s.objective.text = ''
            ctx.events.emit('objective', s.objective)
            ctx.api.world?.lift?.setCage?.(true, p ? p.position.y + 2.4 : 0)
            s.liftPos.y = s.liftTopY
            emitCue('board', s.liftPos)
        }

        function updateArrive(dt) {
            const p = player()
            if (s.cue === 0 && s.t > 2.4) {
                s.cue = 1
                say(LINES.arrive, 7)
            }
            // The reveal: a step toward the rail, or five seconds of standing still, and the storm shows the hall.
            if (s.cue === 1 && s.t > 1.5 && (s.t > 5.5 || (p && p.position.z < (place.revealZ ?? 81.2)))) {
                s.cue = 2
                strike(0.9)
            }
            if (s.cue === 2 && (s.t > 10 || (p && p.position.y < (place.stairY ?? 5.4)))) {
                s.cue = 3
                aim(LINES.errand, s.wayHeart)
            }
            if (p && p.depth > 0.25 && p.position.y < (place.floorY ?? 1.5)) {
                if (s.cue < 3) aim(LINES.errand, s.wayHeart)
                enter('wade')
            }
        }

        function updateWade() {
            if (!s.markSaid && s.level > rest + 0.14) {
                s.markSaid = true
                say(LINES.mark, 7)
            }
            // The nearer the pump, the less power the lamps have. It never comes back on the way out.
            const p = player()
            if (p) s.sag = Math.max(s.sag, smooth((SAG_FROM_Z - p.position.z) / (SAG_FROM_Z - TURN_Z)))
            u.blackout.value.w = 1 - WADE_SAG * s.sag
        }

        /** How dark the picture is held, on top of what the lamps do: 0 the hall as it was lit, 1 the blackout. */
        function applyNight() {
            let night = 0
            if (s.phase === 'turn') night = smooth((s.t - TURN.rowsFrom) / 3.5)
            else if (s.phase === 'run' || s.phase === 'ride' || s.phase === 'dawn') night = 1 - smooth(s.dawnT / 4)
            if (ctx.api.photomode?.active !== true) u.exposure.value = s.exposure0 * (1 - (1 - DARK_EXPOSURE) * night)
        }

        function updateTurn(dt) {
            const t = s.t
            // The pump runs down, and the lamps sag with it: a slow dip with a shiver in it, never a strobe.
            ctx.api.world?.heart?.setSpin?.(s.spinBase * Math.max(0, 1 - t / 5) ** 2)
            const sag = smooth(t / 1.6)
            const shiver = Math.sin(t * 23) * Math.sin(t * 7.3) * 0.07 * sag * (1 - smooth((t - 3) / 3))
            const lit = 1 - WADE_SAG * s.sag
            u.blackout.value.w = lit - (lit - BROWNOUT) * sag + shiver

            if (s.cue === 0 && t >= TURN.caption) {
                s.cue = 1
                const unit = nearestUnit()
                say('Pump 9 has stopped.', 5, unit >= 0 ? unitName(unit) : '')
            }
            // Rows at the Heart end lose power one by one, the dark coming up the hall toward the player.
            const wanted = Math.floor((t - TURN.rowsFrom) / TURN.rowEvery) + 1
            while (s.rowsDark < wanted && s.rowsDark < rows.length && darkEdge(s.rowsDark + 1) <= s.darkStopZ + 0.01) {
                s.rowsDark++
                s.rowPos.z = rows[s.rowsDark - 1]
                emitCue('row-dark', s.rowPos, s.rowsDark)
            }
            if (s.rowsDark > 0) {
                // Each row takes a quarter of a second to die, so the edge slides and does not snap.
                const since = t - (TURN.rowsFrom + (s.rowsDark - 1) * TURN.rowEvery)
                const from = s.rowsDark > 1 ? darkEdge(s.rowsDark - 1) : hall.min[2] - 4
                u.blackout.value.x = lerp(from, darkEdge(s.rowsDark), smooth(since / 0.25))
                u.blackout.value.y = 3
            }
            if (s.cue === 1 && t >= TURN.lampOn) {
                s.cue = 2
                if (u.flashlight.value < 0.5) {
                    u.flashlight.value = 1
                    emitCue('lamp-on')
                }
            }
            if (s.cue === 2 && t >= TURN.watch) {
                s.cue = 3
                ctx.api.enemies?.watch?.(s.heartPos)
                emitCue('watch', s.heartPos)
            }
            if (s.cue === 3 && t >= TURN.drawFrom) {
                s.cue = 4
                emitCue('drawback', s.heartPos)
            }
            if (s.cue === 4 && t >= TURN.hush) {
                s.cue = 5
                emitCue('hush')
            }
            if (s.cue === 5 && t >= TURN.groan) {
                s.cue = 6
                emitCue('groan', s.heartPos)
                const unit = nearestUnit()
                if (unit >= 0) say('Outfall seal failing.', 3.2, unitName(unit))
            }
            // The water runs back to the outfall: what stood at the hips is at the ankles.
            s.level = lerp(s.turnLevel, DRAW_LEVEL_M, smooth((t - TURN.drawFrom) / (TURN.drawTo - TURN.drawFrom)))
            if (t >= TURN.burst) startRun()
        }

        function advanceBore(dt, away) {
            const p = player()
            let speed = BORE_AWAY_MPS
            if (!away && p && !s.caught) {
                const lead = p.position.z - (s.boreZ - BORE_CURVE * (p.position.x - heart[0]) ** 2)
                speed = clamp(Math.max(p.velocity.z, 0) + 0.8 * (lead - BORE_GAP_M), BORE_MIN_MPS, BORE_MAX_MPS)
            }
            s.boreZ += speed * dt
            // Its own clock: the phase's starts again when someone boards the lift, and the wave must not.
            s.boreAge += dt
            const b = u.bore.value
            b.x = s.boreZ
            b.y = BORE_STEP_M * smooth(s.boreAge / 1.6)
            b.z = BORE_CREST_M * smooth(s.boreAge / 0.9)
            b.w = 1
            // The lamps short out as the water takes them, just behind the crest; the lift's hold.
            const k = u.blackout.value
            k.x = Math.max(k.x, s.boreZ - BLACKOUT_LAG_M)
            k.y = 3
            k.z = BEACON_KEEP_M
            // The bore reaches the lift.
            if (!s.hitLift && s.boreZ - BORE_CURVE * (lift.pos[0] - heart[0]) ** 2 > lift.pos[2] - liftHalf[1]) {
                s.hitLift = true
                emitCue('wave-hit', s.liftPos)
                if (s.phase === 'ride') player()?.shake?.(0.6)
            }
            // Out through the entry wall: the step it carried is the level now.
            if (s.boreZ > hall.max[2] + maxLagM + 4) {
                s.level += b.y
                b.set(-1000, 0, 0, 0)
                s.boreOn = false
                s.boreLeft = true
            }
        }

        function updateRun(dt) {
            const p = player()
            u.surge.value = Math.min(1, u.surge.value + dt / 1.2)
            u.blackout.value.w = Math.min(0.85, u.blackout.value.w + dt * 0.2)
            if (s.cue === 0 && s.t > 1.5) {
                s.cue = 1
                aim(LINES.run, s.wayLift)
                const unit = nearestUnit()
                if (unit >= 0) say('Lift 2. Go.', 3, unitName(unit))
            }
            s.strikeS += dt
            if (s.strikeS > STRIKE_EVERY_S) strike(0.75)

            if (s.boreOn) advanceBore(dt, s.caught)
            else if (s.boreLeft) s.level = Math.min(floodHallM, s.level + FLOOD_IDLE_MPS * dt)

            if (p && s.boreOn && !s.caught) {
                const behind = ctx.flood.behindBore(p.position.x, p.position.z)
                const surface = ctx.flood.levelAt(p.position.x, p.position.z)
                if (behind > CAUGHT_BEHIND_M && p.position.y < surface - CAUGHT_DEEP_M) {
                    // It goes over whoever is still standing there: under, rolled, and thrown the way the lift
                    // is. Nobody drowns here.
                    s.caught = true
                    s.caughtS = 0
                    s.lampOutS = LAMP_DROWNED_S
                    emitCue('caught', p.position)
                    const dx = lift.pos[0] - p.position.x
                    const dz = lift.pos[2] - p.position.z
                    const d = Math.hypot(dx, dz) || 1
                    p.impulse((dx / d) * 5, 1.5, Math.max(dz / d, 0.4) * 8)
                    p.shake(0.9)
                }
            }
            // Someone who stayed up on the landing is not caught, but the hall fills under them: once they float,
            // the flood has them too. Everybody gets to the lift.
            if (p && !s.caught && s.boreLeft && p.swimming) {
                s.caught = true
                s.caughtS = CAUGHT_UNDER_S
            }
            const below = callLift(dt, p)
            if (p && s.caught) {
                const before = s.caughtS
                s.caughtS += dt
                if (before < CAUGHT_UNDER_S && s.caughtS >= CAUGHT_UNDER_S) emitCue('surfaced', p.position)
                // The flood runs toward the door, and takes a swimmer with it as far as the lift: down the aisle they
                // are in, between the pillar rows, then along the cross aisle the lift stands in. Never straight
                // at the lift, which pins them on the first pillar in the way.
                const dx = lift.pos[0] - p.position.x
                const dz = lift.pos[2] - p.position.z
                const d = Math.hypot(dx, dz)
                let cx = dx
                let cz = dz
                if (Math.abs(dz) > CROSS_AISLE_HALF_M) {
                    cx = (aisleNear(p.position.x) - p.position.x) * 0.8
                    cz = Math.sign(dz) * 4
                } else if (Math.abs(dx) > liftHalf[0]) cz = dz * 0.8
                const c = Math.hypot(cx, cz) || 1
                // Not under a deck that is still above them: the flood holds them off until the lift is down.
                const hold = p.position.y < s.liftTopY - 0.2 ? HOLD_OFF_M : 1.5
                const pull = CURRENT_MPS * Math.min(1, s.caughtS / 1.5) * Math.min(1, Math.max(0, (d - hold) / 6))
                if (below) p.setCurrent?.(-CURRENT_MPS * 0.6, 0)
                else p.setCurrent?.((cx / c) * pull, (cz / c) * pull)
            }
            drownLamp(dt)
            if (p && s.liftTopY === (s.liftUp ? (lift.stops?.[1] ?? lift.travel[0]) : lift.travel[0]) && onLift(p.position)) {
                startRide()
            }
        }

        /** The lamp the bore went over: out, then a stutter, then back. */
        function drownLamp(dt) {
            if (s.lampOutS <= 0) return
            s.lampOutS -= dt
            // One false start: on, off for a quarter of a second, on for good.
            u.flashlight.value = s.lampOutS <= 0.45 || (s.lampOutS < 0.9 && s.lampOutS > 0.7) ? 1 : 0
        }

        /** The middle of the aisle between two pillar columns (or outside the last one) nearest to x. */
        function aisleNear(x) {
            let best = x
            let bestD = Infinity
            for (let i = 0; i < aisles.length; i++) {
                const d = Math.abs(aisles[i] - x)
                if (d < bestD) {
                    bestD = d
                    best = aisles[i]
                }
            }
            return best
        }

        /** Standing on the deck, or afloat over it when the water has covered it. */
        function onLift(pos) {
            // Well inside: the cage closes around whoever is aboard, and must not close on them.
            if (Math.abs(pos.x - lift.pos[0]) > liftHalf[0] - BOARD_INSET_M) return false
            if (Math.abs(pos.z - lift.pos[2]) > liftHalf[1] - BOARD_INSET_M) return false
            const surface = ctx.flood.levelAt(pos.x, pos.z)
            if (surface > s.liftTopY + 1) return pos.y > s.liftTopY - 0.2
            return pos.y > s.liftTopY - 0.3 && pos.y < s.liftTopY + 2.4
        }

        function updateRide(dt) {
            const top = lift.travel[1]
            u.surge.value = Math.min(1, u.surge.value + dt / 1.2)
            // No strikes of our own here: the shaft is open to the sky, and a flash in it is the whole frame.
            floodShaft(dt)
            drownLamp(dt)
            if (s.liftTopY > FACE_FROM_Y) faceDawn(dt)

            if (!s.liftAtTop) {
                // Up to speed in a second and a half, and it slows into the top stop.
                const left = top - s.liftTopY
                const want = Math.min(LIFT_MPS, Math.sqrt(2 * LIFT_ACCEL * Math.max(left, 0)) + 0.05)
                s.liftV = Math.min(want, s.liftV + LIFT_ACCEL * dt)
                s.liftTopY = Math.min(top, s.liftTopY + s.liftV * dt)
                ctx.api.world?.lift?.setTopY?.(s.liftTopY)
                s.liftPos.y = s.liftTopY
                if (s.liftTopY >= top) {
                    s.liftAtTop = true
                    emitCue('top', s.liftPos)
                    ctx.events.emit('zone', s.zoneTop)
                    enter('dawn')
                }
            }
            if (s.liftTopY > DAWN_FROM_Y) s.dawnT += dt
        }

        /**
         * The bore runs on to the door, and from the moment it has reached the lift the water comes up the shaft
         * after the deck, and gives up half way. Someone who was aboard early sees it arrive from above.
         */
        function floodShaft(dt) {
            if (s.boreOn) advanceBore(dt, true)
            if (s.boreOn && !s.hitLift) return
            const step = s.boreOn ? u.bore.value.y : 0
            const target = Math.min(s.liftTopY - CHASE_GAP_M, FLOOD_TOP_M) - step
            if (target > s.level) s.level = Math.min(target, s.level + CHASE_MPS * dt)
        }

        function updateDawn(dt) {
            s.dawnT += dt
            floodShaft(dt)
            faceDawn(dt)
            if (s.cue === 0 && s.t > 2.2) {
                s.cue = 1
                say(LINES.top, 7)
                s.lampOutS = 0
                u.flashlight.value = 0 // daylight: the lamp has done its work
                // The one thing left to find is where the light comes from.
                const sun = ctx.api.sky?.dawnDir
                const p = player()
                if (sun && p) {
                    s.wayDawn.pos[0] = p.position.x + sun.x * 4000
                    s.wayDawn.pos[1] = p.position.y + sun.y * 4000
                    s.wayDawn.pos[2] = p.position.z + sun.z * 4000
                    s.waypoint = s.wayDawn
                }
            }
            if (s.cue === 1 && s.t > END_AFTER_S) {
                s.cue = 2
                s.ended = true
                emitCue('end')
            }
        }

        /** The storm breaks: sky, fog and roar follow how long the dawn has been coming. */
        function applyDawn() {
            if (s.dawnT <= 0) return
            const k = smooth(s.dawnT / DAWN_S)
            const sky = ctx.api.sky
            sky?.setDawn?.(k)
            sky?.setStorm?.(1 - 0.88 * smooth(s.dawnT / (DAWN_S * 0.7)))
            sky?.setIndoor?.(1 - smooth(s.dawnT / 4))
            u.fogDensity.value = lerp(s.fogBase, s.fogBase * 0.12, smooth(s.dawnT / 5))
            u.surge.value = Math.min(u.surge.value, 1 - 0.85 * smooth(s.dawnT / 6))
            u.wetness.value = lerp(0.85, 0.7, k)
        }

        // --- Starting somewhere else than the door ----------------------------------------------------------

        /** Put the hall in the state a beat starts from. Play only: it moves the player. */
        function skip(name) {
            const p = player()
            const near = [heart[0], rest + 0.3, TURN_Z + 1.5]
            if (name === 'turn' || name === 'run' || name === 'ride' || name === 'dawn') {
                s.riseT = RISE_S
                s.level = rest + RISE_M
                s.markSaid = true
                s.unitLines = UNIT_LINES.length
                if (s.phase === 'title' || s.phase === 'arrive') enter('wade')
            }
            if (name === 'turn') {
                p?.teleport?.(near, 0)
                aim(LINES.errand, s.wayHeart)
                // A breath to look at the hall as it was, then the pump stops.
                s.sinceEnter = TURN_AFTER_S - 3.5
            } else if (name === 'run') {
                p?.teleport?.(near, 0)
                startTurn()
                s.t = TURN.burst - 1.6
                s.cue = 6
                s.rowsDark = rows.filter((z, i) => darkEdge(i + 1) <= s.darkStopZ + 0.01).length
                u.flashlight.value = 1
                ctx.api.enemies?.watch?.(s.heartPos)
            } else if (name === 'ride' || name === 'dawn') {
                p?.teleport?.([lift.pos[0], lift.travel[0] + 0.05, lift.pos[2]], Math.PI / 2)
                startTurn()
                startRun()
                s.boreZ = lift.pos[2] - 26
                s.t = 4
                u.flashlight.value = 1
                u.blackout.value.set(s.boreZ - BLACKOUT_LAG_M, 3, BEACON_KEEP_M, 0.8)
                if (name === 'dawn') {
                    startRide()
                    s.liftTopY = DAWN_FROM_Y - 1.5
                    s.liftV = LIFT_MPS
                    s.level = FLOOD_TOP_M - 2
                    s.boreOn = false
                    s.boreLeft = true
                    u.bore.value.set(-1000, 0, 0, 0)
                    u.blackout.value.x = 1000
                    ctx.api.world?.lift?.setTopY?.(s.liftTopY)
                    p?.teleport?.([lift.pos[0], s.liftTopY + 0.05, lift.pos[2]], Math.PI)
                }
            }
        }

        /** A still of one beat, for a capture: nothing here needs the player. */
        function pose(name) {
            const k = u.blackout.value
            const dark = 1000
            if (name === 'dark') {
                s.phase = 'turn'
                s.t = TURN.burst - 0.8
                s.level = DRAW_LEVEL_M
                k.set(dark, 3, BEACON_KEEP_M, BROWNOUT)
                u.flashlight.value = 1
                ctx.api.enemies?.watch?.(s.heartPos)
                ctx.api.world?.heart?.setSpin?.(0)
            } else if (name === 'burst' || name === 'bore') {
                s.phase = 'run'
                s.t = name === 'burst' ? 1.3 : 6
                s.level = DRAW_LEVEL_M
                s.boreOn = true
                s.boreZ = name === 'burst' ? hall.min[2] + 13 : (ctx.shot?.boreZ ?? -34)
                u.bore.value.set(s.boreZ, BORE_STEP_M * smooth(s.t / 1.6), BORE_CREST_M, 1)
                k.set(Math.max(dark, s.boreZ - BLACKOUT_LAG_M), 3, BEACON_KEEP_M, 0.8)
                u.surge.value = 1
                u.flashlight.value = 1
                ctx.api.enemies?.watch?.(s.heartPos)
                ctx.api.world?.heart?.setSpin?.(0)
                ctx.api.sky?.strike?.(1.25)
            } else if (name === 'ride' || name === 'dawn') {
                s.phase = name
                s.boreLeft = true
                k.set(1000, 3, BEACON_KEEP_M, 0.8)
                u.surge.value = name === 'ride' ? 1 : 0.15
                u.flashlight.value = name === 'ride' ? 1 : 0
                s.liftTopY = name === 'ride' ? (ctx.shot?.liftTopY ?? 11) : lift.travel[1]
                s.level = name === 'ride' ? s.liftTopY - CHASE_GAP_M : FLOOD_TOP_M
                s.liftAtTop = name === 'dawn'
                s.dawnT = name === 'dawn' ? DAWN_S : 0
                ctx.api.world?.lift?.setTopY?.(s.liftTopY)
                ctx.api.world?.heart?.setSpin?.(0)
            }
            s.posed = true
            u.waterLevel.value = s.level
            applyDawn()
        }

        // --- Wiring -------------------------------------------------------------------------------------------

        ctx.events.on('enter', () => {
            if (s.phase !== 'title') return
            enter('arrive')
            s.sinceEnter = 0
            const want = ctx.params?.get?.('arc')
            if (want) skip(want)
        })
        ctx.events.on('enemy:alert', (e) => {
            if (s.phase !== 'arrive' && s.phase !== 'wade') return
            if (s.unitLines >= UNIT_LINES.length) return
            const index = typeof e?.index === 'number' ? e.index : 0
            say(UNIT_LINES[s.unitLines++](s), 6, unitName(index))
        })

        const api = {
            get phase() {
                return s.phase
            },
            get t() {
                return s.t
            },
            get waypoint() {
                return s.waypoint
            },
            get liftTopY() {
                return s.liftTopY
            },
            /** True for the moment the bore has the player under. */
            get caught() {
                return s.caught && s.caughtS < CAUGHT_UNDER_S
            },
            get ended() {
                return s.ended
            },
            /** Seconds since the outfall gave way, or -1 while it holds. */
            get sinceBurst() {
                return s.phase === 'run' ? s.t : s.phase === 'ride' || s.phase === 'dawn' ? 60 + s.t : -1
            },
            /** Seconds of the turn at which the outfall gives way: for whoever scores the silence. */
            turn: TURN,
            pose,
            skip,
        }
        ctx.api.director = api

        s.update = (dt) => {
            if (s.phase === 'title' || !(dt > 0)) return
            s.t += dt
            s.sinceEnter += dt
            if (s.posed) {
                // A still holds its pose; only the things that move by themselves do.
                if (s.phase === 'run') u.bore.value.x = s.boreZ += BORE_MIN_MPS * dt
                applyNight()
                return
            }
            if (s.phase === 'arrive' || s.phase === 'wade') {
                // The water climbs from the moment someone stands in it (or soon after, if nobody does).
                if (s.riseT < 0 && (s.phase === 'wade' || s.sinceEnter > RISE_STARTS_BY_S)) s.riseT = 0
                if (s.riseT >= 0) {
                    s.riseT += dt
                    s.level = rest + RISE_M * smooth(s.riseT / RISE_S)
                }
                const p = player()
                if ((p && p.position.z < TURN_Z) || s.sinceEnter > TURN_AFTER_S) startTurn()
            }
            if (s.phase === 'arrive') updateArrive(dt)
            else if (s.phase === 'wade') updateWade(dt)
            else if (s.phase === 'turn') updateTurn(dt)
            else if (s.phase === 'run') updateRun(dt)
            else if (s.phase === 'ride') updateRide(dt)
            else if (s.phase === 'dawn') updateDawn(dt)
            u.waterLevel.value = s.level
            applyDawn()
            applyNight()
        }

        if (ctx.capture) {
            const beat = ctx.params?.get?.('beat') ?? ctx.shot?.beat
            if (beat) pose(beat)
        }
    },

    update(ctx, dt) {
        S?.update?.(dt)
    },
}
