// Builds ctx: the one object every feature receives (NOTES.md "ctx"). Every API slot in the contract starts as a
// harmless default, so a feature may call ctx.api.particles.burst(...) whether or not the particles feature
// loaded, failed or was switched off.

import { uniform, vec3 } from 'three/tsl'
import * as THREE from 'three/webgpu'

import { createEvents } from './events.js'
import { createInput } from './input.js'
import { createRng } from './rng.js'
import { boreBehindM, lampPowerAt, waterLevelAt } from '../sim/flood.js'

/** Counters and logs for everything that went wrong without stopping the frame. Created before the renderer. */
export function createHealth() {
    return {
        gpuErrors: 0, // uncaptured GPU errors and device loss
        gpuErrorLog: new Map(), // message -> count
        threeErrors: 0, // errors three reported and survived: TSL build failures, failed pipelines
        threeErrorLog: new Map(),
        threeWarnLog: new Map(),
        renderFailures: 0, // exceptions thrown by ctx.renderFrame
        deviceLost: false,
        toasts: [], // { text, level, count } for every distinct toast shown
    }
}

/**
 * The level data, if world/layout.js exists yet. import.meta.glob resolves to an empty object when the file is
 * missing, where a plain import() of a missing file would break the dev server and the build.
 */
export async function loadLayout() {
    const found = import.meta.glob('../world/layout.js')
    const load = found['../world/layout.js']
    if (!load) return null
    const module = await load()
    return module.layout ?? module.LAYOUT ?? module.default ?? module
}

/** Read a point given as [x, y, z] or { x, y, z } into target. Level data may use either. */
export function readVec3(value, target) {
    if (Array.isArray(value)) return target.set(value[0] ?? 0, value[1] ?? 0, value[2] ?? 0)
    if (value && typeof value === 'object') return target.set(value.x ?? 0, value.y ?? 0, value.z ?? 0)
    return target.set(0, 0, 0)
}

const isNode = (value) => value != null && value.isNode === true

/**
 * Default ctx.api.surface: a plain PBR material from the spec's color, roughness and metalness (numbers or TSL
 * nodes). The shading feature replaces it with the real one (light grid GI, wetness, debug outputs).
 */
function defaultSurface(spec = {}) {
    const material = new THREE.MeshStandardNodeMaterial()
    material.name = spec.name ?? 'surface'
    if (isNode(spec.color)) material.colorNode = spec.color
    else if (spec.color !== undefined) material.color.set(spec.color)
    if (isNode(spec.roughness)) material.roughnessNode = spec.roughness
    else material.roughness = spec.roughness ?? 0.8
    if (isNode(spec.metalness)) material.metalnessNode = spec.metalness
    else material.metalness = spec.metalness ?? 0
    if (isNode(spec.emissive)) material.emissiveNode = spec.emissive
    else if (spec.emissive !== undefined) material.emissive.set(spec.emissive)
    if (isNode(spec.opacity)) material.opacityNode = spec.opacity
    else if (spec.opacity !== undefined) material.opacity = spec.opacity
    if (spec.side !== undefined) material.side = spec.side
    if (spec.transparent !== undefined) material.transparent = spec.transparent
    return material
}

/**
 * Default ctx.api.instancing.createBatch: one InstancedMesh of the finest LOD, culled as a whole by three. The
 * instancing feature replaces it with GPU-driven culling and LOD selection.
 */
function defaultBatch({ name, lods, material, matrices }) {
    const count = Math.floor(matrices.length / 16)
    const mesh = new THREE.InstancedMesh(lods[0], material, count)
    mesh.name = name ?? 'batch'
    mesh.instanceMatrix.array.set(matrices.subarray(0, count * 16))
    mesh.instanceMatrix.needsUpdate = true
    mesh.castShadow = true
    mesh.receiveShadow = true
    mesh.computeBoundingSphere()
    return mesh
}

function defaultApi() {
    return {
        surface: defaultSurface,
        lightgrid: { sample: () => ({ irradiance: vec3(0, 0, 0), dir: vec3(0, 1, 0) }) },
        lights: { flash() {} },
        instancing: { createBatch: defaultBatch },
        colliders: { raycast: () => null, boxes: [] },
        particles: { burst() {} },
        water: { impulse() {} },
        volumetrics: { addLight: (desc) => ({ desc, remove() {} }) },
        audio: { play() {} },
        post: { setDebugView() {} },
    }
}

/** Shared TSL uniforms (NOTES.md "ctx.u"). Usable in any shader; written by their owning features and main.js. */
function createUniforms(layout) {
    const u = {
        time: uniform(0),
        lightning: uniform(0),
        lightningDir: uniform(new THREE.Vector3(0.22, 1, 0.16).normalize()), // toward the storm light (NOTES.md)
        wetness: uniform(0.85),
        waterLevel: uniform(layout?.hall?.waterLevel ?? 0.55),
        fogDensity: uniform(0.006),
        exposure: uniform(1),
        surge: uniform(0),
        // The flood (src/sim/flood.js): the bore that crosses the hall, and which lamps still have power.
        bore: uniform(new THREE.Vector4(-1000, 0, 0, 0)),
        blackout: uniform(new THREE.Vector4(-1000, 2, 0, 1)),
        playerPos: uniform(new THREE.Vector3()),
        flashlight: uniform(0),
        debugView: uniform(0, 'int'),
        xraySplit: uniform(0),
    }
    // Named so the generated WGSL reads as uTime, not nodeUniform12.
    for (const key of Object.keys(u)) u[key].setName(`u${key[0].toUpperCase()}${key.slice(1)}`)
    return u
}

/**
 * @param {object} parts what boot already made: renderer, canvas, backend, caps, tier, params, health, toast,
 *     layout (or null), capture (boolean), shot (or null)
 */
export function createContext({ renderer, canvas, backend, caps, tier, params, health, toast, layout, capture, shot }) {
    const scene = new THREE.Scene()
    scene.name = 'scene'
    // Never plain black: with no sky feature the void is a deep storm blue.
    scene.background = new THREE.Color(0x070d13)

    const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.1, 800)
    camera.name = 'player-camera'
    camera.position.set(0, 7, 80)
    camera.lookAt(0, 6, 0)
    // In the graph so a viewmodel or a flashlight can be parented to it.
    scene.add(camera)

    const ctx = {
        renderer,
        scene,
        camera,
        canvas,
        backend,
        caps,
        tier,
        params,
        time: { t: 0, dt: 1 / 60, frame: 0 },
        rng: (seed) => createRng(seed),
        events: createEvents(),
        u: createUniforms(layout),
        api: defaultApi(),
        layout,
        toast,

        // Beyond the contract's list, provided by the skeleton:
        health,
        input: createInput(canvas, { touch: params?.get('touch') }),
        /** The DOM layer over the canvas, for the HUD and panels (pointer-events: none by default). */
        ui: document.getElementById('ui'),
        /** True in capture mode (?capture=1): fixed time step, camera pinned to the shot, no pointer lock. */
        capture,
        /** The shot named by ?shot=, or null: { name, pos, look, fov, t, note }. */
        shot,
        /** Fraction of the capped device pixel ratio to render at. The auto scaler writes it; main.js applies it. */
        renderScale: tier.renderScale,
        /** Draws the frame. The post feature replaces it; main.js falls back to the plain render if it throws. */
        renderFrame: () => renderer.render(scene, camera),
        /** The feature registry, set by main.js: list(), get(id), setEnabled(id, on). */
        features: null,
    }
    /** The flood on the CPU (src/sim/flood.js): water height, meters behind the bore, lamp power, at a point. */
    ctx.flood = {
        levelAt: (x, z) => waterLevelAt(ctx, x, z),
        behindBore: (x, z) => boreBehindM(ctx, x, z),
        lampPowerAt: (x, z) => lampPowerAt(ctx, x, z),
    }
    return ctx
}
