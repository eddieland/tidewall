// STUB: replaced by its owner in a later phase
//
// A free-fly camera: click the canvas for pointer lock, mouse to look, WASD to move, Shift to sprint, Q and E
// for down and up. No collision, no body.

import * as THREE from 'three/webgpu'

const SPEED_M_S = 9
const SPRINT = 4
const LOOK_RAD_PER_PX = 0.0022

const euler = new THREE.Euler(0, 0, 0, 'YXZ')
const move = new THREE.Vector3()

export const feature = {
    id: 'player',
    label: 'Player',
    describe: 'First-person movement; the stub is a free-fly camera',

    async init(ctx) {
        // A capture pins the camera to its shot; nothing to control.
        if (ctx.capture) return
        ctx.canvas.addEventListener('click', () => ctx.input.requestLock())
        ctx.toast('Click to look around. WASD move, Shift sprint, Q/E down/up.', 'info')
    },

    update(ctx, dt) {
        if (ctx.capture) return
        const { input, camera } = ctx

        if (input.lookX !== 0 || input.lookY !== 0) {
            euler.setFromQuaternion(camera.quaternion)
            euler.y -= input.lookX * LOOK_RAD_PER_PX
            euler.x = Math.max(-1.55, Math.min(1.55, euler.x - input.lookY * LOOK_RAD_PER_PX))
            euler.z = 0
            camera.quaternion.setFromEuler(euler)
        }

        move.set(
            (input.down('KeyD') ? 1 : 0) - (input.down('KeyA') ? 1 : 0),
            0,
            (input.down('KeyS') ? 1 : 0) - (input.down('KeyW') ? 1 : 0),
        )
        const lift = (input.down('KeyE') ? 1 : 0) - (input.down('KeyQ') ? 1 : 0)
        if (move.lengthSq() === 0 && lift === 0) return
        const sprint = input.down('ShiftLeft') || input.down('ShiftRight') ? SPRINT : 1
        move.normalize().applyQuaternion(camera.quaternion)
        move.y += lift
        camera.position.addScaledVector(move, SPEED_M_S * sprint * dt)
    },
}
