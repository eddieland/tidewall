// Dev harness for src/render/sky.js: an open wet plane, a few slabs for scale and two test balls (chrome and
// rough steel) that show what the sky environment gives a wet metal.
//
//   node tools/capture.mjs --shot default --only sky --query "dev=sky-preview&skyview=horizon" --out captures/dev/sky
//
//   skyview=horizon|up|zenith|dawn|balls   where the camera looks
//   skyt=30.03                             sim time (30.03 is inside the hero strike)
//   dawn=0..1  storm=0..1  indoor=0..1     passed to ctx.api.sky
//   strike=1.2                             force a strike at boot

import * as THREE from 'three/webgpu'

const VIEWS = {
    horizon: { pos: [0, 1.7, 0], look: [-6, 6.2, 20], fov: 62 },
    up: { pos: [0, 1.7, 0], look: [1.2, 30, 2.2], fov: 68 },
    zenith: { pos: [0, 1.7, 0], look: [0.3, 30, 0.4], fov: 30 },
    dawn: { pos: [0, 1.7, 0], look: [-9, 5.5, 20], fov: 58 },
    balls: { pos: [0, 1.5, 0], look: [0, 1.2, -6], fov: 40 },
}

const state = { key: null }

export const feature = {
    id: 'dev:sky-preview',
    label: 'Sky preview harness',
    describe: 'An open plane under the storm sky, for looking at src/render/sky.js alone',

    async init(ctx) {
        const params = ctx.params
        const view = VIEWS[params.get('skyview')] ?? VIEWS.horizon
        // Capture mode pins the camera to ctx.shot every frame, so the harness rewrites the shot it was given.
        if (ctx.shot) Object.assign(ctx.shot, view)
        ctx.camera.position.fromArray(view.pos)
        ctx.camera.lookAt(view.look[0], view.look[1], view.look[2])
        ctx.camera.fov = view.fov
        ctx.camera.updateProjectionMatrix()

        const t = Number.parseFloat(params.get('skyt') ?? '')
        if (Number.isFinite(t)) ctx.time.t = t
        const number = (name) => {
            const value = Number.parseFloat(params.get(name) ?? '')
            return Number.isFinite(value) ? value : null
        }
        if (number('dawn') !== null) ctx.api.sky?.setDawn?.(number('dawn'))
        if (number('storm') !== null) ctx.api.sky?.setStorm?.(number('storm'))
        ctx.api.sky?.setIndoor?.(number('indoor') ?? 0)
        if (number('strike') !== null) ctx.api.sky?.strike?.(number('strike'))

        const root = new THREE.Group()
        root.name = 'sky-preview-root'

        const ground = new THREE.Mesh(
            new THREE.PlaneGeometry(600, 600),
            new THREE.MeshStandardNodeMaterial({ color: 0x1a1d20, roughness: 0.12, metalness: 0 }),
        )
        ground.name = 'sky-preview-ground'
        ground.rotation.x = -Math.PI / 2
        root.add(ground)

        const slabMaterial = new THREE.MeshStandardNodeMaterial({ color: 0x4a4d50, roughness: 0.85 })
        const slabGeometry = new THREE.BoxGeometry(2.2, 22, 7)
        for (const [x, z] of [
            [-14, 24],
            [10, 34],
            [-30, 58],
            [26, 70],
        ]) {
            const slab = new THREE.Mesh(slabGeometry, slabMaterial)
            slab.name = 'sky-preview-slab'
            slab.position.set(x, 11, z)
            root.add(slab)
        }

        const ballGeometry = new THREE.SphereGeometry(0.6, 48, 24)
        const chrome = new THREE.Mesh(
            ballGeometry,
            new THREE.MeshStandardNodeMaterial({ color: 0xdddddd, roughness: 0.05, metalness: 1 }),
        )
        chrome.name = 'sky-preview-chrome'
        chrome.position.set(-0.9, 1.2, -6)
        const steel = new THREE.Mesh(
            ballGeometry,
            new THREE.MeshStandardNodeMaterial({ color: 0x9a9a9a, roughness: 0.45, metalness: 1 }),
        )
        steel.name = 'sky-preview-steel'
        steel.position.set(0.9, 1.2, -6)
        root.add(chrome, steel)

        // The storm glow and its flash, standing in for the shading feature's key light.
        const fill = new THREE.HemisphereLight(0x33445c, 0x05070a, 0.25)
        fill.name = 'sky-preview-fill'
        const key = new THREE.DirectionalLight(0xcfdaff, 0.05)
        key.name = 'sky-preview-key'
        key.position.copy(ctx.u.lightningDir.value).multiplyScalar(100)
        root.add(fill, key)
        state.key = key

        ctx.scene.add(root)
    },

    update(ctx) {
        if (state.key) state.key.intensity = 0.05 + 10 * ctx.u.lightning.value
    },
}
