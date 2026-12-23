// Dev harness for src/render/instancing.js (?dev=instancing-preview). Not part of the game.
//
// 24,000 posts with three LODs on a 300 m field, drawn through ctx.api.instancing.createBatch.
//
//   view=top (default)  cull once from the "player" pose, freeze the frustum, then look straight down with the
//                       LOD tint and the culled ghosts on: the picture shows the cull wedge and the LOD bands
//   view=plain          the player's own view, untinted: there must be no holes
//   path=compact        use the compaction + indirect draw path instead of the flag path
//   n=24000             instance count              shadow=1   the posts cast into the key light's shadow map
//
// The readout compares the GPU's answer (read back once) with the CPU reference.

import * as THREE from 'three/webgpu'

const FIELD_M = 300
const PLAYER = { pos: [20, 2.2, 138], look: [-15, 2, 0], fov: 40 }
const PLAIN = { pos: [24, 15, 166], look: [-12, 0, 40], fov: 50 }
const TOP = { pos: [0, 360, 1], look: [0, 0, 0], fov: 46 }

const look = new THREE.Vector3()

function pose(ctx, to) {
    // In a capture main.js pins the camera to ctx.shot every frame, so the shot is what has to move.
    if (ctx.shot) {
        ctx.shot.pos = to.pos
        ctx.shot.look = to.look
        ctx.shot.fov = to.fov
    }
    const camera = ctx.camera
    camera.position.fromArray(to.pos)
    camera.fov = to.fov
    camera.updateProjectionMatrix()
    camera.lookAt(look.fromArray(to.look))
    camera.updateMatrixWorld()
}

function post(radialSegments, heightSegments) {
    const geometry = new THREE.CylinderGeometry(0.5, 0.72, 5, radialSegments, heightSegments)
    geometry.translate(0, 2.5, 0)
    return geometry
}

/** The footprint of the player's frustum on the ground, out to `reachM`, for the top view. */
function wedge(camera, reachM) {
    const apex = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld)
    const ends = [-1, 1].map((x) => {
        const direction = new THREE.Vector3(x, 0, 0.5).unproject(camera).sub(apex).setY(0).normalize()
        return apex.clone().addScaledVector(direction, reachM).setY(6)
    })
    apex.setY(6)
    const lines = new THREE.LineSegments(
        new THREE.BufferGeometry().setFromPoints([apex, ends[0], apex, ends[1]]),
        new THREE.LineBasicNodeMaterial({ color: 0xffffff, depthTest: false, transparent: true }),
    )
    lines.name = 'instancing-preview-frustum'
    lines.renderOrder = 10
    lines.frustumCulled = false
    return lines
}

const state = { view: 'top', path: 'flags', lines: null, readout: null, check: null, checked: false, count: 0 }

const thousands = (value) => Math.round(value).toLocaleString('en-US')

function writeReadout(ctx) {
    const stats = ctx.api.instancing.stats
    if (!state.readout || !stats) return
    const lods = stats.perLod.map((n, k) => `LOD${k} ${thousands(n)}`).join(' · ')
    const check = state.check
        ? `GPU readback ${thousands(state.check.gpuVisible)} vs CPU ${thousands(state.check.cpuVisible)}` +
          ` · ${state.check.mismatched} mismatched of ${thousands(state.check.checked)}`
        : 'GPU readback pending'
    state.readout.textContent =
        `instancing preview · ${state.path} · ${stats.mode} · ${thousands(stats.instances)} instances` +
        `${stats.frozen ? ' · frustum frozen' : ''}\n` +
        `visible ${thousands(stats.visible)}   ${lods}\n` +
        `triangles ${thousands(stats.trianglesSubmitted)} of ${thousands(stats.trianglesUnculled)} unculled\n` +
        check
}

export const feature = {
    id: 'dev:instancing-preview',
    label: 'Instancing preview',
    describe: 'Dev harness: 24k instances, frozen cull wedge and LOD bands seen from above',

    async init(ctx) {
        state.view = ctx.params.get('view') === 'plain' ? 'plain' : 'top'
        state.path = ctx.params.get('path') === 'compact' ? 'compact' : 'flags'
        const asked = Number.parseInt(ctx.params.get('n') ?? '', 10)
        const side = Math.ceil(Math.sqrt(Number.isFinite(asked) && asked > 0 ? asked : 24_000))
        const count = side * side
        state.count = count

        let lit = false
        ctx.scene.traverse((object) => {
            if (object.isLight) lit = true
        })
        if (!lit) {
            const sun = new THREE.DirectionalLight(0xdfe9ff, 2.4)
            sun.name = 'instancing-preview-sun'
            sun.position.set(60, 120, 40)
            const sky = new THREE.HemisphereLight(0x9fb8d0, 0x2a2622, 1.2)
            sky.name = 'instancing-preview-sky'
            ctx.scene.add(sun, sky)
        }

        const ground = new THREE.Mesh(
            new THREE.PlaneGeometry(FIELD_M + 40, FIELD_M + 40).rotateX(-Math.PI / 2),
            ctx.api.surface({ name: 'instancing-preview-ground', color: 0x15181c, roughness: 0.95 }),
        )
        ground.name = 'instancing-preview-ground'
        ground.receiveShadow = true
        ctx.scene.add(ground)

        const random = ctx.rng('instancing-preview')
        const matrices = new Float32Array(count * 16)
        const matrix = new THREE.Matrix4()
        const position = new THREE.Vector3()
        const turn = new THREE.Quaternion()
        const scale = new THREE.Vector3()
        const up = new THREE.Vector3(0, 1, 0)
        const step = FIELD_M / side
        for (let i = 0; i < count; i++) {
            const column = i % side
            const row = Math.floor(i / side)
            position.set(
                (column + 0.2 + random() * 0.6) * step - FIELD_M / 2,
                0,
                (row + 0.2 + random() * 0.6) * step - FIELD_M / 2,
            )
            turn.setFromAxisAngle(up, random() * Math.PI * 2)
            const size = 0.85 + random() * 0.3
            scale.set(size, size * (0.8 + random() * 0.4), size)
            matrix.compose(position, turn, scale).toArray(matrices, i * 16)
        }

        const batch = ctx.api.instancing.createBatch({
            name: 'instancing-preview-posts',
            lods: [post(32, 8), post(12, 2), post(5, 1)],
            material: ctx.api.surface({ name: 'instancing-preview-post', color: 0x9a9d98, roughness: 0.7 }),
            matrices,
            radius: 2.7,
            castShadow: ctx.params.get('shadow') === '1',
            compact: state.path === 'compact',
        })
        ctx.scene.add(batch)

        // The wedge is drawn for the level player pose; the plain view then looks across the field from above.
        pose(ctx, PLAYER)
        state.lines = wedge(ctx.camera, FIELD_M * 1.1)
        state.lines.visible = false
        ctx.scene.add(state.lines)
        if (state.view === 'plain') pose(ctx, PLAIN)

        if (ctx.ui) {
            const readout = document.createElement('pre')
            readout.style.cssText =
                'position:absolute;left:12px;top:10px;margin:0;font:11px/1.45 ui-monospace,Menlo,monospace;' +
                'color:#e8eef4;background:rgba(8,12,16,0.72);padding:6px 9px;border-radius:4px;white-space:pre'
            ctx.ui.append(readout)
            state.readout = readout
        }
    },

    update(ctx) {
        const frame = ctx.time.frame
        const instancing = ctx.api.instancing
        if (frame === 2 && state.view === 'top') {
            // The instancing feature culled from the player pose on frames 1 and 2; hold that and fly out.
            instancing.freeze?.(true)
            instancing.setDebug?.(1, true)
            state.lines.visible = true
            pose(ctx, TOP)
        }
        if (frame === 4 && !state.checked && typeof instancing.verify === 'function') {
            state.checked = true
            void instancing
                .verify()
                .then((result) => {
                    state.check = result
                    console.info(`[instancing-preview] ${JSON.stringify(result)}`)
                    writeReadout(ctx)
                })
                .catch((error) => console.info('[instancing-preview] verify failed', error))
        }
        if (frame % 3 === 0) writeReadout(ctx)
    },
}
