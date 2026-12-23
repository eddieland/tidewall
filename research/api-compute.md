# API cheat sheet: compute and GPU-driven rendering (three r187 / 0.187.0)

Every symbol below was grepped in the installed package (`node_modules/three/src`, `examples/jsm`, `build/`). Imports:
classes from `'three/webgpu'`, node functions from `'three/tsl'`. Paths in brackets are where it was checked. WebGPU
limits and feature names (`indirect-first-instance`, 8 storage buffers per stage, r32 read-write formats) are from the
WebGPU spec, not from three. RUN-VERIFIED in this container, headless Chromium with
`--enable-unsafe-webgpu --enable-features=Vulkan --use-webgpu-adapter=swiftshader`. On BOTH backends (WebGPU, and
`forceWebGL: true`): the two complete examples in section 5, computed, read back and rendered offscreen (GPU cull count
144 == CPU `Frustum` count 144; lit pixels identical with and without the flag cull). On WebGPU only: atomics, atomic
compaction, indirect args write, an indirect draw, storage textures (2D write + `textureLoad`, read-write r32float, 2D
and 3D sampled in a material). Timestamps and `ReadbackBuffer` were run too (section 7). NOT run: struct buffers,
indirect dispatch, `workgroupArray`, barriers, `.setPBO(true)` neighbor reads, anything about real-GPU performance. See
section 9 for the harness gotcha (canvas present hangs; use a RenderTarget). Best in-repo reference code for everything
here: `examples/jsm/pipelines/MeshletDrawingPipeline.js` (atomics, indirect draw, indirect dispatch, HZB),
`examples/jsm/lighting/vxgi/VXGIVolume.js` (3D storage textures), `examples/jsm/objects/GaussianSplat.js`,
`examples/jsm/gpgpu/CountingSort.js` / `BitonicSort.js`.

## 1. Compute nodes [src/nodes/gpgpu/ComputeNode.js, src/renderers/common/Renderer.js]

| Call                                                 | Meaning                                                                                          |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `Fn(() => {...})().compute(count, workgroupSize?)`   | `count: number` = invocations. Auto 1D dispatch, auto guard `if (instanceIndex >= count) return` |
| `.compute([x, y, z], [wx, wy, wz])`                  | array = dispatch size in WORKGROUPS (not invocations); no auto guard                             |
| `.compute(indirectAttr, [64])`                       | `IndirectStorageBufferAttribute` (u32 x,y,z at offset 0) = `dispatchWorkgroupsIndirect`          |
| `.computeKernel(workgroupSize = [64])`               | no count baked in; pass it at run time: `renderer.compute(kernel, countOrArrayOrIndirect)`       |
| `.setName('rain-update')`                            | label for profiler/inspector. `.label()` is deprecated (r179)                                    |
| `.onInit(cb)`                                        | callback on first build                                                                          |
| `renderer.compute(nodeOrArray, dispatchSize = null)` | synchronous; needs `await renderer.init()` first                                                 |
| `renderer.computeAsync(...)`                         | still exists: awaits `init()` then calls `compute`. Use only for the first call                  |

- `workgroupSize`: 1 to 3 positive integers, padded with 1s; default `[64]`. Call `.compute(count)` on the CALLED Fn
  (`Fn(...)()`), not on the Fn itself.
- Passing a dispatch size to `renderer.compute()` for a node made with `.compute(count)` THROWS; use `computeKernel`.
- `renderer.compute([a, b, c])` runs all kernels in ONE compute pass (one `beginCompute`/`finishCompute`), in order.
  Each distinct kernel is one pipeline compile: run every kernel once behind the loading screen.
- `computeKernel` + run-time count has NO auto bounds guard: up to 63 extra invocations run; guard with `If` yourself.
- `instanceIndex` in compute = linearized `globalId` (`x + y*(wx*numWorkgroups.x) + ...`), so it stays correct when the
  backend wraps a big 1D count into 2D (count/64 > `maxComputeWorkgroupsPerDimension`, 65535 by default).
- Other builtins [ComputeBuiltinNode.js]: `globalId`, `localId`, `workgroupId`, `numWorkgroups` (all `uvec3`),
  `invocationLocalIndex`. Shared memory: `workgroupArray('uint', n)`; barriers `workgroupBarrier()`, `storageBarrier()`,
  `textureBarrier()`. There is NO `barrier()` export.
- Grid kernel (water): `.compute(W * H)` with `x = instanceIndex.mod(W)`, `y = instanceIndex.div(W)` (portable), or
  `.compute([W / 8, H / 8, 1], [8, 8, 1])` + `globalId.xy`. Counters: `renderer.info.compute.calls / frameCalls`.

## 2. Storage buffers [src/nodes/accessors/Arrays.js, StorageBufferNode.js]

```ts
import { attributeArray, instancedArray, storage, struct } from 'three/tsl'
import { StorageBufferAttribute, StorageInstancedBufferAttribute, IndirectStorageBufferAttribute } from 'three/webgpu'

const pos = instancedArray(COUNT, 'vec4') // StorageInstancedBufferAttribute; count OR a typed array
const verts = attributeArray(new Float32Array(n * 4), 'vec4') // StorageBufferAttribute (per-vertex)
const again = storage(pos.value, 'vec4', COUNT).toReadOnly() // 2nd view on the same attribute
const P = struct({ position: 'vec3', life: 'float' }) // instancedArray(COUNT, P); see the struct note below
```

- `storage(attribute, type = null, count = 0)`; `node.value` is the attribute (`.array` is the CPU copy, uploaded once).
- Methods that exist: `.element(i)`, `.toReadOnly()`, `.toAtomic()`, `.setAccess()`, `.setPBO(bool)`, `.toAttribute()`,
  `.setName()`. There is NO `.toWriteOnly()` on buffers (only on storage textures).
- Access outside compute is forced to read-only (`getNodeAccess`), so reading `buf.element(i)` in vertex or fragment
  works on WebGPU with any index (`instanceIndex`, an id from another buffer, a computed uint).
- `buf.toAttribute()` = bind as a plain (instanced) vertex attribute: fastest, works on both backends, own index only.
- GOTCHA vec3: on WebGPU an `itemSize === 3` storage attribute is padded to 4 on first upload, and the backend MUTATES
  `attr.itemSize` (now 4) and `attr.array` (new padded array) [WebGPUAttributeUtils.js:161-200]. CPU code that indexes
  `array[i * 3]` afterwards is wrong, and readback has stride 4. Use `vec4` everywhere (scalar in `.w`).
- Types used by the addons: `float`, `uint`, `vec4`, `uvec4`, `ivec4`, `mat4`. Writes: `e.assign(v)`, `e.addAssign(v)`;
  swizzle writes like `v.y.assign(0)` work (TSL expands them).
- `maxStorageBuffersPerShaderStage` is 8 by default (WebGPU limit): pack data, do not read 10 buffers in one shader.
- `struct` element types: `instancedArray(n, P)` is accepted (float-backed, `P.getLength()` floats per item) and
  elements expose `.get('member')`, but no addon uses it with compute. Test before relying on it; `vec4` pairs are safe.

## 3. Atomics [src/nodes/gpgpu/AtomicFunctionNode.js]

```ts
const counters = storage(countersAttr, 'uint').toAtomic() // write view, compute only
const countersRead = storage(countersAttr, 'uint').toReadOnly() // separate view for materials / other passes
const slot = atomicAdd(counters.element(0), uint(1)) // returns the PREVIOUS value = unique slot
atomicStore(counters.element(instanceIndex), uint(0)) // reset pass
const n = atomicLoad(counters.element(0))
```

- Exports: `atomicAdd/Sub/Max/Min/And/Or/Xor/Store/Load`, `atomicFunc`. `uint`/`int` only.
- Not allowed in the vertex stage (three logs an error; access is downgraded to read-only). Compute + fragment only.
- In one shader a buffer is either atomic or not; never mix `.element(i).assign()` with atomics on the same node.
- `workgroupArray('uint', 1).toAtomic()` gives a per-workgroup atomic (Meshlet pipeline batches its global `atomicAdd`
  per workgroup this way to cut contention).

## 4. Indirect draws [src/core/BufferGeometry.js:253, WebGPUBackend.js:2180-2220]

```ts
const args = new IndirectStorageBufferAttribute(new Uint32Array([indexCount, 0, 0, 0, 0]), 5)
geometry.setIndirect(args) // or setIndirect(args, byteOffset) or setIndirect(args, [0, 20, 40])
const argsNode = storage(args, 'uint', 5) // write instanceCount at element(1) from compute
```

- Indexed geometry = `drawIndexedIndirect`, 5 u32: `indexCount, instanceCount, firstIndex, baseVertex, firstInstance`.
- Non-indexed = `drawIndirect`, 4 u32: `vertexCount, instanceCount, firstVertex, firstInstance`.
- Offsets are in BYTES (20 or 16 per record). An array of offsets = one draw per offset issued in a JS loop with the
  same pipeline and bindings. This is NOT `multiDrawIndirect`; there is no multi-draw-indirect in r187.
- `firstInstance != 0` needs the `indirect-first-instance` device feature; keep it 0 and remap through an id buffer.
- `drawIndex` (`three/tsl`) is NOT usable on WebGPU: `WGSLNodeBuilder.getDrawIndex()` returns `null`. It only works on
  the WebGL backend (BatchedMesh, `gl_DrawID`). Do not use it; pass a per-mesh `uniform` instead.
- Indirect draws skip `info.update()`: measured `renderer.info.render.drawCalls === 0` and `triangles === 0` for an
  indirect mesh. The profiler must add them itself (known draw count + counter readback for instances).
- Atomics directly on the args buffer work (measured): `storage(args, 'uint', 5).toAtomic()` then
  `atomicAdd(a.element(1), uint(1))` in a 100-invocation kernel left `[36, 100, 0, 0, 0]`.
- Set `mesh.frustumCulled = false`. WebGL backend: indirect is ignored; the mesh draws `mesh.count` (section 8).

## 5. Custom instancing and particles

- `mesh.count = N` on a plain `Mesh` or `Sprite` sets the instance count [RenderObject.js:695]; no `InstancedMesh`
  needed. `count` may change every frame for free (0 is allowed). `InstancedBufferGeometry.instanceCount` wins if used.
- `InstancedMesh` uploads `instanceMatrix` from the CPU (16 floats per instance). For compute-driven instances use a
  plain `Mesh` + `mesh.count` + `material.positionNode` reading storage buffers. `positionNode` is LOCAL space; rotate
  normals yourself via `normalNode` if instances rotate.
- `SpriteNodeMaterial` [src/materials/nodes/SpriteNodeMaterial.js]: `positionNode` (vec3 center, object space),
  `scaleNode` (float or vec2), `rotationNode` (float), `sizeAttenuation`. Camera-facing quad per instance. Use
  `new THREE.Sprite(mat)` + `sprite.count = N` + `sprite.frustumCulled = false`.
- `PointsNodeMaterial` exists (`sizeNode`); `InstancedPointsNodeMaterial` does NOT exist in r187.
- Random: `hash(seedUint)` returns float [0,1) (PCG) [src/nodes/math/Hash.js]. `rand(vec2)`, `range(min, max)` and
  `interleavedGradientNoise` are also exported. Decorrelate with `hash(instanceIndex.add(uint(K)))`.
- Control flow [LoopNode.js]: `Loop(count, ({ i }) => {})`, `Loop({ start, end, type: 'int', condition: '<' }, fn)`,
  `Loop(a, b, ({ i, j }) => {})`, `Loop(boolNode, fn)` (while), `Break()`, `Continue()`, `If().ElseIf().Else()`,
  `Switch().Case().Default()`, `Return()`, `select(c, a, b)`. Loop index `i` is `int` by default.
- `uniformArray(values, type)` [UniformArrayNode.js]: `uniformArray([new Vector4(), ...], 'vec4')`, read with
  `.element(i)`; mutate the JS objects in `node.array` in place each frame (no realloc, no rebuild).

### Complete minimal compute particles (rain)

```ts
import { Fn, If, float, hash, instanceIndex, instancedArray, uint, uniform, uv, vec2, vec4 } from 'three/tsl'
import * as THREE from 'three/webgpu'

const COUNT = 200_000
const pos = instancedArray(COUNT, 'vec4') // xyz, w = seed
const vel = instancedArray(COUNT, 'vec4') // xyz, w unused
const dtS = uniform(1 / 60)
const rnd = (k: number) => hash(instanceIndex.add(uint(k * COUNT)))

const init = Fn(() => {
    pos.element(instanceIndex).assign(vec4(rnd(1).sub(0.5).mul(60), rnd(2).mul(30), rnd(3).sub(0.5).mul(60), rnd(4)))
    vel.element(instanceIndex).assign(vec4(2, rnd(5).mul(-6).sub(18), 0, 0))
})()
    .compute(COUNT)
    .setName('rain-init')

const update = Fn(() => {
    const p = pos.element(instanceIndex)
    const v = vel.element(instanceIndex)
    const next = p.xyz.add(v.xyz.mul(dtS)).toVar()
    If(next.y.lessThan(0), () => {
        next.y.assign(next.y.add(30)) // respawn at the top
    })
    p.assign(vec4(next, p.w))
})()
    .compute(COUNT)
    .setName('rain-update')

const mat = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })
mat.positionNode = pos.toAttribute().xyz // portable; on WebGPU pos.element(instanceIndex).xyz also works
mat.scaleNode = vec2(0.012, 0.35)
mat.colorNode = vec4(0.6, 0.7, 0.9, 1)
mat.opacityNode = float(1).sub(uv().x.sub(0.5).abs().mul(2)).mul(0.35)
const rain = new THREE.Sprite(mat)
rain.name = 'rain-sprites'
rain.count = COUNT
rain.frustumCulled = false
scene.add(rain)

await renderer.init()
renderer.compute(init)
// per frame: dtS.value = dt; renderer.compute(update); renderer.render(scene, camera)
```

### Compute frustum cull writing a visibility flag read by the vertex shader

```ts
import { Break, Fn, If, Loop, instanceIndex, instancedArray, positionLocal, uint, uniformArray } from 'three/tsl'

const N = 50_000
const xform = instancedArray(xformF32, 'vec4') // xyz = position, w = uniform scale (static, filled on CPU)
const bound = instancedArray(boundF32, 'vec4') // xyz = world center, w = radius
const visible = instancedArray(N, 'uint') // 1 = draw, 0 = culled
const planes = uniformArray(
    Array.from({ length: 6 }, () => new THREE.Vector4()),
    'vec4',
)

const cull = Fn(() => {
    const b = bound.element(instanceIndex)
    const flag = uint(1).toVar()
    Loop(6, ({ i }) => {
        const pl = planes.element(i)
        If(pl.xyz.dot(b.xyz).add(pl.w).lessThan(b.w.negate()), () => {
            flag.assign(0)
            Break()
        })
    })
    visible.element(instanceIndex).assign(flag)
})()
    .compute(N)
    .setName('pillar-cull')

const mat = new THREE.MeshStandardNodeMaterial() // the run used MeshBasicNodeMaterial; positionNode is the same
mat.positionNode = Fn(() => {
    const t = xform.toAttribute() // own instance: plain attribute, both backends
    const vis = visible.toAttribute().toFloat() // flag written by compute
    return positionLocal.mul(t.w).mul(vis).add(t.xyz) // culled = zero-area triangles, no fragments
})()
const mesh = new THREE.Mesh(geometry, mat)
mesh.name = 'pillars'
mesh.count = N
mesh.frustumCulled = false

// per frame (scratch objects preallocated):
frustum.setFromProjectionMatrix(
    m4.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse),
    cam.coordinateSystem,
    cam.reversedDepth,
)
for (let i = 0; i < 6; i++) {
    const p = frustum.planes[i]
    planes.array[i].set(p.normal.x, p.normal.y, p.normal.z, p.constant)
}
renderer.compute(cull)
```

Flag culling still runs the vertex shader for every instance. Real GPU-driven version (WebGPU only), the pattern used by
`MeshletDrawingPipeline.js`, run here end to end:

```ts
const counters = instancedArray(4, 'uint').toAtomic()
const countersRead = storage(counters.value, 'uint', 4).toReadOnly()
const visibleIds = instancedArray(N, 'uint')
const args = new THREE.IndirectStorageBufferAttribute(new Uint32Array([geometry.index.count, 0, 0, 0, 0]), 5)
const argsNode = storage(args, 'uint', 5)
const reset = Fn(() => {
    atomicStore(counters.element(instanceIndex), uint(0))
})().compute(4)
const cull = Fn(() => {
    If(keep /* bool node: the plane test above */, () => {
        const slot = atomicAdd(counters.element(0), uint(1))
        visibleIds.element(slot).assign(instanceIndex)
    })
})().compute(N)
const writeArgs = Fn(() => {
    argsNode.element(1).assign(countersRead.element(0))
})().compute(1)
mat.positionNode = Fn(() => {
    const t = xform.element(visibleIds.element(instanceIndex)) // storage reads in the vertex stage
    return positionLocal.mul(t.w).add(t.xyz)
})()
geometry.setIndirect(args)
renderer.compute([reset, cull, writeArgs]) // per frame, one pass
```

Measured with 334 survivors of 1000: args read back `[36, 334, 0, 0, 0]` (same with `writeArgs` in a second `compute`
call), and the offscreen indirect draw lit exactly 334 boxes (5344 px = 334 x 16 px). Slot order is nondeterministic.
LOD = one counter + one id list + one args record per LOD bucket.

## 6. Storage textures [src/renderers/common/StorageTexture.js, src/nodes/accessors/StorageTextureNode.js]

```ts
import { storageTexture, storageTexture3D, texture, texture3D, textureLoad, textureStore } from 'three/tsl'
import { StorageTexture, Storage3DTexture, StorageArrayTexture } from 'three/webgpu'

const tex = new StorageTexture(512, 512) // default RGBA8 unorm, LinearFilter, no mips
tex.type = THREE.HalfFloatType // set BEFORE first use; rgba16float / rgba32float / r32float are safe formats
const write = Fn(() => {
    const xy = uvec2(instanceIndex.mod(512), instanceIndex.div(512))
    textureStore(tex, xy, vec4(1, 0, 0, 1)) // statement; default access is write-only
})().compute(512 * 512)
material.colorNode = texture(tex, uv()) // filtered sampling in a material: just a normal texture node
const texel = textureLoad(tex, ivec2(x, y)) // exact texel fetch in any stage (sampled binding)
```

- `textureStore(texOrNode, uvecCoord, vec4Value)`; coordinate is built as `uvec2` (2D) or `uvec3` (3D).
- A texture cannot be sampled and written in the same pass. Ping-pong two `StorageTexture`s (read A with `textureLoad`,
  write B, swap by building two kernels), or use a read-write storage view: `storageTexture(tex).toReadWrite()` /
  `.toReadOnly()` then `node.load(ivec2)` and `textureStore(node, xy, v)`. Read-write storage access is only legal for
  `r32float`, `r32uint`, `r32sint` in core WebGPU.
- 3D EXISTS: `new Storage3DTexture(w, h, d)`; write with `textureStore(tex3d, uvec3, vec4)` (the 2D node detects
  `is3DTexture`) or `storageTexture3D(tex3d, ...)`; sample in materials with `texture3D(tex3d, uvw)`. Per-mip access:
  `node.setMipLevel(level)` (`mipmapsAutoUpdate = false`; VXGIVolume builds mips with one kernel per level).
- `StorageArrayTexture` also exists (2D array). rgba16float filtering is fine; rgba32float filtering needs the
  `float32-filterable` feature (else use `textureLoad` or HalfFloat).
- Measured: `texture(storageTex, uv())` and `texture3D(storage3DTex, uvw)` sample correctly in a material;
  `storageTexture3D(t).toReadOnly().load(ivec3)` works in fragment; an r32float (`RedFormat` + `FloatType`)
  `storageTexture(f).toReadWrite()` kernel doing `textureStore(rw, xy, vec4(rw.load(ivec2(xy)).x.add(2)))` twice gave 4.
- For sim grids a storage BUFFER is simpler and has a WebGL path; use storage textures when you need filtering.

## 7. Readback and GPU timing [Renderer.js:2420, 3369; Backend.js:678; constants.js:1664]

```ts
// getArrayBufferAsync(attribute, target = null, byteOffset = 0, byteCount = -1): Promise<ArrayBuffer>
const buf = await renderer.getArrayBufferAsync(counters.value)
const drawn = new Uint32Array(buf)[0]
const renderer = new THREE.WebGPURenderer({ trackTimestamp: true }) // auto-off if 'timestamp-query' is missing
const gpuMs = await renderer.resolveTimestampsAsync(THREE.TimestampQuery.RENDER) // also .COMPUTE
// same numbers land in renderer.info.render.timestamp / renderer.info.compute.timestamp (milliseconds)
```

- Offsets/sizes are bytes and must be multiples of 4. Pass a `ReadbackBuffer` (`three/webgpu`) as `target` to reuse the
  staging buffer; call its `release()` before the next read. Readback is async (1+ frames late): never await it in the
  frame loop; fire it every N frames with `void` and use the last value.
- Measured `ReadbackBuffer`: `const rb = new THREE.ReadbackBuffer(64)` (max bytes);
  `await renderer.getArrayBufferAsync(attr, rb, 16, 64)` resolves to `rb` itself, data in `rb.buffer`; `rb.release()`.
- `renderer.hasFeature('timestamp-query')` only after `await renderer.init()`. Measured on the software adapter: the
  feature is present, COMPUTE resolved to 0.17 ms and RENDER to 29 ms, and `info.*.timestamp` held the same values. On
  the WebGL backend here `resolveTimestampsAsync` resolved to `undefined` (no timer extension) while
  `renderer.backend.trackTimestamp` stayed `true`: treat a non-number result as "no GPU timing" and fall back to CPU
  frame time. Resolve every few frames, not every frame. Backend test: `renderer.backend.isWebGPUBackend`.

## 8. WebGL2 fallback: exactly what compute supports [src/renderers/webgl-fallback/WebGLBackend.js:928]

Compute is emulated with TRANSFORM FEEDBACK: the kernel is compiled as a vertex shader, drawn as `count` points with
`RASTERIZER_DISCARD`, outputs captured into the storage attributes (double-buffered and swapped). Run here on WebGL:
own-element writes, `toAttribute` materials, `mesh.count`, sprites, readback. Every other row is from reading the
backend source and was not executed.

| Feature                                                                     | WebGL2 backend                                                                                                                                   |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `buf.element(instanceIndex).assign()` (write own element)                   | works                                                                                                                                            |
| Write to ANY other index (scatter, compaction, `element(slot)`)             | BROKEN: the index is ignored, own slot is written                                                                                                |
| Read own element                                                            | works (bound as attribute)                                                                                                                       |
| Read another element `buf.element(j)`                                       | only with `.setPBO(true)` on that node (texture mirror, `texelFetch`, refreshed after each kernel run); without it the index is silently IGNORED |
| Atomics, `workgroupArray`, barriers                                         | no GLSL implementation in the builder; expect a shader compile failure                                                                           |
| `StorageTexture`, `textureStore`, 3D storage textures                       | not supported (no implementation in `webgl-fallback/`)                                                                                           |
| `IndirectStorageBufferAttribute`, `setIndirect`, indirect dispatch          | not supported (draw ignores it; dispatch warns and uses `count`)                                                                                 |
| `.compute([x, y, z])` array dispatch                                        | warns, uses `count[0]`; `globalId`/`localId` unusable. Use a numeric count                                                                       |
| `instanceIndex` in kernel                                                   | `gl_InstanceID`: valid only if the FIRST storage attribute is `instancedArray`; with `attributeArray` use `vertexIndex`                          |
| `getArrayBufferAsync`                                                       | works (`getBufferSubData`)                                                                                                                       |
| `trackTimestamp`                                                            | works only with `EXT_disjoint_timer_query_webgl2`                                                                                                |
| Materials reading `buf.toAttribute()` / `mesh.count` / `SpriteNodeMaterial` | work                                                                                                                                             |

Rules for a kernel that must run on both backends: one invocation writes only its own element; numeric `count`; only
`instancedArray` buffers; neighbor reads need `.setPBO(true)` (they see the state from before this run); no atomics, no
storage textures, no indirect. So on the low tier: particles, cloth (PBO neighbor reads) and flag-based culling port;
compaction + indirect draws, froxel/light-grid storage textures and the water heightfield as a storage texture do NOT.
Fallbacks: CPU cull + `mesh.count` with a CPU-filled instance buffer, and render-target ping-pong (`QuadMesh` +
`renderer.setRenderTarget`) for water and fog grids. Wrap every kernel build in try/catch and check
`renderer.backend.isWebGPUBackend` before constructing WebGPU-only kernels; never construct them and hope.

## 9. Verifying without a GPU (measured here)

- WebGPU on the software adapter works for compute, readback and offscreen rendering, including atomics and
  `drawIndexedIndirect`. Launch flags are in the header.
- GOTCHA (observed, cause not investigated): after one `renderer.render()` to the CANVAS on the WebGPU backend, the
  headless page stopped making progress: a later `getArrayBufferAsync` never resolved and a 500 ms `setTimeout` never
  logged. The same scene rendered into `new THREE.RenderTarget(w, h)` (`renderer.setRenderTarget(rt)`) kept running, and
  `await renderer.readRenderTargetPixelsAsync(rt, 0, 0, w, h)` returned correct pixels. So WebGPU checks here should
  render offscreen and read pixels back; canvas screenshots worked with `forceWebGL: true`.
- I ran each test in its own browser launch with a 10 to 20 s cap; a stuck page otherwise hides later results.
- Test pages used an import map to `node_modules/three/build/three.webgpu.js` and `three.tsl.js`, served statically.
