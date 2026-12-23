// Collision for the hall: axis-aligned boxes in a uniform XZ grid, with a ray query and an overlap query.
//
// A box is { min: [x, y, z], max: [x, y, z], kind, ref, id, solidKind, dynamic, enabled }.
//   kind       what a bullet hits: 'concrete' | 'metal' | 'wood' | 'glass' | 'rubber' | 'core' | 'solid'
//   ref        whatever the builder attached (a layout solid, pillar or prop), or null
//   dynamic    true for a box that moves (the lift deck): never put in the grid, always tested
//   enabled    false removes the box from every query without rebuilding anything (a broken crate, the gate)
//
// Why a grid: the hall has about 500 boxes and weapons, enemies and particles all cast rays. Boxes that cover
// many cells (floor, walls, ceiling slabs) sit in a short list tested on every ray, so the grid stays small.

const CELL_M = 6
const LARGE_CELLS = 48

/**
 * @param {{ min: number[], max: number[], kind?: string, ref?: unknown }[]} boxes  min and max as [x, y, z]
 * @returns {{ boxes: object[], raycast: (origin, dir, maxDist?: number) => object | null }}
 */
export function createColliders(boxes) {
    const hit = { t: 0, point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 0, z: 0 }, kind: 'solid', ref: null, box: null }

    // Grid bounds from the static boxes, so the same code serves the hall and whatever zones P3 adds.
    let gx0 = Infinity
    let gz0 = Infinity
    let gx1 = -Infinity
    let gz1 = -Infinity
    for (const box of boxes) {
        if (box.dynamic) continue
        gx0 = Math.min(gx0, box.min[0])
        gz0 = Math.min(gz0, box.min[2])
        gx1 = Math.max(gx1, box.max[0])
        gz1 = Math.max(gz1, box.max[2])
    }
    if (!(gx1 > gx0) || !(gz1 > gz0)) {
        gx0 = gz0 = -1
        gx1 = gz1 = 1
    }
    const nx = Math.max(1, Math.ceil((gx1 - gx0) / CELL_M))
    const nz = Math.max(1, Math.ceil((gz1 - gz0) / CELL_M))
    const cells = Array.from({ length: nx * nz }, () => [])
    const always = [] // large and dynamic boxes
    const byId = new Map()
    let stamps = new Uint32Array(Math.max(64, boxes.length * 2))
    let stamp = 0

    const cellX = (x) => Math.min(nx - 1, Math.max(0, Math.floor((x - gx0) / CELL_M)))
    const cellZ = (z) => Math.min(nz - 1, Math.max(0, Math.floor((z - gz0) / CELL_M)))

    function insert(box, index) {
        box.index = index
        if (box.enabled === undefined) box.enabled = true
        if (box.id !== undefined) byId.set(box.id, box)
        const outside = box.min[0] < gx0 || box.max[0] > gx1 || box.min[2] < gz0 || box.max[2] > gz1
        const x0 = cellX(box.min[0])
        const x1 = cellX(box.max[0])
        const z0 = cellZ(box.min[2])
        const z1 = cellZ(box.max[2])
        if (box.dynamic || outside || (x1 - x0 + 1) * (z1 - z0 + 1) > LARGE_CELLS) {
            always.push(index)
            return
        }
        for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) cells[z * nx + x].push(index)
    }
    for (let i = 0; i < boxes.length; i++) insert(boxes[i], i)

    // Ray state shared by raycast and its box test, so the hot path allocates nothing.
    let ox = 0
    let oy = 0
    let oz = 0
    let dx = 0
    let dy = 0
    let dz = 0
    let best = 0
    let bestBox = null
    let bestAxis = 0

    function testBox(box) {
        if (!box.enabled) return
        const min = box.min
        const max = box.max
        let near = 0
        let far = best
        let axis = -1
        for (let a = 0; a < 3; a++) {
            const o = a === 0 ? ox : a === 1 ? oy : oz
            const d = a === 0 ? dx : a === 1 ? dy : dz
            if (d > -1e-9 && d < 1e-9) {
                if (o < min[a] || o > max[a]) return
                continue
            }
            const inv = 1 / d
            let t0 = (min[a] - o) * inv
            let t1 = (max[a] - o) * inv
            if (t0 > t1) {
                const swap = t0
                t0 = t1
                t1 = swap
            }
            if (t0 > near) {
                near = t0
                axis = a
            }
            if (t1 < far) far = t1
            if (near > far) return
        }
        // axis < 0 means the origin is inside the box: a shot fired from inside a prop passes out of it.
        if (axis < 0 || near <= 0 || near >= best) return
        best = near
        bestBox = box
        bestAxis = axis
    }

    /** origin and dir are { x, y, z } (dir normalized). The returned object is reused: copy what you keep. */
    function raycast(origin, dir, maxDist = Infinity) {
        ox = origin.x
        oy = origin.y
        oz = origin.z
        dx = dir.x
        dy = dir.y
        dz = dir.z
        best = maxDist
        bestBox = null
        for (let i = 0; i < always.length; i++) testBox(boxes[always[i]])

        // Clip the ray to the grid in XZ, then walk the cells it crosses (2D DDA).
        let tIn = 0
        let tOut = best
        let miss = false
        for (let a = 0; a < 2 && !miss; a++) {
            const o = a === 0 ? ox : oz
            const d = a === 0 ? dx : dz
            const lo = a === 0 ? gx0 : gz0
            const hi = a === 0 ? gx1 : gz1
            if (d > -1e-9 && d < 1e-9) {
                if (o < lo || o > hi) miss = true
                continue
            }
            let t0 = (lo - o) / d
            let t1 = (hi - o) / d
            if (t0 > t1) {
                const swap = t0
                t0 = t1
                t1 = swap
            }
            if (t0 > tIn) tIn = t0
            if (t1 < tOut) tOut = t1
            if (tIn > tOut) miss = true
        }
        if (!miss) {
            if (++stamp === 0xffffffff) {
                stamps.fill(0)
                stamp = 1
            }
            let ix = cellX(ox + dx * tIn)
            let iz = cellZ(oz + dz * tIn)
            const stepX = dx > 0 ? 1 : -1
            const stepZ = dz > 0 ? 1 : -1
            const flatX = dx > -1e-9 && dx < 1e-9
            const flatZ = dz > -1e-9 && dz < 1e-9
            const deltaX = flatX ? Infinity : Math.abs(CELL_M / dx)
            const deltaZ = flatZ ? Infinity : Math.abs(CELL_M / dz)
            let nextX = flatX ? Infinity : (gx0 + (ix + (dx > 0 ? 1 : 0)) * CELL_M - ox) / dx
            let nextZ = flatZ ? Infinity : (gz0 + (iz + (dz > 0 ? 1 : 0)) * CELL_M - oz) / dz
            for (;;) {
                const list = cells[iz * nx + ix]
                for (let i = 0; i < list.length; i++) {
                    const index = list[i]
                    if (stamps[index] === stamp) continue
                    stamps[index] = stamp
                    testBox(boxes[index])
                }
                const exit = nextX < nextZ ? nextX : nextZ
                // A hit before this cell's exit cannot be beaten by a box that only lives in later cells.
                if (best <= exit || exit > tOut) break
                if (nextX < nextZ) {
                    ix += stepX
                    if (ix < 0 || ix >= nx) break
                    nextX += deltaX
                } else {
                    iz += stepZ
                    if (iz < 0 || iz >= nz) break
                    nextZ += deltaZ
                }
            }
        }

        if (!bestBox) return null
        hit.t = best
        hit.point.x = ox + dx * best
        hit.point.y = oy + dy * best
        hit.point.z = oz + dz * best
        hit.normal.x = hit.normal.y = hit.normal.z = 0
        const d = bestAxis === 0 ? dx : bestAxis === 1 ? dy : dz
        if (bestAxis === 0) hit.normal.x = d > 0 ? -1 : 1
        else if (bestAxis === 1) hit.normal.y = d > 0 ? -1 : 1
        else hit.normal.z = d > 0 ? -1 : 1
        hit.kind = bestBox.kind ?? 'solid'
        hit.ref = bestBox.ref ?? null
        hit.box = bestBox
        return hit
    }

    /**
     * Every enabled box touching the AABB [min, max] (arrays), appended to `out` (cleared first). For the player
     * capsule and anything else that needs its neighbours. Returns out.
     */
    function overlap(min, max, out) {
        out.length = 0
        if (++stamp === 0xffffffff) {
            stamps.fill(0)
            stamp = 1
        }
        const touches = (box) =>
            box.enabled &&
            box.min[0] < max[0] &&
            box.max[0] > min[0] &&
            box.min[1] < max[1] &&
            box.max[1] > min[1] &&
            box.min[2] < max[2] &&
            box.max[2] > min[2]
        for (let i = 0; i < always.length; i++) {
            const box = boxes[always[i]]
            if (touches(box)) out.push(box)
        }
        if (max[0] < gx0 || min[0] > gx1 || max[2] < gz0 || min[2] > gz1) return out
        const x0 = cellX(min[0])
        const x1 = cellX(max[0])
        const z0 = cellZ(min[2])
        const z1 = cellZ(max[2])
        for (let z = z0; z <= z1; z++) {
            for (let x = x0; x <= x1; x++) {
                const list = cells[z * nx + x]
                for (let i = 0; i < list.length; i++) {
                    const index = list[i]
                    if (stamps[index] === stamp) continue
                    stamps[index] = stamp
                    if (touches(boxes[index])) out.push(boxes[index])
                }
            }
        }
        return out
    }

    /** Add a box after the fact (a spawned prop, a new zone). Returns the box. */
    function add(box) {
        boxes.push(box)
        if (boxes.length > stamps.length) {
            const grown = new Uint32Array(boxes.length * 2)
            grown.set(stamps)
            stamps = grown
        }
        insert(box, boxes.length - 1)
        return box
    }

    /** Switch a box (the object, or its id) in or out of every query. Cheap and reversible. */
    function setEnabled(boxOrId, on) {
        const box = typeof boxOrId === 'string' ? byId.get(boxOrId) : boxOrId
        if (box) box.enabled = on
        return box ?? null
    }

    return {
        boxes,
        raycast,
        overlap,
        add,
        setEnabled,
        get: (id) => byId.get(id) ?? null,
        grid: { cellM: CELL_M, nx, nz, min: [gx0, gz0], max: [gx1, gz1], always: always.length },
    }
}
