# Rules for agents

TIDEWALL is a first-person WebGPU tech demo in three.js r187 (WebGPURenderer and TSL), in plain JavaScript modules: one
flooded hall at night, everything generated at load.

## Why this exists

A tech demo for fun and for learning. The goal is to wow Eddie, and he says that this has not been met yet. He plays
mostly on his phone, but a game may need a computer. (His word, written down 2026-12-24.) `NOTES.md` has the mission,
and under "Follow-ups" what comes next, ordered by how much it adds for him.

## Commands

npm, and the Node in `.nvmrc`. `verify`, capture, smoke and phone need Playwright's Chromium
(`npx playwright install chromium`).

```sh
npm install
npm run dev                                # Vite's dev server; open the URL it prints
npm run verify                             # build, audio check, station log tests: the gate, as CI runs it
npm run capture -- --shot hall-entry --size 640x360 --out captures/dev/me   # one shot; without --shot, all of them
npm run smoke -- --pass low                # plays the hall with real input events; minutes, so in the background
npm run phone -- --group layout            # as a phone; also hands, failures (graphics broken on purpose), hall
node src/dev/player-test.mjs               # the walking body; profiler-scaler-test.mjs is the automatic scaler
node src/audio/check.mjs shot              # one sound of the audio check
npm run build:single                       # dist/tidewall.html, the self-contained file
```

`npm run verify` never opens the page: it does not catch a shader that fails to compile. After a visual or shader change
run the capture and open the PNG. It fails on a console error, a failed feature or a blank frame. Everything runs on a
software adapter, which proves what is drawn, never how fast, and picks the `low` tier unless you pass `--tier high`.
Run one capture at a time, with `--out captures/dev/...` (ignored by git): without it, it overwrites the committed
frames in `captures/`.

## How to work

- Work on a branch and open a pull request; never push to `main`. One concern per pull request, kept small.
- **Title a pull request in words a player can read.** Pull requests are squash-merged, and the title (or a single
  commit's subject) becomes the commit on `main`: give both the same words. It goes into the station log on the title
  card and the pause panel as it is, without its number or a `feat:` or `fix:` in front. Start one a player never sees
  with `chore:`, `ci:`, `docs:`, `test:`, `refactor:` or `build:`, which leaves it out.
- **The station log** (`src/ui/stationlog.js`) is written into the bundle by the build (`tools/changelog.mjs`), from git:
  merged pull requests only. `tools/changelog.json` says it better, by pull request number, where a title does not speak
  to a player, or leaves it out with `null`; an entry can be written before its pull request merges. The commits from
  before there were pull requests are named there by their short hash. No hash is ever shown. Vercel clones only the last
  commits, so the build fetches the rest, which works because this repository is public. A build with no git has no log.
- Run `npm run verify` before every push. Say in the pull request what changed, how you checked it and what you could
  not check (no real GPU has run this, and nobody has heard it).
- Open it as a draft. A fresh reviewer (an agent that did not write it) reads the diff, and its findings are settled,
  before it merges. Leave merging to Eddie unless he says otherwise.
- **Vercel builds a preview only when a pull request asks for one**, with the label `preview`:
  `gh api repos/eddieland/tidewall/issues/<number>/labels -f 'labels[]=preview'`. Ask when Eddie should look at or play
  something, not for your own checks. The address is on the pull request about a minute later. The same label again
  gives the newest commit. Open the address yourself before you give it to anyone. Nothing happens while there is a
  merge conflict: solve it, take the label off, put it on again.
- Record in the repository what a future session needs: a decision or a trap goes in `NOTES.md` ("Decisions"). Nothing
  else is kept.

## Never

- **`dist/tidewall.html` makes no requests.** Whatever the page needs is in the bundle.
- **No black screen.** Every technique is a feature module that may fail or be absent: read `ctx.api.x?.method()`, and
  give one that needs compute a cheaper path, or a clean skip, on WebGL 2.
- **The light set is fixed at init.** Never add or remove a light after boot, which recompiles every material: flashes
  reuse the pooled lights.
- **Flash safety** (`research/art-direction.md`, 4.5): lightning at most twice a second, each rise over at least 30 ms,
  and red and white never alternate over the whole screen.
- **The HUD takes Tab and the letter keys.** A new panel needs a key of its own, and must keep its key presses from
  reaching the window while it is open.
- World, art and sound are original and made in code: no model, texture or audio files.

## Conventions no tool checks

There is no linter, formatter or type check. Match the file you are in: 4 spaces, single quotes, no semicolons.

- A feature never asks where an action came from: touch and controllers press the keyboard's codes (`NOTES.md`, D14).
- Deterministic: `ctx.rng(seed)` and `ctx.time`, no `Math.random()` or wall clock in simulation or placement.
- Nothing allocates in a feature's `update`. Numbers that depend on the tier come from `ctx.tier`.
- Coordinates come from `src/world/layout.js`; nobody hardcodes them elsewhere. Every `Object3D` gets a name.
- Look up a three symbol in `node_modules/three` or `research/api-*.md` before you use it: older releases differ.
- On a three upgrade, recheck `createRenderGuard` in `src/render/renderer.js` (`NOTES.md`, D12).

## Where to look

- `NOTES.md`: read it before you touch code. The decisions, the contract between modules (`ctx`, its APIs and events,
  units, light levels) and the follow-ups. Its rules on file owners and git are for the agents of one orchestrated
  build phase.
- `README.md`: every URL parameter, how each technique works and where it cheats, what is not verified or not built.
- `research/art-direction.md`: palette, light and camera feel, before you change how it looks.
