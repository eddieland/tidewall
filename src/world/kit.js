// STUB: replaced by its owner in a later phase
//
// The kit is the set of reusable geometry builders (pillar, capital, pipe, grate, lamp). The blockout in
// world/build.js only needs unit primitives.

import * as THREE from 'three/webgpu'

export function unitBox() {
    return new THREE.BoxGeometry(1, 1, 1)
}
