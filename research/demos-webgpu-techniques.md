# WebGPU demos and techniques (engine-agnostic): research for Tidewall Station 9

Written 2026-12-23 for the fps-showpiece build (three r187, WebGPURenderer + TSL). Scope: non-three.js or
engine-agnostic WebGPU work, how it was done, what it costs, and the cheat that gets 80% of the look in a 3-hour build.

## How to read the confidence tags

- **[S]** confirmed by a web search result tonight, at snippet level only. No page was opened: direct fetches of
  `developer.chrome.com` and `scthe-github-io.vercel.app` were refused by this session's network policy, so the links
  are for a human or a later agent to read, and details beyond what is stated here are not vouched for.
- **[L]** read tonight in the installed package, `node_modules/three` (r187). These are the safest facts here.
- **[M]** from memory, not re-checked tonight. Treat URLs and numbers as leads, not facts.
- **[E]** an estimate reasoned from pixel/element counts. Nothing here was measured: there is no GPU in this sandbox.

## The short version

| Technique        | Best reference                              | Real version costs                        | Our 80% cheat                                                      |
| ---------------- | ------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------ |
| Virtual geometry | Scthe nanite-webgpu                         | Offline DAG build, SW rasterizer, weeks   | Compute-selected discrete LODs + parallax/detail normals up close  |
| GPU-driven draws | Chrome large-scene guide, Scthe, VTK culler | 1 compute + 1 indirect draw per mesh type | Exactly that: compute cull+compact, `drawIndexedIndirect` per LOD  |
| Volumetric fog   | Wronski 2014 froxels, three volume lighting | Froxel 3D tex + temporal, or raymarch     | Half-res 16-24 step raymarch, blue-noise jitter, temporal blend    |
| GI               | Radiance cascades, DDGI (speedball-gi)      | Rays (BVH/SDF) + probe atlases            | Analytic light-grid 3D texture, 2-4 propagation steps, GTAO + SSR  |
| Water            | Popov72 OceanDemo (FFT), WebGL Water        | FFT: ~10 passes x cascades                | 512^2 wave-equation heightfield in compute + rain-ripple normals   |
| Particles/fluids | matsuoka-601 Splash / WaterBall             | MLS-MPM P2G/G2P + SSFR filter passes      | Ballistic compute particles, depth collision, soft additive quads  |
| HDR output       | Chrome 129 canvas `toneMapping: extended`   | Free on GPU; needs own tone curve         | `outputType: HalfFloatType` on ultra tier behind a capability gate |

## 1. Virtual geometry (Nanite-style)

- **Scthe/nanite-webgpu** — <https://github.com/Scthe/nanite-webgpu>, write-up "My thoughts on Nanite after Nanite
  WebGPU" <https://scthe-github-io.vercel.app/blog/nanite-report>. [S]
    - Shows: UE5 Nanite in a browser. Meshlet LOD hierarchy, a compute software rasterizer, billboard impostors,
      per-instance and per-meshlet frustum + occlusion culling. Test scene is 1.7 billion triangles and ~98% of the
      visible triangles go through the software rasterizer because it beats the hardware path for tiny triangles. [S]
    - How: meshes are split into meshlets with meshoptimizer and grouped with METIS (both as WebAssembly, in the
      browser), simplified group by group into a DAG; a compute pass dispatches one thread per meshlet for culling and
      LOD selection; visible meshlets go to an indirect draw or to the compute rasterizer. [S]
    - Limits the author calls out: WGSL has no `atomic<u64>`, so depth + payload must pack into 32 bits for the software
      rasterizer; no early-z control; Chrome only at the time. [S]
    - Cost: the runtime is cheap, the _pipeline_ is not. DAG build, error metrics, crack-free group boundaries and a
      visibility-buffer material pass are each a multi-day job. [M, my judgment; the report's own lessons section could
      not be read tonight]
    - Same author, on Nanite's material pass: <https://scthe-github-io.vercel.app/blog/nanite-materials-notes>. [S]
- **three-virtual-geometry** (npm) — <https://cdn.jsdelivr.net/npm/three-virtual-geometry@0.1.3/README.md>. A three.js
  port that credits nanite-webgpu (MIT, Marcin Matuszczyk) as its basis. [S] Not vetted; adding it is a dependency.
- **Bevy meshlets** — <https://jms55.github.io/posts/2024-11-14-virtual-geometry-bevy-0-15>. The best running
  engineering diary of building virtual geometry on wgpu. [S link; contents from memory]
- **Compute rasterizer primer** —
  <https://github.com/OmarShehata/webgpu-compute-rasterizer/blob/main/how-to-build-a-compute-rasterizer.md>.
  Step-by-step WebGPU compute rasterizer with atomics. [S]
- **Schuetz et al. 2026, CURAST** (TU Wien) —
  <https://www.cg.tuwien.ac.at/research/publications/2026/SCHUETZ-2026-CURAST/SCHUETZ-2026-CURAST-paper.pdf>. Compute
  rasterization research; link surfaced by search, paper not read. [S link only]

**Recommendation.** Do not build a meshlet DAG tonight. What a viewer reads as "Nanite" is (a) no visible LOD pops, (b)
silhouette detail at distance, (c) micro-detail up close. Get it with:

1. Procedural concrete pieces (pillar, beam, stair, pipe) generated at 3-4 LODs at load, each LOD a separate geometry.
2. One compute pass that picks LOD per instance from projected sphere size and writes per-LOD compacted lists (section
   2). Cross-fade with dithered alpha in a narrow band so TRAA hides the switch.
3. Close-up detail from TSL: triplanar procedural normal + height, parallax-occlusion on the two nearest LODs only,
   board-form lines and tie holes as SDF decals in the material. Chipped pillar edges are real geometry at LOD0.
4. X-ray view: color by LOD and draw the cluster/instance bounds. That is what sells "virtual-geometry style".

## 2. GPU-driven rendering: compute culling + indirect draws

- **Chrome guide, "Rendering scenes with thousands of different objects"** —
  <https://developer.chrome.com/docs/modern-web-guidance/guides/performance/large-scene-rendering>. Compute decides
  which objects draw and how many; indirect draws can be recorded into render bundles. [S]
- **`multiDrawIndirect` is not usable.** Chrome 131 added `multiDrawIndirect()` / `multiDrawIndexedIndirect()` only as
  the experimental feature `chromium-experimental-multi-draw-indirect` behind a developer flag
  (<https://developer.chrome.com/blog/new-in-webgpu-131>); a Nov 2025 list thread still had no timeline, and the Chrome
  145 notes (Jan 2026) do not mention it. [S] Plan for one `drawIndexedIndirect` per (mesh, LOD, material).
- **three r187 already exposes the pieces.** [L]
    - `IndirectStorageBufferAttribute` (`src/renderers/common/IndirectStorageBufferAttribute.js`) is a storage buffer a
      compute node can write and a draw can consume.
    - `BufferGeometry.setIndirect(indirect, indirectOffset = 0)` (`src/core/BufferGeometry.js:253`).
    - `WebGPUBackend.draw` calls `passEncoderGPU.drawIndexedIndirect(buffer, offset)` once per entry when
      `indirectOffset` is an array (`WebGPUBackend.js` ~2191), so one geometry can issue several indirect draws.
    - `renderer.compute(node, dispatchSize)` accepts an `IndirectStorageBufferAttribute` for indirect dispatch.
    - WebGL 2 has no indirect draws as an API, and the fallback's `compute()` rejects an indirect dispatch count with a
      warning (`WebGLBackend.js:974`). The low tier therefore needs CPU culling with plain `InstancedMesh` counts. How
      the WebGL backend treats a geometry that has `setIndirect` set was not traced: do not set it on that tier.
- **VTK WebGPU two-pass hierarchical occlusion culler** —
  <https://docs.vtk.org/en/latest/release_details/9.4/webgpu-occlusion-culler.html>. Draw last frame's visible set,
  build a depth pyramid, test the rest against it, draw the newly visible. [S link; description from memory]
- **luma.gl GPU frustum culling** — <https://luma.gl/next/examples/experimental/gpu-frustum-culling>; **PlayCanvas
  indirect drawing manual** —
  <https://developer.playcanvas.com/user-manual/graphics/advanced-rendering/indirect-drawing/>; **gfxlite** —
  <https://github.com/somepablo/gfxlite> (`drawIndexedIndirect` to cut CPU loop cost). [S]

**Recipe for us (per mesh type, per frame).**

1. Instance data lives in storage buffers: `mat3x4` transform (or pos + quat + scale = 40 bytes), bounding radius.
2. Compute pass A, one thread per instance: frustum test (6 planes vs sphere), distance cull, LOD pick; then `atomicAdd`
   on the LOD's `instanceCount` field inside the indirect buffer and write the instance index into that LOD's compacted
   index buffer at the returned slot.
3. Vertex stage reads `visibleIndex[instanceIndex]` then the transform. One indirect draw per LOD.
4. CPU clears the counters each frame (a 20-byte-per-draw upload) or a tiny compute does it.

Costs [E]: 50k instances x ~30 ALU ops is far below 0.1 ms on any discrete GPU and well under 0.5 ms on an M1. The win
is CPU side: three's per-object JS overhead is the real limit, so 50k pillars/rebar/debris as 12 indirect draws versus
50k `Mesh` objects is the difference between 0.2 ms and a slideshow.

Occlusion: a Hi-Z pyramid from last frame's depth is the proper answer and costs a mip chain build (~0.3 ms at 1080p
[E]). The cheat for a pillar hall: the hall is a grid, so cull by cell-to-cell visibility baked at load (a bitmask per
cell) or simply by fog distance, since typhoon fog hides everything past ~120 m anyway. Ship fog-distance + frustum
first; add Hi-Z only if the profiler says overdraw is the problem.

## 3. Volumetric fog and light shafts

- **Wronski, "Volumetric Fog: Unified compute shader based solution to atmospheric scattering" (SIGGRAPH 2014)** — the
  froxel reference every engine copies: a view-frustum-aligned 3D texture holds in-scattered light + density, is
  temporally reprojected, then integrated front to back so any pixel does one 3D texture fetch. The AC4 GDC slides list
  RGBA16F volumes of 160x90x64 and 160x90x128, RGB = in-scattered light, A = media density. [S] Slides:
  <https://www.advances.realtimerendering.com/s2014/wronski/bwronski_volumetric_fog_siggraph2014.pdf>,
  <https://bartwronski.com/wp-content/uploads/2014/03/ac4_gdc.pdf>. Reprojection is what makes the low resolution
  acceptable, and it trails behind moving lights, which matters for sweeping searchlights and lightning. [S]
- **three.js forum, "Volumetric lighting in WebGPU" (Nov 2025)** —
  <https://discourse.threejs.org/t/volumetric-lighting-in-webgpu/87959>. A custom WebGPU renderer pre-integrating
  scattering and transmittance into a froxel texture, Sponza demo (reported broken by a commenter). [S]
- **three.js `webgpu_volume_lighting`** — <https://threejs.org/examples/webgpu_volume_lighting>. Official example:
  raymarched volume with resolution, step count and denoise controls, spot + point lights. [S]
- **Bevy volumetric fog (WebGPU build)** — <https://bevyengine.org/examples-webgpu/3d-rendering/volumetric-fog>. [S]
- **Hilo3D froxel volumetric lighting notes** — <https://hilo3d.js.org/docs/media/VOLUMETRIC_LIGHTING.md>. Logarithmic Z
  slices, each XY column integrated once; example with 8 animated spots and 7 local fog volumes. [S]
- **luma.gl volumetric fog pass** — <https://luma.gl/next/docs/api-reference/shadertools/shader-passes/volumetric-fog>.
  Depth-aware haze as a post pass. [S]
- **WebGPU volumetric explosion paper** — <https://lgm.fri.uni-lj.si/wp-content/uploads/2025/09/244517635.pdf>, code at
  `github.com/makieew/webgpu-volumetric-explosion`. Ray-marched explosion. [S]
- Installed locally: `examples/jsm/tsl/display/GodraysNode.js`, `TemporalReprojectNode.js`, `BilateralBlurNode.js`,
  `depthAwareBlur.js`, `depthAwareBlend.js`. [L, file names only; read each before use]

**Costs [E].** Froxels at 160x90x64 = 921,600 cells; with 4 lights + 1 shadow tap each that is ~4M light evaluations a
frame, fine on a 5090, ~1.5-2.5 ms on an M1. A screen-space raymarch at half resolution of 1440p (1280x720 = 921,600
rays) x 24 steps = 22M samples, about 5x the froxel cost for the same light count, but needs no 3D render target, no
reprojection of a volume and far less code.

**Recommendation.** Half-res raymarch in a single TSL pass:

- 16 steps (high) / 24-32 (ultra) / 8 (low), start offset jittered with interleaved gradient or blue noise that changes
  per frame, resolved by the existing TRAA or a 0.9 temporal blend.
- Density = exponential height fog (thick over the water) x low-frequency 3D noise scrolling with the wind.
- Lights: the 2-4 searchlights as analytic spot cones with one shadow-map tap each (this is what makes shafts through
  the pillars); the light grid of section 4 for everything else (one 3D texture fetch per step); lightning as a global
  additive term so a strike lights the whole fog volume in one frame.
- Henyey-Greenstein phase, g ~ 0.6, so shafts flare when you look toward a searchlight.
- Depth-aware (bilateral) upsample to full res, composite before bloom so shafts bloom.
- Low tier: no march. Analytic height fog + additive cone meshes with soft depth fade for the searchlights.

## 4. Global illumination

- **Radiance cascades** (Sannikov, Path of Exile 2). Browser work is overwhelmingly 2D:
    - TypeGPU package — <https://docs.swmansion.com/TypeGPU/ecosystem/typegpu-radiance-cascades/> (WebGPU, 2D, SDF and
      "holographic" runners). [S]
    - Jason McGhee's interactive walkthrough — gist
      <https://gist.github.com/jasonjmcghee/0c72d185830685f67d3b8d9c7f330c3a> (also `jason.today/rc` [M]). [S]
    - 3D radiance cascades need screen-space or world-space probe hierarchies with a ray source (SDF or depth); no solid
      3D WebGPU demo turned up tonight. Not a 3-hour job.
- **DDGI** — `speedball-gi` (three.js WebGPU, BVH-traced irradiance probes, Sponza demo at
  `cl0nazepamm.github.io/speedball`): <https://cdn.jsdelivr.net/npm/speedball-gi@0.6.7/README.md>. Its own README says
  medium-scale scenes, prone to leaking, but temporally continuous. [S]
- **Shade (three.js forum)** — <https://discourse.threejs.org/t/shade-webgpu-graphics/66969>. Custom WebGPU engine; DDGI
  with probes split into cells; the author reported the GPU path too slow for real time at one point. [S]
- **Shark, global radiance caching** — <https://discourse.threejs.org/t/shark-global-radiance-caching/87126>. [S link]
- **Babylon forum, WebGPU real-time GI** — <https://forum.babylonjs.com/t/webgpu-real-time-global-illumination/51680>.
  [S]
- **s-macke/WebGPU-Lab** — <https://github.com/s-macke/WebGPU-Lab>. WGSL GI experiments including light propagation with
  harmonics. [S]
- **ReSTIR in WebGPU** — <https://c-none.github.io/ray-tracing-on-WebGPU>. Ray-traced direct + indirect with denoiser
  and upscaler. [S]
- **Surfel GI (after EA SEED 2021)** —
  <https://news.lavx.hu/article/surfel-based-global-illumination-pushing-web-graphics-boundaries>. [S, secondary]
- **WebGPU path tracer with OpenPBR** — <https://arxiv.org/html/2407.19977v1>. [S]
- **Babylon.js 8 IBL shadows** — voxel tracing + spatial blur + temporal accumulation as full-screen passes;
  <https://blogs.windows.com/windowsdeveloper/2025/03/27/announcing-babylon-js-8-0/>. [S]
- Installed locally: `SSGINode.js`, `GTAONode.js`, `SSRNode.js`, `RecurrentDenoiseNode.js`, `DenoiseNode.js`. [L] A
  forum user found node SSGI too expensive for large open scenes
  (<https://discourse.threejs.org/t/global-illumination/91243>). [S]

**Recommendation: the light-grid cheat.** Our scene has few, strong, mostly analytic lights (searchlights, sodium work
lamps, emergency strobes, lightning) in a regular hall, which is the best case for a volume cache:

1. A world-aligned 3D texture over the playable volume, e.g. 96 x 16 x 160 cells at ~2 m (245,760 texels), RGBA16F. Two
   textures if you want direction: ambient color + dominant direction (or SH L1 in 3 textures on ultra).
2. Compute pass "inject": per cell, sum each light's contribution times a visibility term. Visibility cheat: lights
   mostly see the hall along grid aisles, so use an analytic pillar-occlusion test (ray vs the pillar lattice is a 2D
   grid DDA) or just the spot's shadow map. Multiply by wall/floor albedo to make it first-bounce radiance.
3. Compute pass "propagate": 2-4 Jacobi iterations of a 6-neighbor blur weighted by an occupancy mask baked at load
   (solid cells block). That is LPV without the SH bookkeeping and it kills probe-grid banding.
4. Shading: one trilinear fetch at `positionWorld + normal * 0.5 cell` for diffuse ambient; the fog march reads the same
   texture. Water bounce: tint the upward-facing fetch by the water color so ceilings pick up moving light.
5. Lightning: add a directional skylight term through the roof apertures into the same grid for 2-3 frames.

Cost [E]: 246k cells x (8 lights + 4 iterations x 6 taps) is tens of microseconds on a 5090 and ~0.3 ms on an M1; update
a quarter of the grid per frame on the high tier. Add GTAO (half-res) for contact, SSR for the wet floor. X-ray view:
draw the grid as colored points. This reads as GI in every capture and never leaks through 2 m walls if the occupancy
mask is right.

## 5. Water

- **Popov72/OceanDemo (Babylon.js WebGPU)** — <https://github.com/Popov72/OceanDemo>, live
  <https://popov72.github.io/OceanDemo>. Port of Ivan Pensionerov's Unity FFT-Ocean: Tessendorf spectra, cascaded FFTs
  in compute, foam from the Jacobian. [S]
- **Barthelemy Paleologue, "Ocean Simulation with FFT and WebGPU"** —
  <https://barthpaleologue.github.io/Blog/posts/ocean-simulation-webgpu>. The clearest walk through spectrum, IFFT as
  compute butterfly passes, and shading. [S]
- **vgpu FFT ocean** — <https://tympanus.net/codrops/discover/vgpu/>; **noniv/web-ocean** —
  <https://raw.githubusercontent.com/noniv/web-ocean/main/README.md> (engine-free WebGPU ocean); **gpu-fft** —
  <https://github.com/AICL-Lab/gpu-fft>. [S]
- **piellardj/water-webgpu** — <https://github.com/piellardj/water-webgpu>. GPU particle water with spatial indexing in
  compute. [S link; description M]
- **Evan Wallace, WebGL Water (2011)** — <http://madebyevan.com/webgl-water/>. The canonical interactive heightfield:
  two-buffer wave equation, normals from the height texture, projected caustics. Still the look to beat for a pool. [S
  for link and credit; mechanism M] WebGPU port by Yong Su (jeantimex) with ray-traced reflection/refraction and
  caustics: <https://80.lv/articles/real-time-water-simulation-using-webgpu>; PlayCanvas WebGPU port:
  <https://raw.githubusercontent.com/willeastcott/webgpu-water-playcanvas/main/README.md>. [S] This family, not FFT, is
  our model.
- **GodotOceanWaves** — <https://github.com/sebbasim/GodotOceanWaves>. Stockham FFT in compute, good shading notes. [S]

**Costs [E].** FFT ocean: a 256^2 IFFT is 16 butterfly passes; displacement + derivatives need ~4 IFFTs per cascade, 3
cascades = ~190 small compute passes a frame. Cheap in GPU time (~1 ms on M1) but expensive in pass overhead and code,
and it models open deep water, which we do not have.

**Recommendation.** The cistern is knee-deep indoor water: use the **wave-equation heightfield**.

- 512^2 `r32float`/RG16F ping-pong in compute over the area around the player (1 texel ~ 10-15 cm, scrolls with the
  player in texel-snapped steps). `h_new = 2h - h_prev + c^2 * laplacian(h)`, damped ~0.995; one or two substeps.
- Impulses: player feet, bullets, debris and the set piece write splats into the height buffer. This is the interaction
  people remember.
- Rain: do not simulate drops in the heightfield. Add procedural expanding-ring normals in the water material (hash per
  cell, ring radius = time), blended by rain intensity.
- Long swell and the spillway torrent: 3-4 Gerstner waves + flow-mapped scrolling normals in the vertex/fragment stage,
  added on top.
- Shading: depth-based absorption (teal to black over ~1.5 m), Fresnel with SSR (ultra/high) falling back to a planar
  reflection or the environment (low), refraction by offsetting the scene color with the normal, foam where
  `|laplacian|` is high or where geometry depth is shallow.
- Caustics on submerged floor and pillar bases: project `1 / jacobian` of the refracted grid or, cheaper, a scrolling
  two-layer Voronoi caustic modulated by the heightfield normal. The cheap one is enough under fog.

## 6. GPU particles and fluids

- **matsuoka-601 Splash** — <https://github.com/matsuoka-601/splash>; **WebGPU-Ocean** —
  <https://github.com/matsuoka-601/webgpu-ocean>; **WaterBall** — <https://github.com/matsuoka-601/waterball>. Codrops
  write-up: <https://tympanus.net/codrops/2025/02/26/webgpu-fluid-simulations-high-performance-real-time-rendering/>;
  80.lv: <https://80.lv/articles/control-this-water-sphere-fluid-simulation-directly-in-your-browser>. [S]
    - Simulation: MLS-MPM (Hu et al. 2018), chosen because it needs no neighbor search; follows nialltl's MLS-MPM guide.
      Particle-to-grid uses atomics in fixed point because WGSL has no float atomics. [S; atomics detail M]
    - Rendering: screen-space fluid rendering (GDC 2010): particle sphere depth, bilateral depth smoothing, normals from
      depth, thickness pass, Fresnel + refraction. Cost grows quickly with resolution. [S]
    - Scale: ~100k particles real time on an integrated GPU, ~300k on mid-range, up to 500k reported on a laptop GPU for
      Splash. Earlier demos needed 2 sim steps a frame for stability. [S]
- **Chrome "Particles (HDR)" WebGPU sample** — linked from <https://developer.chrome.com/blog/new-in-webgpu-129>. The
  reference for particles on an HDR canvas. [S]
- **PlayCanvas engine 2.19 / SuperSplat 3.0** — compute culling + GPU radix sort for Gaussian splats on WebGPU;
  <https://blog.playcanvas.com/new-in-supersplat-webgpu-and-streaming-bring-huge-performance-wins>. Evidence that
  sorting millions of elements per frame in browser compute is production-ready. [S]
- **WebSplatter** — <https://arxiv.org/html/2602.03207>. Cross-device WebGPU splatting paper; useful on what breaks on
  mobile GPUs. [S]

**Costs [E].** Ballistic particles are nearly free: 262,144 particles x 32 bytes = 8 MB, update is one compute pass well
under 0.5 ms on an M1; the cost is _fill rate_ when quads overlap near the camera. Budget by screen area, not by count:
cap particle size in pixels, fade out within 0.5 m of the camera, render additive sparks without depth write into a
half-res target on the high tier if overdraw shows up.

**Recommendation.** No MLS-MPM. Three particle systems on one pattern (storage buffers for pos/vel/life, one compute
update, one instanced draw):

1. Rain, 150k-400k: streak quads stretched along velocity, respawned in a box around the camera, killed against the
   heightfield water plane and a top-down depth map (so it does not rain under the roof); each death can poke the water
   impulse texture and spawn a splash sprite.
2. Debris/sparks/concrete dust, 50k-150k: emitted by destructibles and bullet hits, collide with the scene depth buffer
   (reproject, reflect about the depth normal), lit by the light grid.
3. Spray/mist at the spillway and around the set piece: large soft particles sampled against the fog march so they pick
   up searchlight shafts.

## 7. Engine showcases worth stealing from

- **PlayCanvas** — <https://playcanvas.com>. WebGPU renderer with compute, engine 2.19 (June 2026) and the WebGPU-only
  SuperSplat 3.0 (Sept 2026). Lesson: compute culling + sort, WebGL 2 fallback kept for reach. [S]
- **Babylon.js 8** — WGSL core shaders, Node Render Graph (alpha), IBL shadows, WebGPU compute demos:
  <https://babylonjs.com/featureDemos/>. A forum report notes WebGPU was not reliably faster than WebGL 2 for
  full-screen-heavy pipelines, so the win is compute and draw submission, not fill. [S]
- **luma.gl "Lightstorm megacity"** — <https://luma.gl/next/examples/showcase/lightstorm-megacity>. [S link]
- **Twinklebear/webgpu-experiments** — <https://github.com/Twinklebear/webgpu-experiments>. [S link]
- **Orillusion** — <https://orillusion.com/en/guide>, repo under <https://www.github.com/Orillusion>. MIT, WebGPU-only
  engine: ECS, PBR, clustered forward light culling (2D tiles + 3D clusters), DDGI probe volumes computed in compute
  shaders, compute-based physics samples. The only open web engine found tonight that ships DDGI by default. [S]
- **Unity 6 Web + WebGPU** — <https://docs.unity3d.com/Manual/WebGPU-limitations.html>. Still labeled experimental and
  not recommended for production in the current docs; compute shaders work with limits (no `RWBuffer`, no async compute,
  a short list of read-write storage texture formats); VFX Graph support could not be confirmed. [S] So the "console
  engine exported to the web" route is not where the best browser visuals come from yet.
- **Unreal on the web** — no first-party UE5 web target, only third-party ports. No result tonight. [M]

Common thread: nothing in the shipping engines is exotic. The demos that impress combine compute-driven instancing, a
temporal AA that hides half-res effects, and one hero simulation the user can touch.

## 8. HDR canvas output

- **Chrome**: shipped in 129. `context.configure({ format: 'rgba16float', toneMapping: { mode: 'extended' } })`;
  `standard` (the default) clamps to the SDR range of the screen. <https://developer.chrome.com/blog/new-in-webgpu-129>.
  ChromeOS HDR canvas was not complete at intent-to-ship. [S]
- **Safari**: the Safari 26.0 release notes (Sept 2025) list "HDR support in WebGPU Canvas". A WebKit bug comment from
  Aug 2025 reported that macOS accepted `toneMapping: 'extended'` (and `getConfiguration()` echoed it) but still
  displayed SDR, while iOS worked with flags: <https://bugs.webkit.org/show_bug.cgi?id=272702>. Whether macOS Safari
  really displays extended range today was **not confirmed**. [S]
- **Firefox**: caniuse lists the `toneMapping` configure property as unsupported through Firefox 165
  (<https://caniuse.com/mdn-api_gpucanvascontext_configure_tonemapping>). The same table shows Chrome 129-143 as partial
  and 144+ as full, and lists Safari as unsupported, which contradicts the Safari 26.0 release note. Treat Chrome/Edge
  as the only HDR target and everything else as SDR until a device says otherwise. [S]
- **display-p3**: `colorSpace: 'display-p3'` on canvas configure is separate from tone mapping; no source tonight
  confirmed behavior beyond Chrome's external-texture P3 support and a newer `display-p3-linear`. [S, partial]
- **three r187 support is built in.** [L] `new WebGPURenderer({ outputType: HalfFloatType })` makes
  `WebGPUUtils.getPreferredCanvasFormat()` return `rgba16float` (`WebGPUUtils.js` ~300; any type other than
  `UnsignedByteType`/`HalfFloatType` throws) and `WebGPUBackend` configure the context with
  `toneMapping: { mode: 'extended' }` (`WebGPUBackend.js:356`). It is a constructor parameter: choosing HDR means
  creating the renderer that way, so decide the tier before the renderer is built. three does not set `colorSpace` in
  that `configure` call, so the canvas stays sRGB-primaries, extended range.
- **Where our own curve goes.** [L] `RenderPipeline` (`src/renderers/common/RenderPipeline.js`; `PostProcessing` is now
  a subclass of it) has `outputColorTransform = true` by default, which appends three's tone mapping + output encoding.
  three's stock tone mappers target [0, 1], so for HDR set it to `false` and end the TSL chain with our own curve and
  encoding. Read `RenderPipeline.js` ~192 before wiring it; the exact behavior was not traced tonight.

**How to use it without burning eyes or breaking SDR.**

1. Gate: `matchMedia('(dynamic-range: high)').matches` and WebGPU backend and a Chromium browser and ultra tier, or an
   explicit user toggle. The media query can change at runtime (window dragged to another monitor), so listen for
   `change` and show a "reload for HDR/SDR" note, since the renderer cannot switch output type live. Do **not** treat
   `context.getConfiguration()` echoing `extended` as proof: macOS Safari was reported to echo it while displaying SDR.
   three forum thread on the same problem:
   <https://discourse.threejs.org/t/bringing-hdr-from-webgpu-onto-the-screen/88772>. [S]
2. In extended mode 1.0 is SDR white and values above it use the display's headroom. There is no dependable API for peak
   brightness, so expose an "HDR peak" slider (default about 4x SDR white, range 2x-10x) in photo mode.
3. Tone curve: keep the SDR grade up to ~0.8, then roll highlights off toward `peak` instead of 1.0 (a Reinhard or
   exponential shoulder with white point = peak). Only speculars, lightning, muzzle flash, sparks and searchlight cores
   should exceed 1.0; fog and concrete must sit where the SDR grade puts them.
4. Film grain, dithering and UI are composited at SDR levels after the curve; grain scaled by luminance looks wrong
   above 1.0.
5. Never rely on it: the SDR path is the default and the one the captures (software adapter) will exercise. HDR cannot
   be verified here at all; say so in the README.
6. Cost: rgba16float swap chain doubles canvas bandwidth; negligible beside the rest on a 5090.

## 9. Frame budget sketch [E]

No measurements exist. These are planning numbers for the in-game profiler to replace.

| Pass                          | Ultra (5090, 4K, 120 Hz target) | High (M1, ~1440x900 x0.75 scale, 60 Hz) | Low (WebGL 2 or weak GPU)      |
| ----------------------------- | ------------------------------- | --------------------------------------- | ------------------------------ |
| Cull + LOD compute            | <0.1 ms                         | ~0.3 ms                                 | CPU, per-cell lists            |
| G-buffer/forward scene        | ~2 ms                           | ~5 ms                                   | ~8 ms, no parallax             |
| Light grid inject + propagate | <0.1 ms, full grid              | ~0.3 ms, quarter grid per frame         | baked once at load             |
| Water heightfield             | 1024^2, <0.2 ms                 | 512^2, ~0.3 ms                          | 256^2 on CPU or sine sum       |
| Particles (update + draw)     | 400k, ~1 ms                     | 150k, ~1.5 ms                           | 20k, CPU or static streak mesh |
| Volumetric march              | half-res, 32 steps, ~1 ms       | half-res, 16 steps, ~2.5 ms             | analytic fog + cone meshes     |
| SSR + GTAO                    | ~1 ms                           | half-res, ~2 ms                         | off, env reflection            |
| Post (TRAA, bloom, grade)     | ~1 ms                           | ~2 ms                                   | bloom + grade only             |
| **Total**                     | ~6-7 ms                         | ~14 ms                                  | ~12-16 ms                      |

Auto-scaler order when over budget: render scale, then volumetric steps, then SSR, then particle count, then water
resolution. Never the light grid or the grade: those carry the look.

## 10. What to cut first

Meshlet DAGs, FFT ocean, MLS-MPM, 3D radiance cascades, ray-traced DDGI and Hi-Z occlusion are all real and all the
wrong spend tonight. Each has a cheat above that survives a screenshot; put the saved time into the touchable water, the
searchlight shafts and the set piece.
