// STUB: replaced by its owner in a later phase

import * as THREE from 'three/webgpu'

export const feature = {
    id: 'shading',
    label: 'Shading and light grid',
    describe: 'The fixed light set, the baked light grid for bounce light, and the surface material all others use',
    // Keeps the default ctx.api.surface. The light set is fixed here and never changes after boot (NOTES.md D4).
    async init(ctx) {
        const key = new THREE.DirectionalLight(0xbfd8ff, 2.2)
        key.name = 'key-light'
        key.position.set(30, 60, 40)
        key.target.name = 'key-light-target'
        key.target.position.set(0, 0, 0)
        ctx.scene.add(key, key.target)

        const fill = new THREE.HemisphereLight(0x9fc4d8, 0x3a2f26, 1.1)
        fill.name = 'fill-light'
        ctx.scene.add(fill)
    },
}
