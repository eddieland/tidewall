// Lighting and the GI cheat (NOTES.md D4).
//
// Three things live here:
//   1. The fixed light set, made once: 'key-light' (the storm, a shadowed directional light along
//      ctx.u.lightningDir that lightning multiplies up), 'flashlight' (a spot on the camera) and a small pool of
//      point lights behind ctx.api.lights.flash(). Nothing else in the game is a real light.
//   2. The light grid (./lightgrid.js): every lamp in the level baked into a 3D texture of irradiance and
//      dominant direction, with bounces. It enters the lighting model as a LightingNode: diffuse irradiance, a
//      GGX lobe from the dominant direction (so wet surfaces catch highlights from lamps that are not lights),
//      and a one or two tap glossy reflection of the lit volume.
//   3. ctx.api.surface(spec): the one material factory for the world. Standard PBR + the two above + the
//      wetness model (damp darkening, puddles, the tide band at the waterline) + debug outputs.

import {
    BRDF_GGX,
    cameraViewMatrix,
    faceDirection,
    float,
    lights,
    luminance,
    materialColor,
    mix,
    normalView,
    normalViewGeometry,
    normalWorld,
    normalWorldGeometry,
    output,
    positionLocal,
    positionView,
    positionWorld,
    reflectVector,
    roughness as roughnessProperty,
    select,
    smoothstep,
    specularColorBlended,
    specularF90,
    texture,
    uniform,
    vec2,
    vec3,
    vec4,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

import { createLightGrid } from './lightgrid.js'

// --- Light units (NOTES.md "Light units") -----------------------------------------------------------------------
// three's lights are physical: a directional light of intensity I makes a white surface read I / pi, a point or
// spot light of intensity I reads I / (pi d²). The scene's unit is "what a white surface reads", hence the pi.
const STORM_COLOR = new THREE.Color(0.5, 0.68, 1.0)
/** What a white surface under an open grate reads from the storm glow, and at the peak of a lightning flash. */
const STORM_BASE = 0.1
const STORM_FLASH = 22
/**
 * The grid's storm channel has no line of sight test, so in a flash it gets about a twentieth of the key: the
 * blaze belongs under the grates, where the shadow-mapped key puts it, and the pillars stay black slabs.
 */
const STORM_GRID_FLASH = 0.8
/** The storm channel of the grid is the bounce off the lit patches; this lifts its resting level to a faint fill. */
const STORM_GRID_BASE = 1.4
// The flashlight falls off as 1 / d, not 1 / d²: physically wrong, but the floor at your feet does not blow out
// and the far pillars still answer. With decay 1 this reads 3.2 on white at 10 m.
const FLASHLIGHT_INTENSITY = 100
const FLASHLIGHT_DECAY = 1
const FLASH_UNIT = 9 * Math.PI // intensity 1 = reads 1.0 on white at 3 m, like a layout lamp

/** What stands in for the grid when the X-ray view switches it off: the flat ambient it replaces. */
const FLAT_FILL = new THREE.Vector3(0.05, 0.06, 0.075)

/** A real lamp has a lens; the grid's specular lobe never gets sharper than this roughness. */
const GRID_SPEC_MIN_ROUGHNESS = 0.2
/** The grid's specular lobe is clamped to this many times the diffuse irradiance at the point. */
const GRID_SPEC_MAX_OVER_DIFFUSE = 5
/** Roughness of a run of water down a wall: low enough to draw a broken highlight under a lamp. */
const DRIP_ROUGHNESS = 0.18
/** The tide band: how far above the water it fades out, how much it darkens, and the roughness it is capped at. */
const TIDE_TOP_M = 1.0
const TIDE_DARKEN = 0.45
const TIDE_ROUGHNESS = 0.15
/** Albedo of "the world seen in a reflection": turns the grid's irradiance into reflected radiance. */
const GRID_REFLECT_ALBEDO = 0.4

const isNode = (value) => value != null && value.isNode === true
const asFloat = (value, fallback) => (isNode(value) ? float(value) : float(value ?? fallback))

/**
 * The light grid as a participant in the lighting model. Built once and shared by every surface material
 * through one LightsNode, next to the real lights.
 */
class LightGridLightingNode extends THREE.LightingNode {
    static get type() {
        return 'LightGridLightingNode'
    }

    constructor(grid, tap, reflectTaps, flatFill) {
        super()
        this.grid = grid
        this.tap = tap
        this.reflectTaps = reflectTaps
        this.flatFill = flatFill
    }

    setup(builder) {
        const { irradiance, radiance, reflectedLight } = builder.context
        const grid = this.grid

        // The same tap nodes the debug views read (surfaceTap), so the shader samples the grid once.
        const tap = this.tap
        const light = tap.irradiance.toVar('gridIrradiance')
        const dir = tap.dir.toVar('gridDir')
        const directionality = dir.length().min(1).toVar('gridDirectionality')
        const toLight = dir.div(directionality.max(1e-3))

        // Diffuse. The directional share is wrapped a little: the grid's direction is an average over a voxel,
        // and a hard terminator would print the voxels on every curved surface.
        const wrapped = normalWorld.dot(toLight).add(0.3).div(1.3).saturate()
        // An up-facing surface takes almost nothing from light that comes from below, even where the direction
        // is weak: a deck top is not lit by the strips under it, however the voxels around its edge blend.
        const fromBelow = normalWorld.y
            .saturate()
            .mul(toLight.y.negate().saturate())
            .mul(directionality.mul(4).saturate())
        const facing = mix(float(1), wrapped, directionality).mul(fromBelow.mul(0.9).oneMinus()).toVar('gridFacing')
        // flatFill is zero unless the grid is switched off in the X-ray view: then it is the flat ambient a
        // renderer without the grid would have to use, which is the comparison worth showing (and not black).
        irradiance.addAssign(light.mul(facing).add(this.flatFill).mul(Math.PI))

        // Specular: one GGX lobe from the dominant direction, as if the lamp were a light.
        const toLightView = toLight.transformDirection(cameraViewMatrix).toVar('gridDirView')
        const lobe = BRDF_GGX({
            lightDirection: toLightView,
            f0: specularColorBlended,
            f90: specularF90,
            roughness: roughnessProperty.max(GRID_SPEC_MIN_ROUGHNESS),
        })
        const nDotL = normalView.dot(toLightView).saturate()
        // Clamped to a few times what a white diffuse surface reads here: a lamp that is a voxel average has no
        // business clipping single pixels of a bumpy wet wall.
        const gridSpecular = light.mul(directionality).mul(nDotL).mul(Math.PI).mul(lobe)
        reflectedLight.directSpecular.addAssign(gridSpecular.min(light.mul(facing).mul(GRID_SPEC_MAX_OVER_DIFFUSE)))

        // Glossy reflection of the lit volume: the grid tapped a few meters along the mirror direction. A wet
        // floor facing a lamp pool picks up its glow without screen-space reflections or a probe.
        if (this.reflectTaps > 0) {
            const lift = normalWorldGeometry.mul(grid.biasM)
            let seen = grid.sampleFog(positionWorld.add(lift).add(reflectVector.mul(2.5)))
            if (this.reflectTaps > 1) {
                seen = seen.add(grid.sampleFog(positionWorld.add(lift).add(reflectVector.mul(7)))).mul(0.5)
            }
            radiance.addAssign(seen.mul(GRID_REFLECT_ALBEDO))
        }
    }
}

/** Tiling value noise for the wetness masks: r = puddles (low), g = break-up (mid), b = streaks, a = fine. */
function makeWetNoise(rng) {
    const size = 256
    const data = new Uint8Array(size * size * 4)
    const field = new Float32Array(size * size)
    const smooth = (t) => t * t * (3 - 2 * t)

    function addOctave(periodX, periodY, amplitude) {
        const lattice = new Float32Array(periodX * periodY)
        for (let i = 0; i < lattice.length; i++) lattice[i] = rng()
        for (let y = 0; y < size; y++) {
            const fy = (y / size) * periodY
            const y0 = Math.floor(fy)
            const ty = smooth(fy - y0)
            const y1 = (y0 + 1) % periodY
            for (let x = 0; x < size; x++) {
                const fx = (x / size) * periodX
                const x0 = Math.floor(fx)
                const tx = smooth(fx - x0)
                const x1 = (x0 + 1) % periodX
                const top = lattice[y0 * periodX + x0] * (1 - tx) + lattice[y0 * periodX + x1] * tx
                const bottom = lattice[y1 * periodX + x0] * (1 - tx) + lattice[y1 * periodX + x1] * tx
                field[y * size + x] += (top * (1 - ty) + bottom * ty) * amplitude
            }
        }
    }

    const channels = [
        [
            [3, 3, 1],
            [7, 7, 0.5],
            [13, 13, 0.22],
        ],
        [
            [11, 11, 1],
            [23, 23, 0.6],
            [47, 47, 0.35],
        ],
        // Stretched along v: sampled with v = height, it reads as runs of water down a wall.
        [
            [29, 3, 1],
            [61, 5, 0.6],
            [97, 11, 0.3],
        ],
        [
            [64, 64, 1],
            [128, 128, 0.6],
        ],
    ]
    for (let channel = 0; channel < 4; channel++) {
        field.fill(0)
        for (const [px, py, amplitude] of channels[channel]) addOctave(px, py, amplitude)
        // Stretch to the full range so thresholds in the shader mean the same thing for every seed.
        let low = Infinity
        let high = -Infinity
        for (let i = 0; i < field.length; i++) {
            low = Math.min(low, field[i])
            high = Math.max(high, field[i])
        }
        const scale = 255 / (high - low || 1)
        for (let i = 0; i < field.length; i++) data[i * 4 + channel] = Math.round((field[i] - low) * scale)
    }

    const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType)
    tex.name = 'wet-noise'
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping
    tex.magFilter = THREE.LinearFilter
    tex.minFilter = THREE.LinearMipmapLinearFilter
    tex.generateMipmaps = true
    tex.colorSpace = THREE.NoColorSpace
    tex.needsUpdate = true
    return tex
}

/** View-space normal perturbed by a height field (meters), from screen-space derivatives. */
function bumpNormal(heightM) {
    const sx = positionView.dFdx()
    const sy = positionView.dFdy()
    const n = normalViewGeometry.mul(faceDirection).normalize()
    const r1 = sy.cross(n)
    const r2 = n.cross(sx)
    const det = sx.dot(r1)
    const gradient = det.sign().mul(heightM.dFdx().mul(r1).add(heightM.dFdy().mul(r2)))
    return det.abs().mul(n).sub(gradient).normalize()
}

export const feature = {
    id: 'shading',
    label: 'Shading and light grid',
    describe:
        'Three real lights, and every lamp baked into a 3D light grid with bounces: off shows what the cheat adds',

    async init(ctx) {
        const { scene, camera, tier, layout } = ctx
        const hall = layout?.hall ?? { min: [-42, 0, -84], max: [42, 22, 84] }
        const stormDir = ctx.u.lightningDir.value

        // --- 1. The fixed light set --------------------------------------------------------------------------
        const key = new THREE.DirectionalLight(STORM_COLOR, STORM_BASE * Math.PI)
        key.name = 'key-light'
        key.target.name = 'key-light-target'
        key.target.position.set(
            (hall.min[0] + hall.max[0]) / 2,
            (hall.min[1] + hall.max[1]) / 2,
            (hall.min[2] + hall.max[2]) / 2,
        )
        key.position.copy(key.target.position).addScaledVector(stormDir, 80)
        key.castShadow = true
        key.shadow.mapSize.set(tier.shadowMapSize, tier.shadowMapSize)
        // The level is static: the map is drawn on demand (ctx.api.shadows.refresh), never per frame.
        key.shadow.autoUpdate = false
        key.shadow.bias = -0.0004
        key.shadow.normalBias = 0.06
        key.shadow.radius = 1.5
        fitShadowCamera(key, hall)
        scene.add(key, key.target)

        const flashlight = new THREE.SpotLight(0xdfeaff, 0, 60, 0.4, 0.7, FLASHLIGHT_DECAY)
        flashlight.name = 'flashlight'
        flashlight.target.name = 'flashlight-target'
        // Off axis, like a light clipped under the barrel: on axis there would be no visible shadows.
        flashlight.position.set(0.22, -0.2, 0.05)
        flashlight.target.position.set(0.05, -0.05, -10)
        // castShadow is part of every material's cache key, so it is decided here, once, by tier.
        flashlight.castShadow = tier.level >= 2
        if (flashlight.castShadow) {
            flashlight.shadow.mapSize.set(1024, 1024)
            flashlight.shadow.bias = -0.0015
            flashlight.shadow.normalBias = 0.03
            flashlight.shadow.camera.near = 0.3
            flashlight.shadow.camera.far = 60
            flashlight.shadow.autoUpdate = false // switched on only while the flashlight is lit
        }
        camera.add(flashlight, flashlight.target)

        const poolSize = tier.level >= 1 ? 4 : 2
        const pool = []
        for (let i = 0; i < poolSize; i++) {
            const light = new THREE.PointLight(0xffffff, 0, 20, 2)
            light.name = `flash-light-${i + 1}`
            light.position.set(0, -50, 0)
            scene.add(light)
            pool.push({ light, peak: 0, seconds: 1, age: 1, rise: 0 })
        }

        // --- 2. The light grid ---------------------------------------------------------------------------------
        const grid = await createLightGrid(ctx)
        const flatFill = uniform(new THREE.Vector3()).setName('uGridFlatFill')
        // One pair of tap nodes for every surface: the lighting node and the debug views share them.
        const surfaceTap = grid.sample(positionWorld, normalWorldGeometry)
        const gridNode = new LightGridLightingNode(grid, surfaceTap, tier.level >= 1 ? 2 : 1, flatFill)
        // One LightsNode for every surface: the real lights and the grid. A material with its own lightsNode
        // ignores the scene's light list, so a stray light added by anything else cannot flatten the hall.
        const surfaceLights = lights([key, flashlight, ...pool.map((slot) => slot.light), gridNode])

        // --- 3. The surface factory ----------------------------------------------------------------------------
        const wetNoise = makeWetNoise(ctx.rng(0x5e7a11))
        const u = ctx.u
        const debugView = u.debugView

        function surface(spec = {}) {
            const material = new THREE.MeshStandardNodeMaterial()
            material.name = spec.name ?? 'surface'
            material.lightsNode = surfaceLights

            let baseColor = materialColor
            if (isNode(spec.color)) baseColor = vec3(spec.color)
            else if (spec.color !== undefined) material.color.set(spec.color)
            const baseRoughness = asFloat(spec.roughness, 0.8)
            const baseMetalness = asFloat(spec.metalness, 0)
            const wetSpec = asFloat(spec.wet, 1)

            // Masks are mapped in world space so they run unbroken across instances; a moving object asks for
            // local space so its puddles do not swim.
            const p = spec.space === 'local' ? positionLocal : positionWorld
            const upness = normalWorldGeometry.y
            const flat = texture(wetNoise, p.xz.mul(1 / 13))
            const run = texture(wetNoise, vec2(p.x.add(p.z).mul(0.21), p.y.mul(0.04)))
            const height = spec.height !== undefined ? asFloat(spec.height, 0.5) : null

            const rain = u.wetness.mul(wetSpec).saturate()
            // Puddles: water stands where a low-frequency mask says the slab dips, deeper in the height's lows.
            // Every mask edge is widened by the pixel footprint of its coordinate, so a distant or grazing wall
            // gets a soft edge and not a crawling stair step.
            const dip = flat.r.mul(0.78).add(flat.g.mul(0.22))
            const dipLevel = (height ? dip.sub(height.sub(0.5).mul(0.22)) : dip).toVar('wetDip')
            const dipWidth = dipLevel.fwidth().min(0.2)
            const puddle = smoothstep(float(0.55).sub(dipWidth), float(0.63).add(dipWidth), dipLevel)
                .mul(smoothstep(0.72, 0.97, upness))
                .mul(rain.mul(1.6).saturate())
                .toVar('wetPuddle')
            // Damp: even on floors and soffits, streaked down the walls.
            const runLevel = run.b.toVar('wetRun')
            const runWidth = runLevel.fwidth().min(0.2)
            const streak = mix(
                float(0.5),
                float(1),
                smoothstep(float(0.3).sub(runWidth), float(0.75).add(runWidth), runLevel),
            )
            const damp = rain.mul(mix(float(1), streak, upness.abs().oneMinus()))
            // Drip runs: the wettest part of the streak channel, on walls only.
            const drip = smoothstep(float(0.58).sub(runWidth), float(0.86).add(runWidth), runLevel)
                .mul(upness.abs().oneMinus())
                .mul(rain)
            // The tide band: everything from below the water to about a meter above it, with a ragged top, so a
            // wall soaks into the water and does not cut it with a clean line.
            const aboveWaterM = positionWorld.y.sub(u.waterLevel).add(run.b.sub(0.5).mul(0.3))
            const tide = smoothstep(0.05, TIDE_TOP_M, aboveWaterM)
                .oneMinus()
                .mul(wetSpec.mul(8).saturate())
                .toVar('wetTide')
            const wet = damp.max(tide).max(puddle).saturate().toVar('wetAmount')

            // Water fills the pores: a porous dielectric gets darker and more saturated, a metal does not.
            const porosity = baseRoughness.sub(0.3).mul(2.2).saturate().mul(baseMetalness.oneMinus())
            const saturated = mix(vec3(luminance(baseColor)), baseColor, 1.2).max(0)
            let albedo = mix(baseColor, saturated.mul(0.5), wet.mul(porosity))
            albedo = mix(albedo, albedo.mul(vec3(0.6, 0.8, 0.46)), tide.mul(0.7)) // algae at the waterline
            albedo = albedo.mul(mix(float(1), float(TIDE_DARKEN), tide))
            albedo = albedo.mul(puddle.mul(0.5).oneMinus())

            let rough = mix(baseRoughness, baseRoughness.mul(0.42).add(0.06), damp)
            rough = mix(rough, rough.min(DRIP_ROUGHNESS), drip)
            rough = mix(rough, rough.min(TIDE_ROUGHNESS), tide)
            rough = mix(rough, float(0.035), puddle)

            material.colorNode = albedo
            material.roughnessNode = rough
            material.metalnessNode = baseMetalness
            if (height) {
                // A puddle's surface is flat whatever lies under it.
                const strength = asFloat(spec.bumpScale, 0.02).mul(puddle.oneMinus())
                material.normalNode = bumpNormal(height.mul(strength))
            } else if (isNode(spec.normal)) {
                material.normalNode = spec.normal
            }
            if (isNode(spec.ao)) material.aoNode = spec.ao

            if (isNode(spec.emissive)) material.emissiveNode = spec.emissive
            else if (spec.emissive !== undefined) material.emissive.set(spec.emissive)
            if (isNode(spec.opacity)) material.opacityNode = spec.opacity
            else if (spec.opacity !== undefined) material.opacity = spec.opacity
            if (spec.side !== undefined) material.side = spec.side
            if (spec.transparent !== undefined) material.transparent = spec.transparent

            // Debug outputs (ctx.u.debugView): 1 albedo, 2 normal, 3 roughness, 6 wetness (r damp, g puddle,
            // b tide), 7 the grid's raw irradiance, 8 its dominant direction. Views 4 (light grid only) and 5
            // (real lights only) keep the lit output; update() mutes the other half.
            const debugColor = select(
                debugView.equal(1),
                albedo,
                select(
                    debugView.equal(2),
                    normalWorld.mul(0.5).add(0.5),
                    select(
                        debugView.equal(3),
                        vec3(rough),
                        select(
                            debugView.equal(6),
                            vec3(damp, puddle, tide),
                            select(debugView.equal(7), surfaceTap.irradiance, surfaceTap.dir.mul(0.5).add(0.5)),
                        ),
                    ),
                ),
            )
            const isDebug = debugView
                .equal(1)
                .or(debugView.equal(2))
                .or(debugView.equal(3))
                .or(debugView.greaterThanEqual(6))
            material.outputNode = select(isDebug, vec4(debugColor, 1), output)
            return material
        }

        // --- Shadows ---------------------------------------------------------------------------------------------
        // GPU-culled instances are culled for the player's view, not the storm's: the instancing bypass is held
        // on for the frame the shadow map draws in, plus one on each side in case of update order.
        let refreshStage = 0
        const shadows = {
            refresh() {
                if (refreshStage === 0) refreshStage = 1
                else if (refreshStage > 1) refreshStage = 4 // asked again while drawing: go round once more
            },
        }

        // --- Runtime state -----------------------------------------------------------------------------------------
        const state = {
            key,
            flashlight,
            pool,
            grid,
            flatFill,
            shadows,
            flashlightLevel: 0,
            gridOn: true,
            stormScratch: new THREE.Vector3(STORM_COLOR.r, STORM_COLOR.g, STORM_COLOR.b),
            stepRefresh() {
                if (refreshStage === 0) return
                if (refreshStage === 1) ctx.api.instancing?.setBypass?.(true)
                else if (refreshStage === 2) key.shadow.needsUpdate = true
                else if (refreshStage === 3) {
                    ctx.api.instancing?.setBypass?.(false)
                    refreshStage = 0
                    return
                } else {
                    refreshStage = 2
                    key.shadow.needsUpdate = true
                }
                refreshStage++
            },
        }
        feature.state = state

        const flashColor = new THREE.Color()
        const lightsApi = {
            /**
             * A short burst of real light (muzzle flash, spark, explosion) from the fixed pool.
             * `intensity` is in lamp units: 1 reads 1.0 on a white surface 3 m away. `color` is anything
             * THREE.Color.set accepts, or an [r, g, b] array. Steals the dimmest slot when all are busy.
             */
            flash(pos, color, intensity = 1, seconds = 0.12, rise = 0) {
                let best = pool[0]
                let bestLevel = Infinity
                for (let i = 0; i < pool.length; i++) {
                    const slot = pool[i]
                    const level = slot.age >= slot.seconds ? 0 : slot.light.intensity
                    if (level < bestLevel) {
                        bestLevel = level
                        best = slot
                    }
                }
                if (Array.isArray(pos)) best.light.position.set(pos[0], pos[1], pos[2])
                else best.light.position.copy(pos)
                if (Array.isArray(color)) flashColor.setRGB(color[0], color[1], color[2])
                else flashColor.set(color ?? 0xffffff)
                best.light.color.copy(flashColor)
                best.peak = intensity * FLASH_UNIT
                best.seconds = Math.max(seconds, 1e-3)
                best.age = 0
                // rise: seconds to the peak, for a flash big enough to fall under flash safety.
                best.rise = Math.max(0, rise)
                best.light.intensity = best.rise > 0 ? 0 : best.peak
                best.light.distance = Math.min(60, Math.max(8, 16 * Math.sqrt(Math.max(intensity, 0))))
            },
        }

        ctx.lights = { key, flashlight, pool: pool.map((slot) => slot.light) }
        ctx.api.surface = surface
        ctx.api.lightgrid = grid
        ctx.api.lights = lightsApi
        ctx.api.shadows = shadows
        // For hand-built materials (water, glass, particles) that want the same lighting as every surface.
        ctx.api.shading = { lightsNode: surfaceLights, wetNoise, gridStats: grid.stats }

        ctx.events.on('break', shadows.refresh)
        shadows.refresh()
        applyLightLevels(ctx, state, 1)
    },

    update(ctx, dt) {
        const state = feature.state
        if (!state) return
        state.stepRefresh()
        applyLightLevels(ctx, state, dt)

        const pool = state.pool
        for (let i = 0; i < pool.length; i++) {
            const slot = pool[i]
            if (slot.age >= slot.seconds) continue
            slot.age += dt
            const left = Math.max(0, 1 - slot.age / slot.seconds)
            // Fast attack is the first frame itself, unless it was asked to rise; the tail falls off as a cube,
            // like a cooling spark.
            const up = slot.rise > 0 ? Math.min(1, slot.age / slot.rise) : 1
            slot.light.intensity = slot.peak * left * left * left * up
        }
    },

    /**
     * The X-ray toggle: off removes the light grid and leaves the three real lights, which is very little.
     * The registry stops calling update() while a feature is off, so the change is applied here, and the pooled
     * flashes are put out so none is left burning.
     */
    setEnabled(on) {
        const state = feature.state
        if (!state) return
        state.gridOn = on
        state.grid.uniforms.gain.value = on ? 1 : 0
        state.flatFill.value.copy(FLAT_FILL).multiplyScalar(on ? 0 : 1)
        if (!on) {
            for (let i = 0; i < state.pool.length; i++) {
                state.pool[i].light.intensity = 0
                state.pool[i].age = state.pool[i].seconds
            }
        }
    },
}

/** Per frame: storm level from the lightning uniform, the flashlight, and the debug views that mute one half. */
function applyLightLevels(ctx, state, dt) {
    const view = ctx.u.debugView.value
    const realGain = view === 4 ? 0 : 1
    const gridGain = view === 5 || !state.gridOn ? 0 : 1
    const lightning = ctx.u.lightning.value

    state.key.intensity = (STORM_BASE + STORM_FLASH * lightning) * Math.PI * realGain
    const storm = STORM_GRID_BASE * STORM_BASE + STORM_GRID_FLASH * lightning
    state.grid.uniforms.storm.value.copy(state.stormScratch).multiplyScalar(storm)
    state.grid.uniforms.gain.value = gridGain
    state.flatFill.value.copy(FLAT_FILL).multiplyScalar(state.gridOn ? 0 : 1)

    const wanted = ctx.u.flashlight.value > 0.5 ? 1 : 0
    state.flashlightLevel += (wanted - state.flashlightLevel) * Math.min(1, dt * 30)
    if (Math.abs(wanted - state.flashlightLevel) < 0.01) state.flashlightLevel = wanted
    state.flashlight.intensity = FLASHLIGHT_INTENSITY * state.flashlightLevel * realGain
    if (state.flashlight.castShadow) state.flashlight.shadow.autoUpdate = state.flashlightLevel > 0
}

/** Fit the key light's orthographic shadow camera around the hall, with the map's axes along the hall's. */
function fitShadowCamera(light, hall) {
    const camera = light.shadow.camera
    // The storm is nearly overhead: with the default up (Y) the map would sit at an arbitrary angle.
    camera.up.set(0, 0, -1)
    const view = new THREE.Matrix4().lookAt(light.position, light.target.position, camera.up)
    view.setPosition(light.position).invert()
    const corner = new THREE.Vector3()
    const low = new THREE.Vector3(Infinity, Infinity, Infinity)
    const high = new THREE.Vector3(-Infinity, -Infinity, -Infinity)
    const pad = 3
    for (let i = 0; i < 8; i++) {
        corner.set(
            i & 1 ? hall.max[0] + pad : hall.min[0] - pad,
            i & 2 ? hall.max[1] + pad : hall.min[1] - pad,
            i & 4 ? hall.max[2] + pad : hall.min[2] - pad,
        )
        corner.applyMatrix4(view)
        low.min(corner)
        high.max(corner)
    }
    camera.left = low.x
    camera.right = high.x
    camera.bottom = low.y
    camera.top = high.y
    camera.near = Math.max(0.5, -high.z)
    camera.far = -low.z
    camera.updateProjectionMatrix()
}
