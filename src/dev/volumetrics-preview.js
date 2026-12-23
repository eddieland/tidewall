// Preview harness for src/render/volumetrics.js (?dev=volumetrics-preview, with --off post or a stub post).
// A minimal pipeline: scene pass -> ctx.api.volumetrics.build() -> composite -> tone map. Not part of the game.
//
//   gain=0.05     multiply the scene color (the gray-box blockout is far brighter than the real hall)
//   flash=0.6     hold ctx.u.lightning at this value
//   beams=1       add two test searchlights and a flashlight through addLight
//   fogonly=1     show the fog buffer alone (in-scatter over black)
//   expo=1.5      exposure before the tone map
//   vp=a:1,b:2    set ctx.api.volumetrics.params.a/.b (uniform values)

import { pass, renderOutput, vec4 } from 'three/tsl'
import * as THREE from 'three/webgpu'

const number = (params, key, fallback) => {
    const value = Number.parseFloat(params.get(key) ?? '')
    return Number.isFinite(value) ? value : fallback
}

export const feature = {
    id: 'dev:volumetrics-preview',
    label: 'Volumetrics preview',
    describe: 'Dev harness: scene pass + fog composite + tone map',

    async init(ctx) {
        const build = ctx.api.volumetrics?.build
        if (typeof build !== 'function') throw new Error('ctx.api.volumetrics.build is not published')
        const { renderer, scene, camera, params } = ctx

        const scenePass = pass(scene, camera)
        const colorNode = scenePass.getTextureNode('output')
        const depthNode = scenePass.getTextureNode('depth')
        const fog = build({ colorNode, depthNode, viewZNode: scenePass.getViewZNode(), camera })

        const gain = number(params, 'gain', 1)
        const expo = number(params, 'expo', 1)
        const lit = params.get('fogonly') ? fog.rgb : colorNode.rgb.mul(gain).mul(fog.a).add(fog.rgb)

        const pipeline = new THREE.RenderPipeline(renderer)
        pipeline.outputColorTransform = false
        pipeline.outputNode = renderOutput(vec4(lit.mul(expo), 1), THREE.ACESFilmicToneMapping, THREE.SRGBColorSpace)
        ctx.renderFrame = () => pipeline.render()

        this.flash = number(params, 'flash', -1)

        // vp=lampGain:0,ambient:2 sets any of ctx.api.volumetrics.params for the capture.
        for (const pair of (params.get('vp') ?? '').split(',')) {
            const [key, value] = pair.split(':')
            const target = ctx.api.volumetrics.params?.[key]
            if (target && Number.isFinite(Number.parseFloat(value))) target.value = Number.parseFloat(value)
        }

        if (params.get('beams')) {
            const sweep = { pos: [7, 7.5, 30], dir: [-0.5, -0.35, 0.6], color: [1, 0.97, 0.92], range: 60, cone: 5 }
            const red = { pos: [-8, 9, 12], dir: [0.7, -0.45, 0.5], color: [1, 0.08, 0.04], range: 50, cone: 7 }
            const torch = { pos: [7, 7.4, 80], dir: [0.1, -0.12, -1], color: [1, 0.95, 0.85], range: 30, cone: 40 }
            torch.intensity = 0.15
            ctx.api.volumetrics.addLight(sweep)
            ctx.api.volumetrics.addLight(red)
            ctx.api.volumetrics.addLight(torch)
            this.sweep = sweep
        }
    },

    update(ctx) {
        if (this.flash >= 0) ctx.u.lightning.value = this.flash
        if (this.sweep) {
            // A slow pan, so a longer capture shows the beam is stable while it moves.
            const a = ctx.time.t * 0.1
            this.sweep.dir[0] = -0.5 * Math.cos(a) - 0.6 * Math.sin(a)
            this.sweep.dir[2] = 0.6 * Math.cos(a) - 0.5 * Math.sin(a)
        }
    },
}
