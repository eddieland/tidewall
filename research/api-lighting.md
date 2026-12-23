# API cheat sheet: lighting, shadows, environment, volumetrics, reflections (three r187)

Checked against `node_modules/three` 0.187.0 on 2026-12-23: grep of `src/` and `examples/jsm/`, a live export check of
`'three/tsl'` and `'three/webgpu'`, and every snippet below constructed in Node without throwing (graph construction
only: **nothing here was compiled or run on a GPU or on the WebGL 2 backend**). Imports: classes from `'three/webgpu'`,
node functions from `'three/tsl'`, addons from `'three/addons/...'`.

## 0. Not in r187 (do not write these)

| You may remember                          | r187 reality                                                            |
| ----------------------------------------- | ----------------------------------------------------------------------- |
| `TiledLighting` / `TiledLightsNode`       | Gone. Replaced by `ClusteredLighting` and `DynamicLighting` (section 3) |
| `PCFSoftShadowMap`, `PCFSoftShadowFilter` | Removed: renderer warns and uses `PCFShadowMap`; the filter is MISSING  |
| `rangeFog()`, `densityFog()`              | MISSING. Use `fog( color, rangeFogFactor( n, f ) )` etc.                |
| `WebGLCubeRenderTarget` (webgpu build)    | MISSING. Use `CubeRenderTarget`                                         |
| `reflector( { resolution } )`             | Renamed `resolutionScale` (old name warns)                              |
| `pass.setResolution()`                    | Deprecated r181: `pass.setResolutionScale()`                            |
| `IrradianceVolume` class                  | Does not exist. Addon `LightProbeGrid` (section 5) or own `texture3D`   |
| `lightProbe()`, `irradiance()`, `shadows` | MISSING as TSL functions; `VolumetricLightingModel` is not exported     |

## 1. Light types and the cost of changing them

Registered in `src/renderers/webgpu/nodes/StandardNodeLibrary.js`: `AmbientLight`, `HemisphereLight`,
`DirectionalLight`, `PointLight`, `SpotLight` (supports `.map` and `.colorNode`), `RectAreaLight`, `LightProbe`,
`IESSpotLight`, `ProjectorLight` (last two only in `'three/webgpu'`). All are node-based, so they should also compile on
the WebGL 2 backend (not exercised here).

- `RectAreaLight` needs LTC tables once at boot: `RectAreaLightNode.setLTC( RectAreaLightTexturesLib.init() )`
  (`three/addons/lights/RectAreaLightTexturesLib.js`; `RectAreaLightNode` from `'three/webgpu'`). No shadows.
- **Recompile rule** (`LightsNode.customCacheKey`, `src/nodes/lighting/LightsNode.js:153`): the key hashes, per light,
  `light.id`, `castShadow`, and for spots `map.id` + `colorNode` key. Adding or removing a light, flipping `visible`
  (invisible lights never reach the render list), flipping `castShadow` or swapping a spot `map` rebuilds **every lit
  material** (shader + pipeline = a hitch). `color`, `intensity`, `position`, `distance`, `angle`, `shadow.bias` are
  uniform updates and free. So: fixed pool at load, "off" is `intensity = 0`, lightning is one permanent light.
- A light is collected only if `light.layers.test( camera.layers )` (`Renderer.js:1127`): a light on the wrong layer is
  silently absent from that pass (matters for the volumetric layer pass in section 7).
- The default `LightsNode` evaluates every light for every fragment (no culling). See section 3 for many lights.

## 2. Shadows

```js
import { PCFShadowMap, VSMShadowMap, BasicShadowMap } from 'three/webgpu'
renderer.shadowMap.enabled = true // default false
renderer.shadowMap.type = PCFShadowMap // default. Basic=0, PCF=1, (PCFSoft=2 removed), VSM=3
renderer.shadowMap.transmitted = false // true only if you use material.castShadowNode (colored shadows)
light.castShadow = true
light.shadow.mapSize.set(2048, 2048) // default 512
light.shadow.bias = -0.0005 // added to compare depth; or shadow.biasNode (TSL node)
light.shadow.normalBias = 0.02 // world units along the normal
light.shadow.radius = 1 // filter radius; shadow.blurSamples = 8 (VSM); shadow.intensity = 1
light.shadow.autoUpdate = false // static casters: set light.shadow.needsUpdate = true when they change
mesh.castShadow = mesh.receiveShadow = true
```

- `PCFShadowFilter`: 5 Vogel-disk taps rotated by interleaved gradient noise, each a hardware 2x2 compare
  (`ShadowFilterNode.js:72`). Without `Compatibility.TEXTURE_COMPARE` the depth texture drops to nearest filtering. VSM
  adds two blur passes per light (RG16F). Point lights use a `CubeDepthTexture` and render 6 faces per update.
- Custom filter: `light.shadow.filterNode = Fn( ( { depthTexture, shadowCoord, shadow, depthLayer } ) => float )`.
- Material hooks (`NodeMaterial.js`): `castShadowNode` (vec4, needs `shadowMap.transmitted`), `maskShadowNode`,
  `receivedShadowNode = Fn( ( [ shadow ] ) => ... )`, `receivedShadowPositionNode` (world position used for the lookup,
  e.g. displaced water), `castShadowPositionNode`.
- Cascades:
  `light.shadow.shadowNode = new CSMShadowNode( light, { cascades: 3, maxFar, mode: 'practical', lightMargin } )` from
  `three/addons/csm/CSMShadowNode.js` (one render per cascade). Also `three/addons/tsl/shadows/TileShadowNode.js`.
- `renderer.reversedDepthBuffer` (default `false`) flips the compare and the bias sign; hand-written lookups must follow
  it. Keep it `false`.

### 2.1 Sampling a light's shadow map in your own TSL (volumetric march)

Pattern taken from `examples/jsm/tsl/display/GodraysNode.js:369-411`:

```js
import { lightShadowMatrix, texture, vec3, vec4, float, Fn } from 'three/tsl'
// light.shadow.map is null until the light was rendered once with castShadow (ShadowNode.setupShadow sets it):
// build this graph lazily (in a node's setup(), or after one renderer.render / compileAsync).
const lightVisibility = Fn(([worldPos]) => {
    const p = lightShadowMatrix(light).mul(vec4(worldPos, 1)) // uniform mat4, updated per render
    const c = p.xyz.div(p.w)
    const coord = vec3(c.x, c.y.oneMinus(), c.z) // flip Y: WebGPU convention
    const inside = coord.x
        .greaterThanEqual(0)
        .and(coord.x.lessThanEqual(1))
        .and(coord.y.greaterThanEqual(0))
        .and(coord.y.lessThanEqual(1))
        .and(coord.z.lessThanEqual(1))
    const lit = texture(light.shadow.map.depthTexture, coord.xy).compare(coord.z).r // 1 = lit
    return inside.select(lit, float(1))
})
```

- The depth texture has `compareFunction` set: sample it with `.compare( z )`, not as a plain float. For raw depth
  (penumbra, thickness) render your own depth `RenderTarget` from a light camera.
- Point light: `cubeTexture( light.shadow.map.depthTexture, worldPos.sub( lightPos ) ).compare( depth )` with
  `depth = viewZToPerspectiveDepth( maxAbsComponent.negate(), near, far )` (same file, line 386). Spots use the
  projective path above; `lightProjectionUV( light, position )` wraps the matrix multiply and divide.
- Other accessors taking the JS light: `lightPosition`, `lightTargetPosition`, `lightViewPosition`,
  `lightTargetDirection`, `shadow( light )`, `pointShadow( light )`; `shadowPositionWorld` is a property node.

## 3. Choosing which lights hit a material; many lights

```js
import { lights } from 'three/tsl'
material.lightsNode = lights([keyLight, fillLight]) // per-material light list; overrides the scene's
material.envNode = pmremTexture(rt.texture) // per-material environment
material.aoNode = aoFloatNode // ambient occlusion input
```

- A material with its own `lightsNode` keys only on its own list, so scene light changes do not recompile it: use it for
  hero materials, particles and water.
- `lights( [...] )` also accepts node instances (`LightsNode` takes anything with `isNode`): subclass `LightingNode`
  from `'three/webgpu'` with `setup( { context } ) { context.irradiance.addAssign( giNode ) }` (what `AmbientLightNode`
  does) to inject light-grid GI as real diffuse irradiance. `material.envNode` may likewise be a `LightingNode`
  (`NodeMaterial.js:1014`). No-subclass cheat: `emissiveNode = giIrradiance.mul( diffuseColor )`.
- `renderer.lighting = new DynamicLighting( { maxPointLights: 64, maxSpotLights: 16 } )`
  (`three/addons/lighting/DynamicLighting.js`; also `maxDirectionalLights: 8`, `maxHemisphereLights: 4`): packs
  non-shadowed lights into uniform arrays so **changing the light count does not recompile**. Shadow casters and spots
  with `map` / `colorNode` use the normal path. Best fit for muzzle flashes and sparks.
- `renderer.lighting = new ClusteredLighting( maxLights = 1024, tileSize = 32, zSlices = 24, maxLightsPerCluster = 64 )`
  (`three/addons/lighting/ClusteredLighting.js`): Forward+ for point and spot lights without shadows or `colorNode`.
  Clusters are assigned every frame by a **compute pass** (`renderer.compute`, `instancedArray().setPBO( true )`). Ultra
  tier only; its WebGL 2 path is unverified, do not rely on it for the fallback.

## 4. Environment, background, PMREM

```js
import { pmremTexture, cubeTexture } from 'three/tsl'
import { PMREMGenerator, CubeRenderTarget, CubeCamera, HalfFloatType } from 'three/webgpu'
await renderer.init() // fromScene throws before the backend is initialized
const pmrem = new PMREMGenerator(renderer)
const envRT = pmrem.fromScene(skyScene, 0 /*sigma*/, 0.1, 1000, { size: 256, position }) // size is at least 256
scene.environment = envRT.texture // IBL for every PBR node material
scene.environmentIntensity = 0.6 // uniform: animate it for lightning, never re-run PMREM
// also: fromSceneAsync, fromEquirectangular( tex, rt? ), fromCubemap( cubeTex, rt? ) and their Async variants
```

- A plain cube or equirect texture in `scene.environment` is wrapped in `pmremTexture()` by `EnvironmentNode`, which
  prefilters on the GPU at first use (a hitch: do it behind the loading screen).
- `scene.environmentNode = node` overrides `scene.environment`. Texture nodes get reflect vector + roughness level for
  radiance and the world normal for irradiance (`context.getUV` / `getTextureLevel`). A non-texture graph is evaluated
  **as written for both**, so a procedural `skyFn( reflectVector )` gives wrong diffuse: bake a PMREM of a tiny sky
  scene instead.
- `scene.backgroundNode = node` overrides `scene.background` and is multiplied by `scene.backgroundIntensity`. Cube and
  equirect-mapped textures are sampled directly; `backgroundBlurriness > 0` goes through `pmremTexture`.
- Local probe: `const crt = new CubeRenderTarget( 256, { type: HalfFloatType } )`,
  `new CubeCamera( 0.1, 200, crt ).update( renderer, scene )` (6 renders: once, or amortized), then
  `material.envNode = pmremTexture( crt.texture )` or raw `cubeTexture( crt.texture, dir, level )`.
  `crt.fromEquirectangularTexture( renderer, tex )` converts an equirect.

## 5. Light probes, irradiance volumes, 3D textures

- `LightProbe` (one global L2 SH in `probe.sh`, plus `intensity`) is supported; no spatial variation.
- Addon `LightProbeGrid` (`three/addons/lighting/LightProbeGrid.js`):
  `new LightProbeGrid( width, height, depth, nx, ny, nz )`, position it,
  `grid.bake( renderer, scene, { near, far, bounces } )`, `scene.add( grid )`. It is a `Light`: every lit node material
  gets L2 SH irradiance from an RGBA half-float, linear-filtered `RenderTarget3D` atlas. The bake is all GPU, needs
  `WebGPURenderer` after `init()`, and can be ranged (`start`, `count`) over frames. WebGL 2 backend behavior
  unverified. Adding it changes the light list (one recompile, at load).
- Also shipped (ultra-tier candidates): `three/addons/lighting/vxgi/VXGINode.js` (voxel cone traced GI post node, static
  geometry, dynamic lights) and `three/addons/tsl/display/SSGINode.js`. Own light grid (the planned cheat):

```js
import { texture3D, positionWorld } from 'three/tsl'
import { Data3DTexture, RGBAFormat, HalfFloatType, LinearFilter, ClampToEdgeWrapping } from 'three/webgpu'
const data = new Uint16Array(nx * ny * nz * 4) // half floats: DataUtils.toHalfFloat( v )
const grid = new Data3DTexture(data, nx, ny, nz)
grid.format = RGBAFormat
grid.type = HalfFloatType
grid.minFilter = grid.magFilter = LinearFilter
grid.wrapS = grid.wrapT = grid.wrapR = ClampToEdgeWrapping
grid.needsUpdate = true
const uvw = positionWorld.sub(gridMin).div(gridSize) // gridMin, gridSize: uniform( Vector3 )
const ambient = texture3D(grid, uvw).rgb // trilinear
```

- `texture3D( value, uvNode, levelNode )`, `texture3DLoad( tex, ivec3 )` (texel fetch, no sampler),
  `texture3DLevel( tex, uvw, level )`. Default uv is `vec3( 0.5 )`; `texture.matrix` is ignored.
- Filtering: three treats a texture as unfilterable when it is `FloatType` and `float32Filterable` is unavailable
  (`WGSLNodeBuilder.js:860`; the feature is `float32-filterable` on WebGPU, `OES_texture_float_linear` on WebGL 2).
  `HalfFloatType` is not on that list, and `LightProbeGrid` itself linear-filters an RGBA half-float 3D target, so **use
  RGBA + `HalfFloatType` + `LinearFilter` for anything trilinear**.
- GPU-written volumes: `RenderTarget3D` (render per slice) or `Storage3DTexture` with `storageTexture3D()` /
  `textureStore()` in compute. Treat storage textures as WebGPU-only and fill a `Data3DTexture` on the CPU for the
  fallback tier.

## 6. Fog

```js
import { fog, rangeFogFactor, densityFogFactor, exponentialHeightFogFactor, color, uniform } from 'three/tsl'
scene.fogNode = fog(color(0x0a1418), densityFogFactor(uniform(0.02))) // exp2 on view Z
scene.fogNode = fog(fogColorNode, exponentialHeightFogFactor(density, heightY)) // below world Y `height`
scene.fogNode = fog(fogColorNode, rangeFogFactor(near, far)) // smoothstep( near, far, viewZ )
```

- `fog( color, factor )` is `vec4( mix( output.rgb, color, factor ), output.a )`, applied at the end of every material
  with `material.fog === true` (the default; `NodeMaterial.js:1210`). `scene.fogNode` wins over `scene.fog` (`Fog` /
  `FogExp2` are converted for you). Color and factor can be any nodes.
- The fog node's cache key is part of the scene key: changing the fog _graph_ recompiles materials; change uniforms.
- This is forward, per-material, before tone mapping: the right fog for the fallback tier, and a thin base layer under
  the raymarched volumetrics on the other tiers.

## 7. Volumetrics the way three does it

`VolumeNodeMaterial` (`'three/webgpu'`; lighting model `src/nodes/functions/VolumetricLightingModel.js`). Defaults:
`transparent`, `BackSide`, `depthTest = false`, `depthWrite = false`, `lights = true`, `steps = 25` (a uniform).

```js
import { gaussianBlur } from 'three/addons/tsl/display/GaussianBlurNode.js'
import { pass, screenUV, texture3D, time, vec3, Fn, interleavedGradientNoise, screenCoordinate } from 'three/tsl'
import { VolumeNodeMaterial, Mesh, BoxGeometry, Layers } from 'three/webgpu'
const LAYER_VOL = 10
const volMat = new VolumeNodeMaterial()
volMat.steps = 12
volMat.offsetNode = interleavedGradientNoise(screenCoordinate) // per-pixel start jitter, in steps
volMat.scatteringNode = Fn(({ positionRay }) => {
    // called once per march step
    const n = texture3D(noise3D, positionRay.mul(0.1).add(vec3(time.mul(0.02), 0, 0))).r
    return n.mul(0.6).add(0.2) // density multiplier
})
const volume = new Mesh(new BoxGeometry(80, 20, 80), volMat) // the march spans camera <-> back face
volume.name = 'fog-volume'
volume.layers.disableAll()
volume.layers.enable(LAYER_VOL)
pointLight.layers.enable(LAYER_VOL)
spotLight.layers.enable(LAYER_VOL) // else they do not light the volume
const scenePass = pass(scene, camera)
volMat.depthNode = scenePass.getTextureNode('depth').sample(screenUV) // occlusion by scene depth
const volLayers = new Layers()
volLayers.disableAll()
volLayers.enable(LAYER_VOL)
const volPass = pass(scene, camera, { depthBuffer: false })
volPass.setLayers(volLayers)
volPass.setResolutionScale(0.25) // quarter res
const composed = scenePass.add(gaussianBlur(volPass, null, 2).mul(intensity)) // the blur is the denoise
```

The composition follows three's volumetric lighting examples from memory (their HTML is not in the npm package); each
symbol exists in `src/`, the whole was not run.

- One mesh, one fragment loop of `steps` iterations. **Each step evaluates every light of the lights node including its
  shadow lookup** (`context.shadowPositionWorld = positionRay`): cost per pixel = steps x lights x shadow taps. Cap it
  with `volMat.lightsNode = lights( [ ... ] )`, low resolution and few steps.
- `direct()` returns early when `light.distance === undefined`: **`DirectionalLight` does not scatter**. Only
  `PointLight`, `SpotLight` and `RectAreaLight` do. For lightning shafts use a far, wide spot or `godrays()`.
- `volMat.scatteringEmissiveNode = ( { positionRay } ) => vec3` adds self-lit fog (ambient glow, light-grid GI).
- `godrays( depthNode, camera, light )` from `three/addons/tsl/display/GodraysNode.js`: a post march of one
  **directional or point** light's shadow map (`raymarchSteps` 60, `density`, `maxDensity`, `distanceAttenuation`
  uniforms; shadows must be enabled). Denoise with `bilateralBlur( node, directionNode, sigma, sigmaColor )`, composite
  with `depthAwareBlend( base, blend, depth, camera, options )` (same folder).
- Hand-rolled post march: shadow lookups from section 2.1, world position from
  `getViewPosition( screenUV, depth, cameraProjectionMatrixInverse )`.

## 8. Planar reflections: `reflector()`

```js
import { reflector, texture, uv, time, mix } from 'three/tsl'
const refl = reflector({ resolutionScale: 0.5, generateMipmaps: false, bounces: false, depth: false })
refl.target.rotateX(-Math.PI / 2) // target's +Z is the mirror normal: now +Y (a floor)
refl.target.position.y = waterLevelM
refl.target.name = 'water-reflector-target'
scene.add(refl.target) // or waterMesh.add( refl.target )
const ripple = texture(normalMap, uv().mul(8).add(time.mul(0.03)))
    .xy.sub(0.5)
    .mul(0.04)
refl.uvNode = refl.uvNode.add(ripple) // distort: the default uvNode is screenUV.flipX()
waterMaterial.colorNode = mix(baseColor, refl.rgb, fresnel) // refl is a TextureNode (vec4)
refl.reflector.resolutionScale = 0.35 // change later through the shared base node
```

- Source: `src/nodes/utils/ReflectorNode.js`; usage as in `examples/jsm/objects/WaterMesh.js:160-164`. Other parameters:
  `samples` (MSAA of the target), `target`, `defaultTexture`.
- Cost: **one extra full scene render per reflector per camera** (`renderer.render( scene, virtualCamera )` into a
  half-float target). `bounces: false` updates once per frame and stops reflectors rendering each other. The render is
  skipped when the camera is behind the plane; the reflecting material is hidden during it.
- The virtual camera is `camera.clone()` made on first use, so it copies the main camera's layers at that moment. To
  keep particles, volumetrics and the gun out of the reflection, put them on a layer and disable it on
  `refl.reflector.virtualCameras.get( camera ).layers` after the first frame.
- `depth: true` exposes `refl.getDepthNode()`. `generateMipmaps: true` allows `refl.blur( amount )` for roughness.
- WebGL 2 backend not exercised. Fallback tier: skip the reflector and reflect `scene.environment` only.
- SSR alternative: `ssr( colorNode, depthNode, normalNode, options )`, `three/addons/tsl/display/SSRNode.js`.

## 9. Screen textures for refraction and soft edges

```js
import {
    viewportSharedTexture,
    viewportDepthTexture,
    viewportLinearDepth,
    linearDepth,
    screenUV,
    normalView,
    perspectiveDepthToViewZ,
    cameraNear,
    cameraFar,
    positionView,
} from 'three/tsl'
// water / glass: the material must be transparent so it draws after the opaque scene exists
const refractUV = screenUV.add(normalView.xy.mul(0.03))
const sceneZ = perspectiveDepthToViewZ(viewportDepthTexture(refractUV), cameraNear, cameraFar) // negative
const thicknessM = positionView.z.sub(sceneZ) // view-space distance behind the surface
const safeUV = thicknessM.greaterThan(0).select(refractUV, screenUV) // reject samples in front of the surface
material.backdropNode = viewportSharedTexture(safeUV).rgb.mul(absorption(thicknessM)) // absorption: yours
const softEdge = viewportLinearDepth.sub(linearDepth()).mul(200).saturate() // soft particles, shoreline foam
```

- `viewportSharedTexture( uv = screenUV, level )`: one framebuffer texture shared by all users (first choice per its
  JSDoc). `viewportTexture()` keeps a private copy per node instance; `viewportMipTexture()` adds mips for frosted
  refraction; `viewportOpaqueMipTexture( uv, level )` is a shared singleton with mips.
- `viewportDepthTexture( uv )` is raw depth (0..1); `viewportLinearDepth` is `linearDepth( viewportDepthTexture() )`;
  `depth` is this fragment's depth; `linearDepth( node? )` linearizes. Each implies a framebuffer copy when used, and
  only makes sense in transparent materials. `material.backdropAlphaNode` blends the backdrop.
- In post: `scenePass.getTextureNode( 'depth' )`, `scenePass.getViewZNode()`, `scenePass.getLinearDepthNode()`.

## 10. Suggested defaults for Tidewall Station 9 (untested estimates, tune with the profiler)

- Ultra: `DynamicLighting` ~32 lights; 2 spots 2048 PCF + 1 point; volume 0.5 res, 24 steps; `reflector` 1.0 + SSR.
- High (M1): `DynamicLighting` ~12; 1 spot 1024 PCF, `autoUpdate` off where static; volume 0.25 res, 12 steps;
  `reflector` 0.5, `bounces: false`.
- Low / WebGL 2: 4 fixed lights on the default `LightsNode`; 1 spot 512 Basic or none; height `fogNode` only; PMREM
  environment only (no reflector, no compute-written 3D textures, no `ClusteredLighting`).
