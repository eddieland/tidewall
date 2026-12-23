// Dirty gauge and panel glass: glass (world mapped, static panes) and glass-local (panes that move or break).
//
// Cheap transparency: one alpha-blended layer, no refraction and no transmission pass. Opacity is the Fresnel
// term plus dirt, so a pane is nearly invisible head-on, turns into a mirror-dark sheet at a glancing angle, and
// the dust, drip runs and a wiped arc are what you actually see at 2 m. Lamps behind it still bloom through.
//
// Cost: 3 texture taps (the shared paint-wear tile, reused as dust and runs) and one blend. The handful of
// panes in the level overdraw a few percent of the frame at most.

import { float, mix, normalView, positionViewDirection, smoothstep, vec3 } from 'three/tsl'

import { makeSurface, mappingSpace, tiles, triplanar } from './metal.mat.js'

function glass(ctx, name, space) {
    const map = mappingSpace(space)
    const t = triplanar(tiles(ctx).paint, map, 1 / 1.3, 0.19).toVar()

    const facing = positionViewDirection.dot(normalView).abs().saturate()
    const fresnel = facing.oneMinus().pow(5).mul(0.96).add(0.04)

    // Dust lies in patches; condensation runs have cut clean channels through it (the tile's rust runs, reused).
    const dustField = smoothstep(0.3, 0.75, t.b)
    const runs = smoothstep(0.25, 0.7, t.g)
    const dust = dustField.mul(runs.mul(0.75).oneMinus()).mul(0.7).add(t.a.sub(0.6).abs().mul(0.25))
    const film = dust.saturate()

    const tint = vec3(0.012, 0.024, 0.02)
    const dirt = vec3(0.17, 0.155, 0.13)

    return makeSurface(
        ctx,
        {
            name,
            color: mix(tint, dirt, film),
            roughness: mix(float(0.05), float(0.65), film),
            metalness: 0,
            opacity: fresnel.mul(0.9).add(film.mul(0.62)).add(0.1).saturate(),
            transparent: true,
            wet: 0.5,
            space,
        },
        (material) => {
            // Blended panes must not hide what is drawn after them.
            material.depthWrite = false
        },
    )
}

export function register(ctx, add) {
    add('glass', glass(ctx, 'glass', 'world'))
    add('glass-local', glass(ctx, 'glass-local', 'local'))
}
