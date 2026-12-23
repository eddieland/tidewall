// Preview harness for src/sim/particles.js: fires every burst kind in front of the shot camera at a known time.
//
//   node tools/capture.mjs --shot hall-wade --only shading,world,particles --query "dev=particles-preview" --frames 14
//   &pk=sparks   only one kind, centered and bigger        &pn=400   particle count for it
//   &pat=0.1     seconds after the shot's start time at which the bursts fire (default: first frame)

import * as THREE from 'three/webgpu'

const KINDS = ['sparks', 'debris', 'splash', 'dust', 'embers']
const COUNTS = { sparks: 320, debris: 90, splash: 220, dust: 40, embers: 120 }

const forward = new THREE.Vector3()
const right = new THREE.Vector3()
const pos = new THREE.Vector3()
const dir = new THREE.Vector3()
const up = new THREE.Vector3(0, 1, 0)

let fired = false
let fireAt = 0

export const feature = {
    id: 'dev:particles-preview',
    label: 'Particles preview',
    describe: 'Dev harness: fires every particle burst kind in front of the camera',

    async init(ctx) {
        fired = false
        fireAt = ctx.time.t + (Number.parseFloat(ctx.params.get('pat') ?? '') || 0)
    },

    update(ctx) {
        if (fired || ctx.time.t < fireAt) return
        fired = true
        const camera = ctx.camera
        camera.getWorldDirection(forward)
        forward.y = 0
        forward.normalize()
        right.crossVectors(forward, up).normalize()
        const only = ctx.params.get('pk')
        const water = ctx.u.waterLevel.value
        const burst = ctx.api.particles.burst

        if (only) {
            const n = Number.parseInt(ctx.params.get('pn') ?? '', 10) || COUNTS[only] || 200
            pos.copy(camera.position).addScaledVector(forward, 3.2)
            if (only === 'splash') pos.y = water
            else if (only === 'debris' || only === 'dust') pos.y = water + 1.1
            else pos.y = camera.position.y + 0.25
            dir.copy(forward).multiplyScalar(-0.55).addScaledVector(right, 0.75).addScaledVector(up, 0.5)
            if (only === 'splash' || only === 'dust' || only === 'embers') dir.copy(up)
            burst(only, pos, dir, n)
            return
        }
        for (let k = 0; k < KINDS.length; k++) {
            const kind = KINDS[k]
            pos.copy(camera.position)
                .addScaledVector(forward, 4.6)
                .addScaledVector(right, (k - 2) * 1.7)
            pos.y =
                kind === 'splash'
                    ? water
                    : kind === 'sparks' || kind === 'embers'
                      ? camera.position.y + 0.3
                      : water + 1.2
            dir.copy(forward).multiplyScalar(-0.5).addScaledVector(up, 0.8)
            if (kind === 'sparks') dir.addScaledVector(right, 0.9)
            if (kind === 'splash' || kind === 'dust') dir.copy(up)
            burst(kind, pos, dir, COUNTS[kind])
        }
    },
}
