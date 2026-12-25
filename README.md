# TIDEWALL

A first-person WebGPU tech demo in three.js r187 (WebGPURenderer and TSL), written in plain JavaScript modules: about
three minutes in one hall, with a beginning, a turn and an end.

The setting is Tidewall Station 9: a flood-control cistern under a sea wall, at night, in a typhoon. The pumps have
failed and the water is rising. What is built is one scene, the Pillar Hall: forty 22 m concrete pillars standing in
knee-deep black water, rain and storm light falling through ceiling grates, sodium and cyan work lamps glowing in fog,
lightning lighting the whole space for a few frames at a time. You are sent to look at the failing pump at the far
end, with a lamp and nothing else, past five Lamplighters, the station's hovering one-eyed maintenance drones. Thirty
meters from the pump it stops; the lamps go out row by row; the water draws back from your legs; and the sea comes
through the outfall and down the hall after you, to the lift and up to first light on the sea wall. Nothing is shot
and nobody dies: whoever the wave catches is carried. The world, the art and the sound are original and are all
generated at load: there are no model, texture or audio files.

Read "Not verified, not built" below before judging it. Nothing here has run on a real GPU.

## Run

Chrome or Edge with WebGPU is recommended. Without WebGPU the demo falls back to three's WebGL 2 backend on the low tier
(no compute: analytic water, stateless rain, no burst particles).

```sh
npm install
npm run dev            # Vite dev server, then open the printed URL
npm run build          # static folder in dist/ (index.html and one script)
npm run build:single   # the same, plus dist/tidewall.html: one self-contained file, about 1.4 MB
```

`dist/tidewall.html` makes no requests. Serve it from any local static server, under any name and path, for example
`npx vite preview` or `python3 -m http.server` in `dist/`. `node tools/build-single.mjs --verify` builds it and then
opens it in headless Chromium from two different paths and fails if a feature failed or the page asked for anything
else. Opened straight from disk (`file://`) it also booted on WebGPU in headless Chromium; a desktop browser may be
stricter, so a local server is the safe way.

Click the title card to start. A click on the view captures the mouse (pointer lock), and audio starts on the first
click or key press, because browsers only allow it from a gesture.

## Controls

In play (the same list as the in-game card, H or Tab):

| Key           | Action                                                   |
| ------------- | -------------------------------------------------------- |
| W A S D       | Move (Up arrow also walks forward)                       |
| Mouse         | Look                                                     |
| Shift         | Sprint                                                   |
| Space         | Jump                                                     |
| C             | Crouch                                                   |
| F             | Lamp (it comes on by itself when the hall goes dark)     |
| V             | Free camera (noclip): W A S D, Q down, E or Space up     |
| P             | Photo mode                                               |
| X             | X-ray panel                                              |
| `` ` `` or F3 | Profiler overlay                                         |
| Esc           | Pause panel: quality tier and the list of techniques     |
| 0 1 2 3       | While paused or with the profiler open: reload on a tier |
| H / Tab       | Controls card (H toggles, Tab shows while held)          |
| R             | After the end: walk it again                             |

L opens the station log, what changed lately, from the title card and the pause panel (`src/ui/stationlog.js`).

On a phone or a tablet the controls are on the screen, and the hints and the card name those:

| On the screen    | Action                                                                     |
| ---------------- | -------------------------------------------------------------------------- |
| Left thumb       | Walk: the stick is where the thumb lands. All the way out is sprint        |
| Drag, right half | Look. Dragging from Jump looks too                                         |
| Jump, Crouch     | Jump; crouch is a switch                                                   |
| Light, Sprint    | The lamp; sprint until the stick is let go                                 |
| Pause            | The panel: photo mode, tiers, controls, button size, opacity, look speed   |
| Pause, held      | The report, with a button that copies it                                   |

In photo mode the stick flies, a drag looks, a pinch zooms, Lens opens the panel, Save hands the picture to the
phone's share sheet and the pause button leaves.

With a controller connected (one that the browser maps to its standard layout) the on-screen controls go away, and they
come back without it (a browser only shows a controller to the page after one of its buttons was pressed). It works on a
computer as well:

| Controller         | Action                                                  |
| ------------------ | ------------------------------------------------------- |
| Left, right stick  | Walk, look                                              |
| RT, Y              | The lamp                                                |
| LT, or left click  | Sprint                                                  |
| A, B               | Jump, crouch (held)                                     |
| X                  | After the end: walk it again                            |
| Menu, View         | Pause panel (d-pad and A work in it), photo mode        |

Photo mode (P pauses the simulation and detaches the camera):

| Key              | Action                                        |
| ---------------- | --------------------------------------------- |
| W A S D, Q / E   | Fly, down / up; Shift is fast                 |
| Click the view   | Capture the mouse (Esc gives the cursor back) |
| Drag on the view | Look without capturing the mouse              |
| Wheel            | Fly speed                                     |
| [ / ]            | Roll                                          |
| , / .            | Zoom in / out (field of view)                 |
| G                | Rule-of-thirds grid                           |
| H                | Hide the panel                                |
| Enter            | Save a PNG of the frame                       |

The photo panel has sliders bound to the post chain's live parameters. The X-ray panel has a debug-view selector with a
wipe line, one-click presets (everything, or everything but one technique), a frozen cull frustum with LOD tint and
ghosts of culled instances, a switch per technique, and a chip per part of the post chain.

## URL parameters

Boot and quality:

| Parameter                        | Effect                                                             |
| -------------------------------- | ------------------------------------------------------------------ |
| `tier=ultra\|high\|low\|phone`   | Override tier detection                                            |
| `touch=1\|0`                     | On-screen controls on or off, whatever the device looks like       |
| `backend=webgl`                  | Force the WebGL 2 backend                                          |
| `hdr=0\|1`                       | Force the extended-range canvas off or on                          |
| `peak=4`                         | HDR peak as a multiple of SDR white                                |
| `scale=0.5`                      | Pin the render scale (also switches automatic scaling off)         |
| `autoscale=0`                    | Switch automatic scaling off                                       |
| `fps=N`                          | Frame budget for the scaler (default 60)                           |
| `timestamps=0\|1`                | No GPU timestamp queries, or have them on the phone tier too       |
| `prepare=0`, `prepare=<ms>`      | Compile no shaders ahead of the first frame, or for at most <ms>   |
| `only=a,b` / `off=a,b`           | Load only these features, or all but these (ids below)             |
| `aa=traa\|taau\|fxaa\|none`      | Override the tier's anti-aliasing                                  |
| `planar=0..1`                    | Resolution of the planar water reflection (0 switches it off)      |
| `watersim=0`                     | Analytic water only, no compute heightfield                        |
| `fog=analytic`                   | The cheap fog path                                                 |
| `psoft=0`                        | No soft-particle depth fade                                        |
| `flashes=reduced\|full`          | Lightning intensity (the default follows `prefers-reduced-motion`) |
| `mute=1`, `volume=0.5`, `hrtf=0` | Audio: start muted, master level, equal-power panning              |

Feature ids, in init order: `instancing`, `shading`, `materials`, `world`, `sky`, `water`, `particles`, `volumetrics`,
`cloth`, `destruct`, `player`, `enemies`, `director`, `setpiece`, `audio`, `hud`, `profiler`, `diag`,
`photomode`, `xray`, `post`.

Looking at one thing, and capture:

| Parameter                                                    | Effect                                                                                                                                 |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `shot=name`                                                  | Start at a camera from `src/world/shots.js` (`hall-entry`, `hall-wade`, ...)                                                           |
| `capture=1`, `frames=N`                                      | Capture mode: fixed 1/30 s step, camera pinned to the shot, stops after N frames and sets `window.__captureReady` and `window.__stats` |
| `diag=1`                                                     | The report open at boot: tier, backend, frame times, errors, and a copy button                                                         |
| `profiler=1`                                                 | Profiler open at boot                                                                                                                  |
| `photo=1`, `panel=1`, `thirds=1`                             | Photo mode at boot; show panels and the grid in capture mode                                                                           |
| `xray=<view>`, `split=0..1`                                  | A debug view at boot (`albedo`, `normal`, `roughness`, `grid`, `lights`, `wetness`, or a post view) and the wipe line                  |
| `postview=<name>`                                            | A post debug view: `no-post`, `normals`, `depth`, `bloom`, `volumetrics`, `streak`, `zones`                                            |
| `preset=<name>`                                              | `everything`, `no-gi`, `no-fog`, `no-water`, `no-post`, `no-particles`, `no-cull`                                                      |
| `freeze=1`, `tint=1`, `ghosts=1`                             | Freeze culling at the boot camera, tint by LOD, show culled instances                                                                  |
| `postoff=streak,grain`, `pp=bloom:0.1`                       | Switch post parts off, set post scalars                                                                                                |
| `postbreak=<stage>\|all\|shader`                             | Make a post stage fail on purpose, to see the degrade path                                                                             |
| `waterdebug=reflect\|normal\|fresnel\|body\|sim\|mask\|foam` | One water term alone                                                                                                                   |
| `hud=0\|1\|title\|pause\|controls\|end`                      | Hide the HUD, or show one of its states in capture mode                                                                                |
| `ll=alert\|dying\|dead\|live`                                | Capture mode: pose the Lamplighters                                                                                                    |
| `arc=turn\|run\|ride\|dawn`                                  | Start at that beat of the three minutes: the pump stops, the outfall bursts, aboard the lift, on the sea wall                          |
| `beat=dark\|burst\|bore\|ride\|dawn`                         | Capture mode: pose a beat for a still (the shots `turn-dark`, `turn-burst`, `run-bore`, `ride-up` and `dawn` name theirs)             |
| `warp=N`                                                     | N sim steps of 1/30 s for each drawn frame, 1 to 16: for tests that play the whole arc on a software adapter                          |
| `dev=name`                                                   | Also load the preview harness `src/dev/name.js`                                                                                        |

## Techniques

One paragraph each on how it is done and where it cheats. The file named is the place to read; each starts with a header
comment that says more.

**GPU-driven instancing and culling** (`src/render/instancing.js`). Every instanced batch is culled and given a level of
detail on the GPU. The default path runs one compute kernel per batch that tests each instance's bounding sphere against
the camera frustum, picks a LOD from projected size and writes one word per instance; each LOD is an `InstancedMesh`
whose vertex shader collapses instances that are not its own to zero-area triangles. That keeps `instanceIndex` stable
but still pays vertex work for culled instances. Heavy batches (the pillars) opt into the compact path: the kernel
appends visible ids to a per-LOD list through an atomic counter and writes the instance count of one indirect draw per
LOD. On WebGL 2, or if either path fails, the same test runs in JavaScript. It is frustum culling only: there is no
occlusion culling, and no Hi-Z pass. The cull runs one frame behind the camera, so the frustum is widened by the last
frame's motion.

**"Virtual-geometry style" detail, and what it is not** (`src/world/kit.js`). The detail is real triangles, not
parallax: the closest pillar LOD is about 59,000 triangles and carries form-work board bands, pour joints, tie holes,
erosion and spalls as geometry. Three coarser LODs sample the same relief function on coarser grids, so silhouettes
agree, and the instancing kernel picks one per instance. This is discrete LOD per instance with a hard switch. It is not
Nanite: no meshlets, no cluster hierarchy, no per-cluster LOD, no software rasterizer, no streaming. three r187 ships a
meshlet pipeline as an addon; it was left alone because it replaces the whole draw path and could not be measured here
(NOTES.md D13). The low tier never builds the 59k LOD.

**Global illumination: a baked light grid** (`src/render/lightgrid.js`, `src/render/shading.js`). A cheat, and the
central one. At boot the level is voxelized on the CPU (0.75 m voxels on ultra, 1 m on high, 1.5 m on low), every lamp
in the layout is accumulated into the voxels it can see with a DDA ray through the occupancy, the result is bounced
three times on a coarse copy with a fixed albedo, and it lands in two 3D textures: irradiance (plus a storm channel that
a lightning flash scales at runtime) and a dominant light direction. Materials read it through a custom lighting node:
diffuse irradiance, one GGX lobe from the dominant direction so wet surfaces catch highlights from lamps that are not
lights, and a one or two tap glossy lookup. The only real lights are a shadowed directional storm light (its shadow map
is drawn on demand, not per frame), the flashlight spot and a small fixed pool of point lights for flashes. It is
static: nothing that moves casts light-grid shadows or bounce, and thin geometry leaks at voxel scale.

**Volumetric fog and shafts** (`src/render/volumetrics.js`). One fullscreen raymarch from the camera to scene depth with
jittered steps (48, 24 or 8 by tier, at full or half resolution), then a 4x4 depth-aware filter that removes the jitter
and upsamples. Each step takes lamp light from the light grid's fog lookup. The storm shafts use no shadow map: each
sample is projected along the storm direction to the ceiling and tested against an analytic description of the grate
openings and bars, so the shafts are clean but only know about the ceiling, not about pillars or props in the way. Lamp
halos are closed-form per ray, and up to eight cone lights (the searchlights, the flashlight) are clipped analytically.
Density is uniform haze plus a noise-broken layer over the water.

**Wet reflections** (`src/sim/water.js`, `src/render/shading.js`). The water surface reflects through a planar
reflection pass (three's `reflector`, half resolution, on the high and ultra tiers) whose lookup is displaced by the
simulated normals, which is what smears lamps into long streaks; the low tier reflects what the light grid knows
instead. Wet concrete and metal get their highlights from the light grid's directional lobe and a prefiltered
environment map baked from a stand-in scene, plus a wetness model (darkening, puddles, a tide band at the waterline).
There is no screen-space reflection pass: the tier table has `ssr` and `ssgi` flags and the post chain has the slot, but
those passes are not wired in, and neither is GTAO.

**Compute water** (`src/sim/water.js`). A heightfield wave equation in a camera-following window (512, 256 or 128 cells
a side), stepped twice a frame in a compute pass between two rgba16f storage textures, scrolled in whole cells, with an
obstacle mask rasterized from the layout. Rain drops, footsteps and falling Lamplighters inject impulses.
Outside the window, and everywhere without compute, the surface is two scrolling taps of a baked ripple tile plus
procedural rain rings. It is a heightfield: no breaking waves, no flow, no real volume.

**The flood, the bore and the blackout** (`src/sim/flood.js`, `src/game/director.js`, `src/game/setpiece.js`). The
sea coming down the hall is not a simulation. It is one front with a position: behind it the water stands a step
higher (2.4 m), at it a crest, and every reader takes its level from the same few numbers: the water's vertex
shader raises the sheet and tears foam along the face, the player swims in it, the Lamplighters are swept by it. The
front bends back toward the side walls so it reads as a tongue and not a ruler. The spray at the lip and the jet from
the outfall are one instanced mesh of stateless sprites (96 to 280 of them by tier, 67 on a phone, a pure function of time), lit by
the light grid, the lightning and an approximation of the lamp's cone. The blackout is cheaper still: the lamps are
baked into the light grid, and a dead row is that lamp light times a factor of where the shaded point is, which the
lenses, the fog halos, the water glints and the indoor reflection stand-in take as well. The bore keeps twelve meters
behind a runner whatever they do, and when it reaches the door the step it carried becomes the level. Where it
cheats: no breaking wave, no volume, no splash against pillars, nothing is pushed or broken by it but the drones, and
a caught swimmer is carried by a scripted current along the aisles.

**GPU particles** (`src/sim/particles.js`). The tier's particle budget (400k, 120k or 30k) is mostly rain, simulated in
compute as one vec4 per drop, emitted from a box under each ceiling opening and falling along the storm direction so
streaks, shafts and shadows line up. Two compute ring buffers hold the burst pools (sparks, debris, splash, dust,
embers). Mist and drips are stateless: pure functions of a seed and time in the vertex shader. Everything draws as
instanced quads with one premultiplied blend state. Burst particles bounce on a floor height map baked from the layout
(the tops of things that stand on the floor), not on real geometry: walls, catwalks and pillar sides do not stop them.
On WebGL 2 the bursts are a no-op.

**Procedural PBR materials** (`src/world/materials/`, `src/render/shading.js`). Every surface goes through one factory
(`ctx.api.surface`) that adds the light grid, wetness and debug outputs to a standard PBR node material. Concrete,
metal, glass, emissive and miscellaneous families are TSL functions; their noise is baked once at load into small
tiling, mipmapped textures (`bake.js`) and mapped triplanar in world space, because per-pixel noise shimmers and costs
tens of hashes a pixel. No image files are loaded.

**Film post and HDR output** (`src/render/post.js`, `src/render/renderer.js`). Scene-linear HDR through: the fog
composite, temporal anti-aliasing on ultra (three's TRAA at scale 1, TAAU below), a thresholdless bloom pyramid,
halation, an anamorphic streak, chromatic aberration, sharpen, vignette, exposure with clamped auto adaptation, grade,
and a filmic curve with a display-peak parameter; then sRGB encode, FXAA where there is no temporal AA (high and low),
grain and dither. On the ultra tier, when the display reports `dynamic-range: high`, the renderer asks for an
rgba16float canvas in extended tone-mapping mode and the curve's peak rises to 4x SDR white. If the HDR canvas is
refused the chain falls back to SDR.

**Synthesized spatial audio** (`src/audio/audio.js`, `src/audio/synth.js`). No samples. Every sound is built from
oscillators and filtered noise in Web Audio; positional ones go through HRTF panners and everything sends to a
convolution reverb whose impulse response is generated for the hall. Rain, the pump's beat, a tension pad, footsteps by
surface, thunder following each lightning strike, and a hum per living Lamplighter. The turn is carried by sound: the
pump winding down, a relay for every lamp row that dies, the long suck of the water drawing back, the ambience sinking
to almost nothing for a second and a half, then the burst; a lowpass on the master while the eye is under water.

**Quality tiers and automatic scaling** (`src/core/tiers.js`, `src/ui/profiler.js`). Detection reads the WebGPU
adapter's strings and is conservative: ultra needs positive evidence of a fast discrete card. A phone or a tablet, by
user agent or because a finger is its main pointer, gets the phone tier on either backend: a 30 fps budget, a cap on
canvas pixels, culling in JavaScript instead of a compute pass, no pass that reads the frame it draws, and a ladder whose
steps take passes out of the post chain instead of zeroing them. The scaler is a pure
function fed one measured frame at a time: it lowers the render scale quickly when over budget, raises it slowly when
clear, then walks a fixed ladder of cuts (fog steps, halation, streaks), then drops a tier. It tells a display-limited
frame from a GPU-limited one with timestamp queries where they exist. All the costs in the comments are reasoned, not
measured.

**Profiler** (`src/ui/profiler.js`). A frame-time graph of the last 240 frames against the budget, CPU and GPU
milliseconds (GPU only with timestamp queries), draw calls, triangles, instance and particle counts, render scale, tier,
backend, what the scaler is doing and the most expensive feature updates.

**Photo mode and X-ray** (`src/ui/photomode.js`, `src/ui/xray.js`). Photo mode pauses the simulation, frees the camera
and exposes the lens and grade. The X-ray panel shows shading debug views (albedo, normal, roughness, light grid only,
real lights only, wetness) and post views behind a wipe line, switches any technique off live, and freezes the cull
frustum so you can fly out and see what is drawn.

**Failure handling** (`src/core/features.js`, `src/main.js`, `src/render/renderer.js`). Every technique is a feature
module loaded in a fixed order inside try/catch. A feature that fails to load or initialize is switched off with a
toast, and what it added to the scene is removed; one that throws three times in its update is switched off the same
way. The renderer is created through a fallback chain (WebGPU with HDR, WebGPU, WebGL 2, then a message panel). If the
post chain throws, the frame falls back to the plain render; if that throws, top-level objects are hidden one by one
until a frame draws and the culprit is named. GPU validation errors and device loss are counted and shown. The page
background is a gradient, so even total failure is not a black screen. `?postbreak=all` exercises the post path.
A WebGPU that does not answer is given up on after a few seconds, and a frame of one single color is noticed. A load
that stands still for 6 seconds after the page comes back from the background is reloaded, once (`src/core/resume.js`).

**The report** (`src/core/report.js`, `src/ui/diag.js`). A phone has no console, so the page keeps its own: the browser
and the graphics chip, tier, backend, scale, frame times, how long each loading step took and every warning and error.
The message panel and `?diag=1` have a button that copies it. The current step is also kept in `sessionStorage`: when a
phone kills the page for memory, the next visit says where the last one stopped, and after two in a row it uses WebGL 2.

## Tiers

From `src/core/tiers.js`. The targets are intentions: none of these machines has run the demo.

|                             | ultra                 | high                  | low                        | phone                      |
| --------------------------- | --------------------- | --------------------- | -------------------------- | -------------------------- |
| Target                      | RTX 5090, OLED HDR    | M1 MacBook            | anything else, and WebGL 2 | phones and tablets, 30 fps |
| Render scale (min to max)   | 1.0 (0.6 to 1.0)      | 0.7 (0.5 to 1.0)      | 0.55 (0.4 to 0.85)         | 0.8 (0.45 to 0.8)          |
| Max pixel ratio             | 2                     | 2                     | 1.5                        | 1.5, and 1 MP of canvas    |
| Particle budget             | 400,000               | 120,000               | 30,000                     | 10,000                     |
| Fog steps, fog buffer scale | 48, 1.0               | 24, 0.5               | 8, 0.5                     | 6, 0.4                     |
| Water sim cells a side      | 512                   | 256                   | 128                        | 96                         |
| Shadow map                  | 4096                  | 2048                  | 1024                       | 1024                       |
| Light grid voxel            | 0.75 m                | 1 m                   | 1.5 m                      | 2 m                        |
| Anti-aliasing               | TRAA / TAAU           | FXAA                  | FXAA                       | FXAA                       |
| Planar water reflection     | yes, half res         | yes, half res         | no (light grid lookup)     | no (light grid lookup)     |
| LOD distance bias           | 1.5                   | 1.0                   | 0.6 (no 59k pillar LOD)    | 0.45 (no 59k pillar LOD)   |
| HDR canvas                  | if the display has it | no                    | no                         | no                         |
| `ssgi`, `ssr`, `gtao` flags | set, not built        | `gtao` set, not built | off                        | off                        |

## How it was verified

There is no GPU on the machine this was built on. Every check ran in headless Chromium with `--enable-unsafe-webgpu` on
the SwiftShader software adapter, which gives a real WebGPU device (compute, storage buffers, timestamp queries) on the
CPU. `tools/capture.mjs` (`npm run capture`) opens each shot in capture mode, waits for `window.__captureReady`, writes
a PNG and fails on a console error or warning, a failed feature, a GPU validation error, a render exception or a blank
frame. That proves the shaders compile and shows what is drawn. It says nothing about speed.

The frames are in [`captures/`](captures/), one per shot in `src/world/shots.js`; `captures/round-1/` holds frames from
the first critic round. The capture browser detects the low tier unless `--tier` is passed, so a frame shows the low
tier's settings unless its run said otherwise.

The single-file build was checked with `node tools/build-single.mjs --verify`: `dist/tidewall.html` served from `dist/`
and a renamed copy served from another folder both booted on software WebGPU with 21 of 21 features ok, no console
errors, no GPU errors and exactly one request (the file itself).

`tools/phone.mjs` (`npm run phone`) opens the page as a phone in headless Chromium, on both backends, and breaks it on
purpose: no WebGPU, no graphics at all, a WebGPU that never answers, a lost device, an empty picture, a post chain that
throws, a page left while it loads. `--group hands` plays with several fingers at once and with a made-up controller,
`--group layout` checks that every button has its place on a small iPhone, a large one and an Android phone, both ways
round, and `--group hall` takes pictures of the whole demo on all of them, on both backends.

Two pieces of logic have headless tests that run in Node: the walking body (`src/dev/player-test.mjs`) and the automatic
scaler against synthetic frame traces (`src/dev/profiler-scaler-test.mjs`). `src/audio/check.mjs` renders the
synthesized sounds offline and measures them.

## Not verified, not built

Not verified:

- **No real GPU has run this.** Not the 5090, not the M1, not a phone. Driver-specific shader failures are possible.
- **No frame times.** Every millisecond in the code comments is an estimate. The tier budgets may be wrong in either
  direction; the scaler exists to absorb that, and the scaler has itself only seen synthetic traces.
- **HDR output has never been seen.** The extended-range canvas path and the display-peak curve are written from the
  specification and compile; nobody has looked at them on an HDR display.
- **Nobody has played the three minutes at speed.** They were played on the software adapter at a few frames a second
  (`npm run smoke -- --pass arc`, and by hand with `?warp`), which proves that every beat happens and shows what each
  looks like, not how it feels: the pace of the wade, whether the bore reads as water in motion, whether the run is
  tense or only dark.
- **Pointer lock and real input are untested.** Headless captures pin the camera. Mouse look, the feel of the
  controller, and the pause-on-lock-loss flow have not been tried by a person. The same goes for thumbs on glass, for
  Safari, and for a real controller.
- **Audio has not been heard.** The sounds were measured offline, not listened to in the hall. That includes the
  silence before the burst, which is half of the turn.
- **The WebGL 2 fallback** has been captured on software GL only.
- **GPU timestamp queries** work on SwiftShader; whether the scaler's use of them is right on a tile-based GPU is
  untested.

Not built (deferred, see NOTES.md):

- **The other zones.** The first brief was a ten-minute path through six zones. What is played is three minutes in
  and above the hall (NOTES.md, D15), and the dawn is seen from the lift's top stop: there is no sea wall to walk on.
- **Destructibles.** `destruct` is a stub; nothing breaks apart, and the bore breaks nothing.
- **Cloth.** `cloth` is a stub.
- **Screen-space GI, reflections and ambient occlusion.** The tier flags and the post slot exist; the passes are not
  wired in. The scaler's ladder steps for them do nothing.
- **Meshlet or cluster geometry, and occlusion culling.**
- **The WebGL 2 path for burst particles** (transform feedback): bursts are skipped there.

## Research

The survey that came first, with links, is in [`research/`](research/):

- [`demos-threejs.md`](research/demos-threejs.md): recent three.js WebGPU demos and what r187 ships as addons.
- [`demos-webgpu-techniques.md`](research/demos-webgpu-techniques.md): how the techniques are done elsewhere on the web.
- [`art-direction.md`](research/art-direction.md): the setting, palette, light, camera feel and flash-safety rules.
- [`api-compute.md`](research/api-compute.md), [`api-lighting.md`](research/api-lighting.md),
  [`api-materials.md`](research/api-materials.md), [`api-post.md`](research/api-post.md),
  [`api-examples-digest.md`](research/api-examples-digest.md): r187 API notes checked against the installed package.

[`NOTES.md`](NOTES.md) is the plan, the decisions taken along the way and the contract between modules.
