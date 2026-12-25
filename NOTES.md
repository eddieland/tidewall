# TIDEWALL: plan, decisions and contract

Working notes for the fps-showpiece prototype. The orchestrator keeps this file current; every agent reads it before
touching code. It is the single source of truth for the plan, the decisions taken along the way, and the
contract between modules.

## Mission

A first-person WebGPU tech demo in three.js r187 (WebGPURenderer + TSL) that makes a graphics engineer say "no way that
is a browser". It began as a prototype on a branch of `eddieland/cutaway` and moved here on Dec 23.

Owner's working rules: never stop to ask (take the sensible default, write it down under Decisions); cut scope before
polish; the build runs at every commit; order by wow (one stunning finished scene first, then the journey around it);
original world and art only; when the main goal is done, stop and list follow-up tasks.

## Setting

**Tidewall Station 9**: a colossal brutalist flood-control cistern under a sea wall, at night, in a typhoon. The pumps
have failed and the water is rising. The hero space is the **Pillar Hall**: forty 22 m concrete pillars standing in
knee-deep black water, rain and storm light falling through ceiling grates as volumetric shafts, sodium and cyan work
lamps glowing in the fog, lightning strobing the whole cathedral.

What is played is **three minutes with a shape** (D15), all of it in and above the hall:

1. Arrive (0:00): the door at the top of the entry stair. Rain, the pump's slow beat, nobody. One line, then an
   errand: Pump 9 is failing, go and look. The water stands at the first mark.
2. Wade (0:20): down the stair and up the hero aisle, 130 m. The water rises a hand's width, slowly. The Lamplighters
   are the station's own units: one finds you with its beam, says what it knows (the hall is closed, you are not on the
   roster, the lift is behind you) and goes back to work. Nothing is to be shot.
3. The turn: thirty meters from the pump, under the last rain shaft, the pump stops. The lamp rows go dark one after
   another, pump end to door; your own lamp comes on; every unit turns its beam to the outfall; the water draws back
   from your legs toward it; the rain and the hum sink away to almost nothing.
4. The burst: the outfall gives way, with a lightning strike of our own making. A bore, door high, comes
   down the hall at running pace and takes the units as it reaches them.
5. The run: back down the dark hall to Lift 2, the only lamps left. The bore keeps twelve meters behind a runner and
   closes on one who stops. Whoever it catches goes under, loses their lamp for five seconds, comes up and is carried
   to the lift by the flood: nobody dies and nothing restarts.
6. The ride and the dawn: the lift climbs the shaft with the water after it, comes out on the sea wall as the storm
   breaks, and the last line and a card end it.

The older, longer plan (spillway, descent, pump gallery, ten minutes, a weapon, three cores to destroy) is not what is
built and not what is wanted; `layout.js` still carries its zones as coarse data.

The **Lamplighters** are hovering one-eyed maintenance drones with a volumetric searchlight; the **Heart** is the
colossal pump at the hall's end, whose outfall the sea comes through.

## Phases

Each phase is one workflow of fresh agents with short briefs; the orchestrator verifies, commits and pushes before the
next phase starts.

- [x] P0 Research and API scouting: `research/*.md`
- [x] P1A Skeleton (boot, context, feature registry, capture tool) and level layout data
- [x] P1B Hero scene, the Pillar Hall: shading + light grid, materials, kit, world build, post, volumetrics, water,
      rain, sky and lightning, GPU instancing (12 agents)
- [x] P2-lite Game layer in the hall: player, weapon (removed since, D15), Lamplighters, audio, HUD, photo mode +
      X-ray, profiler + auto scaling (7 agents, running beside P1B on disjoint files)
- [x] P1C Critic rounds on hall captures (composition, light, believability, artifacts), fixes by file owner
- [x] P5 Single-file build, README, private publish, follow-up list
- Deferred to follow-up sessions by the 06:45 stop: P3 the journey's other zones, the director and the Surge set piece;
  destructibles; cloth; the meshlet pipeline.
- [x] The three minutes (D15 to D22): the flood model, the director, the burst and the bore, the lift ride, the dawn.

## Decisions

- D1 Plain JavaScript ES modules, no TypeScript: twenty agents move faster and the real gate is running the shaders on a
  WebGPU adapter, which types cannot do.
- D2 The dependencies are `three` (pinned to 0.187.0), and Vite and Playwright for the tools.
- D3 Verification uses headless Chromium with `--enable-unsafe-webgpu`, which gives a real WebGPU device on the
  SwiftShader software adapter (compute, storage buffers and timestamp queries included). It proves shaders compile and
  what is drawn, never how fast. Frame cost is reasoned about, then guarded by the profiler and auto scaling.
- D4 Lighting is a cheat chosen for a browser: a tiny fixed set of real lights (never added or removed at runtime, since
  that recompiles every material) plus a baked **light grid** (3D texture of irradiance and dominant direction,
  propagated through a voxelised level from every lamp) for bounce and fill, plus analytic lights in the volumetric
  raymarch. Screen-space GI/AO/SSR layer on top by tier.
- D5 Every technique is a **feature module** loaded through a registry with try/catch: a failure disables that feature,
  shows a toast, and the frame still renders. No black screens.
- D6 No linter is set up yet. CI builds the demo.
- D7 Stop time (owner, restated mid-run): after 06:45 UTC on Dec 23 no new work or agents start; push, leave the PR
  clear, summarise by 07:15 UTC. The target by then is one finished scene that runs (the Pillar Hall); the rest of the
  journey becomes follow-up tasks.
- D8 Captures are committed under `captures/` (small PNGs) so the PR and the morning summary can show them.
- D9 The hero axis is the aisle at x = 7, not x = 0: with five pillar columns the center line is a row of pillars. The
  door, the first rain shaft, the plinth island and the Heart at (7, 9, -84) sit on it. Read `layout.heart.pos`.
- D10 The lift is near the entry end on the east side, so the run is back down the hall with the bore behind you.
  `layout.gate` carries the flood level; the sea comes through the Heart's outfall on the hero axis and not through
  the off-axis floodgate, because the turn has to happen in front of the player and travel the way they must run.
- D11 The capture browser needs `--use-gl=angle --use-angle=swiftshader` on top of the WebGPU flags, or the canvas is
  never composited and screenshots read back black. `tools/capture.mjs` has the full list.
- D12 three's render is not exception-safe in r187 (one throw inside `renderer.render` leaves later frames black);
  `createRenderGuard` in `src/render/renderer.js` restores state. Recheck it on any three upgrade.
- D13 r187 ships SSGI, SSR, TRAA/TAAU, FSR1, clustered lighting, VXGI, a light probe grid and a meshlet pipeline as
  addons (`research/demos-threejs.md`). We use the cheap, controllable ones (light grid of our own, `ssr`, `ssgi`,
  `traa` by tier) and leave the meshlet pipeline as a follow-up: it replaces the whole draw path and cannot be measured
  here.
- D14 On-screen controls and controllers press the same codes as the keyboard (`core/input.js`: `set`, `setStick`,
  `addLook`), each source with its own hands, so no feature knows where an action comes from. `ctx.input.mode` ('keys',
  'touch', 'gamepad') only decides what is on the screen, what the hints name and whether pointer lock matters.
- D15 **The piece is three minutes with a beginning, a turn and an end, and no gun** (Setting, above). The first build
  was a hall with a rivet gun, five drones that died in a second and an objective that led to a pump where nothing
  happened: good to look at, nothing to tell. The weapon, the bolts, health as a number, ammo, the crosshair and the
  death card are gone, although they were much work, because every one of them said "arcade shooter" over a place that
  says something else. The trouble is made by water, light and sound. Nothing kills the player: a fail state would
  restart a set piece that only works once.
- D16 **The flood is one model, `src/sim/flood.js`, read by everything.** `ctx.u.waterLevel` is the still level;
  `ctx.u.bore` (x: the front's z on the hero aisle, travelling +z; y: the step it carries; z: the crest; w: 1 while it
  runs) is the wave; `ctx.u.blackout` (x: lamps with z below this are dead; y: softness; z: radius around the lift that
  keeps its lamps; w: power of what still burns) is the dark. Shaders use `boreNodes` and `lampPowerNode`; the CPU
  uses `ctx.flood.levelAt(x, z)`, `behindBore(x, z)` and `lampPowerAt(x, z)`. The lamps are baked into the light grid,
  so a dead row is the grid's lamp light times `lampPowerNode` at the shaded point, not a second bake; the lenses, the
  fog halos, the water glints and the indoor environment (a stand-in for lamp reflections, `sky.js`) take the same
  factor. A new thing that glows with the lamps must take it too, or it stays lit in the dark hall.
- D17 `src/game/director.js` owns the story and writes those uniforms; it emits `arc {phase, from}` and
  `cue {name, pos, value}` and nobody else decides what happens when. It inits before the set piece, the audio and
  the HUD, so nothing it emits at init is heard: a later feature reads `ctx.api.director` (`phase`, `sinceBurst`,
  `waypoint`, `caught`, `ended`) in its update instead. `?arc=turn|run|ride|dawn` starts at a beat; in capture mode a
  shot's `beat` (or `?beat=`) poses one for a still.
- D18 The director makes its own lightning in three places: one strike when the player steps to the rail, one at the
  burst, and one every 4.6 s through the run, which is what a runner sees the dark hall by. All go through the sky's
  `strike`, which keeps the flash-safety spacing and ramp. It makes none while the lift is in the shaft, which is open
  to the sky: a strike there is a white frame. The sky's own storm is not held back there. The burst's pooled light
  rises over 50 ms (`lights.flash(..., rise)`).
- D19 `?warp=N` runs N sim steps of 1/30 s for each drawn frame. It exists so that a test can play three minutes on a
  software adapter (`npm run smoke -- --pass arc`); it is not a speed setting.
- D20 Everybody reaches the end, wherever they stood. During the run the lift comes to the player: up to the gallery
  stop for someone dry on the catwalks, down to the floor for anyone else, and never down on somebody under it. The
  flood carries whoever floats (caught by the bore, or floated off the landing once the hall has filled) down an
  aisle to the lift, and holds them off while the deck is still above them. Trap found in review: a lift parked at
  the gallery stop over a swimmer pinned them under the deck for good. A new place a player can stand needs this
  checked again.
- D21 On the way up the lift turns a passenger toward the sunrise (`player.yaw` is settable for this alone), slowly,
  from 9 m up, and stops for good the moment they look anywhere themselves. Without it the last picture was the
  lift's cage: everybody comes aboard facing east and the light comes from the north-west.
- D22 The spray's mesh is drawn, with every sprite dead, for the first 240 sim steps, so that its pipeline is built
  under the title card and not on the frame of the burst. Anything else that first appears at a beat needs the same.

## Contract

Units are meters, Y up, right-handed. The Pillar Hall interior is x in [-42, 42], y in [0, 22], z in [-84, 84]; the
journey enters at +Z on a catwalk at y = 6 and the Heart sits in the -Z end wall. Water rest level is y = 0.55. Pillars:
5 columns (x = -28, -14, 0, 14, 28) by 8 rows (z = -73.5 to 73.5, step 21), each a 2.2 by 7 m lozenge, long axis along
Z, with a flared capital. The level is data in `src/world/layout.js`; nobody hardcodes coordinates elsewhere.

### Files and owners

```text
index.html, vite.config.js, package.json
tools/capture.mjs          headless capture on software WebGPU (see Verify)
src/main.js                boot: params, renderer, tier, ctx, features, loop
src/core/                  context.js, features.js, tiers.js, events.js, rng.js, input.js, toast.js
src/render/                renderer.js, shading.js, lightgrid.js, post.js, volumetrics.js, sky.js, instancing.js
src/world/                 layout.js, shots.js, kit.js, build.js, colliders.js, materials/*.js
src/sim/                   water.js, particles.js, destruct.js, cloth.js
src/game/                  player.js, enemies.js, director.js, setpiece.js
src/audio/                 audio.js
src/ui/                    hud.js, stationlog.js, touch.js, diag.js, profiler.js, photomode.js, xray.js
```

One owner per file per phase. Extend another owner's API by asking for it in your final report, not by editing their
file. Agents do not run git commands that change state.

### Imports

`import * as THREE from 'three/webgpu'`, `import { Fn, uniform, ... } from 'three/tsl'`, addons from `three/addons/...`.
Check every three symbol in the installed package (`node_modules/three`) or `research/api-*.md` before using it; memory
of older releases is wrong for r187.

Feature ids map to files by name, except `world` -> `src/world/build.js` and `materials` ->
`src/world/materials/index.js`. Beyond the list below, ctx also has `canvas`, `health`, `input`, `ui` (DOM layer for HUD
and panels), `capture` (true in capture mode), `shot`, `renderScale`, `renderFrame` and `features`. The capture tool
detects tier `low` on SwiftShader: pass `--tier high` or `--tier ultra` to exercise the tier you are building. Agents
write their captures to `captures/dev/<your-id>/` (`--out`), which is git-ignored.

### Feature module

```js
export const feature = {
    id: 'water', // unique, also the key in ctx.api
    label: 'Compute water', // shown in the X-ray panel
    describe: 'What this technique contributes, one line',
    needs: { compute: true }, // caps required; if missing the feature is skipped with a toast
    async init(ctx) {}, // build, add to ctx.scene, publish ctx.api[id] = {...}; throw to fail safe
    update(ctx, dt) {}, // optional, per frame, no allocation
    setEnabled(on) {}, // optional, X-ray toggle; must be cheap and reversible
}
```

`src/core/features.js` lists the features in init order. `?only=a,b,c` loads only those ids (plus `world` if asked for).
A feature must tolerate any other feature being absent: read `ctx.api.x?.method()`.

### ctx

```text
ctx.renderer, ctx.scene, ctx.camera     three objects; the camera is a PerspectiveCamera
ctx.backend                             'webgpu' | 'webgl2'
ctx.caps                                { compute, timestamp, hdr, float32Filterable }
ctx.tier                                { name: 'ultra'|'high'|'low'|'phone', level: 2|1|0|0, ...numbers } from core/tiers.js
ctx.params                              URLSearchParams
ctx.time                                { t, dt, frame, scale, realDt } sim seconds; dt is 0 when photo mode pauses
ctx.rng(seed)                           seeded generator: () => float in [0, 1)
ctx.events                              on(name, fn), off(name, fn), emit(name, payload)
ctx.u                                   shared TSL uniforms (below)
ctx.api                                 feature APIs, with no-op defaults so calls never crash
ctx.layout                              the level data from world/layout.js
ctx.toast(text, level)                  'info' | 'warn' | 'error'
```

Shared uniforms `ctx.u` (TSL `uniform()` nodes, created by the skeleton, usable in any shader): `time`, `lightning`
(0..1 flash), `lightningDir` (vec3), `wetness` (0..1), `waterLevel` (m), `bore` and `blackout` (vec4, D16),
`fogDensity`, `exposure`, `surge` (0..1 swell), `playerPos` (vec3), `flashlight` (0|1), `debugView` (int),
`xraySplit` (0..1).

Events: `lightning {power, dir}`, `impact {pos, normal, kind, power}`, `explode {pos, power}`,
`splash {pos, power}`, `break {id, pos}`, `step {pos, surface, speed}`, `caption {text, seconds, speaker}`,
`player:hurt`, `enemy:alert`, `enemy:death`, `zone {name}`, `objective {text}`, `arc {phase, from}`,
`cue {name, pos, value}` (pump-stop, row-dark, lamp-on, watch, drawback, hush, groan, burst, strike, caught, surfaced,
board, wave-hit, top, end), `feature:failed {id, error}`. The payloads of `arc` and `cue` are reused: read them in
the handler, do not keep them.

API slots (default no-ops exist; the owner replaces them in `init`):

```text
ctx.api.surface(spec) -> Material        shading.js. spec: { name, color, roughness, metalness, height, bumpScale,
                                         emissive, wet (0..1), side, transparent, opacity } with TSL nodes or numbers.
                                         Adds light grid GI, rain wetness, debug outputs. All world materials use it.
ctx.api.lightgrid.sample(posW, nrmW)     -> { irradiance: vec3 node, dir: vec3 node }
ctx.api.lights.flash(pos, color, intensity, seconds, rise = 0)   pooled point lights, fixed count
ctx.api.instancing.createBatch({ name, lods: [geometry...], material, matrices: Float32Array, radius }) -> Object3D
ctx.api.colliders.raycast(origin, dir, maxDist) -> { t, point, normal, kind, ref } | null
ctx.api.colliders.boxes                  AABBs for the player and the light grid
ctx.api.particles.burst(kind, pos, dir, count, opts)   'sparks' | 'debris' | 'splash' | 'dust' | 'embers'
ctx.api.water.impulse(x, z, radius, strength)
ctx.api.volumetrics.addLight(desc) -> handle   desc: { pos, dir, color, range, cone } mutable each frame
ctx.api.audio.play(name, { pos, gain, pitch })
ctx.api.post.setDebugView(name)
```

### Materials

`src/world/materials/index.js` is the `materials` feature. It loads every `./*.mat.js` beside it with
`import.meta.glob`; each exports `register(ctx, add)` and calls `add(name, material)`. `ctx.api.materials.get(name)`
returns the material, or a neutral grey surface for an unknown name, never undefined. Names: `concrete`, `concrete-wet`,
`concrete-board`, `concrete-floor`, `metal-painted`, `metal-rust`, `metal-galv`, `grating`, `hazard`, `glass`, `rubber`,
`wood`, `lamp-sodium`, `lamp-cyan`, `lamp-tube`, `lamp-tube-flicker`, `lamp-red`, `lamp-beacon`, `sign`.
`src/world/materials/bake.js` exports `bakeTile(ctx, name, size, fn)`: bake a TSL function of uv into a mipmapped,
repeating texture at load (cheaper and less aliased than per-pixel noise). Static world materials map in world space
(triplanar on `positionWorld`); moving objects pass `space: 'local'` in the spec.

### Kit (procedural geometry)

```text
src/world/kit.js        makeKit(ctx) -> { pillar, solid, gratePanel, heart, lift }
src/world/kit-props.js  makeProps(ctx) -> { lamp, pipeRun, railing, cable, prop }

kit.pillar({ size, capital, variant }) -> { lods: [geo0..geo3], radius }   local space, base at y = 0
kit.solid(solid)                       -> BufferGeometry in world space (bevels, form-work relief by kind)
kit.gratePanel({ size: [w, d] })       -> BufferGeometry, local, centered: the bars of a ceiling opening
kit.heart({ radius, depth })           -> { ring, vanes, hub, core } geometries, local, facing +Z
kit.lift({ size })                     -> { platform, frame } geometries
props.lamp(kind)                       -> { body: { lods }, lens: { lods }, radius }   lens takes the lamp-* material
props.pipeRun(points, radius)          -> BufferGeometry in world space, with flanges and brackets
props.railing(points, height)          -> BufferGeometry in world space
props.cable(a, b, sag)                 -> BufferGeometry in world space
props.prop(kind, variant)              -> { lods, radius, mat }   crate, barrel, cone, spool, rubble, boat, sign...
```

Geometries carry `position`, `normal`, and where useful `uv` and a `color` attribute holding baked cavity/AO in red.

### Post hooks

`post` is the last feature. It owns `ctx.renderFrame`. While building its chain it calls, each inside try/catch:
`ctx.api.volumetrics.build({ colorNode, depthNode, viewZNode, camera }) -> vec4 node` (rgb in-scatter, a transmittance)
and composites `color * a + rgb`. Screen-space layers (AO, GI, SSR) are internal to post.

### Dev features

`?dev=name` loads `src/dev/name.js` as an extra feature just before `post`. Use it for a preview harness while the
module you depend on is still being written by someone else; delete it when you are done or leave it clearly named.

### Light units and the storm direction

Scene-linear, pre-exposure: a white diffuse surface 3 m from a sodium work lamp (layout intensity 1) reads about 1.0.
Lamp lenses are emissive 20 to 60 so they bloom. Night sky seen through a grate is 0.02 to 0.1; a lightning flash lifts
lit surfaces to 8 to 20 for a few frames. `ctx.u.exposure` = 1 is the hall's base exposure; post owns the curve. The
light grid stores irradiance in these units.

`ctx.u.lightningDir` is the unit vector **toward** the storm light and is constant: normalize(0.22, 1.0, 0.16). The
shadowed key light, the volumetric shafts under the grates and the rain all use it, so shafts, shadows and streaks line
up. Storm glow is always on (dim blue); `ctx.u.lightning` (driven by `sky`) multiplies it up during a flash.

A failing tube uses material `lamp-tube-flicker`; per-instance variation in a material comes from a hash of
`instanceIndex`.

### Published APIs beyond the slots above

```text
ctx.api.shadows.refresh()            shading: re-render the static key-light shadow map (after world build, breaks)
ctx.api.instancing.setBypass(on)     instancing: draw every instance (used while the shadow map refreshes)
ctx.api.instancing.freeze(on)        instancing: freeze the cull frustum for the X-ray view; .stats has counts
ctx.api.lightgrid.sampleFog(posW)    shading: isotropic irradiance node for the fog march
ctx.api.lightgrid.cpuSample(x, y, z) shading: [r, g, b] on the CPU for gameplay and particles
ctx.api.sky.strike(power)            sky: force a lightning strike now
ctx.api.world                        build: { root, lampPositions, ... } what was built, for later features
ctx.api.world.lift.setTopY(y), setCage(on)   build: the deck's height, and the invisible rails that keep a rider on it
ctx.api.director                     director: { phase, t, sinceBurst, waypoint, liftTopY, caught, ended, skip(name) }
ctx.api.enemies.watch(pos | null)    enemies: every unit turns its beam to a place, or goes back to its round
ctx.api.player.setCurrent(x, z)      player: the current that carries a swimmer, m/s
ctx.api.setpiece.under               setpiece: 0..1, how far the eye is under water (the veil, the audio's muffle)
ctx.flood.levelAt(x, z), behindBore(x, z), lampPowerAt(x, z)   the flood model on the CPU (D16)
```

### Rules that keep twenty agents from breaking each other

- The light set is fixed at init. Flashes reuse pooled lights; never `scene.add(light)` after boot.
- Name every Object3D (`hall-pillars`, `water-surface`).
- Deterministic: seeded rng and `ctx.time`; no `Math.random()` or wall clock in sim or placement.
- Nothing allocates in `update`. Preallocate, reuse scratch vectors.
- Tier numbers come from `ctx.tier`, never a literal 400000 in a module.
- A feature that needs compute provides a cheaper path or skips cleanly on the WebGL 2 backend.
- Shots for capture live in `src/world/shots.js`: `{ name, pos, look, fov, t, note }`.

## Verify

```sh
npm run capture -- --shot hall-entry --only world,shading,post --size 640x360   # one shot, some features
npm run capture                                                                  # every shot, all features
```

The tool starts its own Vite server on a free port, opens the page in headless Chromium on software WebGPU, waits for
`window.__captureReady`, writes `captures/<shot>.png`, and fails on a console error, a shader compile error or a blank
frame. Open the PNG with the Read tool and look at it. Software rendering is slow: iterate at 640x360 or smaller, one
shot at a time, and do not run more than one capture at once per agent (the machine has 4 cores).

## Tiers

| Tier  | Target                         | Intent                                                               |
| ----- | ------------------------------ | -------------------------------------------------------------------- |
| ultra | RTX 5090, OLED HDR             | native res, HDR out, SSGI + SSR + TRAA, 48 fog steps, 400k particles |
| high  | M1 MacBook                     | 0.7 scale, GTAO, planar reflections, 24 fog steps at half res, 120k  |
| low   | anything else, WebGL 2 backend | 0.55 scale, no screen-space GI, cheap fog, 30k particles, no compute |

## Critic rounds

Four critics per round (composition, light and color, believability, technical artifacts) score 640x360 captures from
the software adapter, an art lead turns the findings into per-owner tasks, one fixer per module applies them.

| Round | Captures           | Scores (min to max) | Main findings                                                       |
| ----- | ------------------ | ------------------- | ------------------------------------------------------------------- |
| 1     | `captures/round-1` | 3 to 7.5            | Lifted, tinted blacks; cyan flood at the entry; fog brighter than   |
|       |                    |                     | surfaces; flash lights all the air; matte dry surfaces; flat shafts |
| 2     | `captures/round-2` | 4.5 to 7.5          | Blacks fixed, cyan flood gone. Open: lightning is even blue haze,   |
|       |                    |                     | hard flat shafts, sodium fog over-bright, the Heart shot is flat    |
| 3     | `captures/round-3` | 5.5 to 8            | Heart and lightning frames recovered. Open: flash too weak, hard    |
|       |                    |                     | shaft edges, no lamp streaks at the entry, sodium fog on pillar     |
| 4     | `captures/round-4` | 6 to 8, judged only | Open: hard-edged shafts, lamps never reach highlight values, weak   |
|       |                    |                     | lightning strike, flat orange pillar close-up, rain lit everywhere  |

## Follow-ups

Each is sized for its own fresh session. Ordered by how much it adds for the owner.

1. **Real-GPU pass.** Nothing here has run on a GPU. On an RTX 5090 and an M1: read the profiler, fix what the software
   adapter could not show (frame times, TRAA ghosting, fog crawl, LOD pops, water sim in motion, pointer lock, audio by
   ear), tune `src/core/tiers.js`, and check HDR output on an OLED. The builders' own estimates put the high tier at 14
   to 21 ms on an M1, over budget; the planar mirror pass (doubles draws) is the first suspect.
2. **The three minutes on real devices.** The arc (D15) was built and judged on a software adapter at 640x360 and
   never heard. On a phone and a desktop GPU: the pace of the wade (is 130 m too long before the turn), whether the
   bore reads as water or as snow in motion, the silence before the burst and the burst itself by ear, the swim when
   caught, the frame rate of the spray sprites on the phone tier, and the dawn's exposure on an OLED.
3. **Screen-space GI, AO and SSR.** `post.js` has the slot and the tier flags exist, but `ssgi`, `ao` and `ssr` from
   three r187 are not wired in. Also resolve `high.traa` (tier says TRAA, post runs FXAA) and make `tier.planar` a
   number.
4. **The sea wall.** The dawn is seen from the lift's top stop: the sky, a flat sea and the roof plane. A sea wall to
   stand on (a parapet, the beacon, the drowned hall's grates below) would give the end a place. The other zones of
   the old journey are not wanted (D15).
5. **Things the bore breaks.** `src/sim/destruct.js` is a stub. Glass panels, gauges and lamp heads that the wave
   takes (needs per-instance hide in the world batches and a cheaper `shadows.refresh`, which today redraws a 4096 map).
6. **Cloth.** `src/sim/cloth.js` is a stub; the kit's tarp mesh already has a grid sized for a compute Verlet sim.
7. **Virtual geometry for real.** Today it is per-instance compute frustum culling plus four discrete LODs (59k triangle
   pillars at LOD 0). Try r187's `MeshletDrawingPipeline`, add Hi-Z occlusion, and fix the mirror pass reusing the main
   camera's cull (lamp heads above the frame vanish from reflections).
8. **Critics' deferred findings** (rounds 1 to 3): a real shadow-casting light for the nearest sodium lamp, cavity AO
   from vertex color in `surface()`, props in the light grid occupancy, shadows for cone lights and halos in the fog,
   thicker cables, Heart core emissive falloff, highlight desaturation for pure red, percentile auto exposure, depth of
   field for photo mode, baffle and plinth detail at the waterline, rain and mist on the no-reflect layer. Round 4,
   still open, most damaging first: light shafts and rain veils are hard-edged box volumes; lamps and the red sign never
   reach highlight values, so they do not read as sources; the lightning strike barely reads as a strike;
   `hall-pillar-close` is a uniform orange wash; rain streaks are lit outside the shaft; lit walls are missing from
   water reflections; baffles and the handrail still read as blockout boxes. Critics agree on what to leave alone: the
   water shading and reflection streaks, the black level and exposure, the three-color palette.
9. **Judge the unjudged.** Critics saw six shots at 640x360. Seven hero shots (`hall-shaft`, `hall-overview`,
   `hall-catwalk`, `hall-camp`, `hall-lamplighter`, `hall-lift`, and the Heart close up) and everything in motion are
   unreviewed.
10. **Lint.** No linter or formatter is set up.
