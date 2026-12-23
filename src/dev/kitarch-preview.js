// Preview harness for src/world/kit.js (the architectural kit). Not part of the game.
//
//   node tools/capture.mjs --shot default --only none --tier ultra --size 640x360 --out captures/dev/kitarch \
//        --query "dev=kitarch-preview&view=close" --suffix -close
//
// ?view=close    one LOD0 pillar at eye level under raking light       ?view=lods    the four LODs side by side
// ?view=lod01 | lod12 | lod23   a finer and a coarser LOD side by side at their recommended switch distance
// ?view=heart    the pump portal in its wall, from 34 m                ?view=parts   grate panel and lift
// ?view=hall     every layout solid, the forty pillars (LOD by distance), the heart, grates and lift, from the
//                door: the Heart is 166 m away, which is the far check for its silhouette
//
// It brings its own plain lights and materials so it does not depend on shading, materials or post.

import * as THREE from 'three/webgpu'

import { makeKit, PILLAR_LOD_DISTANCES_M } from '../world/kit.js'

function setCamera(ctx, pos, look, fov) {
    // In a capture main.js pins the camera to ctx.shot every frame, so the harness moves the shot itself.
    if (ctx.shot) {
        ctx.shot.pos = pos
        ctx.shot.look = look
        ctx.shot.fov = fov
    }
    ctx.camera.position.set(pos[0], pos[1], pos[2])
    ctx.camera.lookAt(look[0], look[1], look[2])
    ctx.camera.fov = fov
    ctx.camera.updateProjectionMatrix()
}

function mesh(name, geometry, material, parent, x = 0, y = 0, z = 0) {
    const m = new THREE.Mesh(geometry, material)
    m.name = name
    m.position.set(x, y, z)
    m.frustumCulled = false
    parent.add(m)
    return m
}

export const feature = {
    id: 'dev:kitarch-preview',
    label: 'Kit preview (architecture)',
    describe: 'Preview harness for the pillar, solids, grate, heart and lift geometry',

    async init(ctx) {
        const view = ctx.params.get('view') ?? 'close'
        const kit = makeKit(ctx)
        const root = new THREE.Group()
        root.name = 'kitarch-preview'

        const concrete = new THREE.MeshStandardNodeMaterial({ color: 0x9a9c98, roughness: 0.88, metalness: 0 })
        concrete.name = 'kitarch-concrete'
        concrete.vertexColors = true
        const steel = new THREE.MeshStandardNodeMaterial({ color: 0x59636b, roughness: 0.5, metalness: 0.7 })
        steel.name = 'kitarch-steel'
        steel.vertexColors = true
        const rust = new THREE.MeshStandardNodeMaterial({ color: 0x6b4a36, roughness: 0.65, metalness: 0.5 })
        rust.name = 'kitarch-rust'
        rust.vertexColors = true
        const glow = new THREE.MeshStandardNodeMaterial({ color: 0x1a0503, roughness: 0.4 })
        glow.name = 'kitarch-glow'
        glow.emissive.set(0xff2a12)
        glow.emissiveIntensity = 6

        // The storm key rakes down the faces, as it will in the hall; a warm lamp gives the second direction.
        const dir = ctx.u.lightningDir.value
        const key = new THREE.DirectionalLight(0xcfe0ff, view === 'hall' ? 1.6 : 3.2)
        key.name = 'kitarch-key'
        key.position.copy(dir).multiplyScalar(60)
        key.target.name = 'kitarch-key-target'
        const fill = new THREE.HemisphereLight(0x6f8fa8, 0x2a2420, view === 'hall' ? 0.5 : 0.35)
        fill.name = 'kitarch-fill'
        const lamp = new THREE.PointLight(0xffa24a, 60, 40, 2)
        lamp.name = 'kitarch-lamp'
        root.add(key, key.target, fill, lamp)

        const addPillar = (name, lod, variant, x, z, capital = 1.4) =>
            mesh(name, kit.pillar({ variant, capital }).lods[lod], concrete, root, x, 0, z)

        if (view === 'close') {
            addPillar('kitarch-pillar-close', 0, 1, 0, 0)
            lamp.position.set(1.6, 0.8, 9)
            lamp.intensity = 9
            setCamera(ctx, [4.6, 1.65, 6.4], [0.6, 2.3, 2.2], 55)
        } else if (view === 'corner') {
            addPillar('kitarch-pillar-corner', 0, 1, 0, 0)
            lamp.position.set(9, 6, 9)
            lamp.intensity = 220
            setCamera(ctx, [7.5, 1.65, 9.5], [0, 13.5, 0], 75)
        } else if (view === 'lods') {
            for (let lod = 0; lod < 4; lod++) addPillar(`kitarch-pillar-lod${lod}`, lod, 1, lod * 7 - 10.5, 0)
            lamp.position.set(0, 2, 9)
            lamp.intensity = 120
            setCamera(ctx, [0, 1.65, 17], [0, 5.5, 0], 58.7)
        } else if (/^lod\d\d$/.test(view)) {
            const a = Number(view[3])
            const b = Number(view[4])
            const d = PILLAR_LOD_DISTANCES_M[a] ?? 14
            addPillar(`kitarch-pillar-lod${a}`, a, 1, -d * 0.2, -d)
            addPillar(`kitarch-pillar-lod${b}`, b, 1, d * 0.2, -d)
            lamp.position.set(0, 2, -d + 6)
            lamp.intensity = 80
            setCamera(ctx, [0, 1.65, 0], [0, 1.65 + d * 0.22, -d], 58.7)
        } else if (view === 'parts') {
            const grate = kit.gratePanel({ size: [8, 8] })
            mesh('kitarch-grate', grate, steel, root, -5, 5.5, 0).rotation.x = 0.35
            const lift = kit.lift({ size: [7.1, 0.3, 7.1] })
            mesh('kitarch-lift-platform', lift.platform, steel, root, 5, 0.75, 0)
            mesh('kitarch-lift-frame', lift.frame, rust, root, 5, 0.75, 0)
            const slab = { id: 'kitarch-ground', kind: 'deck', min: [-14, -0.4, -8], max: [14, 0, 8], zone: 'dev' }
            const ground = kit.solid(slab)
            mesh('kitarch-ground', ground, concrete, root)
            lamp.position.set(0, 3, 7)
            setCamera(ctx, [-1, 2.4, 13], [0.5, 2.6, 0], 55)
        } else {
            // heart and hall share the real layout around the portal.
            const layout = ctx.layout
            const hp = layout.heart.pos
            const solids = new THREE.Group()
            solids.name = 'kitarch-solids'
            for (const s of layout.solids) {
                if (view === 'heart' && s.max[2] > -60) continue
                const metal = /^(metal|hazard|grating)/.test(s.mat ?? '')
                mesh(`kitarch-${s.id}`, kit.solid(s), metal ? rust : concrete, solids)
            }
            root.add(solids)
            const heart = kit.heart(layout.heart)
            mesh('kitarch-heart-ring', heart.ring, steel, root, hp[0], hp[1], hp[2])
            mesh('kitarch-heart-vanes', heart.vanes, rust, root, hp[0], hp[1], hp[2])
            mesh('kitarch-heart-hub', heart.hub, steel, root, hp[0], hp[1], hp[2])
            layout.heart.cores.forEach((c, i) => {
                mesh(`kitarch-heart-core-glow-${i}`, heart.coreGlow, glow, root, c[0], c[1], c[2])
                mesh(`kitarch-heart-core-cage-${i}`, heart.coreCage, steel, root, c[0], c[1], c[2])
            })
            if (view === 'heart') {
                lamp.position.set(hp[0] - 9, 5, hp[2] + 14)
                lamp.intensity = 500
                lamp.distance = 60
                setCamera(ctx, [hp[0] + 9, 2.2, hp[2] + 33], [hp[0] - 0.5, hp[1] + 0.5, hp[2]], 50)
            } else {
                const eye = ctx.camera.position
                for (const p of layout.pillars) {
                    const d = Math.hypot(p.pos[0] - eye.x, p.pos[2] - eye.z)
                    const [d0, d1, d2] = PILLAR_LOD_DISTANCES_M
                    const lod = d < d0 ? 0 : d < d1 ? 1 : d < d2 ? 2 : 3
                    addPillar(`kitarch-${p.id}`, lod, p.variant, p.pos[0], p.pos[2], p.capital)
                }
                for (const g of layout.grates) {
                    const w = g.max[0] - g.min[0]
                    const d = g.max[1] - g.min[1]
                    const geometry = kit.gratePanel({ size: [w, d] })
                    const gx = (g.min[0] + g.max[0]) / 2
                    const gz = (g.min[1] + g.max[1]) / 2
                    mesh(`kitarch-${g.id}`, geometry, steel, root, gx, g.y + 0.6, gz)
                }
                const lift = kit.lift({ size: layout.lift.size })
                const lp = layout.lift.pos
                mesh('kitarch-lift-platform', lift.platform, steel, root, lp[0], lp[1], lp[2])
                mesh('kitarch-lift-frame', lift.frame, rust, root, lp[0], lp[1], lp[2])
                lamp.position.set(hp[0], 6, hp[2] + 20)
                lamp.intensity = 900
                lamp.distance = 90
                ctx.scene.fog = new THREE.FogExp2(0x0b1218, 0.0075)
            }
        }

        ctx.scene.add(root)
        console.info('[kitarch] triangles', JSON.stringify(kit.stats))
    },
}
