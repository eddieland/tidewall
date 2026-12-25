// TIDEWALL level layout: pure data, no three import. Rendering, collision, the light grid, enemies and the director
// all read this one file, so nobody hardcodes a coordinate elsewhere.
//
// Conventions
//   Units are meters, Y up, right-handed. The journey enters at +Z and the Heart sits in the -Z end wall.
//   Boxes are { min: [x, y, z], max: [x, y, z] }. Colors are linear RGB, roughly unit; `intensity` is relative to
//   one sodium work lamp. Yaw is radians about +Y, 0 looks down -Z (three's camera default).
//   Prop `pos` is the bottom center for standing props (crate, barrel, cone, spool, rubble, boat, glass-panel, tarp)
//   and the center for mounted ones (sign, gauge, lamp-hanging). PROP_SIZE gives nominal sizes at scale 1.
//
// Composition (read this before moving anything)
//   The hall has an odd number of pillar columns, so its center line is a wall of slabs. The HERO AXIS is therefore
//   the aisle at x = 7 (between the columns at x = 0 and x = 14): the entry door, the first rain shaft, the plinth
//   island, the third rain shaft and the Heart all sit on it, one-point perspective from the door to the pump.
//   Warm sodium lamps alternate left and right of that aisle with dark rows between them; cyan strips draw the
//   gallery along the +X wall; red belongs to the Heart end; the amber lift beacon is the goal marker for the run.
//   Magenta is reserved for the enemies (research/art-direction.md) and appears nowhere in this file.

const SEED = 0x71de9a11

// Tiny seeded generator (mulberry32). Placement only; never Math.random.
export function makeRng(seed) {
    let a = seed >>> 0
    return () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = a
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

const EPS = 1e-6
const r4 = (v) => Math.round(v * 10000) / 10000
const v3 = (x, y, z) => [r4(x), r4(y), r4(z)]
const pad = (n) => String(n).padStart(2, '0')
const norm = (v) => {
    const l = Math.hypot(v[0], v[1], v[2]) || 1
    return v3(v[0] / l, v[1] / l, v[2] / l)
}

// ---------------------------------------------------------------------------------------------------------------
// Hall frame (NOTES.md Contract)

const HALL = { min: [-42, 0, -84], max: [42, 22, 84], waterLevel: 0.55, wallM: 2, stainLevels: [1.5, 6, 14] }

export const PILLAR_COLS = [-28, -14, 0, 14, 28]
export const PILLAR_ROWS = [-73.5, -52.5, -31.5, -10.5, 10.5, 31.5, 52.5, 73.5]
// Aisle centers (between columns and walls) and gap centers (between rows). Any move along an aisle center or
// across the hall at a gap center is clear of every pillar, so patrols and paths are authored on this lattice.
export const AISLE_X = [-35, -21, -7, 7, 21, 35]
export const GAP_Z = [-63, -42, -21, 0, 21, 42, 63]
export const HERO_X = 7

const PILLAR_SIZE = [2.2, 22, 7]
const PHX = PILLAR_SIZE[0] / 2
const PHZ = PILLAR_SIZE[2] / 2
const DECK_Y = 6
const RISE = 0.18
const RUN = 0.3

export const PROP_SIZE = {
    crate: [0.9, 0.9, 0.9],
    barrel: [0.6, 0.9, 0.6],
    cone: [0.4, 0.7, 0.4],
    spool: [1.3, 0.8, 1.3],
    tarp: [2.6, 0.1, 2.6],
    'glass-panel': [1.2, 1.8, 0.04],
    gauge: [0.4, 0.4, 0.12],
    'lamp-hanging': [0.35, 0.5, 0.35],
    sign: [1.2, 0.6, 0.03],
    rubble: [2.0, 0.6, 2.0],
    boat: [1.7, 0.7, 4.6],
}

// ---------------------------------------------------------------------------------------------------------------
// Solids

const solids = []

function box(id, kind, mat, min, max, extra) {
    const s = { id, kind, min: v3(min[0], min[1], min[2]), max: v3(max[0], max[1], max[2]), mat, zone: 'hall' }
    if (extra) Object.assign(s, extra)
    solids.push(s)
    return s
}

// A flight of real stepped boxes descending from `top` (center of the top edge, at the upper deck's height) along
// the axis-aligned direction `dir` ([dx, dz]). The lower surface (floor or landing) is the last riser, so a flight
// with n risers has n - 1 boxes. `solid` fills each step down to the floor (a concrete monolith); otherwise each
// tread is one riser thick (an open metal stair).
function stairs(id, top, dir, widthM, dropM, mat, solid) {
    const n = Math.ceil(dropM / RISE - 1e-9)
    const rise = dropM / n
    const half = widthM / 2
    for (let k = 1; k < n; k++) {
        const yTop = top[1] - k * rise
        const yBottom = solid ? 0 : yTop - rise
        const a0 = (k - 1) * RUN
        const a1 = k * RUN
        if (dir[0] !== 0) {
            const x0 = top[0] + dir[0] * a0
            const x1 = top[0] + dir[0] * a1
            box(
                `${id}-${pad(k)}`,
                'step',
                mat,
                [Math.min(x0, x1), yBottom, top[2] - half],
                [Math.max(x0, x1), yTop, top[2] + half],
            )
        } else {
            const z0 = top[2] + dir[1] * a0
            const z1 = top[2] + dir[1] * a1
            box(
                `${id}-${pad(k)}`,
                'step',
                mat,
                [top[0] - half, yBottom, Math.min(z0, z1)],
                [top[0] + half, yTop, Math.max(z0, z1)],
            )
        }
    }
    return { risers: n, riseM: rise, lengthM: (n - 1) * RUN }
}

// Rectangle minus rectangle, in XZ: [x0, z0, x1, z1]. Used to split slabs around openings.
function subtractRect(rects, hole) {
    const out = []
    for (const r of rects) {
        const [x0, z0, x1, z1] = r
        const [hx0, hz0, hx1, hz1] = hole
        if (hx0 >= x1 || hx1 <= x0 || hz0 >= z1 || hz1 <= z0) {
            out.push(r)
            continue
        }
        if (hx0 > x0) out.push([x0, z0, hx0, z1])
        if (hx1 < x1) out.push([hx1, z0, x1, z1])
        const cx0 = Math.max(x0, hx0)
        const cx1 = Math.min(x1, hx1)
        if (hz0 > z0) out.push([cx0, z0, cx1, hz0])
        if (hz1 < z1) out.push([cx0, hz1, cx1, z1])
    }
    return out
}

// --- Pillars ---------------------------------------------------------------------------------------------------

const rngPillar = makeRng(SEED ^ 0x0101)
const pillars = []
const colLetter = ['A', 'B', 'C', 'D', 'E']
for (let c = 0; c < PILLAR_COLS.length; c++) {
    for (let r = 0; r < PILLAR_ROWS.length; r++) {
        pillars.push({
            id: `pillar-${colLetter[c]}${r + 1}`,
            label: `${colLetter[c]}${r + 1}`,
            col: c,
            row: r,
            pos: [PILLAR_COLS[c], 0, PILLAR_ROWS[r]],
            size: PILLAR_SIZE,
            // Outward flare of the capital at the ceiling, in meters; the flare starts capitalH below the ceiling.
            capital: r4(1.3 + 0.2 * rngPillar()),
            capitalH: 3.2,
            // 0..3: which board-mark / stain / spall pattern the material picks.
            variant: Math.floor(rngPillar() * 4),
        })
    }
}
const pillarAt = (c, r) => pillars[c * PILLAR_ROWS.length + r]

// --- Ceiling openings ------------------------------------------------------------------------------------------

// Four storm-light and rain shafts plus the lift shaft. Three sit on the hero aisle (near, mid, far) so the entry
// view reads as three veils of rain before the Heart; one sits off axis to the west for depth layering.
const LIFT = { x0: 30.5, x1: 38.5, z0: 38, z1: 46, baseTopY: 0.6, deckTopY: 0.9 }
const grates = [
    { id: 'grate-entry', kind: 'grate', min: [3, 38], max: [11, 46], y: 22, note: 'first shaft, on the hero aisle' },
    { id: 'grate-island', kind: 'grate', min: [3, -25], max: [11, -17], y: 22, note: 'over the plinth island' },
    { id: 'grate-heart', kind: 'grate', min: [2.5, -67.5], max: [11.5, -58.5], y: 22, note: 'Heart approach' },
    { id: 'grate-west', kind: 'grate', min: [-25, 17], max: [-17, 25], y: 22, note: 'off-axis depth layer' },
    {
        id: 'grate-lift',
        kind: 'lift-shaft',
        min: [LIFT.x0, LIFT.z0],
        max: [LIFT.x1, LIFT.z1],
        y: 22,
        note: 'the lift rises through this opening; it also lets storm light and rain in',
    },
]

// --- Shell -----------------------------------------------------------------------------------------------------

box('shell-floor', 'floor', 'concrete-wet', [-44, -2, -86], [44, 0, 86])

{
    let rects = [[-44, -86, 44, 86]]
    for (const g of grates) rects = subtractRect(rects, [g.min[0], g.min[1], g.max[0], g.max[1]])
    rects.forEach((r, i) => {
        box(`shell-ceiling-${pad(i + 1)}`, 'ceiling', 'concrete-board', [r[0], 22, r[1]], [r[2], 24, r[3]])
    })
}

// Coffer beams across the hall on every pillar row, split at the pillars so nothing overlaps a pillar box. They
// never cross an opening because every opening sits between rows.
{
    const edges = [-42]
    for (const x of PILLAR_COLS) edges.push(x - PHX, x + PHX)
    edges.push(42)
    PILLAR_ROWS.forEach((z, r) => {
        for (let i = 0; i < edges.length; i += 2) {
            box(
                `beam-r${r + 1}-${i / 2 + 1}`,
                'ceiling',
                'concrete-board',
                [edges[i], 20.6, z - 0.7],
                [edges[i + 1], 22, z + 0.7],
            )
        }
    })
}

// Side walls.
box('wall-west', 'wall', 'concrete-board', [-44, 0, -86], [-42, 22, 86])
box('wall-east', 'wall', 'concrete-board', [42, 0, -86], [44, 22, 86])

// +Z wall with the entry door (3 m wide, 3 m tall, sill on the landing).
const DOOR = { x0: 5.5, x1: 8.5, y0: DECK_Y, y1: 9 }
box('wall-north-w', 'wall', 'concrete-board', [-42, 0, 84], [DOOR.x0, 22, 86])
box('wall-north-e', 'wall', 'concrete-board', [DOOR.x1, 0, 84], [42, 22, 86])
box('wall-north-sill', 'wall', 'concrete-board', [DOOR.x0, 0, 84], [DOOR.x1, DOOR.y0, 86])
box('wall-north-lintel', 'wall', 'concrete-board', [DOOR.x0, DOOR.y1, 84], [DOOR.x1, 22, 86])
box('door-entry-jamb-w', 'frame', 'metal-painted', [DOOR.x0 - 0.35, DOOR.y0, 83.7], [DOOR.x0, DOOR.y1 + 0.35, 84])
box('door-entry-jamb-e', 'frame', 'metal-painted', [DOOR.x1, DOOR.y0, 83.7], [DOOR.x1 + 0.35, DOOR.y1 + 0.35, 84])
box('door-entry-head', 'frame', 'metal-painted', [DOOR.x0, DOOR.y1, 83.7], [DOOR.x1, DOOR.y1 + 0.35, 84])
// A short vestibule behind the door so the opening never shows the void. TODO-P3: the pump gallery replaces it.
box('vestibule-floor', 'deck', 'concrete', [DOOR.x0 - 0.5, 5.6, 86], [DOOR.x1 + 0.5, 6, 91], { zone: 'gallery' })
box('vestibule-roof', 'ceiling', 'concrete', [DOOR.x0 - 0.5, 9, 86], [DOOR.x1 + 0.5, 9.4, 91], { zone: 'gallery' })
box('vestibule-wall-w', 'wall', 'concrete', [DOOR.x0 - 0.5, 6, 86], [DOOR.x0, 9, 91], { zone: 'gallery' })
box('vestibule-wall-e', 'wall', 'concrete', [DOOR.x1, 6, 86], [DOOR.x1 + 0.5, 9, 91], { zone: 'gallery' })
box('vestibule-back', 'wall', 'metal-painted', [DOOR.x0, 6, 90.6], [DOOR.x1, 9, 91], { zone: 'gallery' })

// -Z wall with the Heart portal (on the hero aisle) and the floodgate (west of it).
const HEART = { x: HERO_X, y: 9, radius: 8, depth: 6 }
const HX0 = HEART.x - HEART.radius
const HX1 = HEART.x + HEART.radius
const HY0 = HEART.y - HEART.radius
const HY1 = HEART.y + HEART.radius
const GATE = { x0: -36, x1: -20, y0: 0, y1: 11 }
box('wall-south-w', 'wall', 'concrete-board', [-42, 0, -86], [GATE.x0, 22, -84])
box('wall-south-over-gate', 'wall', 'concrete-board', [GATE.x0, GATE.y1, -86], [GATE.x1, 22, -84])
box('wall-south-mid', 'wall', 'concrete-board', [GATE.x1, 0, -86], [HX0, 22, -84])
box('wall-south-heart-sill', 'wall', 'concrete-board', [HX0, 0, -86], [HX1, HY0, -84])
box('wall-south-heart-head', 'wall', 'concrete-board', [HX0, HY1, -86], [HX1, 22, -84])
box('wall-south-e', 'wall', 'concrete-board', [HX1, 0, -86], [42, 22, -84])
// The pump chamber behind the portal. The opening in the wall is square; the kit builds the circular collar that
// fills the corners between the square and the radius.
box('heart-chamber-back', 'wall', 'concrete', [HX0 - 2, HY0 - 2, -92], [HX1 + 2, HY1 + 2, -90])
box('heart-chamber-w', 'wall', 'concrete', [HX0 - 2, HY0, -90], [HX0, HY1, -86])
box('heart-chamber-e', 'wall', 'concrete', [HX1, HY0, -90], [HX1 + 2, HY1, -86])
box('heart-chamber-roof', 'wall', 'concrete', [HX0 - 2, HY1, -90], [HX1 + 2, HY1 + 2, -86])
box('heart-chamber-floor', 'wall', 'concrete', [HX0 - 2, HY0 - 2, -90], [HX1 + 2, HY0, -86])
// The portal surround, proud of the wall by a meter.
box('heart-surround-w', 'frame', 'concrete', [HX0 - 2, 0, -84], [HX0, HY1 + 2, -83])
box('heart-surround-e', 'frame', 'concrete', [HX1, 0, -84], [HX1 + 2, HY1 + 2, -83])
box('heart-surround-head', 'frame', 'concrete', [HX0, HY1, -84], [HX1, HY1 + 2, -83])
box('heart-surround-sill', 'frame', 'concrete', [HX0, 0, -84], [HX1, HY0, -82.8])
// The gate leaf fills its opening until the set piece removes it (`dynamic: 'gate'`).
box('gate-leaf', 'frame', 'metal-rust', [GATE.x0, GATE.y0, -85.2], [GATE.x1, GATE.y1, -84.4], { dynamic: 'gate' })
box('gate-jamb-w', 'frame', 'hazard', [GATE.x0 - 1.2, 0, -84], [GATE.x0, GATE.y1 + 1.2, -83.2])
box('gate-jamb-e', 'frame', 'hazard', [GATE.x1, 0, -84], [GATE.x1 + 1.2, GATE.y1 + 1.2, -83.2])
box('gate-head', 'frame', 'metal-painted', [GATE.x0, GATE.y1, -84], [GATE.x1, GATE.y1 + 1.2, -83.2])

// Sump 4: a hazard-striped rim in front of the Heart that just clears the water.
box('sump-rim-front', 'baffle', 'hazard', [HX0 - 1, 0, -78.4], [HX1 + 1, 0.75, -78])
box('sump-rim-w', 'baffle', 'hazard', [HX0 - 1, 0, -83], [HX0 - 0.6, 0.75, -78.4])
box('sump-rim-e', 'baffle', 'hazard', [HX1 + 0.6, 0, -83], [HX1 + 1, 0.75, -78.4])

// --- Entry landing, stairs, catwalk, gallery ---------------------------------------------------------------------

box('deck-entry-landing', 'deck', 'concrete', [-3, 5.6, 78], [17, DECK_Y, 84])
// Corbel fins carrying the landing off the wall.
for (const [i, x] of [-2, 2.5, 11.5, 16].entries()) {
    box(`corbel-entry-${i + 1}`, 'frame', 'concrete-board', [x - 0.4, 3.6, 80.5], [x + 0.4, 5.6, 84])
}

// Entry stair: a concrete monolith. Flight A runs east along the wall to a mid landing, flight B turns south and
// descends into the aisle at x = 23, facing down the hall.
const flightA = stairs('stair-entry-a', [17, DECK_Y, 81], [1, 0], 2, 3, 'concrete', true)
const MID_X0 = r4(17 + flightA.lengthM)
const MID_X1 = r4(MID_X0 + 2.4)
const STAIR_X = r4((MID_X0 + MID_X1) / 2)
box('deck-stair-mid', 'deck', 'concrete', [MID_X0, 0, 78], [MID_X1, 3, 82])
const flightB = stairs('stair-entry-b', [STAIR_X, 3, 78], [0, -1], 2.4, 3, 'concrete', true)
const STAIR_FOOT_Z = r4(78 - flightB.lengthM)

// Grated catwalk along the +Z wall to the side gallery, and the gallery itself along the +X wall.
box('deck-catwalk-north', 'deck', 'grating', [17, 5.8, 82.2], [39, DECK_Y, 84])
box('deck-gallery', 'deck', 'grating', [39, 5.8, -72], [42, DECK_Y, 84])
box('deck-landing-a', 'deck', 'concrete', [35, 5.6, 59], [39, DECK_Y, 67])
box('deck-landing-b', 'deck', 'concrete', [35, 5.6, -25], [39, DECK_Y, -17])
box('deck-overlook', 'deck', 'concrete', [35, 5.6, -72], [39, DECK_Y, -64])
box('deck-landing-lift', 'deck', 'grating', [LIFT.x1, 5.8, LIFT.z0], [39, DECK_Y, LIFT.z1])
// Gallery brackets, one per pillar row and one between.
{
    let i = 0
    for (let z = -63; z <= 73.5; z += 10.5) {
        i++
        box(`bracket-gallery-${pad(i)}`, 'frame', 'metal-painted', [39.3, 5.0, z - 0.15], [42, 5.8, z + 0.15])
    }
}
// Second way down, near the Heart: an open metal stair from the overlook into the aisle at x = 21.
const flightC = stairs('stair-overlook', [35, DECK_Y, -68.6], [-1, 0], 2, 6, 'grating', false)
const OVERLOOK_FOOT_X = r4(35 - flightC.lengthM)

// --- Lift ------------------------------------------------------------------------------------------------------

// The freight lift stands near the ENTRY end, east side, about 120 m from the Heart: the set piece is the run back
// up the hall with the surge behind you. The platform itself moves, so it is not in `solids`; its base and frame are.
box('lift-base', 'plinth', 'concrete', [LIFT.x0, 0, LIFT.z0], [LIFT.x1, LIFT.baseTopY, LIFT.z1])
{
    const p = 0.4
    const posts = [
        [LIFT.x0, LIFT.z0],
        [LIFT.x1 - p, LIFT.z0],
        [LIFT.x0, LIFT.z1 - p],
        [LIFT.x1 - p, LIFT.z1 - p],
    ]
    posts.forEach(([x, z], i) => {
        box(`lift-post-${i + 1}`, 'frame', 'metal-painted', [x, LIFT.baseTopY, z], [x + p, 22, z + p])
    })
}
const LIFT_Z = (LIFT.z0 + LIFT.z1) / 2
// Header over the boarding side (west): 2.7 m clear above the deck, and somewhere to bolt the signs.
box('lift-header', 'frame', 'hazard', [LIFT.x0, 3.6, LIFT.z0 + 0.4], [LIFT.x0 + 0.4, 4.0, LIFT.z1 - 0.4])
const liftSteps = stairs('stair-lift', [LIFT.x0, LIFT.deckTopY, LIFT_Z], [-1, 0], 3, LIFT.deckTopY, 'metal-rust', true)
const LIFT_FOOT_X = r4(LIFT.x0 - liftSteps.lengthM)

// --- Plinths -----------------------------------------------------------------------------------------------------

// The island: a dry platform on the hero aisle, mid hall, under a rain shaft. The route crosses it end to end.
const ISLAND = { x0: 3, x1: 11, z0: -25, z1: -17, top: 0.9 }
box('plinth-island', 'plinth', 'concrete', [ISLAND.x0, 0, ISLAND.z0], [ISLAND.x1, ISLAND.top, ISLAND.z1])
const islandSteps = stairs('stair-island-n', [HERO_X, ISLAND.top, ISLAND.z1], [0, 1], 3, ISLAND.top, 'concrete', true)
stairs('stair-island-s', [HERO_X, ISLAND.top, ISLAND.z0], [0, -1], 3, ISLAND.top, 'concrete', true)

// Equipment plinths, each hard against a pillar face: [id, col, row, side(+1 east / -1 west)].
const equipmentPlinths = [
    ['plinth-a', 3, 5, 1],
    ['plinth-b', 1, 6, -1],
    ['plinth-c', 2, 3, -1],
    ['plinth-d', 4, 4, -1],
    ['plinth-e', 0, 2, 1],
    ['plinth-f', 1, 2, -1],
    ['plinth-g', 3, 6, 1],
].map(([id, c, r, side]) => {
    const px = PILLAR_COLS[c]
    const pz = PILLAR_ROWS[r]
    const x0 = side > 0 ? px + PHX : px - PHX - 3.5
    const s = box(id, 'plinth', 'concrete', [x0, 0, pz - 2], [x0 + 3.5, 0.9, pz + 2])
    return { id, center: [r4(x0 + 1.75), 0.9, pz], solid: s }
})

// --- Wave baffles ------------------------------------------------------------------------------------------------

// Low walls that break a surge, 1.5 m tall (0.95 above the water): cover from searchlights, and on the hero aisle
// they leave a 4 m gate that frames the view. [row, x0, x1]
const BAFFLE_H = 1.5
const baffleSpec = [
    [4, -26.9, -22.5],
    [4, -19.5, -15.1],
    [4, -12.9, -8.5],
    [4, 1.1, 5],
    [4, 9, 12.9],
    [4, 15.1, 18.5],
    [1, -22, -15.1],
    [1, -12.9, -9],
    [1, -5, -1.1],
    [1, 1.1, 5],
    [1, 9, 12.9],
    [1, 15.1, 18.5],
    [6, -41.5, -33],
    [2, 29.1, 36],
]
baffleSpec.forEach(([r, x0, x1], i) => {
    const z = PILLAR_ROWS[r]
    box(`baffle-${pad(i + 1)}`, 'baffle', 'concrete-wet', [x0, 0, z - 0.3], [x1, BAFFLE_H, z + 0.3])
})

// ---------------------------------------------------------------------------------------------------------------
// Lamps

const SODIUM = [1.0, 0.32, 0.04]
const CYAN = [0.05, 0.75, 0.85]
// Failing tubes borrow the pump gallery's green-white so the gallery's hue bleeds in at the entry.
const TUBE = [0.75, 1.0, 0.92]
const RED = [1.0, 0.03, 0.01]
const AMBER = [1.0, 0.43, 0.02]

const lamps = []
const lampDefaults = {
    sodium: { color: SODIUM, intensity: 1, range: 20, cone: 105, flicker: 0 },
    cyan: { color: CYAN, intensity: 0.3, range: 6.5, cone: 0, flicker: 0 },
    tube: { color: TUBE, intensity: 0.6, range: 9, cone: 0, flicker: 0.3 },
    red: { color: RED, intensity: 0.7, range: 14, cone: 0, flicker: 0 },
    beacon: { color: AMBER, intensity: 0.9, range: 18, cone: 0, flicker: 0 },
}
function lamp(id, kind, pos, dir, opts) {
    const l = { id, kind, pos: v3(pos[0], pos[1], pos[2]), dir: norm(dir), ...lampDefaults[kind], zone: 'hall' }
    if (opts) Object.assign(l, opts)
    lamps.push(l)
    return l
}

// Sodium work lamps bracketed on pillars: [col, row, face, heightM, opts]. Not on every pillar: the dark rows are
// as designed as the lit ones. Low lamps (about 3 m) are there for their reflection streak in the water.
const FACE = { '+x': [1, 0], '-x': [-1, 0], '+z': [0, 1], '-z': [0, -1] }
const pillarLampSpec = [
    // hero aisle, alternating left and right, dark at rows 8 and 5
    // (the pools nearest the door are held down so the first two rows read as silhouettes in the reveal)
    // C7's range stops short of D7's face 10.8 m across the aisle: its pool belongs on the water, not on a wall.
    [2, 6, '+x', 8.0, { intensity: 0.6, range: 13 }],
    [3, 5, '-x', 3.2],
    [2, 3, '+x', 6.5],
    [3, 2, '-x', 2.8],
    // C2 stands on the camera's left in 'hall-heart': held down so its face stays under the portal's red.
    [2, 1, '+x', 9.0, { intensity: 0.35, range: 12 }],
    // one lamp that faces the door, a hard star in the fog at mid depth
    [2, 4, '+z', 10.0, { cone: 80, intensity: 1.2 }],
    // west depth layers
    [1, 6, '-x', 6.0],
    [0, 5, '+x', 3.0],
    [1, 4, '-x', 5.0, { flicker: 0.25 }],
    [0, 3, '+x', 7.0],
    [1, 2, '-x', 2.6],
    [0, 1, '+x', 5.0],
    [1, 0, '+x', 8.0],
    [1, 7, '-x', 5.0, { intensity: 0.5 }],
    // east depth layers
    [3, 7, '+x', 4.0, { intensity: 0.5 }],
    [4, 6, '-x', 7.0],
    [3, 4, '+x', 9.0],
    [4, 3, '-x', 3.0, { flicker: 0.2 }],
    [4, 2, '-x', 6.0],
    [3, 1, '+x', 2.6],
    [4, 0, '-x', 7.5],
]
const rngLamp = makeRng(SEED ^ 0x0202)
const conduits = []
for (const [c, r, face, h, opts] of pillarLampSpec) {
    const p = pillarAt(c, r)
    const f = FACE[face]
    const off = (f[0] !== 0 ? PHX : PHZ) + 0.45
    const pos = [p.pos[0] + f[0] * off, h, p.pos[2] + f[1] * off]
    const l = lamp(`lamp-sodium-${p.label}`, 'sodium', pos, [f[0] * 0.55, -0.83, f[1] * 0.55], {
        intensity: r4(0.85 + 0.3 * rngLamp()),
        pillar: p.id,
        ...opts,
    })
    const wall = (f[0] !== 0 ? PHX : PHZ) + 0.08
    conduits.push({ lamp: l.id, x: p.pos[0] + f[0] * wall, z: p.pos[2] + f[1] * wall, y0: h + 0.25 })
}

// Hanging work lamps over the vignettes (each has a 'lamp-hanging' prop and a cable).
const hangingLamps = [
    lamp('lamp-hang-camp', 'sodium', [0.5, 8.3, 81], [0, -1, 0], { range: 12, cone: 120, intensity: 0.8 }),
    lamp('lamp-hang-island-a', 'sodium', [4.8, 4.4, -22.2], [0, -1, 0], { range: 12, cone: 120, intensity: 0.9 }),
    lamp('lamp-hang-island-b', 'sodium', [9.4, 4.9, -19.2], [0, -1, 0], { range: 12, cone: 120, intensity: 0.7 }),
    lamp('lamp-hang-twins', 'sodium', [-21, 4.2, -31.5], [0, -1, 0], { range: 12, cone: 120, intensity: 0.8 }),
    lamp('lamp-hang-skiff', 'sodium', [-7.2, 1.7, 36.2], [0, -1, 0], { range: 7, cone: 0, intensity: 0.35 }),
]
// Two floods raking the Heart from the sump corners, so its relief reads before the beacons take over.
lamp('lamp-flood-heart-w', 'sodium', [HX0 - 2.5, 2.4, -76], [HEART.x - (HX0 - 2.5), HEART.y - 2.4, -8], {
    range: 30,
    cone: 46,
    intensity: 1.8,
})
lamp('lamp-flood-heart-e', 'sodium', [HX1 + 2.5, 2.4, -76], [HEART.x - (HX1 + 2.5), HEART.y - 2.4, -8], {
    range: 30,
    cone: 46,
    intensity: 1.8,
})

// Cyan emergency strips: the gallery's leading line, every 7.5 m under the deck edge.
{
    const landings = [
        [59, 67],
        [-25, -17],
        [-72, -64],
    ]
    let i = 0
    for (let z = 80; z >= -70; z -= 7.5) {
        i++
        const onLanding = landings.some(([a, b]) => z >= a - 0.2 && z <= b + 0.2)
        const overLift = z >= LIFT.z0 - 0.2 && z <= LIFT.z1 + 0.2
        const x = onLanding ? 34.85 : overLift ? LIFT.x1 + 0.25 : 38.85
        lamp(`lamp-cyan-gallery-${pad(i)}`, 'cyan', [x, 5.45, z], [-1, -0.3, 0])
    }
    // The entry end stays a dark proscenium for the reveal: these markers are dots with a streak on the water,
    // aimed down so they do not wash the deck, the rail or the flanking pillars.
    const ENTRY_MARKER = { intensity: 0.08, range: 3 }
    for (const [j, x] of [21, 28, 35].entries()) {
        lamp(`lamp-cyan-catwalk-${j + 1}`, 'cyan', [x, 5.6, 82.05], [0, -1, -0.2], ENTRY_MARKER)
    }
    for (const [j, x] of [-1.5, 7, 15.5].entries()) {
        lamp(`lamp-cyan-landing-${j + 1}`, 'cyan', [x, 5.4, 77.85], [0, -1, -0.2], ENTRY_MARKER)
    }
    // Low markers on the island corners and the lift posts.
    const corners = [
        [ISLAND.x0 + 0.3, ISLAND.z0 + 0.3],
        [ISLAND.x1 - 0.3, ISLAND.z0 + 0.3],
        [ISLAND.x0 + 0.3, ISLAND.z1 - 0.3],
        [ISLAND.x1 - 0.3, ISLAND.z1 - 0.3],
    ]
    corners.forEach(([x, z], j) => {
        lamp(`lamp-cyan-island-${j + 1}`, 'cyan', [x, ISLAND.top + 0.15, z], [0, 1, 0], { intensity: 0.2, range: 4 })
    })
    const postLamps = [
        [LIFT.x0 - 0.15, LIFT.z0 - 0.15],
        [LIFT.x1 + 0.15, LIFT.z0 - 0.15],
        [LIFT.x0 - 0.15, LIFT.z1 + 0.15],
        [LIFT.x1 + 0.15, LIFT.z1 + 0.15],
    ]
    postLamps.forEach(([x, z], j) => {
        lamp(`lamp-cyan-lift-${j + 1}`, 'cyan', [x, 3.2, z], [0, -1, 0], { intensity: 0.25, range: 5 })
    })
    // No cyan over the door: it lit the landing floor in the reveal ('lamp-hang-camp' is the landing's only key).
}

// Failing tubes under the decks and in the doorway.
// The ones under the entry landing are nearly dead (their green-white tinted the first pillars in the reveal).
const DYING_TUBE = { intensity: 0.12, range: 4 }
lamp('lamp-tube-under-1', 'tube', [0.3, 5.42, 79.5], [0, -1, 0], { flicker: 0.05, ...DYING_TUBE })
lamp('lamp-tube-under-2', 'tube', [4.8, 5.42, 79.5], [0, -1, 0], { flicker: 0.7, ...DYING_TUBE })
lamp('lamp-tube-under-3', 'tube', [9.3, 5.42, 79.5], [0, -1, 0], { flicker: 0.2, ...DYING_TUBE })
lamp('lamp-tube-under-4', 'tube', [13.8, 5.42, 79.5], [0, -1, 0], { flicker: 0.9, ...DYING_TUBE })
lamp('lamp-tube-landing-a', 'tube', [37, 5.42, 63], [0, -1, 0], { flicker: 0.5 })
lamp('lamp-tube-landing-b', 'tube', [37, 5.42, -21], [0, -1, 0], { flicker: 0.1 })
lamp('lamp-tube-overlook', 'tube', [37, 5.42, -68], [0, -1, 0], { flicker: 0.8 })
lamp('lamp-tube-stair-mid', 'tube', [STAIR_X, 5.3, 81.9], [0, -1, 0], { flicker: 0.4, ...DYING_TUBE })
lamp('lamp-tube-vestibule', 'tube', [HERO_X, 8.8, 88], [0, -1, 0], { flicker: 0.1, zone: 'gallery' })

// Red around the Heart; amber beacons on the gate and the lift. `pulse` is Hz (beacons rotate, they never strobe).
// The collar lamps are evenly spaced every 20 degrees over the arc that clears the water, so they draw a ring that
// holds the vanishing point from 166 m; the short range keeps their light on the collar and the portal's middle dark.
{
    let i = 0
    for (let deg = -30; deg <= 210; deg += 20) {
        const a = (deg * Math.PI) / 180
        const x = HEART.x + Math.cos(a) * (HEART.radius + 1.3)
        const y = HEART.y + Math.sin(a) * (HEART.radius + 1.3)
        if (y < 1) continue
        i++
        lamp(`lamp-red-heart-${i}`, 'red', [x, y, -82.6], [0, 0, 1], { pulse: 0.5, intensity: 0.55, range: 7 })
    }
}
lamp('lamp-red-sump-w', 'red', [HX0 - 1, 1.0, -77.8], [0, 0, 1], { intensity: 0.4, range: 8 })
lamp('lamp-red-sump-e', 'red', [HX1 + 1, 1.0, -77.8], [0, 0, 1], { intensity: 0.4, range: 8 })
lamp('lamp-beacon-gate-w', 'beacon', [GATE.x0 - 1.8, 12.6, -83], [0, 0, 1], { pulse: 1.2 })
lamp('lamp-beacon-gate-e', 'beacon', [GATE.x1 + 1.8, 12.6, -83], [0, 0, 1], { pulse: 1.2 })
lamp('lamp-beacon-lift', 'beacon', [LIFT.x0 - 0.3, 7.5, LIFT.z0 - 0.3], [0, 0, 1], { pulse: 1.2, intensity: 1.1 })

// ---------------------------------------------------------------------------------------------------------------
// Rails, pipes, cables

const RAIL_H = 1.1
const rails = [
    {
        id: 'rail-entry-landing',
        points: [
            [17, DECK_Y, 80],
            [17, DECK_Y, 78],
            [-3, DECK_Y, 78],
            [-3, DECK_Y, 84],
        ],
    },
    {
        id: 'rail-stair-a-outer',
        points: [
            [17, DECK_Y, 80],
            [MID_X0, 3, 80],
        ],
    },
    {
        id: 'rail-stair-mid',
        points: [
            [MID_X0, 3, 80],
            [MID_X0, 3, 78],
        ],
    },
    {
        id: 'rail-stair-mid-e',
        points: [
            [MID_X0, 3, 82],
            [MID_X1, 3, 82],
            [MID_X1, 3, 78],
        ],
    },
    {
        id: 'rail-stair-b-w',
        points: [
            [MID_X0, 3, 78],
            [MID_X0, 0, STAIR_FOOT_Z],
        ],
    },
    {
        id: 'rail-stair-b-e',
        points: [
            [MID_X1, 3, 78],
            [MID_X1, 0, STAIR_FOOT_Z],
        ],
    },
    {
        id: 'rail-catwalk-gallery-1',
        points: [
            [17, DECK_Y, 82.2],
            [39, DECK_Y, 82.2],
            [39, DECK_Y, 67],
            [35, DECK_Y, 67],
            [35, DECK_Y, 59],
            [39, DECK_Y, 59],
            [39, DECK_Y, LIFT.z1],
        ],
    },
    {
        id: 'rail-gallery-2',
        points: [
            [39, DECK_Y, LIFT.z0],
            [39, DECK_Y, -17],
            [35, DECK_Y, -17],
            [35, DECK_Y, -25],
            [39, DECK_Y, -25],
            [39, DECK_Y, -64],
            [35, DECK_Y, -64],
            [35, DECK_Y, -67.6],
        ],
    },
    {
        id: 'rail-overlook',
        points: [
            [35, DECK_Y, -69.6],
            [35, DECK_Y, -72],
            [42, DECK_Y, -72],
        ],
    },
    {
        id: 'rail-stair-overlook-n',
        points: [
            [35, DECK_Y, -67.6],
            [OVERLOOK_FOOT_X, 0, -67.6],
        ],
    },
    {
        id: 'rail-stair-overlook-s',
        points: [
            [35, DECK_Y, -69.6],
            [OVERLOOK_FOOT_X, 0, -69.6],
        ],
    },
    {
        id: 'rail-island-w',
        points: [
            [ISLAND.x0, ISLAND.top, ISLAND.z0],
            [ISLAND.x0, ISLAND.top, ISLAND.z1],
        ],
    },
    {
        id: 'rail-island-e',
        points: [
            [ISLAND.x1, ISLAND.top, ISLAND.z0],
            [ISLAND.x1, ISLAND.top, ISLAND.z1],
        ],
    },
].map((r) => ({ ...r, height: RAIL_H }))

const pipes = [
    {
        id: 'pipe-west-main',
        radius: 0.9,
        mat: 'metal-rust',
        points: [
            [-40.9, 12, 84],
            [-40.9, 12, -84],
        ],
    },
    {
        id: 'pipe-west-upper',
        radius: 0.55,
        mat: 'metal-painted',
        points: [
            [-41.3, 14.4, 84],
            [-41.3, 14.4, -84],
        ],
    },
    {
        id: 'pipe-east-run',
        radius: 0.45,
        mat: 'metal-painted',
        points: [
            [41.4, 10.5, 84],
            [41.4, 10.5, -84],
        ],
    },
    {
        id: 'pipe-east-under-gallery',
        radius: 0.18,
        mat: 'metal-rust',
        points: [
            [41.6, 5.2, 84],
            [41.6, 5.2, -72],
        ],
    },
    // Crosses under the west grate on purpose: a silhouette in that shaft.
    {
        id: 'pipe-ceiling-west',
        radius: 0.5,
        mat: 'metal-rust',
        points: [
            [-21, 19.9, 84],
            [-21, 19.9, -44],
            [-28, 19.9, -52.5],
            [-41, 19.9, -52.5],
        ],
    },
    {
        id: 'pipe-ceiling-east',
        radius: 0.35,
        mat: 'metal-painted',
        points: [
            [21, 20.1, 84],
            [21, 20.1, -63],
            [24, 20.1, -82.9],
        ],
    },
    // The Heart's discharge mains: out of the collar, up and away along the end wall.
    {
        id: 'pipe-heart-discharge-w',
        radius: 1.1,
        mat: 'metal-rust',
        points: [
            [HX0 - 3.4, 0, -82.6],
            [HX0 - 3.4, 16, -82.6],
            [-17, 19.5, -82.6],
            [-41, 19.5, -82.6],
        ],
    },
    {
        id: 'pipe-heart-discharge-e',
        radius: 1.1,
        mat: 'metal-rust',
        points: [
            [HX1 + 3.4, 0, -82.6],
            [HX1 + 3.4, 16, -82.6],
            [26, 19.5, -82.6],
            [41, 19.5, -82.6],
        ],
    },
    {
        id: 'pipe-riser-1',
        radius: 0.7,
        mat: 'metal-painted',
        points: [
            [24, 0, -82.9],
            [24, 22, -82.9],
        ],
    },
    {
        id: 'pipe-riser-2',
        radius: 0.7,
        mat: 'metal-painted',
        points: [
            [27, 0, -82.9],
            [27, 22, -82.9],
        ],
    },
    {
        id: 'pipe-riser-3',
        radius: 0.45,
        mat: 'metal-rust',
        points: [
            [30, 0, -83.2],
            [30, 22, -83.2],
        ],
    },
    {
        id: 'pipe-north-drain',
        radius: 0.6,
        mat: 'metal-rust',
        points: [
            [-30, 22, 83],
            [-30, 1.2, 83],
            [-30, 1.2, 80],
        ],
    },
]
// One conduit down the pillar face to each bracketed lamp.
conduits.forEach((c, i) => {
    pipes.push({
        id: `pipe-conduit-${pad(i + 1)}`,
        radius: 0.05,
        mat: 'metal-painted',
        lamp: c.lamp,
        points: [v3(c.x, 20.6, c.z), v3(c.x, c.y0, c.z)],
    })
})

const cables = []
function cable(a, b, sag) {
    cables.push({ id: `cable-${pad(cables.length + 1)}`, a: v3(a[0], a[1], a[2]), b: v3(b[0], b[1], b[2]), sag })
}
{
    // A zigzag of power cable down the hero aisle, pillar to pillar, which the eye follows toward the Heart.
    const rngCable = makeRng(SEED ^ 0x0303)
    for (let r = PILLAR_ROWS.length - 1; r > 0; r--) {
        const fromLeft = r % 2 === 0
        const ax = fromLeft ? PILLAR_COLS[2] + PHX : PILLAR_COLS[3] - PHX
        const bx = fromLeft ? PILLAR_COLS[3] - PHX : PILLAR_COLS[2] + PHX
        // Anchored at 15 m so the lowest sag (2.6 m) stays above 12.5 m: from the door it converges on the Heart
        // and never crosses it.
        cable([ax, 15, PILLAR_ROWS[r]], [bx, 15, PILLAR_ROWS[r - 1]], r4(1.4 + 1.2 * rngCable()))
    }
    // Cross-aisle droops in the west, different heights, for parallax.
    for (const [c, r, y] of [
        [0, 6, 9],
        [1, 5, 13],
        [0, 3, 8],
        [1, 2, 12],
        [0, 1, 10],
    ]) {
        cable(
            [PILLAR_COLS[c] + PHX, y, PILLAR_ROWS[r]],
            [PILLAR_COLS[c + 1] - PHX, y - 0.5, PILLAR_ROWS[r]],
            r4(0.9 + 1.4 * rngCable()),
        )
    }
    // Gallery to pillar feeds.
    for (const r of [7, 5, 2, 0]) {
        cable([42, 9.5, PILLAR_ROWS[r]], [PILLAR_COLS[4] + PHX, 10.5, PILLAR_ROWS[r]], r4(1.0 + 0.8 * rngCable()))
    }
    // Drops for the hanging lamps.
    cable([-3, 11, 84], [0.5, 8.55, 81], 0.4)
    cable([PILLAR_COLS[2] + PHX, 9.5, -28], [4.8, 4.65, -22.2], 0.5)
    cable([4.8, 4.65, -22.2], [9.4, 5.15, -19.2], 0.35)
    cable([9.4, 5.15, -19.2], [PILLAR_COLS[3] - PHX, 9.5, -14], 0.6)
    cable([PILLAR_COLS[0] + PHX, 8, -31.5], [-21, 4.45, -31.5], 0.5)
    cable([-21, 4.45, -31.5], [PILLAR_COLS[1] - PHX, 8, -31.5], 0.5)
    // Loose ends: a cable that has come down into the water, and one trailing off the landing.
    cable([PILLAR_COLS[3] + PHX, 14, 10.5], [20.5, 0.4, 16], 2.5)
    cable([10, DECK_Y, 78], [12.9, 9, 73.5], 1.1)
    cable([LIFT.x0, 21, LIFT.z0], [PILLAR_COLS[4] + PHX, 15, 31.5], 1.6)
}

// ---------------------------------------------------------------------------------------------------------------
// Props

const props = []
const rngProp = makeRng(SEED ^ 0x0404)
const propCount = {}
function prop(kind, pos, rotY, scale, destructible, extra) {
    propCount[kind] = (propCount[kind] || 0) + 1
    const p = {
        id: `prop-${kind}-${String(propCount[kind]).padStart(3, '0')}`,
        kind,
        pos: v3(pos[0], pos[1], pos[2]),
        rotY: r4(rotY),
        scale: r4(scale),
        destructible,
    }
    if (extra) Object.assign(p, extra)
    props.push(p)
    return p
}
const jitter = (amount) => (rngProp() - 0.5) * 2 * amount
const crate = (x, y, z, extra) => prop('crate', [x, y, z], jitter(0.5), 0.85 + rngProp() * 0.35, true, extra)
const barrel = (x, y, z, extra) => prop('barrel', [x, y, z], jitter(3.1), 1, true, extra)
const cone = (x, y, z) => prop('cone', [x, y, z], jitter(3.1), 1, false)
const sign = (text, style, x, y, z, rotY, scale) => prop('sign', [x, y, z], rotY, scale || 1, false, { text, style })
// A believable stack: a base row, then fewer on top, pulled toward the middle.
function crateStack(cx, y, cz, count, group) {
    const base = Math.ceil(count * 0.65)
    for (let i = 0; i < count; i++) {
        const upper = i >= base
        const slot = upper ? i - base : i
        const row = upper ? count - base : base
        const x = cx + (slot - (row - 1) / 2) * 1.02 + jitter(0.06)
        crate(x, y + (upper ? 0.92 : 0), cz + (upper ? jitter(0.1) : jitter(0.25)), { group })
    }
}

const ROT_FACE_SOUTH = Math.PI // a sign on the +Z wall, facing into the hall (-Z)
const ROT_FACE_NORTH = 0 // facing +Z, toward the entry
const ROT_FACE_EAST = Math.PI / 2
const ROT_FACE_WEST = -Math.PI / 2

// A. The work camp on the west half of the entry landing: someone was here an hour ago.
crateStack(-1.6, DECK_Y, 82.9, 5, 'camp')
crate(2.9, DECK_Y, 83.2, { group: 'camp' })
barrel(0.7, DECK_Y, 83.4, { group: 'camp' })
barrel(1.4, DECK_Y, 83.1, { group: 'camp' })
prop('spool', [3.1, DECK_Y, 79.5], 0.4, 1, false, { group: 'camp' })
prop('tarp', [-1.6, 7.86, 82.9], 0.1, 1.2, false, { group: 'camp', drape: 'over', cloth: true })
prop('glass-panel', [-2.7, DECK_Y, 80.0], ROT_FACE_EAST, 1, true, { group: 'camp' })
prop('glass-panel', [-2.7, DECK_Y, 81.3], ROT_FACE_EAST, 1, true, { group: 'camp' })
prop('gauge', [3.4, 7.5, 83.92], ROT_FACE_SOUTH, 1, true, { group: 'camp' })
prop('gauge', [4.0, 7.5, 83.92], ROT_FACE_SOUTH, 1, true, { group: 'camp' })
prop('lamp-hanging', [0.5, 8.3, 81], 0, 1, true, { group: 'camp', lamp: 'lamp-hang-camp' })
cone(15.6, DECK_Y, 78.7)
cone(16.3, DECK_Y, 79.4)
cone(10.2, DECK_Y, 83.3)
sign('TW-9', 'stencil', HERO_X, 11.5, 83.96, ROT_FACE_SOUTH, 2.4)
sign('PILLAR HALL', 'plate', HERO_X, 10.2, 83.96, ROT_FACE_SOUTH, 1)
sign('STAIR >', 'arrow', 12.5, 7.7, 83.96, ROT_FACE_SOUTH, 1)
sign('GALLERY >', 'arrow', 14.2, 7.7, 83.96, ROT_FACE_SOUTH, 1)
sign('NO ENTRY ABOVE 1.0 M', 'plate', 10.4, 7.7, 83.96, ROT_FACE_SOUTH, 1)

// B. Under the landing: what the water has already taken.
crate(1.5, 0.2, 80.6, { floating: true })
crate(-0.8, 0.15, 82.1, { floating: true })
barrel(6.2, 0.2, 81.2, { floating: true })
barrel(12.4, 0.25, 79.3, { floating: true })
prop('spool', [9.5, 0, 82.4], 1.1, 1, false, { tilt: 0.3 })
prop('tarp', [4.2, 5.6, 77.96], 0, 1.3, false, { drape: 'hang', cloth: true })
prop('tarp', [12.6, 5.6, 77.96], 0, 1.1, false, { drape: 'hang', cloth: true })
prop('rubble', [-2.2, 0, 79.5], 0.7, 1, false)
cone(STAIR_X - 0.9, 0, STAIR_FOOT_Z - 0.6)
cone(STAIR_X + 1.0, 0, STAIR_FOOT_Z - 0.9)

// C. The half-sunk maintenance skiff, west of the hero aisle, where the first Lamplighter passes over it.
prop('boat', [-7.4, 0.12, 35.9], 0.6, 1, false, { tilt: 0.22, label: 'TW-9 / 3' })
barrel(-5.5, 0.2, 37.6, { floating: true })
crate(-9.4, 0.15, 34.2, { floating: true })
crate(-6.9, 0.55, 35.4, { group: 'skiff' })
prop('tarp', [-7.9, 0.75, 37.0], 0.6, 0.8, false, { drape: 'over', cloth: true })
prop('lamp-hanging', [-7.2, 1.7, 36.2], 0, 0.7, true, { lamp: 'lamp-hang-skiff' })

// D. Equipment plinths with stacked crates.
{
    const stock = [5, 4, 3, 6, 4, 5, 3]
    equipmentPlinths.forEach((p, i) => {
        const [x, y, z] = p.center
        crateStack(x, y, z + 0.5, stock[i], p.id)
        if (i % 2 === 0) barrel(x - 1.1, y, z - 1.2, { group: p.id })
        if (i % 3 === 0) barrel(x + 0.9, y, z - 1.3, { group: p.id, explosive: true })
        if (i === 1 || i === 5) prop('spool', [x + 0.6, y, z - 1.1], jitter(1), 0.8, false, { group: p.id })
        if (i === 3 || i === 4) {
            prop('tarp', [x, y + 1.86, z + 0.5], jitter(0.3), 1.1, false, { group: p.id, drape: 'over', cloth: true })
        }
    })
}
prop('lamp-hanging', [-21, 4.2, -31.5], 0, 1, true, { lamp: 'lamp-hang-twins' })

// E. The plinth island: the mid-hall checkpoint, a control point with screens and gauges. The route crosses at
// x = 7, so everything stands clear of x in [5.3, 8.7].
{
    const y = ISLAND.top
    for (const [i, z] of [-23.4, -22.1, -20.8].entries()) {
        prop('glass-panel', [ISLAND.x0 + 0.45, y, z], ROT_FACE_EAST, 1, true, { group: 'island', index: i })
    }
    prop('gauge', [ISLAND.x0 + 0.9, y + 1.3, -23.4], ROT_FACE_EAST, 1, true, { group: 'island' })
    prop('gauge', [ISLAND.x0 + 0.9, y + 1.3, -22.75], ROT_FACE_EAST, 1.3, true, { group: 'island' })
    prop('gauge', [ISLAND.x0 + 0.9, y + 1.3, -22.1], ROT_FACE_EAST, 1, true, { group: 'island' })
    crateStack(9.6, y, -23.6, 4, 'island')
    barrel(10.3, y, -18.0, { group: 'island' })
    barrel(9.6, y, -18.3, { group: 'island', explosive: true })
    prop('spool', [4.4, y, -18.4], 0.9, 0.9, false, { group: 'island' })
    prop('lamp-hanging', [4.8, 4.4, -22.2], 0, 1, true, { group: 'island', lamp: 'lamp-hang-island-a' })
    prop('lamp-hanging', [9.4, 4.9, -19.2], 0, 1, true, { group: 'island', lamp: 'lamp-hang-island-b' })
    prop('tarp', [ISLAND.x1 - 0.02, y + RAIL_H, -21.5], ROT_FACE_EAST, 1, false, { drape: 'hang', cloth: true })
    cone(5.0, y, -17.4)
    cone(9.0, y, -17.5)
    sign('DEPTH 0.6 M', 'plate', 9.4, y + 1.4, ISLAND.z1 - 0.2, ROT_FACE_NORTH, 1)
    sign('STATION C', 'stencil', 4.6, y + 1.4, ISLAND.z1 - 0.2, ROT_FACE_NORTH, 1)
}

// F. The Heart end: inspection screens on the sump rim, gauges on the surround, warnings on the gate.
{
    for (const [i, x] of [HX0 + 1.5, HX0 + 3.2, HX1 - 3.2, HX1 - 1.5].entries()) {
        prop('glass-panel', [x, 0.75, -78.2], ROT_FACE_NORTH, 1, true, { group: 'heart', index: i })
    }
    for (const y of [2.2, 3.0]) {
        prop('gauge', [HX0 - 1, y, -82.93], ROT_FACE_NORTH, 1.2, true, { group: 'heart' })
        prop('gauge', [HX1 + 1, y, -82.93], ROT_FACE_NORTH, 1.2, true, { group: 'heart' })
    }
    sign('SUMP 4', 'stencil', HX1 - 0.2, 1.45, -77.96, ROT_FACE_NORTH, 1.2)
    sign('PUMP H-1', 'stencil', HEART.x, HY1 + 1, -82.96, ROT_FACE_NORTH, 3)
    sign('GATE 2', 'stencil', (GATE.x0 + GATE.x1) / 2, GATE.y1 + 0.6, -83.16, ROT_FACE_NORTH, 2)
    sign('KEEP CLEAR OF GATE', 'plate', GATE.x1 + 0.6, 2.2, -83.16, ROT_FACE_NORTH, 1)
    sign('HEAD 9.0 M', 'plate', GATE.x0 - 0.6, 2.2, -83.16, ROT_FACE_NORTH, 1)
    barrel(HX1 + 4.6, 0, -79.5, { explosive: true })
    barrel(HX1 + 5.4, 0, -79.9)
    barrel(HX0 - 5.2, 0, -80.2)
    barrel(-17.5, 0.2, -74, { floating: true })
    crateStack(18.5, 0, -80.5, 3, 'heart')
    cone(HX0 - 1.6, 0, -77.2)
    cone(HX1 + 1.7, 0, -77.3)
    cone(HEART.x - 2.2, 0, -76.6)
    prop('rubble', [-24, 0, -81.5], 0.3, 1.6, false, { note: 'spalled concrete under the gate: it is already failing' })
    prop('rubble', [-31, 0, -82], 1.9, 1.2, false)
    prop('rubble', [HX1 + 3, 0, -81.6], 2.2, 1, false)
}

// G. The lift and the gallery.
cone(LIFT_FOOT_X - 0.5, 0, LIFT.z0 + 1.0)
cone(LIFT_FOOT_X - 0.6, 0, LIFT.z1 - 1.0)
sign('LIFT 2', 'stencil', LIFT.x0 - 0.03, 3.8, LIFT_Z, ROT_FACE_WEST, 1.4)
sign('4 T MAX', 'plate', LIFT.x0 - 0.03, 3.8, LIFT_Z + 2.2, ROT_FACE_WEST, 0.6)
crateStack(36.9, LIFT.baseTopY, LIFT.z1 - 0.9, 2, 'lift')
barrel(31.6, LIFT.baseTopY, LIFT.z0 + 0.9, { group: 'lift' })
crateStack(36.6, DECK_Y, 65.6, 3, 'landing-a')
barrel(35.6, DECK_Y, 60.0, { group: 'landing-a' })
prop('gauge', [41.92, 7.5, 62], ROT_FACE_WEST, 1.2, true, { group: 'landing-a' })
prop('gauge', [41.92, 7.5, 62.7], ROT_FACE_WEST, 1, true, { group: 'landing-a' })
sign('VALVE ROOM 2', 'plate', 41.96, 8.7, 63, ROT_FACE_WEST, 1)
prop('tarp', [35.02, DECK_Y + RAIL_H, 63], ROT_FACE_WEST, 1.2, false, { drape: 'hang', cloth: true })
crateStack(36.7, DECK_Y, -23.8, 2, 'landing-b')
barrel(35.7, DECK_Y, -18.0, { group: 'landing-b', explosive: true })
prop('spool', [37.4, DECK_Y, -19.2], 0.5, 0.8, false, { group: 'landing-b' })
prop('glass-panel', [35.3, DECK_Y, -70.6], ROT_FACE_EAST, 1, true, { group: 'overlook' })
prop('glass-panel', [35.3, DECK_Y, -65.4], ROT_FACE_EAST, 1, true, { group: 'overlook' })
prop('gauge', [41.92, 7.5, -68], ROT_FACE_WEST, 1.4, true, { group: 'overlook' })
crate(38.0, DECK_Y, -71.0, { group: 'overlook' })
sign('PUMP H-1 OVERLOOK', 'plate', 41.96, 8.7, -68, ROT_FACE_WEST, 1)

// H. Pillar numbering on the narrow face toward the entry, and way-finding along the run to the lift.
for (const c of [1, 2, 3]) {
    for (let r = 0; r < PILLAR_ROWS.length; r++) {
        if ((r + c) % 2 === 1 && c !== 2) continue
        const p = pillarAt(c, r)
        sign(p.label, 'stencil', p.pos[0], 3.4, p.pos[2] + PHZ + 0.03, ROT_FACE_NORTH, 1.5)
    }
}
// Arrows facing south (seen while running north from the Heart) on the pillars of the x = 21 aisle.
for (const r of [1, 3, 5]) {
    const p = pillarAt(3, r)
    sign('< LIFT 2', 'arrow', p.pos[0] + PHX + 0.03, 2.6, p.pos[2], ROT_FACE_EAST, 1.2)
}
sign('LIFT 2 >', 'arrow', PILLAR_COLS[4] - PHX - 0.03, 2.6, PILLAR_ROWS[5], ROT_FACE_WEST, 1.2)
sign('DEPTH 0.6 M', 'plate', PILLAR_COLS[2] + PHX + 0.03, 1.6, PILLAR_ROWS[6], ROT_FACE_EAST, 1)
sign('DEPTH 0.6 M', 'plate', PILLAR_COLS[3] - PHX - 0.03, 1.6, PILLAR_ROWS[2], ROT_FACE_WEST, 1)

// I. Rubble: under the grates (what fell in with the rain) and at seeded pillar feet.
prop('rubble', [5.2, 0, 43.5], 0.4, 1.3, false)
prop('rubble', [9.1, 0, 40.2], 2.0, 0.9, false)
prop('rubble', [-22.3, 0, 21.6], 1.2, 1.4, false)
prop('rubble', [9.2, 0, -64.5], 0.2, 1.0, false)
for (const p of pillars) {
    if (rngProp() > 0.36) continue
    const side = rngProp() > 0.5 ? 1 : -1
    // Keep the hero aisle's walking line clear.
    const x = p.pos[0] + side * (PHX + 0.7 + rngProp() * 0.5)
    const z = p.pos[2] + jitter(2.4)
    if (Math.abs(x - HERO_X) < 3 || Math.abs(x - 21) < 2.5 || pointBlocked([x, 0.05, z])) continue
    prop('rubble', [x, 0, z], jitter(3.1), 0.6 + rngProp() * 0.7, false)
}

// ---------------------------------------------------------------------------------------------------------------
// Clutter: regions for GPU-instanced scatter. `density` is instances per square meter at the top tier; scale it by
// the tier. Kinds: 'flotsam' (planks, bottles, foam board, drifting on the surface), 'leaves' (storm litter under
// the grates), 'rubble' (concrete chips on the bed), 'drift' (a packed raft of debris against an obstacle).
const clutter = {
    seed: SEED ^ 0x0505,
    counts: { flotsam: 5200, leaves: 2600, rubble: 2400, drift: 1800 },
    regions: [
        { min: [-42, 0.55, -84], max: [42, 0.55, 84], kind: 'flotsam', density: 0.3 },
        { min: [-42, 0, -84], max: [42, 0, 84], kind: 'rubble', density: 0.12 },
        // Under each opening.
        ...grates.map((g) => ({
            min: [g.min[0] - 2, 0.55, g.min[1] - 2],
            max: [g.max[0] + 2, 0.55, g.max[1] + 2],
            kind: 'leaves',
            density: 5,
        })),
        { min: [1.5, 0, 36], max: [12.5, 0, 48], kind: 'rubble', density: 2.5 },
        // Rafts of debris packed against the south faces of the baffles and into the corners: the water creeps in
        // from the north drain and carries everything loose toward the sump.
        ...baffleSpec.map(([r, x0, x1]) => ({
            min: [x0, 0.55, PILLAR_ROWS[r] - 1.6],
            max: [x1, 0.55, PILLAR_ROWS[r] - 0.3],
            kind: 'drift',
            density: 9,
        })),
        { min: [-42, 0.55, 78], max: [-36, 0.55, 84], kind: 'drift', density: 6 },
        { min: [-3, 0.55, 80], max: [17, 0.55, 84], kind: 'drift', density: 3 },
        { min: [HX0 - 1, 0.55, -83], max: [HX1 + 1, 0.55, -78.4], kind: 'drift', density: 4 },
        { min: [36, 0.55, -84], max: [42, 0.55, -76], kind: 'drift', density: 6 },
        // Spalled concrete under the failing gate.
        { min: [GATE.x0, 0, -84], max: [GATE.x1, 0, -79], kind: 'rubble', density: 3 },
    ],
}

// ---------------------------------------------------------------------------------------------------------------
// Set-piece actors, doors, spawn, enemies

const heart = {
    pos: [HEART.x, HEART.y, -84],
    normal: [0, 0, 1],
    radius: HEART.radius,
    depth: HEART.depth,
    // The square hole in the wall; the kit fills square-to-circle with the collar.
    opening: { min: [HX0, HY0, -86], max: [HX1, HY1, -84] },
    // Three cores on a triangle inside the portal: the red eyes of the pump, embers once it stops.
    cores: [
        [HEART.x, 13.2, -87],
        [HEART.x - 4.2, 6.6, -87],
        [HEART.x + 4.2, 6.6, -87],
    ],
    coreRadius: 1.1,
}

const gate = {
    id: 'gate-2',
    solid: 'gate-leaf',
    min: [GATE.x0, GATE.y0, -86],
    max: [GATE.x1, GATE.y1, -84],
    center: [(GATE.x0 + GATE.x1) / 2, (GATE.y0 + GATE.y1) / 2, -84],
    normal: [0, 0, 1],
    // The bore runs the length of the hall toward the entry, fanning east across the aisles.
    surgeDir: norm([0.22, 0, 1]),
    headM: 9,
    boreHeightM: 7,
    // The water draws back toward the gate for drawBackS before the bore forms: with the 140 m run to the lift at
    // about 4.7 m/s (sprint in water), a 5.2 m/s bore arrives a few seconds after the player does.
    drawBackS: 6,
    boreSpeedMps: 5.2,
    // Water level the hall settles at after the surge: over the gallery deck, under the lift's top stop.
    floodLevel: 7.5,
}

const lift = {
    id: 'lift-2',
    // Center of the moving platform at rest; `size` is the platform box. `travel` is the deck TOP height at the
    // bottom and top stops; `stops` adds the gallery level.
    pos: [(LIFT.x0 + LIFT.x1) / 2, LIFT.deckTopY - 0.15, LIFT_Z],
    size: [LIFT.x1 - LIFT.x0 - 0.9, 0.3, LIFT.z1 - LIFT.z0 - 0.9],
    travel: [LIFT.deckTopY, 25],
    stops: [LIFT.deckTopY, DECK_Y, 25],
    speedMps: 1.6,
    shaft: { min: [LIFT.x0, 0, LIFT.z0], max: [LIFT.x1, 24, LIFT.z1] },
    boardFrom: [LIFT_FOOT_X, 0, LIFT_Z],
    exit: { zone: 'dawn', note: 'TODO-P3: the top stop opens onto the sea wall' },
}

const doors = [
    {
        id: 'door-entry',
        kind: 'opening',
        min: [DOOR.x0, DOOR.y0, 84],
        max: [DOOR.x1, DOOR.y1, 86],
        normal: [0, 0, -1],
        to: 'gallery',
    },
    // Dressing only: a locked steel door in the east wall on landing A.
    { id: 'door-valve-room', kind: 'locked', min: [41.9, 6, 61.9], max: [42, 8.3, 63.1], normal: [-1, 0, 0], to: null },
    {
        id: 'door-lift-gate',
        kind: 'lift-gate',
        min: [LIFT.x0, LIFT.deckTopY, LIFT_Z - 1.5],
        max: [LIFT.x0 + 0.1, LIFT.deckTopY + 2.2, LIFT_Z + 1.5],
        normal: [-1, 0, 0],
        to: 'lift-2',
    },
]

const spawn = { pos: [HERO_X, DECK_Y, 82.2], yaw: 0 }

// The places the three minutes hang on (src/game/director.js).
const arc = {
    revealZ: spawn.pos[2] - 1, // a step from the door toward the landing's rail
    stairY: DECK_Y - 0.6, // feet below this have started down the stair
    floorY: 1.5, // ... and below this they are on the hall floor
    galleryY: DECK_Y - 2.5, // feet above this are up on the catwalks, where the lift's gallery stop is
    sagFromZ: 60, // the lamps start to sag at the foot of the stair
    turnZ: -50, // the pump stops when the player is this far down the hall: under the last rain shaft,
    // thirty meters from the pump, which fills the view from there
}

// Five Lamplighters. Every waypoint is on the aisle/gap lattice, so every leg is clear of the pillars. Loops close
// from the last point back to the first. `phase` is the fraction of the loop already flown at t = 0.
const enemies = [
    {
        id: 'lamplighter-1',
        kind: 'lamplighter',
        note: 'the first one you see: it hangs in the entry rain shaft, then circles the skiff',
        path: [
            [7, 6.5, 42],
            [7, 5, 63],
            [-7, 5.5, 63],
            [-7, 6, 42],
            [-7, 4.5, 21],
            [7, 5, 21],
        ],
        speed: 2.4,
    },
    {
        id: 'lamplighter-2',
        kind: 'lamplighter',
        note: 'keeps the island: crosses the mid shaft above the checkpoint',
        path: [
            [7, 5, 0],
            [7, 6, -21],
            [-7, 5, -21],
            [-7, 4, 0],
        ],
        speed: 2.0,
    },
    {
        id: 'lamplighter-3',
        kind: 'lamplighter',
        note: 'the Heart guard: sweeps the last two rows and the far shaft',
        path: [
            [-21, 6, -63],
            [-7, 7.5, -63],
            [7, 7.5, -63],
            [21, 6, -63],
            [21, 5, -42],
            [7, 4.5, -42],
            [-7, 4.5, -42],
            [-21, 5, -42],
        ],
        speed: 2.8,
    },
    {
        id: 'lamplighter-4',
        kind: 'lamplighter',
        note: 'the long west patrol: down the wall aisle, back under the west shaft',
        path: [
            [-35, 7, 63],
            [-35, 6, 21],
            [-35, 5, -21],
            [-21, 4.5, -21],
            [-21, 6, 0],
            [-21, 6.5, 21],
            [-21, 7, 42],
            [-21, 7, 63],
        ],
        speed: 3.2,
    },
    {
        id: 'lamplighter-5',
        kind: 'lamplighter',
        note: 'watches the gallery at eye level with anyone walking it',
        path: [
            [33, 8, 21],
            [33, 7.5, -21],
            [21, 6, -21],
            [21, 5, 0],
            [21, 6, 21],
        ],
        speed: 2.6,
    },
].map((e) => ({ ...e, loop: true, phase: 0, zone: 'hall' }))

// ---------------------------------------------------------------------------------------------------------------
// Zones, triggers, route

const zones = [
    {
        name: 'hall',
        min: [-42, 0, -84],
        max: [42, 22, 84],
        // Art direction, act 4: thin base haze so the far wall survives, a dense ground layer that dissolves the
        // pillar feet. sigma per meter.
        fog: { sigma: 0.006, groundSigma: 0.035, groundScaleM: 2.5, tint: [0.92, 0.96, 1.0], maxOpacity: 0.9 },
        exposure: -0.7,
        reverb: { seconds: 8, wet: 0.6, preDelayMs: 45 },
        ambient: [0.012, 0.016, 0.022],
        connections: [
            { to: 'gallery', at: [HERO_X, DECK_Y, 84], via: 'door-entry' },
            { to: 'dawn', at: [lift.pos[0], 25, lift.pos[2]], via: 'lift-2' },
        ],
    },
    // TODO-P3: everything below is a coarse placeholder box with connection points; detail them in phase 3.
    {
        name: 'gallery',
        todo: 'TODO-P3',
        min: [-14, 4, 86],
        max: [28, 15, 142],
        fog: { sigma: 0.035, groundSigma: 0.02, groundScaleM: 1.5, tint: [0.85, 1.0, 0.95], maxOpacity: 0.9 },
        exposure: -0.3,
        reverb: { seconds: 2.6, wet: 0.4, preDelayMs: 15 },
        ambient: [0.008, 0.02, 0.018],
        connections: [
            { to: 'hall', at: [HERO_X, DECK_Y, 86], via: 'door-entry' },
            { to: 'descent', at: [HERO_X, DECK_Y, 142] },
        ],
    },
    {
        name: 'descent',
        todo: 'TODO-P3',
        min: [-4, 4, 142],
        max: [18, 40, 204],
        fog: { sigma: 0.02, groundSigma: 0, groundScaleM: 1, tint: [1.0, 0.9, 0.8], maxOpacity: 0.9 },
        exposure: -0.5,
        reverb: { seconds: 1.8, wet: 0.35, preDelayMs: 10 },
        ambient: [0.02, 0.012, 0.006],
        connections: [
            { to: 'gallery', at: [HERO_X, DECK_Y, 142] },
            { to: 'spillway', at: [HERO_X, 36, 204] },
        ],
    },
    {
        name: 'spillway',
        todo: 'TODO-P3',
        min: [-70, 30, 204],
        max: [84, 70, 330],
        fog: { sigma: 0.015, groundSigma: 0, groundScaleM: 1, tint: [0.85, 0.92, 1.0], maxOpacity: 0.9 },
        exposure: -1.0,
        reverb: { seconds: 0.6, wet: 0.1, preDelayMs: 0 },
        ambient: [0.01, 0.016, 0.026],
        connections: [{ to: 'descent', at: [HERO_X, 36, 204] }],
        start: { pos: [HERO_X, 36, 316], yaw: 0 },
    },
    {
        name: 'dawn',
        todo: 'TODO-P3',
        note: 'placed beyond the spillway on +Z as a stand-in; the lift ride is the cut between the two',
        min: [-70, 30, 340],
        max: [84, 70, 440],
        fog: { sigma: 0.004, groundSigma: 0.02, groundScaleM: 4, tint: [1.0, 0.9, 0.82], maxOpacity: 0.85 },
        exposure: 0.3,
        reverb: { seconds: 0.5, wet: 0.08, preDelayMs: 0 },
        ambient: [0.16, 0.14, 0.15],
        connections: [{ to: 'hall', at: [lift.pos[0], 36, 390], via: 'lift-2' }],
    },
]

const triggers = [
    { id: 'trig-hall-enter', kind: 'zone', min: [DOOR.x0, 6, 83], max: [DOOR.x1, 9, 86], zone: 'hall' },
    // The reveal: stepping to the rail. The director answers with a lightning strike and opens the reverb.
    { id: 'trig-hall-reveal', kind: 'beat', min: [-3, 6, 78], max: [17, 9, 81.5], beat: 'reveal' },
    { id: 'trig-stair-foot', kind: 'objective', min: [18, 0, 66], max: [27, 3, 73.2], text: 'Reach the Heart pump' },
    { id: 'trig-first-lamplighter', kind: 'ambush', min: [1.1, 0, 49], max: [12.9, 4, 70], enemy: 'lamplighter-1' },
    { id: 'trig-shaft-entry', kind: 'beat', min: [3, 0, 38], max: [11, 4, 46], beat: 'rain-shaft' },
    {
        id: 'trig-island',
        kind: 'checkpoint',
        min: [ISLAND.x0, 0.9, ISLAND.z0],
        max: [ISLAND.x1, 4, ISLAND.z1],
        respawn: { pos: [HERO_X, ISLAND.top, -21], yaw: 0 },
    },
    {
        id: 'trig-heart-approach',
        kind: 'objective',
        min: [-12.9, 0, -70],
        max: [26.9, 6, -56],
        text: 'Destroy the three cores',
    },
    { id: 'trig-heart-arena', kind: 'beat', min: [-12.9, 0, -84], max: [26.9, 8, -56], beat: 'heart-wakes' },
    // Fired by the director when the third core dies, not by position; the box is where the bore is born.
    { id: 'trig-gate-burst', kind: 'setpiece', min: [GATE.x0, 0, -84], max: [GATE.x1, 11, -76], gate: 'gate-2' },
    { id: 'trig-run-half', kind: 'beat', min: [15.1, 0, -4], max: [26.9, 4, 4], beat: 'run-half' },
    { id: 'trig-lift-board', kind: 'lift', min: [LIFT.x0, 0.6, LIFT.z0], max: [LIFT.x1, 4, LIFT.z1], lift: 'lift-2' },
    { id: 'trig-overlook', kind: 'beat', min: [35, 6, -72], max: [42, 9, -64], beat: 'overlook' },
]

// The intended route as a polyline of foot positions: door, rail, stair, wade the hero aisle under the first
// shaft, cross the island, stand before the Heart, then the run back up the x = 21 aisle to the lift (about 120 m).
// Each flight is walked along its nosing line, so its low end sits one riser above the level it lands on.
const ISLAND_N_FOOT = r4(ISLAND.z1 + islandSteps.lengthM)
const ISLAND_S_FOOT = r4(ISLAND.z0 - islandSteps.lengthM)
const path = [
    [HERO_X, DECK_Y, 82.2],
    [HERO_X, DECK_Y, 79],
    [15.5, DECK_Y, 81],
    [17, DECK_Y, 81],
    [MID_X0, 3 + flightA.riseM, 81],
    [STAIR_X, 3, 80],
    [STAIR_X, 3, 78],
    [STAIR_X, flightB.riseM, STAIR_FOOT_Z],
    [STAIR_X, 0, 69],
    [21, 0, 63],
    [HERO_X, 0, 63],
    [HERO_X, 0, 42],
    [HERO_X, 0, 10.5],
    [HERO_X, islandSteps.riseM, ISLAND_N_FOOT],
    [HERO_X, ISLAND.top, ISLAND.z1],
    [HERO_X, ISLAND.top, ISLAND.z0],
    [HERO_X, islandSteps.riseM, ISLAND_S_FOOT],
    [HERO_X, 0, -52.5],
    [HERO_X, 0, -73],
    [10, 0, -63],
    [21, 0, -63],
    [21, 0, 0],
    [21, 0, 42],
    [LIFT_FOOT_X, liftSteps.riseM, LIFT_Z],
    [LIFT.x0, LIFT.deckTopY, LIFT_Z],
    [lift.pos[0], LIFT.deckTopY, LIFT_Z],
].map((p) => v3(p[0], p[1], p[2]))

// ---------------------------------------------------------------------------------------------------------------

export const layout = {
    seed: SEED,
    hall: HALL,
    solids,
    pillars,
    grates,
    lamps,
    rails,
    pipes,
    cables,
    props,
    clutter,
    heart,
    gate,
    lift,
    doors,
    spawn,
    arc,
    enemies,
    zones,
    triggers,
    path,
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers (pure)

function insideBox(p, min, max) {
    return (
        p[0] > min[0] + EPS &&
        p[0] < max[0] - EPS &&
        p[1] > min[1] + EPS &&
        p[1] < max[1] - EPS &&
        p[2] > min[2] + EPS &&
        p[2] < max[2] - EPS
    )
}

// The solid whose interior holds p, or null. A point exactly on a surface is not inside.
export function pointInSolid(p) {
    for (const s of solids) if (insideBox(p, s.min, s.max)) return s
    return null
}

export function pillarBox(pillar) {
    const [x, y, z] = pillar.pos
    const [sx, sy, sz] = pillar.size
    return { min: [x - sx / 2, y, z - sz / 2], max: [x + sx / 2, y + sy, z + sz / 2] }
}

export function pointInPillar(p) {
    for (const pl of pillars) {
        if (Math.abs(p[0] - pl.pos[0]) < PHX - EPS && Math.abs(p[2] - pl.pos[2]) < PHZ - EPS && p[1] > 0 && p[1] < 22) {
            return pl
        }
    }
    return null
}

// Anything solid at p: a solid, a pillar, or null.
export function pointBlocked(p) {
    return pointInSolid(p) || pointInPillar(p)
}

// The zone whose box holds p (boundaries inclusive); the hall wins ties. Null outside every zone.
export function zoneAt(p) {
    for (const z of zones) {
        if (
            p[0] >= z.min[0] &&
            p[0] <= z.max[0] &&
            p[1] >= z.min[1] &&
            p[1] <= z.max[1] &&
            p[2] >= z.min[2] &&
            p[2] <= z.max[2]
        ) {
            return z
        }
    }
    return null
}

// Height of the highest walkable top at (x, z) that is at or below `fromY` (plus a step), or null over a void.
// Handy for dropping props and for a first player controller. Ignores the moving lift platform.
export function groundAt(x, z, fromY = 22) {
    let best = null
    for (const s of solids) {
        if (s.kind === 'ceiling' || s.kind === 'wall' || s.dynamic) continue
        if (x < s.min[0] || x > s.max[0] || z < s.min[2] || z > s.max[2]) continue
        if (s.max[1] <= fromY + 0.2 && (best === null || s.max[1] > best)) best = s.max[1]
    }
    return best
}

// True if (x, z) is under a ceiling opening: rain and storm light reach the floor here.
export function underOpening(x, z) {
    for (const g of grates) if (x > g.min[0] && x < g.max[0] && z > g.min[1] && z < g.max[1]) return g
    return null
}

function boxesOverlap(aMin, aMax, bMin, bMax) {
    for (let i = 0; i < 3; i++) if (aMin[i] >= bMax[i] - EPS || aMax[i] <= bMin[i] + EPS) return false
    return true
}

function sampleSegment(a, b, stepM, visit) {
    const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
    const n = Math.max(1, Math.ceil(d / stepM))
    for (let i = 0; i <= n; i++) {
        const t = i / n
        visit([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t])
    }
}

// Can you walk from the solid `fromId` down to the floor using only steps of at most `maxRiseM`? Surfaces connect
// when their footprints touch or overlap and their tops differ by no more than the rise.
export function stairRoute(fromId, maxRiseM = 0.2) {
    const walk = solids.filter((s) => ['floor', 'deck', 'step', 'plinth'].includes(s.kind) && !s.dynamic)
    const start = walk.find((s) => s.id === fromId)
    if (!start) return null
    const touch = (a, b) =>
        a.min[0] <= b.max[0] + 0.02 &&
        a.max[0] >= b.min[0] - 0.02 &&
        a.min[2] <= b.max[2] + 0.02 &&
        a.max[2] >= b.min[2] - 0.02
    const prev = new Map([[start.id, null]])
    const queue = [start]
    while (queue.length > 0) {
        const cur = queue.shift()
        if (cur.kind === 'floor') {
            const route = []
            for (let id = cur.id; id !== null; id = prev.get(id)) route.unshift(id)
            return route
        }
        for (const s of walk) {
            if (prev.has(s.id)) continue
            if (Math.abs(s.max[1] - cur.max[1]) > maxRiseM + 1e-4) continue
            if (!touch(cur, s)) continue
            prev.set(s.id, cur.id)
            queue.push(s)
        }
    }
    return null
}

export function countsByKind() {
    const tally = (list, key = 'kind') => {
        const out = {}
        for (const item of list) out[item[key]] = (out[item[key]] || 0) + 1
        return out
    }
    return {
        solids: tally(solids),
        lamps: tally(lamps),
        props: tally(props),
        pillars: pillars.length,
        grates: grates.length,
        rails: rails.length,
        pipes: pipes.length,
        cables: cables.length,
        enemies: enemies.length,
        triggers: triggers.length,
        zones: zones.length,
        pathPoints: path.length,
    }
}

// Returns a list of problems; empty means the level is sound.
export function validateLayout() {
    const problems = []
    const bad = (msg) => problems.push(msg)

    // Unique ids across everything that has one.
    const seen = new Map()
    const collections = { solids, pillars, grates, lamps, rails, pipes, cables, props, doors, enemies, triggers }
    for (const [name, list] of Object.entries(collections)) {
        for (const item of list) {
            if (typeof item.id !== 'string' || item.id.length === 0) bad(`${name}: an item has no id`)
            else if (seen.has(item.id)) bad(`duplicate id '${item.id}' in ${name} and ${seen.get(item.id)}`)
            else seen.set(item.id, name)
        }
    }

    // Boxes have min < max on every axis.
    const checkBox = (what, min, max) => {
        for (let i = 0; i < min.length; i++) {
            if (!(min[i] < max[i])) bad(`${what}: min is not below max on axis ${i} (${min[i]} vs ${max[i]})`)
        }
    }
    for (const s of solids) checkBox(`solid ${s.id}`, s.min, s.max)
    for (const g of grates) checkBox(`grate ${g.id}`, g.min, g.max)
    for (const z of zones) checkBox(`zone ${z.name}`, z.min, z.max)
    for (const t of triggers) checkBox(`trigger ${t.id}`, t.min, t.max)
    for (const d of doors) checkBox(`door ${d.id}`, d.min, d.max)
    for (const r of clutter.regions) {
        checkBox(`clutter region ${r.kind}`, [r.min[0], r.min[2]], [r.max[0], r.max[2]])
    }
    checkBox('gate', gate.min, gate.max)

    // Known vocabularies.
    const solidKinds = ['floor', 'ceiling', 'wall', 'deck', 'step', 'plinth', 'baffle', 'frame']
    const mats = ['concrete', 'concrete-wet', 'concrete-board', 'metal-painted', 'metal-rust', 'grating', 'hazard']
    for (const s of solids) {
        if (!solidKinds.includes(s.kind)) bad(`solid ${s.id}: unknown kind '${s.kind}'`)
        if (!mats.includes(s.mat)) bad(`solid ${s.id}: unknown mat '${s.mat}'`)
    }
    for (const p of props) if (!(p.kind in PROP_SIZE)) bad(`prop ${p.id}: unknown kind '${p.kind}'`)
    for (const p of pipes) if (!mats.includes(p.mat)) bad(`pipe ${p.id}: unknown mat '${p.mat}'`)

    // Pillars: the contract's grid, and clear of every solid.
    if (pillars.length !== 40) bad(`expected 40 pillars, found ${pillars.length}`)
    for (const pl of pillars) {
        const b = pillarBox(pl)
        for (const s of solids) {
            if (boxesOverlap(b.min, b.max, s.min, s.max)) bad(`pillar ${pl.id} overlaps solid ${s.id}`)
        }
    }

    // Openings: inside the hall, clear of pillar capitals, and actually open (no ceiling solid over their center).
    for (const g of grates) {
        const cx = (g.min[0] + g.max[0]) / 2
        const cz = (g.min[1] + g.max[1]) / 2
        if (pointInSolid([cx, 23, cz])) bad(`grate ${g.id}: the ceiling is not open at its center`)
        for (const pl of pillars) {
            const f = pl.capital
            const hit =
                g.min[0] < pl.pos[0] + PHX + f - EPS &&
                g.max[0] > pl.pos[0] - PHX - f + EPS &&
                g.min[1] < pl.pos[2] + PHZ + f - EPS &&
                g.max[1] > pl.pos[2] - PHZ - f + EPS
            if (hit) bad(`grate ${g.id} cuts the capital of ${pl.id}`)
        }
    }

    // Lamps: in open air, sane numbers.
    for (const l of lamps) {
        const hit = pointBlocked(l.pos)
        if (hit) bad(`lamp ${l.id} is inside ${hit.id}`)
        if (!(l.intensity > 0 && l.range > 0)) bad(`lamp ${l.id}: intensity and range must be positive`)
        if (l.color.length !== 3) bad(`lamp ${l.id}: color needs three channels`)
        if (l.zone === 'hall' && !insideBox(l.pos, [-42, 0, -84], [42, 22, 84])) bad(`lamp ${l.id} is outside the hall`)
    }
    const hallLamps = lamps.filter((l) => l.zone === 'hall').length
    if (hallLamps < 60 || hallLamps > 110) bad(`hall lamp count ${hallLamps} is outside 60..110`)

    // Props: not buried.
    for (const p of props) {
        const hit = pointBlocked([p.pos[0], p.pos[1] + 0.05, p.pos[2]])
        if (hit) bad(`prop ${p.id} (${p.kind}) is inside ${hit.id}`)
        if (p.kind === 'sign' && !p.text) bad(`sign ${p.id} has no text`)
    }
    if (props.length < 80 || props.length > 200) bad(`prop count ${props.length} is outside 80..200`)
    for (const p of props) {
        if (p.lamp && !lamps.some((l) => l.id === p.lamp)) bad(`prop ${p.id} names a missing lamp '${p.lamp}'`)
    }

    // The route: every point inside the hall, and the whole polyline walkable (feet and chest clear).
    for (let i = 0; i < path.length; i++) {
        const p = path[i]
        const inHall =
            p[0] >= -42 - EPS && p[0] <= 42 + EPS && p[1] >= -EPS && p[1] <= 22 && p[2] >= -84 - EPS && p[2] <= 84 + EPS
        if (!inHall) bad(`path point ${i} is outside the hall`)
        const hit = pointBlocked([p[0], p[1] + 0.03, p[2]])
        if (hit) bad(`path point ${i} is inside ${hit.id}`)
        if (i === 0) continue
        let reported = false
        sampleSegment(path[i - 1], p, 0.2, (q) => {
            if (reported) return
            const h = pointBlocked([q[0], q[1] + 0.03, q[2]]) || pointBlocked([q[0], q[1] + 1.2, q[2]])
            if (h) {
                bad(`path leg ${i - 1}-${i} passes through ${h.id} near [${q.map((v) => v.toFixed(2)).join(', ')}]`)
                reported = true
            }
        })
    }

    // Enemies: 4 to 6, flying 3..8 m up, every leg (and the closing leg) clear with a 1 m body radius.
    if (enemies.length < 4 || enemies.length > 6) bad(`enemy count ${enemies.length} is outside 4..6`)
    for (const e of enemies) {
        const n = e.path.length
        for (let i = 0; i < n; i++) {
            const a = e.path[i]
            const b = e.path[(i + 1) % n]
            if (a[1] < 3 || a[1] > 8) bad(`${e.id} waypoint ${i} is at y ${a[1]}, outside 3..8`)
            let reported = false
            sampleSegment(a, b, 0.5, (q) => {
                if (reported) return
                for (const o of [
                    [0, 0, 0],
                    [1, 0, 0],
                    [-1, 0, 0],
                    [0, 0, 1],
                    [0, 0, -1],
                    [0, -0.6, 0],
                    [0, 0.6, 0],
                ]) {
                    const h = pointBlocked([q[0] + o[0], q[1] + o[1], q[2] + o[2]])
                    if (h) {
                        bad(`${e.id} leg ${i} passes through ${h.id} near [${q.map((v) => v.toFixed(1)).join(', ')}]`)
                        reported = true
                        return
                    }
                }
            })
        }
    }

    // Stairs: a walkable way down from the entry landing and from the overlook, every rise at most 0.2 m.
    for (const from of ['deck-entry-landing', 'deck-overlook']) {
        if (!stairRoute(from, 0.2)) bad(`no stair route from ${from} to the floor with rise <= 0.2 m`)
    }
    // The decks the route relies on are joined at one level.
    const deckTop = (id) => solids.find((s) => s.id === id)?.max[1]
    for (const id of ['deck-entry-landing', 'deck-catwalk-north', 'deck-gallery', 'deck-overlook', 'deck-landing-a']) {
        if (deckTop(id) !== DECK_Y) bad(`${id} top is ${deckTop(id)}, expected ${DECK_Y}`)
    }

    // Spawn, heart, gate, lift, triggers.
    if (pointBlocked([spawn.pos[0], spawn.pos[1] + 0.9, spawn.pos[2]])) bad('spawn is inside something')
    if (groundAt(spawn.pos[0], spawn.pos[2], spawn.pos[1]) !== spawn.pos[1]) bad('spawn is not standing on a deck')
    for (const c of heart.cores) {
        if (pointInSolid(c)) bad(`heart core at [${c.join(', ')}] is inside a solid`)
        if (Math.hypot(c[0] - heart.pos[0], c[1] - heart.pos[1]) > heart.radius - 1) bad('heart core is off the portal')
    }
    if (!solids.some((s) => s.id === gate.solid && s.dynamic === 'gate')) bad('gate.solid does not name the gate leaf')
    for (const t of triggers) {
        if (t.enemy && !enemies.some((e) => e.id === t.enemy)) bad(`trigger ${t.id} names a missing enemy`)
    }
    if (!zones.some((z) => z.name === 'hall')) bad('no hall zone')
    for (const z of zones) {
        for (const c of z.connections) {
            if (!zones.some((o) => o.name === c.to)) bad(`zone ${z.name} connects to a missing zone '${c.to}'`)
        }
    }

    return problems
}
