// Hero shots for capture and photo mode: { name, pos, look, fov, t, note }, and `beat` for a posed moment.
// `fov` is vertical, in degrees, on a 16:9 frame. `t` is sim seconds (ctx.time.t) at which to take the frame.
// The hall's rule (research/art-direction.md): one-point perspective down the hero aisle at x = 7, three depth
// layers, a scale cue in every wide, a reflection under every lamp, and most of the frame left dark.
//
// Timing contracts the shots rely on:
//   - the sky flashes for t in [29.9, 30.3]; the hero strike starts at 29.86 and its main stroke peaks at 30.04
//     (sky.js: offset 0.14 + rise 0.04), so 'hall-lightning' is taken at t = 30.06; no other shot sits in a flash
//   - lamplighter-1 starts its loop (phase 0) at path[0] = [7, 6.5, 42], inside the entry rain shaft, so the
//     'hall-lamplighter' frame at t = 0 finds it there

import { layout, pointBlocked } from './layout.js'

const EYE = 1.65
const DECK = 6

export const shots = [
    {
        name: 'hall-entry',
        zone: 'hall',
        pos: [7, DECK + EYE, 79.3],
        look: [7, 4.0, -84],
        fov: 58.7,
        t: 6,
        note:
            'THE REVEAL. One-point perspective from the landing edge down the hero aisle, verticals parallel. ' +
            'Foreground: the 1.1 m handrail as a dark bar across the bottom tenth (the scale cue), black water ' +
            'with lamp streaks in the lower third. Slab pillars step lighter row by row into the mist on ' +
            'both sides; three veils of rain and storm light fall through the ceiling at 40 m, 105 m and 145 m; ' +
            'sodium lamps alternate left and right, each with a streak in the black water; the Heart portal ' +
            'glows red at the vanishing point, 166 m away. Fails if scale does not read or the pillars merge.',
    },
    {
        name: 'hall-wade',
        zone: 'hall',
        pos: [5.0, 0.95, 53],
        look: [7.0, 1.7, 36],
        fov: 58.7,
        t: 6,
        note:
            'Crouched knee-deep between two pillars, nearly level, looking into the first light shaft 7 m ahead. ' +
            'Rain streaks lit only inside the shaft, water and splash rings in the lower third, rubble and ' +
            'leaves under the opening. One order of reading: the shaft, the Heart, one sodium pool.',
    },
    {
        name: 'hall-shaft',
        zone: 'hall',
        pos: [7, EYE, 44.6],
        look: [7.5, 22, 41.2],
        fov: 68,
        t: 6,
        note:
            'Straight up the rain shaft at the grate: the bright opening with its bars, rain converging toward ' +
            'the lens, the coffer beams and flared pillar capitals around the frame, fog glowing in the shaft. ' +
            'The opening is the only clipped white in the frame.',
    },
    {
        name: 'hall-pillar-close',
        zone: 'hall',
        pos: [8.3, 1.0, 38.0],
        look: [12.4, 1.5, 31.6],
        fov: 32.3,
        t: 6,
        note:
            'Material detail from 8 m, nearly level: the west face of pillar D6 under its sodium lamp (3.2 m up, ' +
            'upper-left third). Board-marked wet concrete, water-level stains, the conduit, the waterline and ' +
            'tide band across the lower third, the warm reflection streak filling the bottom, one cool edge ' +
            'from the entry shaft on the left. Must not read as plastic or as a flat texture.',
    },
    {
        name: 'hall-water-low',
        zone: 'hall',
        pos: [7.0, 0.85, 14],
        look: [7.0, 1.9, -21],
        fov: 38,
        t: 6,
        note:
            'Camera 0.3 m above the water, looking through the 4 m gap in the wave baffles to the plinth island ' +
            'under its rain shaft. The water fills the lower third: ripples, long reflections of the island ' +
            'lamps and the cyan markers, floating debris packed against the baffle. Water must read as water, ' +
            'neither a mirror sheet nor oil.',
    },
    {
        name: 'hall-heart',
        zone: 'hall',
        pos: [7.0, EYE, -45],
        look: [7, 8.6, -84],
        fov: 58.7,
        t: 6,
        note:
            'The Heart from the approach: framed by the last baffle gate and two pillars, the far rain shaft ' +
            'falling between the camera and the 16 m portal. Red lamps ring the collar, two warm floods rake its ' +
            'relief from below, the hazard-striped sump rim and inspection screens give scale, the three cores ' +
            'glow inside. Symmetric, heavy, altar-like.',
    },
    {
        name: 'hall-catwalk',
        zone: 'hall',
        pos: [40.5, DECK + EYE, 56],
        look: [39.2, 6.6, -40],
        fov: 45.7,
        t: 6,
        note:
            'Along the side gallery: grating deck and handrail receding 120 m with a cyan strip every 7.5 m, the ' +
            'lift frame and its amber beacon at mid distance, the east wall with its pipe run on the left, the ' +
            'hall falling away into fog on the right with sodium pools below.',
    },
    {
        name: 'hall-camp',
        zone: 'hall',
        pos: [5.6, DECK + 1.5, 83.0],
        look: [-1.4, 6.7, 80.6],
        fov: 45.7,
        t: 6,
        note:
            'The work camp on the entry landing: stacked crates under a tarp, barrels, a cable spool, two glass ' +
            'wind screens, gauges on the wall, one hanging sodium lamp as the only key light. Behind it the ' +
            'rail and the dark hall. Someone was here an hour ago.',
    },
    {
        name: 'hall-lamplighter',
        zone: 'hall',
        pos: [4.6, EYE, 60.5],
        look: [7, 6.3, 42],
        fov: 32.3,
        t: 0,
        note:
            'Toward lamplighter-1 at its first waypoint [7, 6.5, 42], hanging in the entry rain shaft 19 m away: ' +
            'a dark wet silhouette backlit by the shaft, rim light, its one eye the brightest point, its ' +
            'searchlight cone cutting the rain and landing on the water. Fails if it reads mid-gray.',
    },
    {
        name: 'hall-overview',
        zone: 'hall',
        pos: [-38, 19, 80],
        look: [10, 1, -28],
        fov: 58.7,
        t: 6,
        note:
            'High free-camera overview from the north-west corner under the ceiling: the whole 5 by 8 grid of ' +
            'slabs in black water, four rain shafts and the lift shaft as columns of light, warm lamp pools ' +
            'scattered with dark between, the cyan line of the gallery on the far wall, the Heart at the end.',
    },
    {
        name: 'hall-lightning',
        zone: 'hall',
        pos: [-5, 0.9, -8.5],
        look: [-6, 28, 52],
        fov: 68,
        t: 30.06,
        note:
            'A lightning frame (the sky flashes for t in [29.9, 30.3]). Low in the water at mid floor, tilted 25 ' +
            'degrees up the hall: a grate opening, the coffers and the capitals in the upper half, the nearest ' +
            'pillar a full-height dark slab on the left third, pillars as black slabs against lit mist, the cold ' +
            'reflection column in the lower fifth. ' +
            'The sodium lamps look small and orange for this one frame.',
    },
    {
        name: 'hall-lift',
        zone: 'hall',
        pos: [34.5, 0.9 + EYE, 42],
        look: [4, 4.5, -30],
        fov: 58.7,
        t: 6,
        note:
            'From the lift platform looking back down the hall on the diagonal: the lift frame posts dark in the ' +
            'foreground with rain falling through the shaft overhead, pillars stacking across the frame, the ' +
            'island under its shaft at mid distance, the red of the Heart far left. This is the view the surge ' +
            'arrives in.',
    },
    // --- The three minutes (src/game/director.js). `beat` poses the hall: dark, burst, bore, ride or dawn. ---
    {
        name: 'turn-dark',
        zone: 'hall',
        beat: 'dark',
        pos: [7, 0.2 + EYE, -50],
        look: [7, 6.5, -84],
        fov: 58.7,
        t: 6,
        note:
            'THE SECOND BEFORE. Thirty meters from the pump, which has stopped: every lamp in the hall is out, ' +
            'the water has run back and stands at the ankles, the storm comes down the last shaft in front of ' +
            'the black mouth of the pump, the cores are three red embers, and the Lamplighters hold pale beams ' +
            'on it. Lit by the shaft and by the lamp in your hand, and by nothing else.',
    },
    {
        name: 'turn-burst',
        zone: 'hall',
        beat: 'burst',
        pos: [7, 0.2 + EYE, -50],
        look: [7, 6.5, -84],
        fov: 58.7,
        t: 6,
        note:
            'THE OUTFALL GIVES WAY, a second and a third in: the vanes are gone from the ring, a jet of white ' +
            'water stands out of the mouth of the pump in the lightning, the bore is a pale line across the ' +
            'whole width of the hall under it. The one frame the piece is for.',
    },
    {
        name: 'run-bore',
        zone: 'hall',
        beat: 'bore',
        boreZ: 16,
        pos: [21, 0.25 + EYE, 31],
        look: [7, 2.4, 6],
        fov: 68,
        t: 6,
        note:
            'Over the shoulder on the run to the lift: the bore fifteen meters behind, a lit wall of foam and ' +
            'spray as high as a door coming out of a hall that is black behind it, the lamps overhead still ' +
            'burning for another second. Fails if the wave does not read as higher than a person.',
    },
    {
        name: 'ride-up',
        zone: 'hall',
        beat: 'ride',
        liftTopY: 11,
        pos: [33, 11 + EYE, 43.5],
        look: [8, 3, 4],
        fov: 68,
        t: 6,
        note:
            'On the lift, ten meters up and climbing: the cage rail across the bottom of the frame, the hall ' +
            'below filled with moving black water to the capitals of the pillars, the last lamps around the ' +
            'shaft, rain coming down through the opening overhead.',
    },
    {
        name: 'dawn',
        zone: 'roof',
        beat: 'dawn',
        pos: [34.2, 25 + EYE, 42.4],
        look: [34.2 - 42, 25 + EYE + 5, 42.4 + 90],
        fov: 58.7,
        t: 6,
        note:
            'THE END. Out through the roof on the lift: the storm breaking over the sea, first light low on the ' +
            'horizon, the roof of the hall wet underfoot. After three minutes of sodium and black, a frame with ' +
            'a sky in it.',
    },
]

export function shotByName(name) {
    return shots.find((s) => s.name === name) || null
}

// Returns a list of problems: unique names, cameras in open air inside their zone, a real view direction.
export function validateShots() {
    const problems = []
    const names = new Set()
    const { min, max } = layout.hall
    for (const s of shots) {
        if (names.has(s.name)) problems.push(`duplicate shot name '${s.name}'`)
        names.add(s.name)
        const hit = pointBlocked(s.pos)
        if (hit) problems.push(`shot ${s.name}: the camera is inside ${hit.id}`)
        for (let i = 0; i < 3 && s.zone === 'hall'; i++) {
            const outside = s.pos[i] <= min[i] || s.pos[i] >= max[i]
            if (outside) problems.push(`shot ${s.name}: the camera is outside the hall`)
        }
        const d = Math.hypot(s.look[0] - s.pos[0], s.look[1] - s.pos[1], s.look[2] - s.pos[2])
        if (d < 1) problems.push(`shot ${s.name}: look target is on top of the camera`)
        // lookAt with a world-up vector degenerates when the view is vertical.
        const horizontal = Math.hypot(s.look[0] - s.pos[0], s.look[2] - s.pos[2])
        if (horizontal < 0.5) problems.push(`shot ${s.name}: view is vertical, lookAt will be unstable`)
        if (!(s.fov >= 10 && s.fov <= 100)) problems.push(`shot ${s.name}: fov ${s.fov} is out of range`)
        if (typeof s.note !== 'string' || s.note.length < 20) problems.push(`shot ${s.name}: needs a critic note`)
    }
    return problems
}
