# Rules for agents

`README.md` says how to run and build the demo and what is not verified; `NOTES.md` is the plan, the decisions and the
contract between modules. Run `npm run verify` before a push.

- **Title a pull request in words a player can read.** It goes into the station log on the title card and the pause
  panel as it is, without its number or a `feat:` or `fix:` in front. Start one a player never sees with `chore:`, `ci:`,
  `docs:`, `test:`, `refactor:` or `build:`, which leaves it out.
- **The station log** (`src/ui/stationlog.js`) is written into the bundle by the build (`tools/changelog.mjs`), from git:
  merged pull requests only. `tools/changelog.json` says it better, by pull request number, where a title does not speak
  to a player, or leaves it out with `null`; an entry can be written before its pull request merges. The commits from
  before there were pull requests are named there by their short hash. No hash is ever shown. Vercel clones only the last
  commits, so the build fetches the rest, which works because this repository is public. A build with no git has no log.
- **`dist/tidewall.html` makes no requests.** Whatever the page needs is in the bundle.
- **The HUD takes Tab and the letter keys.** A new panel needs a key of its own, and must keep its key presses from
  reaching the window while it is open.
