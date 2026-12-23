# r187 official WebGPU examples: digest for Tidewall Station 9

Source: `raw.githubusercontent.com/mrdoob/three.js/r187/examples/<name>.html`, reachable, fetched Dec 23 ~04:00 UTC.
Every `three/tsl` name below is in the export list of the installed `node_modules/three/build/three.tsl.js`; every addon
path exists under `node_modules/three/examples/jsm`. Nothing here was run on a GPU.

- **404 at r187 (do not exist):** `webgpu_lights_tiled` (see 5), `webgpu_indirect` (use `webgpu_struct_drawindirect`),
  `webgpu_postprocessing_ssr_blurred`, `webgpu_volume_fog`.
- **Only skimmed** (the quoted lines are all I checked): `compute_birds`, `particles_snow`, `volume_lighting_rectarea`,
  `procedural_terrain`, `instance_mesh`, `mesh_batch`, `performance_renderbundle`, `vfx_flames`, `vfx_tornado`.

## 0. What changed and will bite

- `THREE.PostProcessing` is deprecated since r183 (warns, wraps `RenderPipeline`). Use
  `new THREE.RenderPipeline( renderer )`, set `.outputNode`, call `.render()`; after swapping `outputNode` set
  `.needsUpdate = true`. `.outputColorTransform = false` plus `node.renderOutput()` gives manual tone mapping.
- Post effects are NOT in `three/tsl`; import from `three/addons/tsl/display/*`. In `three/tsl`:
  `pass depthPass mrt output velocity emissive diffuseColor normalView metalness roughness sample packNormalToRGB unpackRGBToNormal interleavedGradientNoise screenCoordinate screenUV builtinAOContext builtinShadowContext builtinGIContext`.
- `PassNode`:
  `setMRT getTexture(name) getTextureNode(name='output') getPreviousTextureNode getViewZNode() getLinearDepthNode() setLayers(layers) setResolutionScale(s)`.
  `setResolution` is deprecated (r181).
- NOT exported from `three/tsl`: `storageObject`, `indirect`, `overrideMaterial`, `directionalLightShadow`,
  `rectAreaLight`. `.toInspector()` in the examples is a node method for the Inspector addon; drop it.
- These examples `throw new Error( 'No WebGPU support' )`: `compute_birds`, `compute_cloth`, `compute_water`, `hdr`,
  `struct_drawindirect`, `tsl_vfx_linkedparticles`, `meshlets*`, `vxgi*`: plan them as WebGPU-tier only. The WebGL 2
  backend runs compute via transform feedback and has no indirect draw (no `indirect` in `WebGLBackend.js`).

## 1. Volumetric light and fog: `webgpu_volume_lighting`

```js
import { gaussianBlur } from 'three/addons/tsl/display/GaussianBlurNode.js' // ( node, directionNode, sigma, options )
import { bayer16 } from 'three/addons/tsl/math/Bayer.js'
const mat = new THREE.VolumeNodeMaterial() // defaults: steps 25, lights true, BackSide, no depth test/write
mat.steps = 12
mat.offsetNode = bayer16(screenCoordinate) // dither the ray start against banding
mat.scatteringNode = Fn(({ positionRay }) => {
    const t = vec3(time, 0, time.mul(0.3))
    const g = (s, ts = 1) => texture3D(noise3D, positionRay.add(t.mul(ts)).mul(s).mod(1), 0).r.add(0.5)
    return smokeAmount.mix(1, g(0.1).mul(g(0.05, 1)).mul(g(0.02, 2)))
})
const vol = new THREE.Mesh(new THREE.BoxGeometry(20, 10, 20), mat)
vol.receiveShadow = true
vol.layers.disableAll()
vol.layers.enable(10)
pointLight.layers.enable(10)
spotLight.layers.enable(10) // lights must be on the layer too
const volLayer = new THREE.Layers()
volLayer.disableAll()
volLayer.enable(10)
const scenePass = pass(scene, camera)
mat.depthNode = scenePass.getTextureNode('depth').sample(screenUV) // rays stop at scene depth
const volPass = pass(scene, camera, { depthBuffer: false })
volPass.setLayers(volLayer)
volPass.setResolutionScale(0.25)
renderPipeline.outputNode = scenePass.add(gaussianBlur(volPass, uniform(0.6)).mul(intensity))
```

- `noise3D` is a `THREE.Data3DTexture` (128 cubed, `RedFormat`, linear, repeat, `unpackAlignment = 1`). Cost is steps x
  lights x shadow taps per pixel, hence the 0.25 scale. `spotLight.map` colors the shafts.
- `_traa` variant (ultra): no layer trick; `mat.transparent = true; mat.blending = THREE.AdditiveBlending`, depth from
  `depthPass( scene, camera )` with `prePass.transparent = false`, jitter
  `mat.offsetNode = fract( interleavedGradientNoise( screenCoordinate.add( vec2( tOff, tRot ).mul( 100 ) ) ).add( tOff ) )`
  with Halton(2,3) uniforms cycled over 32 frames, then `traa(...)` (2.3) resolves the noise. The example omits
  `setPixelRatio`.
- `_rectarea`: `THREE.RectAreaLightNode.setLTC( RectAreaLightTexturesLib.init() )` from
  `three/addons/lights/RectAreaLightTexturesLib.js`, then `new THREE.RectAreaLight( color, 5, 4, 10 )` on the layer.
- `webgpu_volume_caustics`: same volume at scale `.5` plus `material.castShadowNode` (5) for colored light in fog.

## 2. Post chain

### 2.1 `webgpu_postprocessing_ssr`

```js
import { smaa } from 'three/addons/tsl/display/SMAANode.js'
import { ssr } from 'three/addons/tsl/display/SSRNode.js' // ssr( colorNode, depthNode, normalNode, options )
scenePass.setMRT(mrt({ output, normal: packNormalToRGB(normalView), metalrough: vec2(metalness, roughness) }))
scenePass.getTexture('normal').type = THREE.UnsignedByteType // 8-bit attachments save bandwidth
scenePass.getTexture('metalrough').type = THREE.UnsignedByteType
const color = scenePass.getTextureNode('output'),
    depth = scenePass.getTextureNode('depth')
const mr = scenePass.getTextureNode('metalrough')
const normal = sample((uv) => unpackRGBToNormal(scenePass.getTextureNode('normal').sample(uv)))
const ssrPass = ssr(color, depth, normal, { metalnessNode: mr.r, roughnessNode: mr.g })
ssrPass.quality.value = 0.5
ssrPass.maxDistance.value = 1
ssrPass.thickness.value = 0.03
ssrPass.intensity.value = 1
ssrPass.blurQuality = 1
ssrPass.binaryRefine = false // also .resolutionScale, .screenEdgeFade
renderPipeline.outputNode = smaa(color.add(ssrPass.rgb))
```

Options (`SSRNodeOptions` JSDoc): `stochastic=false`, `metalnessNode`, `roughnessNode`, `reflectNonMetals=false`,
`specularNode`, `specularF90Node`, `environmentNode` (equirect with CPU data, not PMREM), `envImportanceSampling`,
`diffuseNode`. **For us:** with `reflectNonMetals=false` non-metals are skipped, so wet concrete and water need high
metalness in the MRT or `reflectNonMetals: true`. `maxDistance 1`, `thickness .03` suit a tabletop: retune for a hall.

### 2.2 `webgpu_postprocessing_ssgi`, `_ao`, `_sss`

```js
import { ssgi } from 'three/addons/tsl/display/SSGINode.js' // ssgi( beautyNode, depthNode, normalNode, camera )
scenePass.setMRT(mrt({ output, diffuseColor, normal: packNormalToRGB(normalView), velocity }))
const gi = ssgi(color, depth, normal, camera)
gi.sliceCount.value = 2
gi.stepCount.value = 8 // defaults 1, 12; radius 12, giIntensity 10, aoIntensity 1
const comp = vec4(add(color.rgb.mul(gi.getAONode()), diffuse.rgb.mul(gi.getGINode().rgb)), color.a)
renderPipeline.outputNode = traa(comp, depth, vel, camera) // gi.useTemporalFiltering = true needs TRAA
import { ao } from 'three/addons/tsl/display/GTAONode.js' // ao( depthNode, normalNode, camera ); ssao() same args
import { sss } from 'three/addons/tsl/display/SSSNode.js' // sss( depthNode, camera, mainLight ): contact shadows
const aoPass = ao(prePassDepth, prePassNormal, camera) // prePass: separate MRT pass, normal + velocity
scenePass.contextNode = builtinAOContext(aoPass.getTextureNode().sample(screenUV).r) // AO on ambient only
scenePass.contextNode = builtinShadowContext(sssSample, dirLight) // or an extra shadow term
```

SSGI is screen-space only (off-screen lights add nothing) and noisy without TRAA: keep our light grid as the base. GTAO
defaults `radius .25`, `samples 16`, `useTemporalFiltering false`; `ssao` (`SSAONode.js`) is self-denoised.

### 2.3 TRAA, emissive bloom, DoF, motion blur

```js
import { bloom } from 'three/addons/tsl/display/BloomNode.js' // bloom( node, strength, radius, threshold )
import { dof } from 'three/addons/tsl/display/DepthOfFieldNode.js'
import { motionBlur } from 'three/addons/tsl/display/MotionBlur.js' // ( input, velocity, numSamples = int( 16 ) )
import { traa } from 'three/addons/tsl/display/TRAANode.js' // traa( beautyNode, depthNode, velocityNode, camera )
const m = mrt({ output, emissive: vec4(emissive, output.a) })
m.setBlendMode('emissive', new THREE.BlendMode(THREE.NormalBlending)) // transparents blend in the attachment
scenePass.setMRT(m)
const bloomPass = bloom(scenePass.getTextureNode('emissive'), 2.5, 0.5) // .strength .radius .threshold uniforms
const dofPass = dof(color, scenePass.getViewZNode(), uniform(500), uniform(200), uniform(10))
const mBlur = motionBlur(color, scenePass.getTextureNode('velocity').mul(blurAmount))
```

- TRAA jitters the camera itself; props `depthThreshold .0005`, `maxVelocityLength 128`, `useSubpixelCorrection`. Also
  in r187: `taau()` (`TAAUNode.js`, same args, temporal upscale) and `fsr1( node, sharpness, denoise )`: candidates for
  the automatic resolution scaler.
- The bloom example sets the emissive attachment to `UnsignedByteType`, which clamps at 1: leave it float for HDR.
- `dof( node, viewZNode, focusDistance, focalLength, bokehScale )`: world units along view Z; example scene is huge.
- Velocity includes camera motion, so mouse-look smears everything: scale `blurAmount` by frame time.

### 2.4 `webgpu_hdr`: HDR canvas (WebGPU only), and `webgpu_mrt`

```js
import { ExtendedSRGBColorSpace, ExtendedSRGBColorSpaceImpl } from 'three/addons/math/ColorSpaces.js'
THREE.ColorManagement.define({ [ExtendedSRGBColorSpace]: ExtendedSRGBColorSpaceImpl })
const renderer = new THREE.WebGPURenderer({ antialias: true, outputType: THREE.HalfFloatType })
renderer.outputColorSpace = ExtendedSRGBColorSpace
const p = pass(scene, camera, { type: THREE.HalfFloatType })
p.renderTarget.texture.colorSpace = ExtendedSRGBColorSpace
```

`WebGPUBackend.js`: `outputType === HalfFloatType` configures the canvas with tone mapping mode `'extended'`, else
`'standard'`; detect the display with `matchMedia( '(dynamic-range: high)' )`. It is a constructor option, so toggling
HDR means a new renderer. The example applies no tone mapping; ours must leave headroom above 1 on the HDR tier only.
MRT example: `new THREE.WebGPURenderer( { requiredLimits: { maxColorAttachments: 5 } } )` for more than 4 attachments;
an X-ray split view is `mix( output.renderOutput(), normal, step( 0.4, screenUV.x ) )` with
`outputColorTransform = false`.

## 3. Compute

### 3.1 `webgpu_compute_particles_rain`: rain colliding with a top-down world-position capture

```js
const positionBuffer = instancedArray(maxCount, 'vec3'),
    velocityBuffer = instancedArray(maxCount, 'vec3')
collisionPosMaterial.colorNode = positionWorld // ortho camera looking down, layer 1, RT 1024 HalfFloat nearest
const computeParticles = Fn(() => {
    const position = positionBuffer.element(instanceIndex)
    position.addAssign(velocityBuffer.element(instanceIndex))
    const floorY = texture(collisionPosRT.texture, position.xz.add(50).div(100)).y.add(0.05)
    If(position.y.add(-0.9).lessThan(floorY), () => {
        ripplePositionBuffer.element(instanceIndex).xz = position.xz // second buffer: ripple where it landed
        position.y = 25
        position.x = hash(instanceIndex.add(time)).mul(100).add(-50)
    })
})()
    .compute(maxCount)
    .setName('Particles')
rainMaterial.positionNode = positionGeometry.add(positionBuffer.toAttribute())
rainMaterial.vertexNode = billboarding({ horizontalRotation: true })
const rain = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 2), rainMaterial)
rain.count = instanceCount // Mesh.count: instanced draw without instance matrices
```

Each frame the example renders the capture (`scene.overrideMaterial = collisionPosMaterial`, `setRenderTarget`), then
`renderer.compute( computeParticles )`, then the scene. Pitfalls: integration is per frame, not per second (multiply by
`deltaTime`); a static level can capture once. For us, landings should also feed the water sim.

### 3.2 `webgpu_compute_cloth`: mass-spring, two passes per substep (core copied from the example)

```js
const vertexPositionBuffer = instancedArray(posArray, 'vec3').setPBO(true) // setPBO matters on WebGL 2 only
const computeSpringForces = Fn(() => {
    // one invocation per spring
    const vertexIds = springVertexIdBuffer.element(instanceIndex) // uvec2
    const p0 = vertexPositionBuffer.element(vertexIds.x),
        p1 = vertexPositionBuffer.element(vertexIds.y)
    const delta = p1.sub(p0).toVar()
    const dist = delta.length().max(EPSILON).toVar()
    const restLength = springRestLengthBuffer.element(instanceIndex)
    springForceBuffer
        .element(instanceIndex)
        .assign(dist.sub(restLength).mul(stiffnessUniform).mul(delta).mul(0.5).div(dist))
})()
    .compute(springCount)
    .setName('Spring Forces')
const computeVertexForces = Fn(() => {
    // one per vertex, gathers its springs
    const params = vertexParamsBuffer.element(instanceIndex).toVar() // uvec3: isFixed, count, pointer
    If(params.x, () => {
        Return()
    })
    const force = vertexForceBuffer.element(instanceIndex).toVar('vertexForce')
    force.mulAssign(dampeningUniform)
    Loop({ start: ptrStart, end: ptrEnd, type: 'uint', condition: '<' }, ({ i }) => {
        // params.z .. z + y
        const springId = springListBuffer.element(i).toVar('springId')
        const factor = select(springVertexIdBuffer.element(springId).x.equal(instanceIndex), 1.0, -1.0)
        force.addAssign(springForceBuffer.element(springId).mul(factor))
    }) // then gravity force.y.subAssign( 0.00005 ), triNoise3D wind, sphere push-out
    vertexForceBuffer.element(instanceIndex).assign(force)
    vertexPositionBuffer.element(instanceIndex).addAssign(force)
})()
    .compute(vertexCount)
    .setName('Vertex Forces')
```

Render side: a `vertexIds` (uvec4) attribute; `positionNode = Fn( ( { material } ) => ... )` averages four sim vertices
and sets `material.normalNode = transformNormalToView( cross( tangent, bitangent ) ).toVarying()`. Constants are per
substep, so use a fixed timestep. Material is `MeshPhysicalNodeMaterial` with `sheen`.

### 3.3 `webgpu_compute_water`: heightfield ripples, ping-pong buffers, 2D dispatch

```js
const heightA = instancedArray(heightArray).setName('HeightA')
const heightB = instancedArray(new Float32Array(heightArray)).setName('HeightB')
const prevHeight = instancedArray(prevHeightArray).setName('PrevHeight')
const makeStep = (read, write) =>
    Fn(() => {
        const height = read.element(instanceIndex).toVar(),
            prev = prevHeight.element(instanceIndex).toVar()
        const n = north.add(south).add(east).add(west) // read.element( clamped neighbor index ), min()/max()
        n.mulAssign(0.5)
        n.subAssign(prev)
        const newHeight = n.mul(viscosity) // + impulse from float( globalId.x ).mul( 1 / WIDTH ), .y
        prevHeight.element(instanceIndex).assign(height)
        write.element(instanceIndex).assign(newHeight)
    })().computeKernel([16, 16]) // workgroup size
renderer.compute(pingPong === 0 ? computeAtoB : computeBtoA, [8, 8, 1]) // WIDTH 128 = 8 groups x 16
waterMaterial.positionNode = Fn(() => vec3(positionLocal.x, positionLocal.y, currentHeight(vertexIndex)))()
// currentHeight( i ) = select( readFromA, heightA.element( i ), heightB.element( i ) ); readFromA = uniform( 1 )
```

`renderer.compute( nodes, dispatchSize )` takes a number, an array or an `IndirectStorageBufferAttribute`, and throws if
the node was made with `.compute( count )`: use `.computeKernel()`. Plane vertex order must match the grid. Floating
bodies use `instancedArray( data, struct )` with `.element( i ).get( 'position' )`. Example viscosity is 0.96.

### 3.4 Particles by the hundred thousand

- `webgpu_tsl_compute_attractors_particles`: 2^18 sprites.
  `new THREE.SpriteNodeMaterial( { blending: THREE.AdditiveBlending, depthWrite: false } )`,
  `positionNode = positionBuffer.toAttribute()`, `scaleNode`, `new THREE.InstancedMesh( geometry, material, count )`,
  `uniformArray( [ ... ] )`, `Loop( n, ( { i } ) => ... )`.
- `webgpu_tsl_vfx_linkedparticles`: older spelling
  `storage( new THREE.StorageInstancedBufferAttribute( n, 4 ), 'vec4', n )`; a separate spawn compute
  `.compute( nbToSpawn.value )`; life stored in `.w`.
- `three/addons/gpgpu/BitonicSort.js`, `CountingSort.js` exist (not read): sorted transparent particles.

## 4. GPU-driven drawing

```js
const drawBuffer = new THREE.IndirectStorageBufferAttribute(new Uint32Array(5), 5) // webgpu_struct_drawindirect
geometry.setIndirect(drawBuffer) // BufferGeometry.setIndirect( indirect, indirectOffset = 0 )
const DrawBuffer = struct(
    {
        vertexCount: 'uint',
        instanceCount: { type: 'uint', atomic: true },
        firstVertex: 'uint',
        firstInstance: 'uint',
        offset: 'uint',
    },
    'DrawBuffer',
)
const drawStorage = storage(drawBuffer, DrawBuffer, drawBuffer.count)
const initDraw = Fn(() => {
    const d = drawStorage.element(0)
    d.get('vertexCount').assign(3)
    atomicStore(d.get('instanceCount'), uint(0))
    d.get('firstVertex').assign(0)
    d.get('firstInstance').assign(0)
    d.get('offset').assign(0)
})().compute(1)

import { MeshletDrawingPipeline } from 'three/addons/pipelines/MeshletDrawingPipeline.js' // webgpu_meshlets
import { VisibilityBufferDrawingPipeline } from 'three/addons/pipelines/VisibilityBufferDrawingPipeline.js'
const standardPipeline = renderer.drawingPipeline // set the new one BEFORE await renderer.init()
renderer.drawingPipeline = new MeshletDrawingPipeline({ debug: true, occlusionCulling: false })
const mesh = new THREE.InstancedMesh(geometry, material, count)
mesh.frustumCulled = false // the pipeline culls per instance on the GPU
pipeline.lodThreshold = 1
pipeline.debug = false // debug shows meshlet colors: a free X-ray view
```

- Indirect: the example uses `InstancedBufferGeometry` with non-indexed triangles and only stores a count
  (`atomicStore( ...get( 'instanceCount' ), n )`), and it computes AFTER `renderer.render`. A real cull pass
  (`atomicAdd` on the count, survivor ids into a second buffer) is our extension: `atomicAdd` is exported but that
  pattern is unverified, and indexed draws need the indexed field layout. No WebGL 2 path: low tier draws everything.
- **Meshlets (new in r187):** per the example comments the pipeline generates meshlets and LODs itself, culls and
  selects LOD on the GPU and evaluates `positionNode` there.
  `VisibilityBufferDrawingPipeline( { maxRasterSize: 16, debug, occlusionCulling } )` adds a software rasterizer. WebGPU
  only. **Spike it first** against our materials, shadows and MRT; compute culling plus indirect draw is plan B.
- `mesh.instanceMatrix.setUsage( THREE.DynamicDrawUsage )`; `mesh.count` can shrink at runtime.
- `new THREE.BatchedMesh( geometryCount, vertexCount, indexCount, material )`, `addGeometry()`,
  `perObjectFrustumCulled`, `sortObjects`: CPU culling, fine for the low tier.
- `new THREE.BundleGroup()` instead of `Group` records a render bundle; `group.static`, `group.needsUpdate = true`.

## 5. Lights, shadows, GI

```js
import { vxgi } from 'three/addons/lighting/vxgi/VXGINode.js' // vxgi( depth, normal, scene, camera, resolution = 128 )
const giPass = vxgi(prePassDepth, prePassNormal, scene, camera, 64) // voxels on the longest axis, max 256
const aoNode = giPass.getAONode().sample(screenUV).r,
    giNode = giPass.getGINode().sample(screenUV).rgb
scenePass.contextNode = builtinGIContext(aoNode, giNode)
renderPipeline.outputNode = traa(scenePass, prePassDepth, prePassVelocity, camera) // TRAA resolves the cone noise
// giPass.coneCount.value 2..8, giPass.coneAngle.value 10..90, giPass.bounces 0..2, giPass.debugLevel.value
```

- **`webgpu_vxgi` (new in r187):** voxel cone-traced GI, WebGPU only, cost unmeasured: ultra candidate.
  `builtinGIContext( ao, irradiance )` is also the clean hook for our own light-grid cheat: build the irradiance node
  from the grid and set it once as `scenePass.contextNode` instead of patching every material.
- **Many lights:** no `TiledLighting` in r187. `three/addons/lighting/` has `ClusteredLighting.js`,
  `DynamicLighting.js`, `LightProbeGrid.js`, `LightMapper.js`, `vxgi/`.
  `renderer.lighting = new ClusteredLighting( maxLights = 1024, tileSize = 32, zSlices = 24, maxLightsPerCluster = 64 )`
  or `new DynamicLighting( { maxPointLights: 64 } )`. Neither was run here.
- **CSM:** `import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js'`;
  `light.shadow.shadowNode = new CSMShadowNode( light, { cascades: 4, maxFar: 1000, mode: 'practical' } )`;
  `csm.updateFrustums()` on changes.
- **Caustics / colored shadows:** `renderer.shadowMap.transmitted = true`,
  `material.castShadowNode = vec4( rgb, alpha )`, `castShadowPositionNode`,
  `light.shadow.mapType = THREE.HalfFloatType`. Use: a searchlight through the rippling water surface projecting
  caustics on the cistern floor.

## 6. Water surface and reflections

```js
const reflection = reflector({ resolutionScale: 0.2 }) // three/tsl; also generateMipmaps, bounces, depth, samples
reflection.target.rotateX(-Math.PI / 2) // target is an Object3D: place it at the water level
reflection.uvNode = reflection.uvNode.add(floorNormalOffset)
scene.add(reflection.target)
floorMaterial.emissiveNode = reflection.mul(0.25) // webgpu_reflection

const depth = linearDepth() // webgpu_backdrop_water
const refractionUV = screenUV.add(vec2(0, waterIntensity.mul(0.1)))
const behind = linearDepth(viewportDepthTexture(refractionUV)).sub(depth)
const finalUV = behind.lessThan(0).select(screenUV, refractionUV) // never refract what is in front
waterMaterial.backdropNode = depthEffect.mix(viewportSharedTexture(), viewportSharedTexture(finalUV).mul(tint))
waterMaterial.backdropAlphaNode = depthRefraction.oneMinus()
waterMaterial.transparent = true
```

- `reflector` renders the scene again every frame: one plane, low scale, high and ultra only; SSR or env on low.
- Backdrop water needs no extra pass. Same example: underwater blur via `gaussianBlur( color ).directionNode`, mask from
  `objectPosition( camera ).y`; `voronoi2d`, `voronoi3d` from `three/addons/tsl/math/voronoiNoise.js`.
- `webgpu_tsl_raging_sea`: `positionNode` displaced by `mx_noise_float( p, 1, 0 )` in
  `Loop( { start: float( 1 ), end: n.add( 1 ) }, ( { i } ) => ... )`; normal rebuilt from two displaced neighbors,
  `normalNode = transformNormalToView( toA.cross( toB ) )`. Terrain adds `varying( vec3() )`, `shadow.normalBias .05`.

## 7. VFX and unread addons worth a look

- `vfx_flames`: `SpriteNodeMaterial( { side: DoubleSide } )` + `colorNode = Fn( ... )`, `spherizeUV`, `billboarding`.
- `vfx_tornado`: `material.outputNode = Fn( () => vec4( ... ) )` skips lighting; emissive over 1 feeds
  `bloom( scenePassColor, 1, 0.1, 1 )`.
- Exist, signatures grepped, bodies unread: `tsl/utils/SoftParticles.js`
  `softParticles( { opacity, distance, contrast } )`, `tsl/math/curlNoise.js` `curlNoise( p )`, `GodraysNode.js`
  `godrays( depthNode, camera, light )`, `LensflareNode.js`, `FilmNode.js`, `ChromaticAberrationNode.js`,
  `Lut3DNode.js`, `lensDirt.js`, `radialBlur.js`, `depthAwareBlur.js`, `RecurrentDenoiseNode.js`,
  `TemporalReprojectNode.js`, `OITPassNode.js`.
