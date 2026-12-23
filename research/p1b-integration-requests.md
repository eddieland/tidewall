# P1b integration requests (Pillar Hall)

Digest of the twelve builder reports (04:28 to 05:03 UTC, Dec 23), grouped by the file that would have to change. Who
asked is in brackets: concrete, mats (non-concrete materials), inst, props, kit, sky, post, shading, particles, world,
fog (volumetrics), water. Every cost is the owner's reasoning, not a measurement. Nobody captured the hall with every
feature on; the two all-feature attempts (sky, kit) failed in post or timed out.

## src/render/shading.js + lightgrid.js

- Ask [mats] Multiply lamp light by `lampLevelNode(kind, ctx, seed)` (exported by emissive.mat.js) so lens and light
  flicker together. The grid bakes flicker at its time average; `lamp-red` is 0.5 Hz, the beacon 0.6 turns/s.
- Ask [concrete] Accept `spec.normal` together with `spec.height` (normal is read only when no height is given), so a
  baked normal can replace the derivative bump, which facets closer than 0.5 m.
- Ask [kit, props] Multiply vertex `color.r` (cavity AO) into AO or albedo in `surface()`; nobody confirmed it is read.
- Ask [water] Confirm `lightgrid.sample(posW, nrmW).dir` points toward the light. Keep the key shadow map static.
- Ask [particles, fog] `sample` and `sampleFog` must stay vertex-safe and Loop-safe (explicit level 0). True today.
- Ask [sky] Decide on `scene.environment`: `environmentIntensity` 0.3 indoors adds about 0.04 warm ambient. The
  alternative is `ctx.api.sky.environment` as an `envNode` on metals only.
- Gap: Surface materials carry their own `lightsNode`: a light another feature adds does not light them. Only
  `ctx.api.lights.flash(pos, color, intensity, seconds)` (pool 4 / 4 / 2) and the flashlight do.
- Gap: `shadows.refresh()` is 3 frames with `instancing.setBypass(true)`: 40 pillars at LOD 0 (2.4M triangles) into a
  4096 map. It also fires on every `break` event, so each destruct is a hitch.
- Gap: Grid covers the hall only (x -43.5..43.5, y -0.75..24, z -90..90). Props are not in the occupancy, so crates and
  barrels float until post supplies AO.
- Gap: Feature off in X-ray stops `update`: lightning, flashlight and flashes freeze.
- Gap: Hall needs about +1 EV; overview is very dark; foreground pillars in hall-entry are a flat teal (tube luminance
  0.94 at intensity 0.6); stray lit pixels at the far ceiling at lightning 1.
- Gap: Tide band and algae are added here and again in concrete.mat.js, so the base is doubly dark.
- Gap: Lamp colors are scaled by 1 / 0.44 (luminance 1.0 at 3 m). Bake is 0.83 s on the main thread (ultra).
- Gap: Never seen: puddle with a lamp highlight, tide band beside real water, flashlight after the decay 1 change.
- Cost: ultra 1 to 1.5 ms (9 to 14 taps, 7 GGX, 5 + 5 PCF), grid 11 MB. High 2 to 3 ms. Low 5 GGX and 6 taps at 0.55
  scale. Knobs: pool size, reflection taps (2 / 2 / 1), `tier.shadowMapSize`, voxel 0.75 / 1 / 1.5 m.

## src/render/post.js

- Ask [sky, kit] All-features run: `renderPipeline_TRAA.resolve` fails to compile because the texture name `post-beauty`
  becomes `var post-beauty_sampler`. Rename it without the hyphen. Same run logged "THREE.TSL: No stack defined for
  assign operation". Post's own later TRAA run (`--only shading,world,post`) passed; fix unconfirmed.
- Ask [inst] Call `ctx.api.instancing.cullNow()` after the camera moves and before `ctx.renderFrame` draws.
- Ask [shading, props] Contact shadow for props is expected from GTAO or SSGI; AO must go through `aoNode`.
- Ask [mats] Lens cores are 30 to 58, rims 2 to 3; a threshold near 4 picks cores only. Bloom here has no threshold.
- Ask [particles] Soft depth fade (`viewportDepthTexture`) is untested inside the scene pass with MRT; `?psoft=0` turns
  it off. MRT blending for transparent particle materials is post's call. They need velocity under TRAA.
- Ask [fog] If a tier has `traa: true` but runs FXAA, set `ctx.api.volumetrics.params.temporal.value = 0`.
- Ask [sky] Dome velocity under TRAA is unverified.
- Ask [water] Water was never captured with post on (`viewportSharedTexture`, `viewportDepthTexture`, `reflector()`).
- Gap: The screen-space slot (AO, GI, SSR) in `buildGraph` is empty. Normals are 8-bit `packNormalToRGB`; SSR and GI
  need `unpackRGBToNormal` or a signed attachment.
- Gap: The ultra temporal path has not run with a real fog node (fog went through post on high only).
- Gap: High runs FXAA although tiers.js says `traa: true`. TRAA and TAAU swap only on `rebuild()`.
- Gap: The fog node is evaluated twice on FXAA tiers (bloom prefilter and composite).
- Gap: Post undoes main.js's `setPixelRatio` on every resize; if main.js falls back to the plain render the canvas stays
  at native ratio.
- Gap: Not built: depth of field, motion blur, lens drops, lightning exposure dip, per-act grade. HDR unvalidated.
- Gap: Auto exposure clamps to +/-1 EV and freezes while `ctx.u.lightning > 0.05`. Captures under 540p overstate bloom.
- Cost: ultra under 1 ms (0.3 G taps) and about 480 MB of targets. High 2 to 3 ms (125 M taps). Low 1.5 to 3 ms. Knobs:
  `setEnabled('aa', false)` saves a third on high; `params.bloom`, `parts`, `?postoff=`, `?aa=`.

## src/render/volumetrics.js

- Ask [post] `build()` must return a node that is cheap to sample (its own RTT). The march is an `rtt()`, but the 4x4
  depth-aware resolve (32 taps per pixel) is inline, so FXAA tiers pay it twice.
- Ask [mats] Halos ignore flicker; use `lampLevelNode`.
- Ask [particles] Mist (72 / 160 / 280 sprites) may double up with the ground layer (0.035 density, 2.5 m).
- Ask [sky] The sky cannot clip (0.02 to 0.1), so the white opening in hall-shaft must come from the shafts.
- Gap: The shaft gobo is analytic: bars along Z every 1.0 m (26% blocked), cross beams along X every 4 m from the
  grate's min corner. The floor pattern comes from the real shadow map of kit `gratePanel`; the two may not line up.
- Gap: `params.temporal` follows `tier.traa`, so on high the jitter rotates every frame with no temporal AA: crawl.
- Gap: Low and WebGL 2 (8 steps): visible stipple in the shaft and at pillar edges; no halos.
- Gap: Cone lights and halos have no shadows: a beam passes through pillars unless the owner sets `desc.range` from
  `colliders.raycast`. A 40 degree flashlight wants `intensity` 0.15.
- Gap: Balance: luma 0.33 on hall-entry through post (bright), 0.011 on hall-overview (black). Retuned to `lampGain`
  0.2, `ambient` 4.5, `stormGlow` 1.4. A flash is 22x the idle glow plus `flashAmbient`.
- Gap: Not exercised: `?fog=analytic`, more than 8 `addLight` calls, anything in motion.
- Cost: ultra 3.5 to 5 ms (48 steps at `fogScale` 1.0, 400 M step evaluations, halos 0.5 ms, resolve 0.5 ms). High about
  3 ms. Low under 0.5 ms. Knobs: `tier.fogScale` 1.0 to 0.5 quarters the cost; `tier.fogSteps`; `haloCount`.

## src/render/instancing.js

- Ask [world] A per-instance hide or matrix update (destruct, floaters in the surge). Confirm compact batches are fully
  drawn during `shadows.refresh`.
- Ask [water] The mirror pass reuses the main-camera cull, so lamp heads above the frame go missing in the reflection.
  Also keep an instance whose sphere center mirrored about y = `waterLevel` is in the frustum; add a mirror LOD bias.
- Ask [mats] Lamp flicker phase and the crate stencil pick are `hash(instanceIndex)`; the index must stay stable.
- Gap: Compact batches and the CPU path (WebGL 2, or any failure) shift `instanceIndex` as the camera turns. Offer on
  the table: publish a stable `instanceId` varying.
- Gap: The default flags path still runs the vertex shader for every instance of every LOD mesh in use.
- Gap: LOD switches are hard (no dither, no hysteresis); no occlusion culling.
- Gap: Indirect draws do not show in `renderer.info` (reads 3 draws); the profiler must add `stats.trianglesSubmitted`.
- Gap: Culling runs before the player moves the camera; the frustum is widened 4% plus last frame's motion.
- Cost: compute under 0.05 ms for the world. Ultra under 0.3 ms of vertex work on flags. High 0.5 to 1 ms unless heavy
  batches are compact (about a quarter). Low CPU path 0.05 ms. Knobs: `compact`, `lodDistances`, `farDistance`,
  `tier.lodBias`.

## src/render/sky.js

- Ask none that block. [fog] shafts read `ctx.u.lightning` (0 to 1.3) directly.
- Gap: Sky was never seen through post or fog. No bolt geometry, only in-cloud flashes.
- Gap: A flash stacks key light `+ 14 * lightning`, fog 22x, rain `RAIN_FLASH = 26` and the cloud core at 6 to 8, with
  exposure frozen. Each was tuned alone; the sum was never captured.
- Gap: The indoor probe is generic and `environmentIntensity` is global (diffuse and specular together).
- Gap: The hero strike is at 29.86 s (0.95 at the default capture frame, t = 30.133); none before 11.4 s.
- Gap: sky.js was not run through the formatter.
- Cost: under 0.05 ms in the hall on every tier. Exterior worst case 0.2 to 0.3 / 0.4 to 0.6 / 0.3 to 0.6 ms. Knobs:
  drop the two relief lookups (8 of 10 samples); re-bake at most every 6 / 8 / 20 frames.

## src/sim/water.js

- Ask [particles] Confirm the impulse scale: radius 0.14 to 0.22, strength 0.2 to 0.7, up to 6 a frame plus drips. Water
  applies 8 a frame from a 48-slot queue; strength 1 is a footstep, 4 a grenade.
- Ask [world] Floating clutter and props sit at y = 0.55; `heightAt` returns the rest level only.
- Ask [particles] With water off, splash rings draw at `ctx.u.waterLevel` above the dry floor.
- Gap: Nothing was seen in motion: scrolling, impulses, wake, mask rebuild, surge swell.
- Gap: Never run with post, fog or particles on. The planar pass has no fog; it fades by `ctx.u.fogDensity` instead.
- Gap: It enables layer 1 on the shared camera. Nothing is on `noReflectLayer` yet, so rain and mist draw twice.
- Gap: Planar runs at 0.5 scale on ultra although `tier.planar` is `false` there. Low does not reflect the Heart's red.
- Gap: A mask rebuild (672 x 1344, CPU) is a 10 to 20 ms hitch, at most every 0.75 s while the level moves.
- Gap: `?waterdebug=` modes are build-time, so X-ray cannot switch them live.
- Cost: sim under 0.1 / 0.1 to 0.2 / about 0 ms. Surface 0.5 / 0.5 to 0.8 / 0.3 ms. Planar pass 0.5 to 1 ms on ultra and
  2 to 4 ms on an M1: draws went 59 to 114 and triangles 3.3 M to 6.5 M. Knobs: `tier.planar` scale, `tier.waterRes`,
  `noReflectLayer`, mirror LOD bias.

## src/sim/particles.js

- Ask [water] Put `particles-rain`, `-mist`, `-drips`, `-fx`, `-debris` on `ctx.api.water.noReflectLayer` if unwanted.
- Ask [post] Transparent particles need correct velocity under TRAA or they ghost.
- Ask [fog] Check mist against the fog ground layer.
- Gap: `RAIN_GLOW`, `RAIN_FLASH` and `RAIN_LAMP` were tuned with no post, sky or fog; nothing captured in a flash.
- Gap: The floor map covers hall solids that reach the floor only: particles pass through catwalk decks.
- Gap: The entry rain column clips into pillar column C. Sparks are straight streaks.
- Gap: On WebGL 2 `burst` is a no-op and rain has no splashes. Nothing subscribes to `impact`, `explode` or `splash`.
- Gap: Ultra captures need `--frames 7 --timeout 540`; 12 frames timed out at 240 s.
- Cost: ultra 1 to 1.5 ms (336k drops; mist fill 0.5 to 1 ms is the largest item). High 1.5 to 2 ms (100k drops). Low
  under 1 ms (25k). Knobs: `MIST_COUNT` first, then `SPLIT` (fx 12%, debris 3%), `tier.particles`.

## src/world/materials/\*

- Ask [mats] index.js: add `signCell` to `ctx.api.materials` and delete the bridge accessor in misc.mat.js.
- Ask [inst, world] `concrete-board` and `concrete-debris` are used in compact batches and must not hash
  `instanceIndex`. `wood` (crate stencil) and the lamp lenses do, so they must stay on the default path.
- Ask [props] Read `color.g` as an accent mask and `color.b` as variation: wood g = 1 is steel plates; hazard g = 1 with
  b = 0 is the rubber foot and b = 1 the white band; metal-painted g = 1 is gauge ticks (b > 0.9 red); concrete g = 1 is
  rebar. Add `tarp` and `leaf` materials with DoubleSide.
- Ask [world] A wet floating-wood and a leaf material, to replace `hall-flotsam-board`, `hall-flotsam-bottle` and
  `hall-litter-leaf`.
- Ask [kit] Use the pillar `mask` attribute (x = exposed aggregate, y = tide stain).
- Ask [shading] Pass `wet: 0` for lenses and glass.
- Gap: `grating` is alpha-tested; whether the shadow pass honors `alphaTest` is unchecked. Decks may cast solid shadows.
- Gap: Concrete: sparkle in the wet floor highlight (no Toksvig); low keeps the 5-sample triplanar.
- Gap: Wood stencil and battens assume the 0.9 m crate with its base at y = 0.
- Gap: Flicker, heartbeat and beacon sweep were seen on single frames only. Gauge ticks unseen under the real glass.
- Gap: The four non-concrete files were not linted or formatted, and some lines pass 120 columns.
- Gap: Load: CPU tiles 0.9 to 1.2 s, noise volume 0.1 to 0.2 s. Sign atlas 28 MB (12 MB on low); concrete tiles 17 MB.
- Cost: concrete well under 1 ms on ultra (8 samples per pixel), 0.5 to 1 ms on high, 5 samples on low. The rest under
  0.3 ms on ultra and under 0.5 ms on high. Knobs: anisotropy 8 / 4 / 1, tile size, the micro tile.

## src/world/kit.js

- Ask [fog] `gratePanel` bars along Z every 1.0 m and cross beams along X every 4 m, or report the real spacing for
  `params.barPeriodM` and `params.barDuty`.
- Gap: Pillar LODs are 59,276 / 16,640 / 2,352 / 256 triangles. Spalls are LOD 0 only, so there is a pop at 14 m.
- Gap: On low, LOD 0 is never built and `lods[0] === lods[1]`. Crisp board creases may shimmer there (no temporal AA).
- Gap: `capital` is rounded to 0.5 m. Pillar `radius` (22.7 m) is measured from the base origin.
- Cost: static. Ultra 0.5 to 0.7 M pillar triangles in view, under 0.5 ms. High 0.3 to 0.4 M, 1 to 1.5 ms. Low 0.15 to
  0.25 M. Knobs: `PILLAR_LOD_DISTANCES_M = [14, 40, 90]` times `tier.lodBias`; LOD 2 for shadows (95k triangles).

## src/world/kit-props.js

- Ask an up-tilted flood fixture for `lamp-flood-heart-w/e` (only the down-tilted sodium bracket exists).
- Gap: Pipe runs are one world-space mesh each, up to 168 m, with no LOD or culling: 142k triangles (58k on low).
- Gap: Props were never seen with real materials. The 'over' tarp is a rest pose, not a hero drape.
- Gap: Lamp LOD 2 exists for sodium only.
- Cost: no per-frame CPU. Ultra under 0.3 ms of vertex work. High 0.5 to 1 ms (200 to 250k triangles). Low 100 to 120k
  triangles. Knobs: spool LOD 0 (3.1k), crate LOD 0 (2.4k), pipe bolt rings.

## src/world/build.js + layout.js + shots.js

- Ask [concrete] `shell-floor` has mat `concrete-wet`; the slab look is `concrete-floor`. Rubble and chips should use
  `concrete-debris`.
- Ask [mats] `wood-plain` for the spool and planks; `-local` variants for props that move (barrel, boat, tarp).
- Ask [kit] `heart-ring` is mapped to `concrete`; it should be `metal-painted` or `metal-rust`. Dedupe
  `lods.slice(0, 3)` on low. Use all four pillar variants (0 and 2 are used).
- Ask [inst] `compact: true` for heavy batches without index hashing; leave lamp lens batches on the default.
- Ask [shading] Ceiling, walls, pillars and grate bars need `castShadow = true`. Lower the under-deck tube intensity in
  layout from 0.6 to about 0.3.
- Ask [props] Pass `prop('tarp', p.drape)` with 'over' or 'hang'. Split long pipe runs per call for culling.
- Ask [particles] Exterior zones: `setRainBoxes` with a `follow: true` box.
- Gap: Floaters are fixed at y = 0.55. Cores sit behind the iris vanes and only peek through.
- Gap: No per-instance removal, so destructibles cannot remove a prop. The lift gate is not built; tarps are static.
- Gap: Railings use `metal-painted` because zinc glared in the entry foreground.
- Gap: `dev=world-cam&stats=1` makes the capture tool report FAIL on purpose.
- Gap: hall-overview on ultra with the real kit was not captured. `world` alone takes 27 s to capture.
- Cost: ultra 57 draws and 0.5 M triangles in the widest view, under 0.5 ms, 20 MB of vertex buffers. High about 350k
  triangles, 1 to 1.5 ms. Low 290k to 400k triangles in 56 to 62 draws, 2 to 3 ms. Knobs: clutter 1 / 0.55 / 0.25
  (optional `tier.clutterScale`), `farDistance`.

## src/core/tiers.js

- [water] Make `planar` a number: ultra 0.5, high 0.5 or 0.4, low 0. It is `false` on ultra and water ignores that.
- [post, fog] `high.traa` is `true`, but post runs FXAA on high and fog keys its jitter off `tier.traa`. Pick one.
- [fog] `low.fogSteps` 8 to 12. First cut on ultra: `fogScale` 1.0 to 0.5.
- [world] Optional `clutterScale` override.
- Sum of the estimates above (my arithmetic): ultra at 4K about 9 to 13 ms; high on an M1 about 14 to 21 ms, over a 16.7
  ms frame; low about 6 to 9 ms plus shading. On high, planar (2 to 4), fog (3) and post (2 to 3) are the levers.

## Outside the listed owners

- main.js: make "post owns the canvas ratio, `ctx.renderScale` is the scene-pass scale" official [post].
- profiler: read `ctx.api.instancing.stats` and `kitStats` [inst, kit]. Auto scaler: quantized `ctx.renderScale` steps
  and `post.rebuild()` when ultra crosses 1.0 [post].
- NOTES.md: record `spec.height` 0..1 with `bumpScale` in meters, `spec.wet` as a share, `packNormalToRGB`, the light
  unit, `parts`, `lampYaw`, color g / b, `compact`, the world, colliders and sky APIs, `?flashes=`.

## Top 10 integration risks

1. No all-features frame exists. The two attempts died in post (`post-beauty` WGSL identifier in `TRAA.resolve`, "No
   stack defined for assign") or timed out. Ultra with TRAA plus fog, water and particles has never compiled.
2. Water, particles and sky are unverified inside post's MRT scene pass: `viewportDepthTexture`,
   `viewportSharedTexture`, `reflector()`, soft fade, transparent velocity. Possible black or ghosted water.
3. Brightness balance. Every module was tuned alone: shading wants +1 EV, fog reads bright through post, the overview is
   near black, tide bands are doubled, and a flash stacks +14 key, 22x fog and 26x rain.
4. High tier is over budget (14 to 21 ms summed) and has a known defect: fog jitter rotates with FXAA only.
5. The planar pass doubles draws and triangles, mirrors rain and mist (nothing uses layer 1), and loses instances culled
   by the main camera. `tier.planar` disagrees with what water does.
6. `instanceIndex` stability: compact batches and the CPU path reorder it, so lamp flicker and crate stencils change as
   the camera turns on WebGL 2; a compact batch with a hashing material would do it everywhere.
7. Shadows: `grating` alpha test in the shadow pass is unchecked, the fog gobo may not match the grate geometry, and
   every `break` event redraws a 4096 map with all pillars at LOD 0.
8. Lights from other features do not reach `surface()` materials, and fog beams ignore pillars. Weapon and enemy code
   must use `lights.flash` and clip `desc.range`, or their light will look wrong.
9. Load and hitches on the main thread: kit 1.4 s, CPU tiles 0.9 to 1.2 s, grid bake 0.83 s, plus sky and noise bakes;
   water mask rebuild 10 to 20 ms during the surge. About 480 MB of post targets on ultra.
10. Nothing was seen in motion or measured: TRAA ghosting, fog crawl, LOD pops (hard switches, spall pop at 14 m), water
    sim, flicker. Software captures are slow enough (27 s for `world`) that full-scene checks may time out.
