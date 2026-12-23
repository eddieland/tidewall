# API cheat sheet: renderer bootstrap, materials, TSL authoring (three r187)

Every symbol was checked against the installed `three@0.187.0` (`src`, `build/three.tsl.js`, `build/three.webgpu.js`);
the snippets in sections 4, 6, 8, 9, 10 were constructed in Node against that build (graph build only, no GPU run).
Classes and constants come from `'three/webgpu'`, shader functions from `'three/tsl'`. Never also import `'three'`.

## 1. Renderer bootstrap

```js
import { WebGPURenderer, HalfFloatType, setConsoleFunction } from 'three/webgpu'
const renderer = new WebGPURenderer({
    canvas,
    antialias: false, // antialias true => 4x MSAA on the default framebuffer (or `samples: n`)
    alpha: false, // default is TRUE (premultiplied canvas); false for an opaque game canvas
    depth: true,
    stencil: false,
    forceWebGL: false, // true => WebGL 2 backend even when WebGPU exists (low tier, testing)
    powerPreference: 'high-performance',
    requiredLimits: {}, // passed to requestDevice; the request FAILS if the adapter cannot meet them
    trackTimestamp: true, // GPU timings; silently off without 'timestamp-query'
    outputType: HalfFloatType, // WebGPU only: canvas rgba16float + toneMapping mode 'extended' (HDR)
    outputBufferType: HalfFloatType, // internal framebuffer type, default HalfFloat (was colorBufferType < r182)
    logarithmicDepthBuffer: false,
    reversedDepthBuffer: false, // also: device (bring your own GPUDevice)
})
await renderer.init() // MUST await before render/compute/hasFeature/backend access
```

- Defaults: `outputColorSpace = SRGBColorSpace`, `toneMapping = NoToneMapping` (tone map in the post pipeline).
- Fallback: unless `forceWebGL`, the constructor installs `getFallback`; if WebGPU init throws (no `navigator.gpu`, null
  adapter, rejected limits) `init()` warns and swaps to `WebGLBackend` (WebGL 2). No exception reaches you.
- The adapter is requested with `featureLevel: 'compatibility'` and **every feature it supports is requested
  automatically**; you never list features. `requiredLimits` is all-or-nothing, so request your own adapter first and
  clamp each wanted limit to `adapter.limits[name]`.
- After init: `renderer.backend.isWebGPUBackend === true` or `.isWebGLBackend`; `renderer.backend.device` is the
  `GPUDevice`; `.compatibilityMode` true on compat-only devices (MSAA forced to 0);
  `renderer.hasFeature('float32-filterable')` is synchronous.
- Deprecated (warn once): `renderAsync`, `computeAsync`, `clearAsync`, `hasFeatureAsync` (r181); `PostProcessing` is
  `RenderPipeline` (r183); `Clock` is `Timer`.

```js
const baseLost = renderer.onDeviceLost // default: console error + sets renderer._isDeviceLost = true
renderer.onDeviceLost = (info) => {
    // { api: 'WebGPU' | 'WebGL', message, reason, originalEvent }
    baseLost.call(renderer, info) // keep: it turns render()/compute()/compileAsync() into no-ops
    showFatalOverlay(`GPU device lost: ${info.message}`)
}
renderer.onError = (info) => report(info.type, info.message) // uncaptured GPUValidationError / OutOfMemory / ...
```

three assigns `device.onuncapturederror` itself: do NOT assign that property; override `renderer.onError` or use
`device.addEventListener('uncapturederror', fn)`. WebGL context loss also arrives at `onDeviceLost`.

### Detecting failed shaders and pipelines (never a black screen)

1. **TSL graph build throws** (bad types, undefined node): `NodeManager` catches it, logs `THREE.TSL: <error>` and
   rebuilds that object with a default `new NodeMaterial()`. It still draws (plain); nothing throws to your code.
2. **WGSL or pipeline validation fails** (WebGPU): creation runs inside `pushErrorScope('validation')`. On error three
   sets `pipelineData.error = true`, logs `THREE.WebGPURenderer: Render pipeline creation failed (<label>): ...` (also
   `Async render pipeline ...`, `Compute pipeline ...`) plus line diagnostics from `getCompilationInfo()`, and **every
   later draw of that pipeline is silently skipped**. A failed full-screen post quad is a black frame.
3. **GLSL fails** (WebGL 2): `renderer.debug.onShaderError(gl, program, vs, fs)` if set. Never called on WebGPU.

There is no per-material error callback on WebGPU. The reliable hook is three's console router:

```js
const gpuErrors = []
setConsoleFunction((type, message, ...params) => {
    // 'log' | 'warn' | 'error'; REPLACES three's console output
    if (type === 'error') gpuErrors.push(String(message))
    console[type](message, ...params) // so re-emit yourself
})
const before = gpuErrors.length // per feature: build its objects, precompile, compare
await renderer.compileAsync(sceneOrObject, camera, targetSceneOrNull) // uses createRenderPipelineAsync
const failed = gpuErrors.length > before // => disable the feature, show a toast, keep rendering
```

- `compileAsync(scene, camera, targetScene = null, onProgress = null)` always resolves (errors are logged, not thrown)
  and awaits the pipeline error scope, so checking right after it is valid. Lights and environment must be set first.
  Compute: `await renderer.compileComputeAsync(nodeOrArray)`; without it errors show about a frame after the first
  `renderer.compute(node)`.
- `renderer.debug`: `getShaderAsync(scene, camera, object)` -> `{ vertexShader, fragmentShader }`,
  `onNodeBuilderCreated(nodeBuilder, renderObject)`, `checkShaderErrors` (true), `onShaderError` (WebGL 2 only).
- Keep the plain scene pass texture as a fallback `outputNode` for every optional post effect.

`renderer.info`: `frame`, `calls`; `render { calls, frameCalls, drawCalls, triangles, points, lines, timestamp }`;
`compute { calls, frameCalls, timestamp }`;
`memory { geometries, textures, texturesSize, attributes, attributesSize, storageAttributes, storageAttributesSize, uniformBuffers, uniformBuffersSize, programs, renderTargets, total }`
(sizes in bytes). `timestamp` (ms) needs `trackTimestamp` and
`await renderer.resolveTimestampsAsync('render' | 'compute')`. With several passes a frame set `info.autoReset = false`
and call `info.reset()` once per frame.

## 2. NodeMaterial slots

Base `NodeMaterial`: `colorNode` (linear vec3/vec4), `opacityNode`, `alphaTestNode` (float), `maskNode` (bool, false
discards), `normalNode` (**view-space** vec3), `positionNode` (**local-space** vec3, vertex stage), `geometryNode`,
`depthNode`, `envNode`, `aoNode`, `lightsNode`, `backdropNode`, `backdropAlphaNode`, `outputNode` (vec4 replacing the
final color; the lit + fogged result is readable as the `output` node), `fragmentNode` (vec4 replacing lighting
entirely; scene fog still applies unless `material.fog = false`), `vertexNode` (vec4 clip position), `mrtNode`
(per-material MRT outputs), `contextNode`; shadows: `castShadowNode` (vec4, may `discard()`), `maskShadowNode` (bool),
`castShadowPositionNode`, `receivedShadowNode`, `receivedShadowPositionNode`.

| Material                   | Extra slots                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MeshBasicNodeMaterial`    | none; unlit, cheapest                                                                                                                                                                                                                                                                                                                                                                                            |
| `MeshStandardNodeMaterial` | `emissiveNode`, `metalnessNode`, `roughnessNode`. Black with no lights and no environment                                                                                                                                                                                                                                                                                                                        |
| `MeshPhysicalNodeMaterial` | + `clearcoatNode`, `clearcoatRoughnessNode`, `clearcoatNormalNode`, `sheenNode`, `sheenRoughnessNode`, `iridescenceNode`, `iridescenceIORNode`, `iridescenceThicknessNode`, `specularIntensityNode`, `specularColorNode`, `iorNode`, `transmissionNode`, `thicknessNode`, `attenuationDistanceNode`, `attenuationColorNode`, `dispersionNode`, `anisotropyNode`, `diffuseRoughnessNode`, `retroreflectivityNode` |
| `SpriteNodeMaterial`       | `positionNode` is the sprite **center** (e.g. an instanced attribute), `rotationNode` (float), `scaleNode`; `transparent = true` by default                                                                                                                                                                                                                                                                      |
| `PointsNodeMaterial`       | `sizeNode`                                                                                                                                                                                                                                                                                                                                                                                                       |
| `LineBasicNodeMaterial`    | base slots only; 1 px lines                                                                                                                                                                                                                                                                                                                                                                                      |
| Also exist                 | `MeshLambert/Phong/Toon/Matcap/Normal/SSS/ShadowNodeMaterial`, `VolumeNodeMaterial`, `Line2NodeMaterial`, `LineDashedNodeMaterial`                                                                                                                                                                                                                                                                               |

Assigning a slot after the first render needs `material.needsUpdate = true` (recompile). Animate through uniforms.

## 3. Accessors (r187 names)

| Group    | Nodes                                                                                                                                                                                                                                     |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Position | `positionGeometry` (raw attribute), `positionLocal` (after instancing, skinning, `positionNode`), `positionWorld`, `positionView`, `positionWorldDirection`, `positionViewDirection` (fragment to camera, view space), `positionPrevious` |
| Normal   | `normalGeometry`, `normalLocal`, `normalView` and `normalWorld` (include `normalNode`), `normalViewGeometry` and `normalWorldGeometry` (interpolated, no normal map), `normalFlat`                                                        |
| Tangent  | `tangentGeometry/Local/View/World`, `bitangentGeometry/Local/View/World`, `TBNViewMatrix`                                                                                                                                                 |
| Camera   | `cameraPosition`, `cameraNear`, `cameraFar`, `cameraViewMatrix`, `cameraWorldMatrix`, `cameraProjectionMatrix`, `cameraProjectionMatrixInverse`, `cameraNormalMatrix`                                                                     |
| Model    | `modelWorldMatrix`, `modelWorldMatrixInverse`, `modelViewMatrix`, `modelNormalMatrix`, `modelPosition`, `modelScale`, `modelDirection`                                                                                                    |
| Screen   | `screenUV` (0..1), `screenCoordinate` (physical px, **origin top-left on both backends**), `screenSize`, `screenDPR`; `viewportUV`, `viewportCoordinate`, `viewportSize`, `viewport` (relative to `setViewport`)                          |
| Depth    | `depth`, `linearDepth()`, `viewportLinearDepth`, `viewportDepthTexture()`, `perspectiveDepthToViewZ(d, near, far)`, `viewZToPerspectiveDepth`, `getViewPosition(screenUV, depth, projectionMatrixInverse)`                                |
| Indices  | `instanceIndex`, `vertexIndex`, `drawIndex`; `frontFacing` (bool), `faceDirection` (+1 or -1)                                                                                                                                             |
| Time     | `time` (s), `deltaTime` (s), `frameId` (uint): the renderer's own wall clock, updated per render call                                                                                                                                     |

**Not in r187** (old names; they are `undefined`): `transformedNormalView`, `transformedNormalWorld`,
`transformedClearcoatNormalView`, `transformedBumpNormalView`, `transformedBentNormalView` (use `normalView`,
`normalWorld`, `clearcoatNormalView`, `bentNormalView`); `atan2` (use `atan(y, x)`); `PI2` (`TWO_PI`); `tslFn` (`Fn`);
`viewportTopLeft` (`screenUV`); `mx_cell_noise` (`mx_cell_noise_float`); `uniforms()` (`uniformArray`); a free
`onRenderUpdate` export (it is a method); `gaussianBlur` in core TSL (it is the addon
`three/addons/tsl/display/GaussianBlurNode.js`); `DisplayP3ColorSpace` in `three/webgpu`. `label()` still works but is
deprecated: use `setName()`.

Space conversions: `transformNormalToView(localNormal)`; world to view `worldN.transformDirection(cameraViewMatrix)`
(direction first, matrix second); view to world `viewN.transformDirection(cameraWorldMatrix)`; local to world
`modelNormalMatrix.mul(n)`.

## 4. Normals from height, normal maps, parallax, triplanar

- `normalMap(node, scaleNode = null)`: tangent-space vec3 in **0..1 encoding** (it does `* 2 - 1`), returns a view-space
  normal: `mat.normalNode = normalMap(texture(nrm, uv()), vec2(1.5))`. Uses the `tangent` attribute when present,
  otherwise screen-space derivatives.
- `bumpMap(textureNode, scaleNode = null, normalNode = normalView)`: **works only when the height is a `texture()`
  node** (it re-samples the same TextureNode at `uv + dFdx(uv)` through a `getUV` context). A procedural float gives a
  zero gradient, so no bump and no error. For procedural height use derivatives yourself:

```js
import { Fn, float, positionView, normalViewGeometry, faceDirection } from 'three/tsl'
export const bumpFromHeight = Fn(([h, strength]) => {
    // h: float height; returns a view-space normal
    const sx = positionView.dFdx(),
        sy = positionView.dFdy()
    const n = normalViewGeometry.normalize()
    const r1 = sy.cross(n),
        r2 = n.cross(sx)
    const det = sx.dot(r1).mul(faceDirection)
    const grad = det.sign().mul(h.dFdx().mul(strength).mul(r1).add(h.dFdy().mul(strength).mul(r2)))
    return det.abs().mul(n).sub(grad).normalize()
})
mat.normalNode = bumpFromHeight(heightNode, float(0.02))
```

This is three's `perturbNormalArb` without its `normalize()` of the position derivatives, so `strength` is in real
height units and independent of resolution. Derivative bump is blocky up close and shimmers on fine noise: fade the high
octaves by distance, or bake the height (section 9) and use `bumpMap(texture(heightTex, uv), scale)`.

- `parallaxUV(uv, scale)` = `uv.sub(parallaxDirection.mul(scale))`, one step, needs `TBNViewMatrix`. There is no
  built-in parallax occlusion mapping: write the `Loop`.
- `triplanarTexture(texX, texY = null, texZ = null, scale = float(1), position = positionLocal, normal = normalLocal)`
  (alias `triplanarTextures`): the first three must be **TextureNodes** (`texture(tex)`; it reads `.value`). Pass
  `positionWorld, normalWorld` for world mapping. For procedural triplanar evaluate your own Fn on `p.yz`, `p.zx`,
  `p.xy` and blend with `normalWorld.abs().pow(4)` divided by its component sum.

## 5. Noise and random

| Function                                                                                                                        | Returns                                   |
| ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `mx_noise_float(p, amplitude = 1, pivot = 0)`, `mx_noise_vec3`, `mx_noise_vec4`                                                 | Perlin, **signed**; `p` vec2 or vec3      |
| `mx_fractal_noise_float(p, octaves = 3, lacunarity = 2, diminish = .5, amplitude = 1)`, `_vec2`, `_vec3`, `_vec4`               | fBm, signed                               |
| `mx_worley_noise_float(p, jitter = 1, style = 0)`, `mx_worley_noise_vec2(p, jitter)`, `mx_worley_noise_vec3(p, jitter, metric)` | cell distances, >= 0                      |
| `mx_cell_noise_float(p)`, `mx_cell_noise_vec3(p)`                                                                               | constant random per integer cell          |
| `hash(seed)`                                                                                                                    | float 0..1 from a uint or float seed      |
| `rand(vec2)`, `interleavedGradientNoise(screenCoordinate)`, `triNoise3D(p, speed, time)`                                        | cheap screen or animated noise            |
| `range(min, max)`                                                                                                               | random per instance, `InstancedMesh` only |

The `mx_*` texcoord defaults to `uv()`; pass a vec3 (`positionWorld.mul(2)`) for seamless 3D noise. They are heavy (3D
fBm, 5 octaves, is about 5 x 8 hashes per pixel): on the mid and low tiers bake to tiling textures (section 9) or a
`Data3DTexture`, and keep live noise for hero surfaces and vertex work.

## 6. Fn, control flow, uniforms, varyings

```js
const ridge = Fn(([p, gain]) => p.x.mul(gain)) // positional params; inlined at each call
const lit = Fn(({ albedo, n }) => albedo.mul(n.y.max(0))) // named params: lit({ albedo: a, n: b })
// A layout emits ONE real shader function. Its body may read only its inputs (no uniforms, textures, attributes).
const sat2 = Fn(([x]) => x.mul(x).clamp(0, 1), { x: 'float', return: 'float' })
const sat3 = Fn(([x]) => x.clamp(0, 1)).setLayout({
    name: 'sat3',
    type: 'float',
    inputs: [{ name: 'x', type: 'float' }],
})
const f = Fn(() => {
    const acc = float(0).toVar() // mutable local; plain nodes are immutable expressions
    Loop(8, ({ i }) => {
        // Loop({ start: int(0), end: n, type: 'int', condition: '<' }, cb)
        acc.addAssign(float(i).mul(0.1)) // Loop(10, 5, ({ i, j }) => {}) nests; Loop(cond, cb) is a while
        If(acc.greaterThan(1), () => {
            Break()
        })
    })
    If(acc.lessThan(0.2), () => {
        acc.assign(0.2)
    }).ElseIf(acc.greaterThan(0.9), () => {
        acc.assign(0.9)
    })
    return acc
})
```

- `select(cond, a, b)`, `mix(a, b, t)`, `step(edge, x)`, `smoothstep(lo, hi, x)`, `clamp(x, lo, hi)`, `saturate(x)`,
  `remap(x, inLo, inHi, outLo = 0, outHi = 1)`, `remapClamp(...)`. Method forms: `x.smoothstep(lo, hi)` and
  `x.step(edge)` take x as the **value**. Comparisons: `lessThan`, `greaterThan`, `equal`, `and`, `or`, `not`.
- `uniform(value, type?)`: number is float; `Vector2/3/4`, `Color`, `Matrix3/4` inferred; integers need
  `uniform(0, 'uint')`. Set `.value` (no recompile), or `.onFrameUpdate(fn)`, `.onRenderUpdate(fn)`,
  `.onObjectUpdate(fn)` where `fn(frame)` returns the new value (`frame.renderer`, `.camera`, `.object`, `.time`).
- `uniformArray(jsArray, type?)` then `.element(i)`; mutate the JS array in place. Big tables: `DataTexture` +
  `textureLoad`, or storage buffers on WebGPU.
- `varying(node, 'vName')`, `node.toVarying('vName')`, `vertexStage(node)`: per vertex, interpolated. Needed for
  anything derived from `instanceIndex`, `vertexIndex`, attributes or vertex `textureLoad` that `colorNode` reads.
- `.toVar()` any value used more than once, or it is emitted again at every use. JS `if`, `? :`, `+`, `*` on nodes run
  while the graph is built, not in the shader: use `If`, `select`, `.add`.

## 7. Textures in TSL

```js
texture(tex, uvNode = uv(), levelNode = null, biasNode = null)   // filtered, vec4
texture(tex).sample(uv2)             // re-sample the same TextureNode elsewhere (was .uv() before r172)
texture(tex, uv).level(l) | .bias(b) | .grad(dx, dy) | .blur(amount) | .offset(ivec2) | .depth(layer)
textureLoad(tex, ivec2(x, y), level?)   // exact texel, no sampler; fine in vertex and compute stages
textureSize(textureNode, level?)        // ivec2;  textureBicubicLevel(textureNode, lod);  cubeTexture(cube, dir)
texture3D(tex3d, uvw, level?)           // Data3DTexture or Storage3DTexture
```

- Vertex stage and compute have no derivatives: use `.level(0)` or `textureLoad`.
- Implicit-LOD `texture()` inside `If` or `Loop` has undefined derivatives. three emits
  `diagnostic( off, derivative_uniformity )` except on Firefox, where it is a **hard WGSL error**, and elsewhere you get
  seams at branch edges. In branches and raymarch loops always use `.level(n)` or `.grad()`.
- Swap a texture without a recompile: `textureNode.value = other` (same type and format).

## 8. Instanced attributes

```js
import { instancedBufferAttribute, instancedDynamicBufferAttribute, positionLocal } from 'three/tsl'
import { InstancedBufferAttribute, InstancedMesh } from 'three/webgpu'
const attr = new InstancedBufferAttribute(new Float32Array(count * 4), 4)
const perInst = instancedBufferAttribute(attr) // vec4; (arrayOrAttribute, type = null, stride = 0, offset = 0)
const dyn = instancedDynamicBufferAttribute(attr) // DynamicDrawUsage; set attr.needsUpdate = true after edits
const mesh = new InstancedMesh(geometry, material, count)
mesh.frustumCulled = false // bounds know nothing about shader-driven transforms
material.positionNode = positionLocal.add(perInst.xyz)
```

`itemSize` 9 or 16 expands to `mat3` or `mat4`. Equivalent: `geometry.setAttribute('aOff', attr)` with
`attribute('aOff', 'vec3')`. With `InstancedMesh`, `positionLocal` already includes `instanceMatrix`.

## 9. Baking a procedural node to a texture (QuadMesh + RenderTarget)

```js
import { uv, vec4 } from 'three/tsl'
import {
    RenderTarget,
    QuadMesh,
    NodeMaterial,
    HalfFloatType,
    RGBAFormat,
    RepeatWrapping,
    LinearFilter,
    LinearMipmapLinearFilter,
    NoColorSpace,
} from 'three/webgpu'
export function bakeNode(renderer, makeNode /* (uv) => vec4 node */, size = 1024, type = HalfFloatType) {
    const rt = new RenderTarget(size, size, {
        type,
        format: RGBAFormat,
        depthBuffer: false,
        colorSpace: NoColorSpace,
        generateMipmaps: true,
        minFilter: LinearMipmapLinearFilter,
        magFilter: LinearFilter,
        wrapS: RepeatWrapping,
        wrapT: RepeatWrapping,
    })
    const material = new NodeMaterial()
    material.fragmentNode = vec4(makeNode(uv())) // raw output: no lighting; no fog (the quad has no scene)
    const quad = new QuadMesh(material)
    const prev = renderer.getRenderTarget()
    renderer.setRenderTarget(rt)
    quad.render(renderer) // synchronous; renderer must be initialized
    renderer.setRenderTarget(prev)
    material.dispose()
    return rt // sample rt.texture; keep rt so it can be disposed
}
```

- A `RenderTarget` receives **linear working-space values, no tone mapping** (`renderer.isOutputTarget` is false), so
  baked data is exact. Mipmaps are regenerated after each render when `generateMipmaps` is true.
- To tile, the node must be periodic in uv (noise on a torus mapping, or integer-period cell noise); plain
  `mx_fractal_noise_float(uv.mul(8))` seams at the border.
- `rtt(node, w, h, options)` and `convertToTexture(node)` bake inside a graph but re-render **every frame** unless
  `rttNode.autoUpdate = false` (then `textureNeedsUpdate = true` refreshes). Prefer the explicit bake for statics.
- Bake while loading; `await renderer.compileAsync(quad, quad.camera)` first to catch a bad shader.

## 10. DataTexture and Data3DTexture

```js
const t = new DataTexture(new Float32Array(w * h * 4), w, h, RGBAFormat, FloatType)
t.needsUpdate = true // REQUIRED after creation and after every edit of t.image.data
const lut = new Data3DTexture(new Uint8Array(n * n * n * 4), n, n, n) // RGBA8 by default
lut.minFilter = lut.magFilter = LinearFilter
lut.wrapR = RepeatWrapping
lut.needsUpdate = true
```

- Defaults: `NearestFilter`, no mipmaps, `flipY = false`, `colorSpace = NoColorSpace`.
- `FloatType` with `LinearFilter` needs `float32-filterable` (`renderer.hasFeature`), else the pipeline fails validation
  (class 2). `HalfFloatType` (`Uint16Array` of `DataUtils.toHalfFloat(x)`) filters everywhere.
- `RGBFormat` on WebGPU is valid only with `UnsignedInt5999Type` / `UnsignedInt101111Type`. Use RGBA, RG or R.
- An update re-uploads the whole texture: keep CPU-written per-frame textures small.

## 11. Color-space rules

- Working space is linear sRGB: `colorNode`, `emissiveNode`, light colors, `vec3(r, g, b)` and `new Color(r, g, b)` are
  linear. `color(0x66ddff)`, `color('#6df')`, `new Color(hex)`, `uniform(new Color(hex))` convert from sRGB.
- 8-bit albedo textures: `tex.colorSpace = SRGBColorSpace` (decoded by the sRGB GPU format on both backends). Normals,
  roughness, height, masks, LUTs, baked targets and float data stay `NoColorSpace`.
- `outputColorSpace` and `toneMapping` apply only when the target is the canvas. With a `RenderPipeline` its final step
  does it (`pipeline.outputColorTransform`, default true): do not also tone map in a material.
- HDR: emit values above 1 (`emissiveNode = color(0xff5522).mul(40)`); buffers are half float end to end.

## 12. Gotchas that silently give black, nothing, or errors

1. Renderer or `renderer.backend.device` used before `await renderer.init()`.
2. Standard or Physical material with no lights and no `scene.environment`: black (emissive still shows).
3. Failed WGSL pipeline: the object, or the whole post quad, disappears with one console error (section 1).
4. `bumpMap(proceduralFloat)`: no bump. `normalMap(signedNormal)`: wrong, it expects 0..1 encoding.
5. `normalNode` is view space, `positionNode` is local space; world-space values swim or double-transform.
6. Vertex-only values read in `colorNode` without a varying; `texture()` without `.level(0)` in vertex or compute.
7. `DataTexture` without `needsUpdate`; Float32 + `LinearFilter` without `float32-filterable`; RGB formats.
8. `alpha` defaults to true: the page shows through wherever final alpha is below 1. Pass `alpha: false`.
9. `fragmentNode` skips lighting and needs a full vec4; an `outputNode` not built from `output` drops lighting and fog.
10. `time` keeps running in pause and photo mode: drive your own `uniform(0)` game clock.
11. A new node in a slot after compile needs `material.needsUpdate = true`. Changing `side`, `transparent` or
    `depthWrite` builds a new pipeline (a hitch): precompile variants with `compileAsync` while loading.
12. `frustumCulled` left true on meshes moved by `positionNode` or compute: they pop at the screen edge.
13. Mixed `'three'` and `'three/webgpu'` imports: `isXxx` mismatches and "not compatible" materials.
14. `requiredLimits` above the adapter's: you land on the WebGL backend without being told. Check the backend flag.
15. WebGL 2 backend: no storage buffers or textures in fragment shaders, no `wgslFn`, compute only through transform
    feedback, `outputType` ignored (no HDR canvas). Keep one `Fn`-only code path and gate the rest on the backend.
