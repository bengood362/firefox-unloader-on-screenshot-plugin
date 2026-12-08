# Idle Tab Freeze

A Firefox add-on that freezes a tab after 15 minutes without input, and then captures a screenshot and unloads the page after 1 more hour to free its memory. A Tiffany-blue and yellow striped bar across the top of the page shows that it is frozen or snapshotted. A click on the page resumes a frozen tab immediately or reloads a snapshotted tab back to its saved scroll position.

## Install

Requires Firefox 140 or later.

1. Open `about:debugging`, choose This Firefox, then Load Temporary Add-on.
2. Pick this folder's `manifest.json`. A temporary add-on is removed when Firefox restarts.

**Note on restarts:** Tabs showing a snapshot use a `moz-extension://` page. A temporary install disappears when Firefox restarts, which turns any open snapshot tabs into error pages until you reload them or switch to a permanent install.

A permanent install on release Firefox needs a signed add-on. Sign it as an unlisted add-on through AMO:

```
npx web-ext sign --channel=unlisted --api-key=... --api-secret=...
```

Tabs that were already open when the add-on loaded show `off` and the popup says "Not active yet". Reloading turns on 15-minute freezing (which needs `document_start` script hooks), **or you can snapshot and unload them immediately without reloading** using **Snapshot & unload** or **Snapshot all background tabs** in the popup — and they will also auto-snapshot once idle for `idleMinutes + unloadMinutes`. Once you later click a snapshot to reload it, freezing activates automatically.

## Defaults

| Setting | Default |
| --- | --- |
| Freeze after | 15 minutes without input |
| Snapshot & unload after | 60 more minutes frozen (set to `0` to disable) |
| Never freeze pinned tabs | on |
| Skip snapshot if the tab has typed form text | on |
| Never freeze these sites | none |

The options page edits these. Tabs that play audio, and pages that are not http, https or file, are never frozen or snapshotted.

## Toolbar button

Firefox puts the button on the toolbar when the add-on is first installed. If it sits inside the Extensions menu (the puzzle icon) instead, open that menu, click the gear next to Idle Tab Freeze, and choose Pin to Toolbar. The badge is only visible on the toolbar.

The badge shows what the add-on is doing with the current tab.

| Badge | Meaning |
| --- | --- |
| none | The tab is live and freezes after the idle limit. |
| `zz` | The tab is frozen in memory. A click on the page resumes it immediately. |
| `img` | The tab was unloaded to a JPEG snapshot to free memory. A click on the page reloads it. |
| `off` | The add-on skips this tab. The tooltip gives the reason: a never-freeze site, a pinned tab, a tab playing sound, a tab that needs one reload, or a page Firefox does not let add-ons run on. |

Click the button for a popup with the site, its status, a "Never freeze" switch for the site, **Freeze now** / **Resume** / **Reload page**, and **Snapshot & unload**. Manual actions ignore exemptions. Turning the switch off also removes a parent-domain rule, such as `slack.com` for `app.slack.com`.

## What freezing does (after 15 minutes)

While a tab is frozen:

- The page's in-flight loads and any pending meta refresh are cancelled.
- Every new network request from the tab is held, and all of them are released on resume. A navigation or reload that you start resumes the tab.
- `setTimeout`, `setInterval` and `requestAnimationFrame` callbacks do not run. Each callback that came due runs once on resume, so a polling loop makes one catch-up call and then continues on its own schedule.
- Open WebSockets and EventSources are closed. On resume the page sees a normal close event (WebSocket, code 1006) or error event (EventSource), so its own reconnect logic runs.
- Playing `video` and `audio` elements are paused and play again on resume.
- The page ignores the pointer. An invisible layer covers the viewport, so the cursor stays an arrow and hover effects do not fire. The page looks like a picture until you click.

## What snapshotting & unloading does (after 60 more minutes frozen)

When a frozen tab stays idle for the unload interval (or when you click **Snapshot & unload**):

- If **Skip snapshot if the tab has typed form text** is on and the page has unsent text in an `<input>`, `<textarea>`, or `contenteditable` field, automatic snapshotting is skipped and the tab stays frozen in memory.
- Otherwise, the add-on captures a JPEG of the tab's current scrolled viewport, saves it in `browser.storage.local`, and replaces the tab with `snapshot.html` (`loadReplace: true`), which terminates the original page process and frees its RAM.
- Switching back to the tab shows the saved image with the Tiffany-blue and yellow bar, original tab title, and favicon without triggering a network reload. Hovering, scrolling, typing, and right/middle clicking leave it unloaded.
- A left click (or tap) on the page, or clicking **Reload page** in the popup, deletes the stored image, reloads the original URL, and restores the saved scroll position. Closing a snapshotted tab also deletes its stored image.

## What freezing does not stop

- Web Workers, Service Workers and Shared Workers keep running until the tab is unloaded.
- `setTimeout` and `setInterval` called with a string instead of a function pass through unchanged.
- Media streams from WebRTC and Web Audio output are not paused.
- CSS animations keep running while frozen.

Input counts only when it is a real user event.

A frozen tab resumes on a click in the page, the popup's Resume button, or a navigation you start. The first click only resumes the tab. It does not click the link or button under the pointer, so click again to use it. Switching to the tab, moving the mouse, scrolling and typing leave it frozen. The page still scrolls with the wheel and the arrow keys, and the stripe stays at the top of the window. A click means a primary mouse button press, a touch tap or a pen tap.

In a tab that is not frozen, all of those count as activity and reset the idle clock. That covers pointer presses, key presses, scrolling, touch, a mouse move that changes the pointer's screen position, and switching to the tab.

A page that loads or reloads itself does not count, so a page with a meta refresh or a reload timer still freezes. A load in a frozen tab, such as one you start from the address bar or with Back, counts as you acting, because a frozen page cannot start one itself. A load in a tab that is not frozen keeps that tab's idle time, and your first input on the new page resets it.

## Testing

`../e2e` drives the installed Firefox (macOS path), headless by default or in a visible window with `HEADED=1`.

- `npm test` runs the freeze, shield, scroll, click-resume, and options tests with a 6-second idle limit.
- `npm run status` checks the badge (`off`, `zz`, `img`), real toolbar button, real popup actions (including **Snapshot & unload** and **Reload page**), and forged-message rejection.
- `npm run snapshot` tests automatic freeze → snapshot → unload, Tiffany/yellow bar, non-click peek immunity, left-click reload with scroll restoration, dirty-form protection, storage cleanup on close/wake, and `unloadMinutes = 0`.
- `npm run control` runs the freeze checks without the add-on, where freeze checks must fail.
- `npm run realtime` installs the add-on unmodified and waits out the real 15-minute limit.

```
cd ../e2e && npm install && npm test && npm run status && npm run snapshot
```
