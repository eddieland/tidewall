// STUB: replaced by its owner in a later phase
//
// Axis-aligned boxes and a ray query over them, enough for the blockout.

/**
 * @param {{ min: number[], max: number[], kind?: string, ref?: unknown }[]} boxes  min and max as [x, y, z]
 * @returns {{ boxes: object[], raycast: (origin, dir, maxDist?: number) => object | null }}
 */
export function createColliders(boxes) {
    const hit = { t: 0, point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 0, z: 0 }, kind: 'solid', ref: null }
    const axes = ['x', 'y', 'z']

    /** origin and dir are { x, y, z } (dir normalized). The returned object is reused: copy what you keep. */
    function raycast(origin, dir, maxDist = Infinity) {
        let best = maxDist
        let bestBox = null
        let bestAxis = 0
        for (let b = 0; b < boxes.length; b++) {
            const box = boxes[b]
            let near = 0
            let far = best
            let axis = 0
            for (let a = 0; a < 3; a++) {
                const inv = 1 / dir[axes[a]]
                let t0 = (box.min[a] - origin[axes[a]]) * inv
                let t1 = (box.max[a] - origin[axes[a]]) * inv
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
            }
            if (near <= far && near > 0 && near < best) {
                best = near
                bestBox = box
                bestAxis = axis
            }
        }
        if (!bestBox) return null
        hit.t = best
        hit.point.x = origin.x + dir.x * best
        hit.point.y = origin.y + dir.y * best
        hit.point.z = origin.z + dir.z * best
        hit.normal.x = hit.normal.y = hit.normal.z = 0
        hit.normal[axes[bestAxis]] = dir[axes[bestAxis]] > 0 ? -1 : 1
        hit.kind = bestBox.kind ?? 'solid'
        hit.ref = bestBox.ref ?? null
        return hit
    }

    return { boxes, raycast }
}
