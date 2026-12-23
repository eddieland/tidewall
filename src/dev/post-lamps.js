// Dev harness for the post chain (?dev=post-lamps): turns the gray-box blockout into a night scene with hot
// emissive lamp lenses in the contract's light units (20 to 60), so bloom, halation, the streak and the tone
// curve can be judged before the real shading, materials and volumetrics exist. Not part of the game.

import * as THREE from 'three/webgpu'

import { readVec3 } from '../core/context.js'

const LENS = { sodium: 46, cyan: 30, tube: 22, red: 26, beacon: 60 }
const MAX_POINT_LIGHTS = 8

export const feature = {
    id: 'dev:post-lamps',
    label: 'Post preview lamps',
    describe: 'Preview harness: a night blockout with hot lamps for judging the post chain',

    async init(ctx) {
        const lamps = ctx.layout?.lamps ?? []
        ctx.scene.background = new THREE.Color(0x020406)

        // The stub's daylight rig becomes a faint storm ambience. Lights are dimmed, never added or removed... except
        // the preview's own pool lights below, which exist only in this harness and are created during init.
        ctx.scene.traverse((object) => {
            if (!object.isLight) return
            if (object.isDirectionalLight) object.intensity = 0.14
            else if (object.isHemisphereLight) object.intensity = 0.3
        })
        ctx.scene.traverse((object) => {
            if (object.name === 'world-lamps') object.visible = false
        })

        const root = new THREE.Group()
        root.name = 'post-lamps'
        const matrix = new THREE.Matrix4()
        const at = new THREE.Vector3()
        const lensGeometry = new THREE.SphereGeometry(0.24, 16, 10)

        for (const kind of Object.keys(LENS)) {
            const group = lamps.filter((lamp) => lamp.kind === kind)
            if (group.length === 0) continue
            const color = new THREE.Color().fromArray(group[0].color ?? [1, 0.5, 0.2])
            const material = new THREE.MeshBasicNodeMaterial()
            material.name = `post-lamps-${kind}`
            material.color.copy(color).multiplyScalar(LENS[kind])
            const mesh = new THREE.InstancedMesh(lensGeometry, material, group.length)
            mesh.name = `post-lamps-${kind}`
            mesh.frustumCulled = false
            for (let i = 0; i < group.length; i++) {
                matrix.makeTranslation(readVec3(group[i].pos, at))
                mesh.setMatrixAt(i, matrix)
            }
            root.add(mesh)
        }

        // Pools of light under the lamps nearest the camera, so there are lit surfaces around reference white.
        const eye = ctx.camera.position
        const nearest = lamps
            .filter((lamp) => lamp.kind === 'sodium' || lamp.kind === 'cyan')
            .map((lamp) => ({ lamp, d: readVec3(lamp.pos, at).distanceTo(eye) }))
            .sort((a, b) => a.d - b.d)
            .slice(0, MAX_POINT_LIGHTS)
        for (const { lamp } of nearest) {
            const light = new THREE.PointLight(
                new THREE.Color().fromArray(lamp.color),
                30 * (lamp.intensity ?? 1),
                26,
                2,
            )
            light.name = `post-lamps-pool-${lamp.id}`
            readVec3(lamp.pos, light.position)
            light.position.y -= 0.4
            root.add(light)
        }

        ctx.scene.add(root)
    },
}
