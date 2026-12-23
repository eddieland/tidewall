// Preview harness for the concrete family (?dev=matconcrete-preview&view=close|mid|far|floor|wet|board|round).
// A pillar-sized slab, a round column, three walls and a floor under one raking sodium lamp and a cool key, so
// the materials can be judged without the level. Not part of the game.

import * as THREE from 'three/webgpu'

const VIEWS = {
    close: { pos: [2.5, 1.65, 2.4], look: [1.1, 1.75, 0.3], fov: 50 },
    macro: { pos: [1.75, 1.5, 0.9], look: [1.1, 1.45, 0.3], fov: 45 },
    mid: { pos: [9, 1.65, 8], look: [0.5, 5.5, 0], fov: 60 },
    far: { pos: [24, 1.65, 30], look: [0, 8, -6], fov: 55 },
    floor: { pos: [5, 1.65, 6], look: [3, 0, 2.5], fov: 55 },
    wet: { pos: [-4, 1.65, 4], look: [-10, 2.2, -2], fov: 55 },
    board: { pos: [-2, 1.65, -6], look: [-3.5, 2.2, -12], fov: 50 },
    round: { pos: [9.5, 1.65, -0.5], look: [6, 2.4, -4], fov: 50 },
}

export const feature = {
    id: 'dev:matconcrete-preview',
    label: 'Concrete preview',
    describe: 'Dev harness: the concrete family on pillar-sized slabs',

    async init(ctx) {
        const get = (name) => ctx.api.materials?.get?.(name) ?? new THREE.MeshStandardNodeMaterial({ color: 0x808080 })
        const root = new THREE.Group()
        root.name = 'matconcrete-preview'

        const box = (name, size, pos, material) => {
            const mesh = new THREE.Mesh(new THREE.BoxGeometry(size[0], size[1], size[2]), material)
            mesh.name = name
            mesh.position.set(pos[0], pos[1], pos[2])
            root.add(mesh)
            return mesh
        }
        box('matconcrete-floor', [70, 1, 70], [0, -0.5, 0], get('concrete-floor'))
        box('matconcrete-pillar', [2.2, 22, 7], [0, 11, 0], get('concrete'))
        box('matconcrete-wall-board', [44, 22, 1], [0, 11, -12.5], get('concrete-board'))
        box('matconcrete-wall-wet', [1, 22, 30], [-10.5, 11, 0], get('concrete-wet'))
        box('matconcrete-wall-far', [1, 22, 60], [-22, 11, 0], get('concrete'))
        const column = new THREE.Mesh(new THREE.CylinderGeometry(1.5, 1.5, 22, 48, 1), get('concrete'))
        column.name = 'matconcrete-column'
        column.position.set(6, 11, -4)
        root.add(column)
        const chunk = new THREE.Mesh(new THREE.DodecahedronGeometry(0.45, 1), get('concrete-debris'))
        chunk.name = 'matconcrete-chunk'
        chunk.position.set(3.2, 0.35, 3.4)
        chunk.rotation.set(0.4, 0.7, 0.2)
        root.add(chunk)
        ctx.scene.add(root)

        // Lights exist only when the harness runs alone; with the shading feature loaded its fixed set is used.
        if (!ctx.features?.get?.('shading') || ctx.features.get('shading').state !== 'ok') {
            const lamp = new THREE.PointLight(0xffb060, 26, 30, 2)
            lamp.name = 'matconcrete-sodium'
            lamp.position.set(1.75, 3.2, 1.2)
            const lamp2 = new THREE.PointLight(0xffb060, 60, 40, 2)
            lamp2.name = 'matconcrete-sodium-2'
            lamp2.position.set(-6, 4.5, -9)
            const key = new THREE.DirectionalLight(0xa8c8ff, 2.2)
            key.name = 'matconcrete-key'
            key.position.set(14, 30, 22)
            key.target.name = 'matconcrete-key-target'
            const fill = new THREE.HemisphereLight(0x8fa8c0, 0x2a2622, 0.8)
            fill.name = 'matconcrete-fill'
            ctx.scene.add(lamp, lamp2, key, key.target, fill)
        }

        const view = VIEWS[ctx.params.get('view') ?? 'close'] ?? VIEWS.close
        if (ctx.shot) {
            // The capture loop pins the camera to ctx.shot every frame: repoint the in-memory copy.
            ctx.shot.pos = view.pos
            ctx.shot.look = view.look
            ctx.shot.fov = view.fov
        } else {
            ctx.camera.position.set(view.pos[0], view.pos[1], view.pos[2])
            ctx.camera.lookAt(view.look[0], view.look[1], view.look[2])
        }
    },
}
