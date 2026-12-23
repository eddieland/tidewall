# API cheat sheet: post-processing and output (three r187 / 0.187.0)

Every symbol below was grepped in `node_modules/three` (src, `examples/jsm`, `build/three.tsl.js`) and
`node_modules/@types/three`, and every listed `three/tsl`, `three/webgpu` and addon export was import-tested under Node.
Addon display nodes all have `.d.ts` files in `@types/three/examples/jsm/tsl/display/`.

## 1. The pipeline class: `RenderPipeline` (NOT `PostProcessing`)

- `import { RenderPipeline } from 'three/webgpu'`. `PostProcessing` still exists but is a deprecated subclass (since
  r183) that logs a console warning on construction. Never use it.
- `new RenderPipeline(renderer, outputNode = vec4(0,0,1,1))`. Fields: `outputNode`, `outputColorTransform = true`,
  `needsUpdate = true`. Methods: `render()` (sync; needs `await renderer.init()` first), `dispose()`. `renderAsync()` is
  deprecated.
- `render()` temporarily sets `renderer.toneMapping = NoToneMapping` and `outputColorSpace = working`, draws one
  `QuadMesh`, restores. With `outputColorTransform === true` it wraps `outputNode` in
  `renderOutput(outputNode, renderer.toneMapping, renderer.outputColorSpace)`.
- Changing `renderer.toneMapping` or `renderer.outputColorSpace` at runtime auto-flags a rebuild (recompile hitch).
  Swapping `pipeline.outputNode` needs `pipeline.needsUpdate = true` by hand. `renderer.toneMappingExposure` is a
  uniform (`toneMappingExposure` in `three/tsl`): free to animate.
- Call `pipeline.render()` INSTEAD of `renderer.render(scene, camera)` in the loop.

```ts
import { pass } from 'three/tsl'
import { RenderPipeline, WebGPURenderer, AgXToneMapping } from 'three/webgpu'
const renderer = new WebGPURenderer({ antialias: false }) // MSAA off: TRAA/TAAU require it
await renderer.init()
renderer.toneMapping = AgXToneMapping
const pipeline = new RenderPipeline(renderer)
const scenePass = pass(scene, camera)
pipeline.outputNode = scenePass // == scenePass.getTextureNode('output')
renderer.setAnimationLoop(() => pipeline.render())
```

## 2. `pass()` / `PassNode` (`three/tsl`)

- `pass(scene, camera, options?)`, `depthPass(scene, camera, options?)`, `passTexture(passNode, texture)`. `options` are
  spread into `new RenderTarget(w, h, { type: HalfFloatType, ...options })`: `samples`, `type`, `depthBuffer`,
  `stencilBuffer`, `depthTexture`, plus `autoClear*`.
- The pass RT has `samples: 0` unless you pass `{ samples: 4 }`; the renderer's `antialias` flag does NOT reach it.
- `getTextureNode(name = 'output')` returns a `TextureNode`; names are `'output'`, `'depth'` and every `mrt()` key. Use
  `.sample(uv)` for custom UVs, `.rgb`/`.r` swizzles as usual.
- `getPreviousTextureNode(name)`: last frame's copy (ping-pong; allocates a second texture for that name).
- `getTexture(name)`: the raw `Texture`, e.g. `scenePass.getTexture('normal').type = UnsignedByteType` to shrink it.
- `getViewZNode(name = 'depth')`: view-space z, NEGATIVE, world units. `getLinearDepthNode(name = 'depth')`: 0..1
  between near and far. `getTextureNode('depth')`: raw non-linear depth (`.r`).
- Depth at a custom UV: `perspectiveDepthToViewZ(depthTex.sample(uv).r, cameraNear, cameraFar)` (all `three/tsl`). View
  position: `getViewPosition(uv, depth, cameraProjectionMatrixInverse)`; also `getScreenPosition`,
  `getNormalFromDepth(uv, depthTexture, projInv)`, `interleavedGradientNoise(fragCoord)`, `vogelDiskSample`.
- `setMRT(mrtNode)`, `getMRT()`, `setLayers(layers)`, `setResolutionScale(s)`, `getResolutionScale()`, `setViewport`,
  `setScissor`, `dispose()`, `compileAsync(renderer)`.
- Fields: `transparent = true`, `opaque = true` (set one to false to split opaque/transparent passes),
  `overrideMaterial`, `lighting`, `contextNode`, `renderTarget`.
- `setResolution()` / `setPixelRatio()` on a pass do NOT exist. The name is `setResolutionScale` only.

## 3. MRT, velocity, G-buffer attachments

```ts
import { mrt, output, emissive, normalView, velocity, metalness, roughness, vec2 } from 'three/tsl'
import { directionToColor, colorToDirection, sample } from 'three/tsl'
scenePass.setMRT(
    mrt({
        output, // lit color; the key `output` is the pass's color target
        normal: directionToColor(normalView), // pack view normal into 0..1
        metalrough: vec2(metalness, roughness),
        emissive,
        velocity, // NDC-space motion vectors (VelocityNode singleton)
    }),
)
const colorTex = scenePass.getTextureNode('output')
const depthTex = scenePass.getTextureNode('depth')
const velTex = scenePass.getTextureNode('velocity')
const normalNode = sample((uv) => colorToDirection(scenePass.getTextureNode('normal').sample(uv)))
```

- Also exported: `normalWorld`, `diffuseColor`, `specularColor`, `specularColorBlended`, `specularF90`,
  `packNormalToRGB`, `unpackRGBToNormal`. `transformedNormalView` does NOT exist in r187 (use `normalView`).
- Attachment textures are created lazily by `getTexture(name)` / `getTextureNode(name)`; an `mrt()` key nobody reads
  costs nothing.
- Each MRT attachment is HalfFloat RGBA by default: 5 attachments at 4K is about 330 MB. Set 8-bit types where possible
  via `getTexture(name).type`, and drop attachments per quality tier.
- Per-material override: `material.mrtNode = mrt({ emissive: ... })` is merged over the pass MRT
  (`mrt.merge(materialMRT)` in `NodeMaterial`).
- `ao`, `ssr`, `ssgi`, `denoise` read `normalNode.sample(uv).rgb.normalize()` with NO decode. Give them a signed
  view-normal texture (HalfFloat, `normal: normalView`) or the `sample(...)` wrapper above; a packed 0..1 normal texture
  passed directly gives wrong AO and reflections without any error. `normalNode` may be `null` for `ao`, `ssgi` and
  `denoise` (reconstructed from depth).
- WebGL2 backend: MRT works (draw buffers), float targets need `EXT_color_buffer_float` (three requests it).

## 4. `renderOutput`, tone mapping, color space (`three/tsl`)

- `renderOutput(color, toneMapping = null, outputColorSpace = null)`; chain form `node.renderOutput()`. `null` falls
  back to the renderer's values. Set `pipeline.outputColorTransform = false` when you place it yourself (needed for
  FXAA/SMAA, film grain, LUTs and anything that wants display-referred input).
- `toneMapping(mapping, exposure, color)`; chain form `color.toneMapping(AgXToneMapping, exposureNode)`.
- Raw curves, all `Fn([color: vec3, exposure: float]) => vec3`: `linearToneMapping`, `reinhardToneMapping`,
  `cineonToneMapping`, `acesFilmicToneMapping`, `agxToneMapping`, `neutralToneMapping`.
- Constants from `three/webgpu`: `NoToneMapping`, `LinearToneMapping`, `ReinhardToneMapping`, `CineonToneMapping`,
  `ACESFilmicToneMapping`, `AgXToneMapping`, `NeutralToneMapping`. `CustomToneMapping` has no node function (logs
  "Unsupported Tone Mapping configuration").
- Custom curve: write your own `Fn`, then `myCurve(c.rgb.mul(exposure)).workingToColorSpace(SRGBColorSpace)` or
  `renderOutput(node, NoToneMapping, SRGBColorSpace)`. `renderer.library.addToneMapping(fn, id)` also exists.
- Color helpers: `workingToColorSpace`, `colorSpaceToWorking`, `convertColorSpace`, `sRGBTransferOETF`,
  `sRGBTransferEOTF`, `luminance(color)`, `saturation(color, adj)`, `vibrance`, `hue`, `grayscale`, `posterize`,
  `cdl(color, slope, offset, power, saturation)` (expects log-encoded input), `premultiplyAlpha`, `unpremultiplyAlpha`,
  `blendScreen`, `blendOverlay`, `blendDodge`, `blendBurn`, `blendColor`.

## 5. Custom fullscreen pass

```ts
import { Fn, uv, screenUV, vec4, uniform, rtt, convertToTexture } from 'three/tsl'
const amount = uniform(0.5)
const grade = Fn(([src]) => {
    // src must be a TextureNode (has .sample)
    const c = src.sample(screenUV) // uv() also works on the quad; both are top-left origin, v down
    return vec4(c.rgb.mul(amount), c.a)
})
const graded = grade(scenePass.getTextureNode())
pipeline.outputNode = graded // inline: zero extra passes
const half = rtt(graded, null, null, { resolutionScale: 0.5 }) // own RT, half res, re-rendered every frame
```

- `rtt(node, width = null, height = null, { type = HalfFloatType, autoUpdate = true, resolutionScale = 1 })` returns
  `RTTNode` (a `TextureNode`). `null` size follows the drawing buffer. `autoUpdate: false` plus
  `node.needsUpdate = true` gives a render-once texture (bake noise, LUTs, static masks).
- `convertToTexture(node)`: returns texture/sample nodes unchanged, `passNode.getTextureNode()` for a pass, otherwise
  wraps in `rtt()`. There is no `.toTexture()` chain method in r187 src; call the function.
- HIDDEN COST: almost every addon factory (`fxaa`, `smaa`, `dof`, `traa`, `gaussianBlur`, `lensflare`, `sharpen`,
  `chromaticAberration`, ...) calls `convertToTexture` on its input. Feeding an expression such as
  `color.add(bloomNode)` silently adds a full-res HalfFloat RT plus a draw. Count them per tier.
- `screenUV`, `screenSize`, `screenCoordinate`, `screenDPR`, `viewportUV` exist. `ScreenNode` handles the WebGL y flip
  itself; texture sampling of render targets is flipped per backend by `TextureNode`. Do not flip by hand.
- Scene-material access to the frame: `viewportSharedTexture(uv)`, `viewportTexture`, `viewportMipTexture`,
  `viewportDepthTexture(uv)`, `viewportLinearDepth`, `viewportSafeUV` (refraction, soft particles, water).

## 6. Addon effect nodes (`three/addons/tsl/display/<File>.js`)

Factory (lowercase) is what you call; the class is the default export. Uniform fields are `.value`-settable.

| Factory and signature                                                                                            | File                          | Notes                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bloom(node, strength = 1, radius = 0, threshold = 0)`                                                           | `BloomNode.js`                | 5 mips, internal scale 0.5 (`setResolutionScale`), `.strength/.radius/.threshold/.smoothWidth`; add to color                                                                    |
| `ao(depthNode, normalNode, camera)`                                                                              | `GTAONode.js`                 | GTAO. `.radius(0.25) .thickness .distanceExponent .distanceFallOff .scale .samples(16)`, `resolutionScale`, `useTemporalFiltering`; R8 output, read `.r`                        |
| `ssao(depthNode, normalNode, camera)`                                                                            | `SSAONode.js`                 | cheaper classic SSAO                                                                                                                                                            |
| `ssr(colorNode, depthNode, normalNode, options)`                                                                 | `SSRNode.js`                  | options: `metalnessNode, roughnessNode, reflectNonMetals, stochastic, specularNode, specularF90Node, diffuseNode, environmentNode, envImportanceSampling, binaryRefine, camera` |
| `ssgi(beautyNode, depthNode, normalNode, camera)`                                                                | `SSGINode.js`                 | `.sliceCount .stepCount .aoIntensity .giIntensity(10) .radius(12) .thickness`, `useTemporalFiltering = true`; WebGPU needs `rg11b10ufloat-renderable`                           |
| `traa(beautyNode, depthNode, velocityNode, camera)`                                                              | `TRAANode.js`                 | jitters the camera itself; `depthThreshold`, `edgeDepthDiff`, `maxVelocityLength`, `useSubpixelCorrection`; MSAA must be off                                                    |
| `taau(beautyNode, depthNode, velocityNode, camera)`                                                              | `TAAUNode.js`                 | TAA plus upscale: inputs come from a pass with `setResolutionScale(<1)`; MSAA off                                                                                               |
| `fxaa(node)` / `smaa(node)`                                                                                      | `FXAANode.js` / `SMAANode.js` | need sRGB display-referred input: place after `renderOutput`                                                                                                                    |
| `fsr1(node, sharpness = 0.2, denoise = false)`                                                                   | `FSR1Node.js`                 | EASU+RCAS upscale; JSDoc import path says `display/fsr1/` but the file is `display/FSR1Node.js`                                                                                 |
| `sharpen(node, sharpness = 0.2, denoise = false)`                                                                | `SharpenNode.js`              | RCAS-style sharpen                                                                                                                                                              |
| `dof(node, viewZNode, focusDistance = 1, focalLength = 1, bokehScale = 1)`                                       | `DepthOfFieldNode.js`         | pass `scenePass.getViewZNode()`; 6 internal HalfFloat RTs: ultra/photo mode only                                                                                                |
| `motionBlur(inputNode, velocity, numSamples = int(16))`                                                          | `MotionBlur.js`               | plain `Fn`, inline; `inputNode` needs `.sample`; scale `velocity` yourself                                                                                                      |
| `film(inputNode, intensity = null, uv = null)`                                                                   | `FilmNode.js`                 | grain; apply after tone mapping                                                                                                                                                 |
| `lensflare(node, { ghostTint, threshold, ghostSamples, ghostSpacing, ghostAttenuationFactor, downSampleRatio })` | `LensflareNode.js`            | feed the bloom texture; blur the result                                                                                                                                         |
| `chromaticAberration(node, strength = 1, center = null, scale = 1.1)`                                            | `ChromaticAberrationNode.js`  |                                                                                                                                                                                 |
| `rgbShift(node, amount = 0.005, angle = 0)`                                                                      | `RGBShiftNode.js`             |                                                                                                                                                                                 |
| `lut3D(node, lut, size, intensity)`                                                                              | `Lut3DNode.js`                | `lut` = `texture3D(data3DTexture)`; input must be 0..1 display-referred                                                                                                         |
| `gaussianBlur(node, direction = null, sigma = 4, { premultipliedAlpha, resolutionScale })`                       | `GaussianBlurNode.js`         | separable, 2 RTs; also `premultipliedGaussianBlur`                                                                                                                              |
| `bilateralBlur(node, direction, sigma = 4, sigmaColor = 0.1)`                                                    | `BilateralBlurNode.js`        | edge-preserving                                                                                                                                                                 |
| `boxBlur(textureNode, { size = int(1), separation = int(1), premultipliedAlpha })`                               | `boxBlur.js`                  | inline `Fn`, (2*size+1)^2 taps                                                                                                                                                  |
| `hashBlur(textureNode, bluramount = 0.1, { repeats = 45, premultipliedAlpha })`                                  | `hashBlur.js`                 | inline, noisy                                                                                                                                                                   |
| `radialBlur(textureNode, { center, weight = 0.9, decay = 0.95, count = int(32), exposure = 5 })`                 | `radialBlur.js`               | inline; cheap screen-space light shafts                                                                                                                                         |
| `denoise(node, depthNode, normalNode, camera)`                                                                   | `DenoiseNode.js`              | for AO/SSGI/volumetric noise                                                                                                                                                    |
| `depthAwareBlur(input, depth, direction, camera, sharpness = 2, radius = 1)`                                     | `depthAwareBlur.js`           | inline; upsample half-res fog without halos                                                                                                                                     |
| `depthAwareBlend(base, blend, depth, camera, options)`                                                           | `depthAwareBlend.js`          | composite low-res buffers                                                                                                                                                       |
| `recurrentDenoise(inputTexture, camera, options)`                                                                | `RecurrentDenoiseNode.js`     | temporal-spatial denoiser                                                                                                                                                       |
| `temporalReproject(beauty, depth, normal, velocity, camera, options)`                                            | `TemporalReprojectNode.js`    | generic history reprojection                                                                                                                                                    |
| `godrays(depthNode, camera, light)`                                                                              | `GodraysNode.js`              | needs a shadow-casting directional/point light; `.raymarchSteps(60) .density .maxDensity`, `resolutionScale = 0.5`                                                              |
| `sss(depthNode, camera, mainLight)`                                                                              | `SSSNode.js`                  | screen-space (contact) shadows                                                                                                                                                  |
| `outline(scene, camera, { selectedObjects, edgeThickness, edgeGlow, downSampleRatio = 2 })`                      | `OutlineNode.js`              | read `.visibleEdge`, `.hiddenEdge`; good for X-ray view                                                                                                                         |
| `afterImage(node, damp = 0.96)`                                                                                  | `AfterImageNode.js`           | feedback trails                                                                                                                                                                 |
| `lensDirt(textureNode, dirtTextureNode, intensity = 1)`                                                          | `lensDirt.js`                 | inline                                                                                                                                                                          |
| `vignette(color, intensity = 0.4, smoothness = 0.5, coord = uv())`                                               | `CRT.js`                      | also `barrelUV`, `scanlines`, `colorBleeding`                                                                                                                                   |
| `bleach(color, opacity = 1)`, `sepia(color)`                                                                     | `BleachBypass.js`, `Sepia.js` | inline color ops                                                                                                                                                                |
| `ssaaPass(scene, camera)`                                                                                        | `SSAAPassNode.js`             | supersampled pass: photo mode stills                                                                                                                                            |

DOES NOT EXIST in r187: `AnamorphicNode` / `anamorphic()`, `TAANode` (use `traa`), `BokehNode`, a standalone vignette
node, `DepthOfFieldNode` with the old (focus, aperture, maxblur) signature, `PostProcessingUtils` as an import (its
functions are plain `three/tsl` exports). Build anamorphic streaks from a horizontal
`gaussianBlur(brightTex, vec2(1, 0), 12)` of the bloom input.

No display node uses compute or storage textures, so all of them compile on the WebGL2 backend; cost, not capability,
decides the low tier. Most nodes size from `renderer.getDrawingBufferSize()` times their own `resolutionScale`; `dof`
and `gaussianBlur` size from their input texture.

### Usage patterns verified from JSDoc

```ts
import { ao } from 'three/addons/tsl/display/GTAONode.js'
import { builtinAOContext, screenUV } from 'three/tsl'
// AO goes INTO lighting, so it needs a depth+normal pre-pass, then modifies the scene pass context
const prePass = pass(scene, camera)
prePass.setMRT(mrt({ output: normalView }))
const aoPass = ao(prePass.getTextureNode('depth'), prePass.getTextureNode(), camera)
scenePass.contextNode = builtinAOContext(aoPass.getTextureNode().sample(screenUV).r)
// builtinGIContext(aoNode, giNode) and builtinShadowContext(shadowNode, light) follow the same shape
// cheap variant, no pre-pass: ao(depthTex, null, camera) (normals from depth), then colorTex.mul(aoTex.r) in post
```

```ts
import { bloom } from 'three/addons/tsl/display/BloomNode.js'
import { traa } from 'three/addons/tsl/display/TRAANode.js'
const aa = traa(colorTex, depthTex, velTex, camera) // linear HDR in, before bloom and tone mapping
const glow = bloom(aa, 0.6, 0.4, 1.0) // threshold above 1 = only HDR highlights
pipeline.outputColorTransform = false
const display = renderOutput(aa.add(glow)) // tone map + sRGB here
const vig = vec4(vignette(display.rgb, 0.35, 0.6), 1) // vignette returns vec3; film reads .rgb and .a
pipeline.outputNode = film(vig, 0.25) // grain and vignette in display space
```

Recommended order: pre-pass (depth, normal) -> AO into context -> scene pass (MRT) -> SSR composite -> fog and shaft
composite -> TRAA/TAAU -> DOF -> motion blur -> bloom + flare (additive) -> tone map -> LUT/grade -> chromatic
aberration, vignette, grain -> FXAA only when TRAA is off.

## 7. Resolution scaling

- `renderer.setPixelRatio(v)` resizes the canvas drawing buffer; every pass and effect RT is reallocated on the next
  frame (visible hitch, TRAA history reset). Quantize (for example 0.5, 0.67, 0.75, 0.85, 1.0 of device ratio), change
  at most about once per second with hysteresis.
- `scenePass.setResolutionScale(s)` keeps the canvas (and DOM HUD) at native size and shrinks only the scene RT: the
  right knob for automatic scaling. Pair with `taau(...)` on high/ultra, or bilinear plus `sharpen`/`fsr1` on low.
  Depth, velocity and other MRT textures shrink with it.
- Per-effect knobs: `aoPass.resolutionScale = 0.5`, `ssrPass.resolutionScale`, `ssgiPass.resolutionScale`,
  `godraysPass.resolutionScale`, `bloomPass.setResolutionScale(0.5)`, `gaussianBlur(..., { resolutionScale })`,
  `rtt(..., { resolutionScale })`. Naming is inconsistent (property on some, setter on others): check the file.
- `renderer.getDrawingBufferSize(vec2)` and `setDrawingBufferSize(w, h, pixelRatio)` exist; `renderer.samples` is
  getter-only (set through the `antialias` / `samples` constructor params).

## 8. HDR canvas output

What r187 actually implements (`WebGPUBackend.js` 354-366, `WebGPUUtils.getPreferredCanvasFormat`):

- Constructor parameter `outputType` (`WebGPUBackendParameters`): `undefined` (preferred 8-bit format),
  `UnsignedByteType` (`bgra8unorm`) or `HalfFloatType` (`rgba16float`). Anything else throws.
- When `outputType === HalfFloatType`, `context.configure` gets `toneMapping: { mode: 'extended' }`; otherwise
  `'standard'`. That is the only switch. It is read when the canvas context is configured: treat it as constructor-only
  (toggling HDR means a new renderer or a reload).
- The canvas `colorSpace` is never passed to `configure`, so it stays `'srgb'` (extended sRGB when float). Display-P3
  canvas output is NOT wired up in the WebGPU backend. `three/addons/math/ColorSpaces.js` exports `DisplayP3ColorSpace`,
  `LinearDisplayP3ColorSpace`, `ExtendedSRGBColorSpace`, `LinearRec2020ColorSpace` and their `*Impl` objects for
  `ColorManagement.define(...)`, but the WebGPU backend ignores their `outputColorSpaceConfig`; they only change the
  math.
- `outputBufferType` (default `HalfFloatType`) is a different thing: the type of internal framebuffers and pass targets.
  `colorBufferType` / `getColorBufferType()` are deprecated names (r182).
- `sRGBTransferOETF` is unclamped, so values above 1 survive `renderOutput(..., SRGBColorSpace)`. The built-in curves
  (ACES, AgX, Neutral, Reinhard) all land in 0..1, so with them an HDR canvas shows no highlights above SDR white. For
  real HDR use `NoToneMapping` and a custom curve with a shoulder at `peak` (headroom multiple of SDR white, 1.0 = paper
  white). The page cannot read display headroom reliably: expose a "peak" slider (default about 4) and gate with
  `matchMedia('(dynamic-range: high)').matches`.
- Display-referred effects (FXAA, SMAA, `lut3D`) assume 0..1: run them before the HDR expansion or skip them.

```ts
import { renderOutput, uniform } from 'three/tsl' // filmicWithPeak is our own Fn, not a three export
import { HalfFloatType, NoToneMapping, SRGBColorSpace, WebGPURenderer } from 'three/webgpu'
const wantHdr = tier === 'ultra' && matchMedia('(dynamic-range: high)').matches
const renderer = new WebGPURenderer({ antialias: false, outputType: wantHdr ? HalfFloatType : undefined })
await renderer.init()
const isWebGPU = renderer.backend.isWebGPUBackend === true // false after an automatic WebGL2 fallback
const hdrLive = wantHdr && isWebGPU
pipeline.outputColorTransform = false
const peak = uniform(hdrLive ? 4 : 1)
pipeline.outputNode = renderOutput(filmicWithPeak(hdrColor, peak), NoToneMapping, SRGBColorSpace)
```

WebGL2 backend (`forceWebGL: true` or automatic fallback): `outputType` is never read by `WebGLBackend`; the canvas is
8-bit sRGB SDR. `RenderPipeline`, `pass`, `mrt`, `rtt` and every display node still work (fragment only). Not verified
here (no GPU): whether Safari/Firefox accept an `rgba16float` canvas with `toneMapping`. Put `await renderer.init()` in
try/catch, listen for `uncapturederror` on the device, retry without `outputType`.

## 9. Gotchas worth a second look

- `pass()` renders the scene once per `PassNode`. A pre-pass for AO is a second full scene draw: use `overrideMaterial`
  or a cheap MRT override on it, and skip it on the low tier.
- TRAA/TAAU keep history: after a camera cut, teleport or resolution change expect one or two soft frames. Particles and
  other materials without correct `velocity` ghost; write velocity for them or draw them in a second pass composited
  after TRAA.
- Inference, not tested: a failed shader in the pipeline's quad material draws nothing, i.e. a black frame. Build each
  tier's graph behind try/catch, warm it with `renderer.compileAsync(scene, camera)` and
  `scenePass.compileAsync(renderer)`, watch device errors, and fall back to `pipeline.outputNode = scenePass` (then
  `pipeline.needsUpdate = true`) with a HUD message.
- Inside a `RenderPipeline` the scene pass is always linear HDR (`render()` forces `NoToneMapping` and the working color
  space); tone mapping happens once, in `renderOutput`.
