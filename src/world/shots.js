// Hero shots for capture and photo mode: { name, pos, look, fov, t, note }.
// `fov` is vertical, in degrees, on a 16:9 frame. `t` is sim seconds (ctx.time.t) at which to take the frame.
// The hall's rule (research/art-direction.md): one-point perspective down the hero aisle at x = 7, three depth
// layers, a scale cue in every wide, a reflection under every lamp, and most of the frame left dark.
//
// Timing contracts the shots rely on:
//   - the sky flashes for t in [29.9, 30.3] ('hall-lightning' is taken at t = 30.0); no other shot sits in a flash
//   - lamplighter-1 starts its loop (phase 0) at path[0] = [7, 6.5, 42], inside the entry rain shaft, so the
//     'hall-lamplighter' frame at t = 0 finds it there

import { layout, pointBlocked } from './layout.js'

const EYE = 1.65
const DECK = 6

export const shots = [
    {
        name: 'hall-entry',
        zone: 'hall',
        pos: [7, DECK + EYE, 82.4],
        look: [7, 8.2, -84],
        fov: 58.7,
        t: 6,
        note:
            'THE REVEAL. One-point perspective from the door down the hero aisle. Foreground: the dark landing ' +
            'edge and its 1.1 m handrail (the scale cue). Slab pillars step lighter row by row into the mist on ' +
            'both sides; three veils of rain and storm light fall through the ceiling at 40 m, 105 m and 145 m; ' +
            'sodium lamps alternate left and right, each with a streak in the black water; the Heart portal ' +
            'glows red at the vanishing point, 166 m away. Fails if scale does not read or the pillars merge.',
    },
    {
        name: 'hall-wade',
        zone: 'hall',
        pos: [5.6, EYE, 53],
        look: [7.6, 5.0, 36],
        fov: 58.7,
        t: 6,
        note:
            'Knee-deep between two pillars, looking into the first light shaft 7 m ahead. Rain streaks lit only ' +
            'inside the shaft, splash rings on the water, rubble and leaves under the opening, the wet pillar ' +
            'flanks catching cold rim light, a warm sodium pool beyond on the right.',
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
        pos: [10.3, EYE, 36.8],
        look: [12.9, 2.9, 32.3],
        fov: 32.3,
        t: 6,
        note:
            'Material detail: the west face of pillar D6 under its sodium lamp (3.2 m up). Board-marked wet ' +
            'concrete, water-level stains, drips, a painted stencil, the conduit, the tide line where the ' +
            'pillar meets the water with its warm reflection streak. Must not read as plastic or as a flat texture.',
    },
    {
        name: 'hall-water-low',
        zone: 'hall',
        pos: [7.2, 0.85, 14],
        look: [6.9, 1.9, -21],
        fov: 45.7,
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
        pos: [7.6, EYE, -45],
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
        pos: [-7, EYE, -2],
        look: [1.5, 9.5, 60],
        fov: 68,
        t: 30.0,
        note:
            'A lightning frame (the sky flashes for t in [29.9, 30.3]). Looking back up the hall from mid floor: ' +
            'every opening blazes blue-white at once, hard shafts through the fog, the coffered ceiling and all ' +
            'the capitals revealed, pillars as black slabs against lit mist, the water a sheet of cold glints. ' +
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
        for (let i = 0; i < 3; i++) {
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
