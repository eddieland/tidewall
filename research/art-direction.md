# Art direction: Tidewall Station 9

Research and numeric direction for the fps-showpiece prototype, written 2026-12-23 by the art-direction research agent.
Numbers are authoring targets and critic gates: defaults, not laws. Where a number is derived the arithmetic is shown,
so it can be redone when the level's real dimensions change.

Provenance key, used throughout:

- **[S]** found by web search this session; the link is given, the search summary was read, the page itself was not
  opened in full. Check the page before quoting it.
- **[M]** from memory, not re-checked tonight. Treat as a lead, not a citation.
- **[V]** verified against the installed three r187 source in `node_modules/three`.
- **[D]** our own decision or derivation. Nobody else's authority stands behind it.

## 1. References and what to take from each

Describe techniques, copy nothing. No reference image, texture, logo, sound or layout from any of these goes into the
build.

### 1.1 The real place: Tokyo's G-Cans

The Metropolitan Area Outer Underground Discharge Channel, Kasukabe, Saitama.

- Pressure-adjusting water tank: 59 reinforced-concrete pillars, each 7 m deep, 2 m wide, 18 m tall, about 500 t. The
  pillars exist to resist groundwater uplift, which is why they are so massive. [S]
  <https://www.ktr.mlit.go.jp/edogawa/edogawa00728.html>, <https://www.ktr.mlit.go.jp/edogawa/edogawa_index045.html>,
  <https://www.ebara.com/global-en/case/showa-ex>
- Tank footprint commonly quoted as 177 m by 78 m. [M] Overview:
  <https://en.wikipedia.org/wiki/Metropolitan_Area_Outer_Underground_Discharge_Channel> [S]
- Background reading:
  <https://www.scientificamerican.com/blog/plugged-in/this-massive-underground-complex-protects-tokyo-from-floods/>,
  <https://interestingengineering.com/innovation/examining-the-engineering-of-the-kasukabe-reservoir-in-japan> [S]

Take: the pillar is a **slab, not a column** (7 by 2 m, aspect 3.5:1 in plan). Seen along the long axis the hall is a
forest of thin blades; seen across it, a wall of slabs. That change with viewing angle is the hall's whole visual trick,
so keep the slab proportion. Ours is original and bigger: see section 4.4. Do not reproduce the real room's layout,
signage or pillar numbering.

### 1.2 Film and game lighting references (techniques only)

| Reference                               | Technique to take                                                                                                                                                                                                                                                                              | Link                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Blade Runner 2049 (Deakins)             | Light that **moves**: sweeping, rippling, rotating sources motivated by the world, so a static set feels alive. Haze turns a colored source into a colored volume that fills the frame. Single-hue sequences, one hue per place. [S]                                                           | <https://www.studiobinder.com/blog/blade-runner-2049-cinematography-analysis/>, <https://theasc.com/article/uncanny-valley-blade-runner-2049/>, <https://www.premiumbeat.com/blog/blade-runner-2049-lighting-cinematography/>                                                                                                                                                                                                                                       |
| Control (Remedy)                        | Brutalism as a believable backdrop for the strange. Spaces composed like a church: a clear center, an altar or plinth. Windowless, so **large blocks of light** stand in for windows. A whole concrete material library built procedurally. Destruction as texture of combat. [S]              | <https://gamedeveloper.com/design/how-remedy-harnessed-the-ethereal-beauty-of-brutalism-to-shape-i-control-i->, <https://gamedeveloper.com/art/the-real-buildings-that-inspired-i-control-i-s-oldest-house>, <https://www.adobe.com/products/substance3d/magazine/control-how-one-senior-environment-artist-created-entire-brutalist-material-library>, <https://gdcvault.com/play/1030643/Des> (destruction talk; URL as the search listed it, possibly truncated) |
| Alan Wake 2 (Remedy)                    | Light and dark as the drama itself. Harsh, colored, flash-photography light marks the unnatural; darkness is the other half, not an absence. Authored in HDR and graded by colorists so HDR and SDR keep the same mood. [S]                                                                    | <https://remedygames.com/article/how-northlight-makes-alan-wake-2-shine>, <https://remedygames.com/article/explore-remedys-gdc2024-talks-on-creating-alan-wake-2>, <https://www.creativebloq.com/features/alan-wake-2-art-team-interview>                                                                                                                                                                                                                           |
| INSIDE (Playdead)                       | Plain depth fog carries most of the mood. **Cap fog opacity** so very bright sources still punch through. No GI and no automatic AO: the look is hand-placed light and shadow decals. [S] The talk is also the standard reference on banding and dither in dark gradients. [M]                 | <https://gdcvault.com/play/1023002/>, <https://80.lv/articles/the-rendering-of-inside-low-complexity-high-fidelity>, <https://blog.playdead.com/articles/the_lighting_of_inside/lighting_of_inside.html>, <https://blog.playdead.com/articles/inside_presentations/inside_publications.html>                                                                                                                                                                        |
| Half-Life: Alyx (Valve)                 | Baked probes plus a few dynamic lights plus volumetric fog is enough for a believable interior. Dirty yellow shafts through broken openings against a cold city. Flickering fluorescents as a cheap life signal. [S] The search found tooling docs and press, no art-team commentary on color. | <https://developer.valvesoftware.com/wiki/Source_2/Docs/Level_Design/Lighting>, <https://www.pcgamer.com/half-life-alyx-takes-city-17-to-the-next-level>                                                                                                                                                                                                                                                                                                            |
| Volumetric fog (Wronski, SIGGRAPH 2014) | Froxel fog with temporal reprojection: the reference for our raymarch budget. [S]                                                                                                                                                                                                              | <https://www.advances.realtimerendering.com/s2014/wronski/bwronski_volumetric_fog_siggraph2014.pdf>                                                                                                                                                                                                                                                                                                                                                                 |

### 1.3 Post chain references

- **AgX against ACES.** three's maintainers: AgX is less saturated than ACES Filmic by design, and a scene lit for ACES
  does not improve by swapping. ACES Filmic has a known hue shift. All three.js tone mappers target LDR displays. [S]
  <https://discourse.threejs.org/t/is-agx-tonemapping-implemented-correctly/60609>,
  <https://discourse.threejs.org/t/tone-mapping-overview/75204>, <https://github.com/mrdoob/three.js/pull/27413>
- **Bloom.** Jimenez, "Next Generation Post Processing in Call of Duty: Advanced Warfare" (SIGGRAPH 2014): a pyramid of
  downsamples with a 13-tap kernel chosen for temporal stability, no hard threshold. [S]
  <https://www.iryoku.com/next-generation-post-processing-in-call-of-duty-advanced-warfare/>,
  <https://learnopengl.com/Guest-Articles/2022/Phys.-Based-Bloom>
- **Halation.** Isolate highlights with a soft threshold, blur at two widths, tint orange at the core and red further
  out, composite. It shows on the **dark side of a contrast edge**. It is an edge effect and is stacked with bloom, not
  a substitute for it. [S] <https://blog.dehancer.com/articles/halation/>,
  <https://borisfx.com/documentation/sapphire/ofx/halation/>,
  <https://docs.imgix.com/apis/video/vfx/video-vfx-halation>,
  <https://www.cined.com/chasing-the-glow-understanding-halation-and-why-filmmakers-keep-coming-back-to-it/>
- **HDR tone curves with a display-peak parameter.** Gran Turismo's talks are the lead: "Practical HDR and Wide Color
  Techniques in Gran Turismo SPORT" and the 2025 "Driving Toward Reality" (GT7) slides. [S] The search did not return
  the curve's parameters; the widely circulated Uchimura curve with a max-display-brightness term is [M].
  <https://blog.selfshadow.com/publications/s2025-shading-course/pdi/s2025_pbs_pdi_slides.pdf>
- **Flash safety.** WCAG 2.3.1: no more than three flashes in any one second, unless below the general-flash and
  red-flash thresholds; saturated red transitions are singled out as more dangerous. [S]
  <https://www.w3.org/WAI/WCAG22/Understanding/three-flashes-or-below-threshold.html>

### 1.4 Game-feel and design references

- Springs as the universal feel primitive:
  <https://gamedeveloper.com/game-platforms/instant-game-feel---springs-explained> [S]
- Recoil as a spring for most guns, an authored curve for a signature weapon, both layered for heavy ones; keep cosmetic
  shake decoupled from where shots land:
  <https://www.strayspark.studio/blog/weapon-recoil-camera-shake-ue5-spring-vs-curve>,
  <https://www.strayspark.studio/blog/fps-game-design-fundamentals-ue5> [S]
- Trauma-based shake: Squirrel Eiserloh, "Math for Game Programmers: Juicing Your Cameras With Math", GDC 2016. Trauma
  in 0..1, decays over time, shake proportional to trauma squared. [S]
  <https://gdcvault.com/play/1023146/Math-for-Game-Programmers-Juicing>. That the talk prefers rotation over translation
  in 3D is [M]; the search did not confirm it.
- Silhouette first: Valve designed the TF2 classes to be told apart with no internal detail in unflattering light, and
  modeled them in character poses. [S]
  <https://cdn.fastly.steamstatic.com/apps/valve/2008/GDC2008_StylizationWithAPurpose_TF2.pdf>,
  <https://www.cs.princeton.edu/courses/archive/fall07/cos597B/papers/mitchell-team-fortress.pdf>
- Pacing references (interest curve; build-up, peak, relax cycles) are [M] with no link checked tonight.

## 2. Five rules of the look

1. **Darkness is the material, light is the event.** In the night acts 60 to 70 percent of the frame sits below 10
   percent display luminance. Every light source has a reason to exist in the world and most of them move.
2. **One hue per place, one opposing accent.** Each act owns a hue. The opposing accent covers 1 to 5 percent of the
   frame. Magenta belongs to the enemies and appears nowhere else.
3. **Scale is proved, never claimed.** Every wide shot holds an object of known size: a 1.1 m handrail, a 2.1 m door,
   0.3 m ladder rungs, a figure.
4. **Fog draws the depth.** Each depth layer is 8 to 12 percent lighter than the one in front of it.
5. **Wet everything.** Every practical light gets a vertical reflection streak under it. A frame with a light and no
   reflection of it is a failed frame.

## 3. Units and exposure model [D]

- Render scene-linear into half-float targets. three's default `outputBufferType` is `HalfFloatType`. [V]
- Scene value 1.0 after exposure means SDR reference white. In the HDR path the canvas is `rgba16float` with tone
  mapping mode `extended`, which three selects when the renderer is built with `outputType: HalfFloatType`
  (`WebGPUBackend.js` line 356). [V] There, 1.0 is the OS's SDR white and larger values go up to the display's headroom.
- **Nits in this document assume SDR white W = 203 nits.** The browser does not tell us W or the headroom, so every nit
  figure is an intent: `nits = multiple of W x 203`. Ship a "paper white" and an "HDR peak" slider in settings and
  default the assumed headroom to 4x (about 800 nits). Detect with `matchMedia('(dynamic-range: high)')`. [M]
- An intent above the display's peak means "at peak": the tone curve's shoulder absorbs it (section 7). The 1400 to 1600
  nit figures below only separate from the 800 nit ones on a display that can show them.
- OLED brightness limiting: keep the full-frame average at or under 60 nits in night acts and 120 at dawn, and keep
  pixels above 600 nits under 3 percent of the frame, lightning excepted.

Exposure: auto exposure from a 32 by 18 luminance mip, log-average of the 40th to 95th percentile, center weighted.

| Parameter                                | Value                                                                       |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| Target key                               | `0.18 x 2^bias`, bias per act below                                         |
| Clamp around the act's authored exposure | plus or minus 1.0 EV (dawn: 0.5 EV)                                         |
| Adaptation, dark to bright               | time constant 0.35 s                                                        |
| Adaptation, bright to dark               | time constant 1.6 s                                                         |
| Lightning                                | adaptation frozen for the flash, then a dip of 0.3 EV recovering over 0.6 s |
| Hatch to dawn                            | starts 2.5 EV over, settles in 2.5 s: the one deliberate blow-out           |

The clamp matters more than the metering. Unclamped auto exposure lifts a night scene to gray mush.

| Act            | Bias (EV) | Target key | Key:fill | Frame average (nits) |
| -------------- | --------- | ---------- | -------- | -------------------- |
| 1 Spillway     | -1.0      | 0.090      | 16:1     | 5 to 8               |
| 2 Descent      | -0.5      | 0.127      | 8:1      | 8 to 12              |
| 3 Pump gallery | -0.3      | 0.146      | 8:1      | 10 to 14             |
| 4 Pillar hall  | -0.7      | 0.111      | 12:1     | 6 to 10              |
| 5 Surge        | -0.3      | 0.146      | 16:1     | 10 to 18             |
| Coda Dawn      | +0.3      | 0.222      | 3:1      | 40 to 80             |

## 4. Color script

Timing is for a 10-minute run. Hex values are display-referred sRGB swatches of what the graded frame should show, not
albedo or light inputs. "xW" is a multiple of SDR white.

### 4.1 Act 1, Spillway: "blue without an hour" (0:00 to 1:30)

| Role                             | Hex       | HDR intent                                              |
| -------------------------------- | --------- | ------------------------------------------------------- |
| Shadow                           | `#05080C` | 0.4 nits floor, not crushed                             |
| Storm ambient and fog            | `#16222E` | 3 to 6 nits                                             |
| Wet concrete, lit                | `#2B3640` | 15 to 30 nits                                           |
| Rain in a beam                   | `#9FB4C8` | 60 to 120 nits                                          |
| Searchlight beam (xenon, 6200 K) | `#F2F6FF` | core 1.2xW, 250 nits; lamp seen directly 7xW, 1400 nits |
| Accent: sodium floodlight        | `#FF9A3C` | 3xW, 600 nits, 1 to 4 percent of frame                  |
| Lightning                        | `#C9D8FF` | 5 to 8xW, 1000 to 1600 nits, at most 120 ms             |

### 4.2 Act 2, Descent: "sodium throat" (1:30 to 3:15)

| Role                                    | Hex       | HDR intent                              |
| --------------------------------------- | --------- | --------------------------------------- |
| Shadow                                  | `#0A0705` | 0.4 nits                                |
| Haze                                    | `#2A1A0C` | 4 to 8 nits                             |
| Concrete under sodium                   | `#4A3320` | 20 to 40 nits                           |
| Key practical (HPS, 2100 K)             | `#FFA436` | lamp 3 to 4xW, 600 to 800 nits          |
| Floor reflection streak                 | `#C97A22` | 150 to 250 nits                         |
| Accent: storm light leaking down shafts | `#6F8FB0` | 40 to 80 nits, under 5 percent of frame |
| Enemy tease                             | `#FF2BD6` | see section 10                          |

### 4.3 Act 3, Pump gallery: "mercury machine" (3:15 to 5:15)

| Role                                            | Hex                  | HDR intent                              |
| ----------------------------------------------- | -------------------- | --------------------------------------- |
| Shadow                                          | `#040A0A`            | 0.4 nits                                |
| Steam and haze                                  | `#12302E`            | 5 to 10 nits; in a beam 120 to 200 nits |
| Painted steel, lit                              | `#2F5550`            | 20 to 45 nits                           |
| Key: mercury-vapor high bay (5700 K plus green) | `#BFFFEA`            | lamp 4xW, 800 nits                      |
| Instrument emissive                             | `#2EE6C8`            | 1.5xW, 300 nits                         |
| Accent: amber warning lamp, hazard paint        | `#FFB000`, `#C9A227` | lamp 2xW; under 3 percent of frame      |
| Muzzle flash (3000 K)                           | `#FFB16E`            | 4 to 6xW for 1 to 2 frames              |

### 4.4 Act 4, Pillar hall: "cathedral" (5:15 to 7:45)

The most neutral act. Desaturation is the point: the eye should read form and scale, then find the one warm lamp.

| Role                                       | Hex                   | HDR intent                                  |
| ------------------------------------------ | --------------------- | ------------------------------------------- |
| Shadow                                     | `#06080A`             | 0.4 nits                                    |
| Mist, near                                 | `#1C2733`             | 3 to 6 nits                                 |
| Mist, at 200 m                             | `#3A4A5A`             | 10 to 16 nits                               |
| Concrete in a shaft of light               | `#6E7880`             | 50 to 90 nits                               |
| Light shaft in mist (xenon, 6500 K)        | `#EAF2FF`             | core 1.5 to 2xW, 300 to 400 nits            |
| Roof opening seen directly                 | `#FFFFFF`             | 5xW, 1000 nits                              |
| Deep water / lit shallows                  | `#0B1418` / `#1E3A40` | glints 3 to 5xW, under 0.5 percent of frame |
| Accent: sodium work light at a pillar base | `#FF9A3C`             | 3xW, under 3 percent of frame               |

Proposed hall dimensions [D]: 240 m long, 96 m wide, 28 m clear height; slab pillars 8 by 2.4 m in plan on a 24 by 16 m
grid (about 10 by 6 = 60 pillars); design water depth 0.45 m; water-level stains at 1.5, 6 and 14 m.

### 4.5 Act 5, Surge: "red alarm, white strobe" (7:45 to 9:15)

| Role                              | Hex                   | HDR intent                                |
| --------------------------------- | --------------------- | ----------------------------------------- |
| Shadow                            | `#0A0203`             | 0.4 nits                                  |
| Spray under the beacons           | `#3A0E0C`             | 6 to 12 nits                              |
| Spray under lightning             | `#AEB9D0`             | 150 to 300 nits for the flash             |
| Key: rotating red beacon (625 nm) | `#FF1E0A`             | lamp 4xW, 800 nits                        |
| Wave body / backlit crest         | `#0E2A30` / `#1F6F6A` | crest transmission 60 to 120 nits         |
| Foam                              | `#DDE6EE`             | 2 to 3xW, 400 to 600 nits under lightning |
| Lightning through roof shafts     | `#D6E1FF`             | 8xW, 1600 nits, 60 to 120 ms              |
| Sparks                            | `#FFB060`             | 4 to 8xW                                  |

Flash safety [D], after WCAG 2.3.1: beacons are **rotating sweeps**, never full-field flashes, at 1.2 Hz. Lightning is
at most 2 flashes per second, each ramped over at least 30 ms. Red and white never alternate full-screen. A "reduce
flashes" setting halves flash amplitude and caps lightning at one per two seconds. It defaults off, and on when the
browser reports `prefers-reduced-motion: reduce` [M], which also sets the shake slider to zero.

### 4.6 Coda, Dawn: "rose-gold release" (9:15 to 10:00)

The only time more than half the frame is above mid-gray.

| Role                               | Hex                   | HDR intent                                 |
| ---------------------------------- | --------------------- | ------------------------------------------ |
| Shadow (lifted, blue)              | `#141A26`             | 4 to 8 nits                                |
| Sky zenith                         | `#3B5378`             | 60 to 100 nits                             |
| Horizon glow, far / near sun       | `#FFB48A` / `#FF8F6B` | 1.5 to 2.5xW, 300 to 500 nits              |
| Mist, shade side / sun side        | `#8FA0B8` / `#FFD2B0` | 80 to 200 nits                             |
| Concrete, sun side / shade side    | `#D9A98C` / `#4B5870` | 120 to 180 / 20 to 40 nits                 |
| Sun disc (3000 K) and glitter path | `#FFB16E`             | headroom maximum, under 1 percent of frame |

## 5. Lights [D]

These are light **inputs**, before fog and grade; section 4's swatches are the graded frame, so the two differ on
purpose (a 6200 K lamp reads blue-white in the cold Act 1 grade). Blackbody colors are approximate sRGB. [M]

| Source                 | Kelvin       | Hex                         | Behavior                                                                   |
| ---------------------- | ------------ | --------------------------- | -------------------------------------------------------------------------- |
| Lightning              | 10000        | `#CFDAFF`                   | one stroke plus at most one re-strike a second (4.5); thunder 2.9 s per km |
| Storm sky ambient      | 8500         | `#DCE5FF` at very low level | from the light grid, never zero                                            |
| Xenon searchlight      | 6200         | `#FFF7F0`                   | sweeps 6 deg/s; beam half-angle 2.5 deg; cookie from the lamp grille       |
| Mercury-vapor high bay | 5700 + green | `#BFFFEA`                   | 3 percent shimmer at 2 to 4 Hz; one in eight failing                       |
| Fluorescent tube       | 4100         | `#FFD0AB`                   | start-up stutter on trigger                                                |
| Muzzle flash           | 3000         | `#FFB16E`                   | 1 to 2 frames, radius 12 m, casts no shadow below ultra                    |
| HPS sodium             | 2100         | `#FF932C`                   | warm-up from pink over 4 s when power returns                              |
| Sparks                 | 2200 to 1500 | `#FF932C` to `#FF5A10`      | cool along lifetime                                                        |
| Red beacon             | 625 nm       | `#FF1E0A`                   | 1.2 Hz rotation, two opposed beams                                         |
| Dawn sun / sky fill    | 3000 / 11000 | `#FFB16E` / `#C9D5FF`       | sun elevation 4 deg                                                        |

Shadow-casting budget: 1 directional or searchlight plus 2 spots (ultra), 1 plus 1 (high), 1 (low). Everything else is
unshadowed and goes through the light grid, with fog doing the occlusion work the eye expects.

## 6. Fog [D]

Extinction `sigma` per meter; transmittance `T = exp(-sigma x d)`; visibility about `3.9 / sigma`.

| Act            | Base sigma (1/m)      | Ground layer sigma0 / scale height | Local volumes               | Notes                                   |
| -------------- | --------------------- | ---------------------------------- | --------------------------- | --------------------------------------- |
| 1 Spillway     | 0.015 (260 m)         | none                               | spillway spray 0.06 to 0.10 | rain curtain is particles, not fog      |
| 2 Descent      | 0.020                 | none                               | drips, 0.05 at shaft bases  | T over a 30 m corridor = 0.55           |
| 3 Pump gallery | 0.035                 | 0.02 / 1.5 m                       | steam vents 0.3 to 0.6      | steam is where the muzzle flash shows   |
| 4 Pillar hall  | 0.006                 | 0.035 / 2.5 m                      | none                        | T at 200 m = 0.30; pillar feet dissolve |
| 5 Surge        | 0.008 rising to 0.020 | 0.05 / 4 m                         | wave front 0.05 to 0.12     | density leads the wave by 15 m          |
| Coda Dawn      | 0.004 (1 km)          | 0.02 / 4 m                         | none                        | low sun rakes the ground layer          |

- Hall check: with rows every 24 m at sigma 0.006, each row keeps `exp(-0.144) = 0.87` of the contrast of the row in
  front. That is rule 4's 8 to 12 percent step, give or take; raise sigma to 0.008 if rows merge in captures.
- Phase: two-lobe Henyey-Greenstein, `g = 0.75` weight 0.7 and `g = -0.2` weight 0.3, so beams read from the side as
  well as toward the lamp. Scattering albedo 0.92, tint `(0.92, 0.96, 1.0)`.
- Cap fog opacity at 0.90 (the INSIDE trick) so far lamps and silhouettes survive.
- Fog ambient comes from the light grid. Minimum in-scatter 0.004 scene units: fog is never pure black.
- Raymarch steps: 64 (ultra, half resolution, temporal jitter), 32 (high), 12 plus analytic height fog (low). Jitter the
  ray start with blue noise and dither the result; banding in fog is the first thing a critic sees.

## 7. Post chain [D]

Order matters. Steps 1 to 10 are scene-linear; step 11 leaves it; steps 12 to 14 are display-referred.

1. Scene color, depth, normal and roughness, velocity.
2. Reflections (SSR or planar), then volumetrics composited over.
3. Temporal AA. `TRAANode` exists in r187. [V]
4. Depth of field: photo mode, and a trace on aim-down-sights. `DepthOfFieldNode`. [V]
5. Exposure multiply (section 3).
6. Bloom. The ideal is no threshold and energy conserving, `mix(scene, bloom, 0.05)` (0.06 ultra, 0.04 low), which needs
   our own pyramid. three's `bloom(node, strength, radius, threshold)` [V] is a thresholded, additive bloom with five
   fixed mips at half resolution; if we use it, start from strength 0.35, radius 0.6, threshold 1.0. Its
   `bloomTintColors` (one per mip) and `highPassFn` hooks [V] are there to be used: tint the widest mips slightly toward
   the act's hue.
7. Anamorphic streak. **There is no `AnamorphicNode` in r187's `examples/jsm/tsl/display`** [V], so build it: bright
   pass above 4.0, horizontal-only blur 1:14, tint `#5AA0FF`, intensity 0.05. Lamps, muzzle and sparks only.
8. Halation: bright pass above 1.5, two blurs at 0.25 and 0.6 percent of frame width, tint `(1.0, 0.28, 0.08)`, weight
   by `1 - local luminance`, intensity 0.12. Off in low.
9. Lens: chromatic aberration radial, zero at center, 0.0015 of frame width at the corner (about 3 px at 1080p, up to
   0.004 on a hit); barrel distortion -0.03; water drops on the lens in Act 1 and Act 5 only. `ChromaticAberrationNode`
   and `lensDirt` exist. [V]
10. Vignette: 0.6 EV at the corners, 1.0 EV when aiming, 1.5 EV at low health.
11. Grade in log (per-act slope, offset, power), then tone map.
12. Film grain in display space: sigma 0.035 at 1080p, cell 1.5 px scaled by height / 1080, strongest at 15 to 25
    percent luminance, multiplied by `smoothstep(0, 0.02, luma)` so an OLED black stays black. 30 percent less in HDR.
    `FilmNode` exists [V] but check it does not lift blacks.
13. Dither to the output bit depth (triangular, 1 LSB) in SDR.
14. UI last, at 1.0xW.

Tone mapping:

- **SDR**: `agxToneMapping` [V], then a "punchy" look: contrast power 1.25 around 0.18, saturation 1.15. AgX because
  sodium, lightning and the magenta lamp must roll off to white without the hue skews ACES gives. `neutralToneMapping`
  [V] is the fallback if AgX muddies the sodium act.
- **HDR**: none of three's operators is made for an HDR display, so write one curve with a peak parameter `P` (1.0 in
  SDR, the headroom in HDR): linear to 0.6, shoulder asymptotic to `P`, with a desaturation toward luminance over the
  top 30 percent of the range. Match the SDR image below 0.6 exactly, so the grade is one grade.
- Shader failure rule: if any post stage fails to compile, skip that stage and say so in the on-screen message. The
  frame must still go through exposure and tone mapping.

## 8. Lens and camera [D]

Focal lengths are full-frame equivalents for a 16:9 crop of a 36 mm wide sensor (20.25 mm tall):
`vFOV = 2 x atan(10.125 / f)`.

| Use                        | Focal length | Vertical FOV                          |
| -------------------------- | ------------ | ------------------------------------- |
| Gameplay                   | 15 mm        | 68 deg (100 deg horizontal at 16:9)   |
| Sprint                     | n/a          | 72 deg, eased over 0.25 s             |
| Aim down sights            | 21.7 mm      | 50 deg (1.45x), eased out over 0.18 s |
| Viewmodel (own projection) | n/a          | 52 deg                                |
| Establishing wide          | 18 mm        | 58.7 deg                              |
| Architecture               | 24 mm        | 45.7 deg                              |
| Environment detail         | 35 mm        | 32.3 deg                              |
| Portrait                   | 50 mm        | 22.9 deg                              |
| Compression                | 85 mm        | 13.6 deg                              |

- Eye height 1.65 m; crouch 1.0 m. Hero wides drop to 0.5 to 0.9 m so the water fills the lower third.
- Architecture shots keep pitch within 3 degrees so verticals stay parallel, or commit to 25 degrees or more.
- Aperture: gameplay f/8 (effectively no blur). Photo mode f/1.4 to f/16, default f/2.8, oval bokeh 1.33:1 on ultra.
- Motion blur: camera only, 0.25 of the frame interval on ultra and high, off on low. Never on the viewmodel.
- Photo mode offers a 2.39:1 letterbox. Gameplay stays 16:9.

## 9. FPS feel [D]

Springs are integrated at a fixed 120 Hz step from the context clock, `x'' = -w^2 (x - target) - 2 z w x'`, so feel does
not change with frame rate.

| System                 | Numbers                                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- |
| Movement               | walk 4.2 m/s, sprint 6.5 m/s, x0.72 in 0.45 m water; accel 40 m/s2, friction 30 m/s2                       |
| Jump                   | gravity 20 m/s2, take-off 6.5 m/s, apex 1.06 m; step-up 0.45 m; capsule radius 0.35 m                      |
| Head bob               | vertical 2.5 cm walk, 4.5 cm sprint; lateral 1.5 cm at half rate; strafe roll 1.2 deg; slider, default 60% |
| Weapon sway (look lag) | w = 14 rad/s, z = 0.65; max 3.5 deg yaw, 2.5 deg pitch, 1.5 cm                                             |
| Idle sway              | 0.25 deg at 0.25 Hz, 1:2 Lissajous                                                                         |
| Recoil, camera         | +0.9 deg pitch, 0.25 deg seeded yaw per shot; w = 18, z = 0.85; climb capped at 6 deg                      |
| Recoil, viewmodel      | 3.5 cm back, 2.5 deg pitch, 1 deg roll; w = 28, z = 0.5 (one overshoot)                                    |
| FOV punch              | -0.6 deg for 60 ms                                                                                         |
| Fire rate              | 100 ms a shot automatic, or 250 ms semi-automatic if "light shooting" means fewer, heavier shots           |
| Hit feedback           | 4-tick marker 80 ms; enemy-only hit stop 40 to 60 ms; 24 to 64 sparks; 2-frame light; sound within 20 ms   |
| Weak-point hit         | emissive flash to white 50 ms at 8xW; pitch-up tick                                                        |
| Kill                   | 2000 to 5000 particles, light flash, +0.35 trauma, 150 ms low-pass duck                                    |

Screen shake budget, trauma model: shake = trauma squared, decay 1.2 per second, noise at 18 Hz. Rotation only: maximum
1.2 deg yaw and pitch, 2.0 deg roll; translation at most 3 cm.

| Event                               | Trauma added                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| Own shot                            | 0.06, capped at 0.25 from firing alone                                                      |
| Hit taken                           | 0.30                                                                                        |
| Collapse or explosion at distance d | `0.45 / (1 + d^2 / 64)`                                                                     |
| Thunder                             | 0.12, 5 Hz, mostly roll                                                                     |
| Surge front                         | held at 0.55 to 0.70, 7 Hz, at most 12 s: the only time trauma stays above 0.5 for over 1 s |

The reticle and UI never shake. A shake slider (0 to 100 percent) and a reduced-motion switch are required. Mouse input
is raw: no smoothing, no acceleration.

## 10. Enemies: few, readable, memorable [D]

Rules, then three proposals (whoever builds the enemies decides; these are a starting point).

- **Silhouette test**: filled black on mid-gray at 64 px tall, each enemy is identified in under a second and its facing
  is obvious. Three types, three aspect ratios.
- **Value**: enemy albedo 0.04 to 0.08, wet and glossy. They read as silhouette plus highlight plus emissive and never
  as mid-gray. Stage them between the player and a light pool or lit fog.
- **One emissive "face"** that is the weak point and the aim target. One color, the UV crack-inspection lamp: **magenta
  `#FF2BD6`**, 4xW in its peak channel. Magenta is red plus blue with no green, and every act's environment lacks one of
  those two, so it separates in every act including the red one. Fictional reason: the station's inspection machines
  scan concrete for cracks under ultraviolet.
- **Tell before threat**: the magenta scan line sweeps a wall or the water 1.5 s before the machine is seen. Attacks
  wind up for 0.5 to 0.7 s with a sound and a brightening.
- **Sound signature** per type, audible before sight.

| Proposal | Silhouette                        | Size                   | Behavior                                                 | Count   |
| -------- | --------------------------------- | ---------------------- | -------------------------------------------------------- | ------- |
| Skimmer  | low, wide, 3:1                    | 1.2 m wide, 0.4 m tall | skates the water in packs, leaves wakes in the water sim | 8 to 12 |
| Warden   | tall, thin, 1:4, three stilt legs | 3.4 m                  | stalks between pillars; rhymes with their shape          | 3 to 4  |
| Gantry   | inverted T on ceiling rails       | 9 m span               | the hall's overhead crane; a presence more than a fight  | 1       |

## 11. Pacing for ten minutes [D]

| Time          | Beat                                                                  | Intensity (0 to 10) |
| ------------- | --------------------------------------------------------------------- | ------------------- |
| 0:00          | Black, thunder, then lightning reveals the spillway                   | 7                   |
| 0:10 to 1:30  | Act 1. No enemies. Wind, searchlights; weapon at 1:10; shoot a lock   | 3                   |
| 1:30 to 2:10  | Descent. Sound closes in. Siren test heard far off (foreshadow 1)     | 2                   |
| 2:10          | First glimpse: a Warden crosses a lit doorway 30 m away. No fight     | 5                   |
| 2:40          | Two Skimmers in a flooded corridor: teach shooting                    | 5                   |
| 3:15 to 4:30  | Pump gallery arena: 5 Skimmers, 1 Warden, breakable baffles, steam    | 7                   |
| 4:30 to 5:15  | Rest. Cloth curtains, a tremor shakes dust loose (foreshadow 2)       | 2                   |
| 5:15 to 5:45  | The reveal of the hall. No threat. Reverb opens to 7 to 9 s           | 2 (spectacle 10)    |
| 5:45 to 7:00  | Stalked among the pillars; water-level stains overhead (foreshadow 3) | 4 to 6              |
| 7:00 to 7:45  | Hall fight: 2 Wardens and Skimmers                                    | 8                   |
| 7:45          | Sirens. Sodium dies, beacons turn. The water **draws back** for 6 s   | 6                   |
| 7:55 to 8:50  | The surge: a 9 m bore between the pillars; run 120 m to the stair     | 10                  |
| 8:50 to 9:15  | Climb as the water rises under you                                    | 8                   |
| 9:15 to 10:00 | Hatch, blow-out, dawn. No combat. Title                               | 1                   |

Run check: 120 m at `6.5 x 0.72 = 4.7 m/s` is 26 s, so the wave can chase for 30 to 35 s with margin.

Rules: at least 45 percent of the run has no enemies. No two peaks without 25 s of rest. One new thing every 60 to 75 s.
The player keeps control through the set piece. The surge is foreshadowed three times.

## 12. Composition rules and capture gates [D]

For every capture shot:

1. **Three values at thumbnail size.** Downsample to 32 by 18: black, mid and light must each be present and at least
   one stop apart.
2. **One light motif.** The brightest 2 percent of pixels form one or two connected clusters.
3. **Pick a structure and commit**: symmetric one-point perspective (hall, corridors) or thirds (exteriors, enemies).
   Horizon level within 0.5 degrees unless the shot says otherwise.
4. **Three depth layers**: dark foreground at 0 to 3 m over 10 to 25 percent of the frame, lit subject, fogged
   background.
5. **A scale cue** in every wide shot (rule 3 of section 2).
6. **A reflection for every light** (rule 5 of section 2).
7. **At most two hues plus one accent**, and a warm-against-cool contrast somewhere in every frame.
8. The weapon is hidden in environment shots; in gameplay shots it sits lower right and covers at most 18 percent.

Gates a critic can fail a shot on:

| Gate                                                                     | Night acts                  | Dawn             |
| ------------------------------------------------------------------------ | --------------------------- | ---------------- |
| Pixels under 10 percent display luminance                                | 60 to 70 percent            | under 30 percent |
| Pixels over 80 percent                                                   | under 5 percent             | under 20 percent |
| Clipped white (not a lightning frame)                                    | under 0.5 percent           | under 1 percent  |
| Shadow pixels holding detail (1 to 4 percent luminance)                  | at least 1 percent of frame | n/a              |
| Accent hue area                                                          | 1 to 5 percent              | n/a              |
| Visible banding, fireflies, texture repeats over 3, LOD pops, z-fighting | none                        | none             |

Captures run on a software adapter in SDR, so the gates above are SDR gates. HDR intent can only be confirmed on a real
HDR display; say so in the README.

## 13. The twelve hero shots

Camera heights are above the floor or water surface. Each shot should be reachable from the photo mode and listed in the
capture tool by its id.

| Id  | Act  | Name                  | Lens, camera              | Must show                                                                  | Fails if                                                |
| --- | ---- | --------------------- | ------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------- |
| H01 | 1    | Spillway in lightning | 18 mm, 1.2 m, thirds      | lightning frame: cascade, rain streaks, far towers, one sodium lamp        | flat gray sky; rain reads as noise                      |
| H02 | 1    | Searchlight           | 24 mm, tilt up 25 deg     | beam cone in rain, rain lit only inside the beam, lens drops               | beam has hard banded edges                              |
| H03 | 2    | Sodium throat         | 24 mm, 1.4 m, one-point   | lamps receding, floor streaks, drips, blue leak at the end                 | no reflection streaks; uniform orange wash              |
| H04 | 2    | First glimpse         | 50 mm, 1.65 m             | Warden silhouette in a lit doorway at 30 m, magenta scan on the wall       | enemy reads as mid-gray; no scale cue                   |
| H05 | 3    | Mercury machine       | 24 mm, 1.2 m              | pump housings in a row, teal light, steam, cloth curtains moving           | materials read as plastic                               |
| H06 | 3    | Firefight             | 15 mm gameplay, weapon in | muzzle flash lighting steam, sparks, concrete mid-fracture                 | flash clips to a white blob; debris looks like confetti |
| H07 | 4    | The reveal            | 24 mm, 0.8 m, one-point   | full hall, shafts from roof openings, mist layer, catwalk for scale        | scale does not read; pillars merge in fog               |
| H08 | 4    | Compression           | 85 mm, 1.65 m, diagonal   | stacked slabs stepping lighter, tiny Warden at 80 m, its reflection        | steps between rows invisible                            |
| H09 | 4    | Water                 | 35 mm, 0.3 m              | player wake meeting a pillar foot, reflection, bounce light under the slab | water looks like a mirror sheet or like oil             |
| H10 | 4    | Warden portrait       | 50 mm, f/2                | backlit by a shaft, rim light, wet metal, magenta lamp                     | no rim; lamp is not the brightest point                 |
| H11 | 5    | The surge             | 18 mm, 1.65 m, 4 deg tilt | bore between pillars, red sweep plus a lightning frame, spray              | wave has no thickness or foam; reads as fog             |
| H12 | Coda | Dawn                  | 35 mm, 1.65 m, thirds     | low sun through mist, calm spillway, warm key and cool fill                | looks like a different game                             |

H07 and H11 are the two that must make someone say "no way". Spend the critic rounds there first.

For X-ray mode, capture H07 again with each technique toggled off in turn (fog, reflections, light grid, post), as a
strip of five.

## 14. Tier differences that affect the look [D]

| Item                          | Ultra (RTX 5090, HDR OLED)     | High (M1)             | Low (fallback, WebGL 2) |
| ----------------------------- | ------------------------------ | --------------------- | ----------------------- |
| Output                        | HDR `rgba16float` extended, P3 | SDR, P3 where offered | SDR sRGB                |
| Fog steps                     | 64 half-res, temporal          | 32 half-res           | 12 plus analytic        |
| Bloom mix / streak / halation | 0.06 / on / on                 | 0.05 / on / on        | 0.04 / off / off        |
| Grain sigma                   | 0.025                          | 0.035                 | 0.035                   |
| Motion blur                   | 0.25                           | 0.25                  | off                     |
| Shadow-casting lights         | 1 + 2 spots                    | 1 + 1 spot            | 1                       |

The palette, exposure biases, fog densities and composition do not change with tier. A tier removes samples, never a
color decision.

## 15. Not verified

- No page was opened in full; every [S] rests on a search summary. No reference imagery was viewed.
- G-Cans tank footprint, blackbody hex values, the Uchimura curve form, the rotation preference in the Eiserloh talk,
  INSIDE's dither details and the pacing theory are [M].
- No nit value was measured. All assume W = 203 and an 800-nit peak.
- No number here was tried in the build. The fog, exposure and spring values are first guesses to tune by capture.
- The search found no Deakins source for an orange-and-teal scheme in Blade Runner 2049, and no art-team commentary on
  color for Half-Life: Alyx. Neither is claimed above.
