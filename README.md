# Idle Tab Freeze (Firefox Unloader on Screenshot)

A Firefox WebExtension that freezes idle tabs after 15 minutes without input, and then captures a screenshot and unloads the tab after 1 more hour to free its memory.

- **Stage 1 — Freeze (15 min idle):** Pauses timers, animation frames, WebSockets, EventSource, media playback, and network requests while keeping the rendered page intact with a Tiffany-blue and yellow striped bar across the top. Left-clicking resumes immediately.
- **Stage 2 — Snapshot & Unload (60 min frozen, configurable):** Captures a JPEG of the scrolled viewport and replaces the tab with a lightweight snapshot page (`img` badge), terminating the original page process to reclaim RAM. You can switch to the tab and inspect the snapshot without reloading; a left click reloads the real URL and restores your scroll position.

## Repository layout

- `idle-tab-freeze/` — The Firefox add-on source (`manifest.json`, background/content/shim/snapshot scripts, popup, options, and full documentation in [`idle-tab-freeze/README.md`](idle-tab-freeze/README.md)).
- `e2e/` — Automated end-to-end test suites driving real Firefox via Puppeteer BiDi (`npm test`, `npm run status`, `npm run snapshot`).

## Quick install (temporary)

1. Open `about:debugging#/runtime/this-firefox` in Firefox 140+.
2. Click **Load Temporary Add-on…** and select `idle-tab-freeze/manifest.json`.

For permanent installation on release Firefox, sign the add-on as unlisted through Mozilla Add-ons (`npx web-ext sign --channel=unlisted`) using your own AMO API credentials.

## Running tests

```bash
cd e2e
npm install
npm test
npm run status
npm run snapshot
```
