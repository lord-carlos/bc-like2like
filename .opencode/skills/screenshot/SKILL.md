---
name: Screenshot UI
description: Start the BC Like2Like app in offline mock mode and capture headless desktop and mobile screenshots to visually inspect UI, layout, and responsive styling changes.
---

# Screenshot UI Skill

Use this skill whenever you need to visually inspect the BC Like2Like frontend, verify CSS or layout changes, or test desktop (`1440×900`) and mobile (`390×844`) responsiveness.

## How It Works

The repository includes a zero-dependency headless browser screenshot harness at `scripts/screenshot.ts` (invoked via `bun run screenshot`).

1. It automatically spawns the local server in offline mock mode (`bun run src/server.ts --mock --port 3456`) with synthesized audio and mock supporter data—zero network calls to Bandcamp are made. Pass `--seed` to run the server in live mode against a real Bandcamp release instead.
2. It launches headless Microsoft Edge / Chromium via Chrome DevTools Protocol (CDP) over WebSocket.
3. It populates realistic UI states (marks 2 crate items, opens options, starts playback on the first release so the sticky player and album tracklist drawer are active) and captures high-DPI screenshots across viewports and UI scenarios.
4. It cleanly shuts down both the headless browser and the temporary mock server when finished.

## Running Screenshots

Run the screenshot harness using the `shell` tool:

```sh
bun run screenshot
```

### CLI Options

You can customize the output directory, viewport, or scenario when needed:

- `--viewport <desktop|mobile|all>` — Capture only `desktop` (`1440×900`), only `mobile` (`390×844`), or `all` (default: `all`).
- `--scenario <default|filters|crate|results|history|all>` — Comma-separated list of scenarios to capture (default: `all`):
  - `default`: Discovery options expanded, first release playing, album tracklist drawer open, bottom player active.
  - `filters`: Discovery options collapsed, Filters & Tags drawer expanded with an active tag filter selected.
  - `crate`: Saved Crate modal open with marked releases.
  - `results`: Filters reset and collapsed, first release card scrolled into view (best for inspecting the mobile card layout and expanded drawer).
  - `history`: Runs two searches, verifies Back/Forward and reload restore the right results, options, and tag filters, and captures the before/after states.
- `--out <dir>` — Custom output directory (defaults to `$LOCALAPPDATA/Temp/opencode/screenshots` on Windows or `./screenshots`).
- `--port <port>` — Custom ephemeral port for the mock server (default: `3456`).
- `--url <url>` — Capture against an already-running server URL instead of spawning a new mock server.
- `--seed <bandcamp-url>` — Run in live mode and explore this real Bandcamp release before capturing. Waits for real tags/tracklists to load.
- `--theme <dark|light>` — Theme to force for the capture (default: `dark`).

### Examples

Capture all desktop and mobile scenarios:

```sh
bun run screenshot
```

Capture only the mobile views after tweaking `@media (max-width: 768px)` CSS:

```sh
bun run screenshot --viewport mobile
```

Capture a real Bandcamp release into the README image:

```sh
bun run screenshot --seed "https://nonymous.bandcamp.com/album/nnms82" --viewport desktop --scenario default --out docs
```

## Inspecting the Screenshots

After running `bun run screenshot`, read the generated PNG file paths printed in the console output using the `read` tool (which natively supports viewing PNG images) to inspect alignment, spacing, text truncation, and responsive layout before finalizing UI changes.
