## Tool reference

Each entry lists the parameters (required ones first; defaults in parentheses) and the behavior worth knowing. Results are plain text lines; failures are `isError` results with text `CODE: message`. The shared conventions are also sent once by the server at connect time.

### `browser_navigate`

- `url` (required): an address (scheme optional: `https://` is added; `http://` for `localhost`, `127.0.0.1` and `[::1]`), or `back`, `forward`, `reload`.
- `tabId`: without it the call opens a new background tab in the user's last focused window, owned by the session. `back`, `forward` and `reload` need `tabId`.
- `snapshot` (false): append a compact snapshot of the new page (up to 2,000 characters).

The call waits up to 15 s for the new page's DOM to be ready (it does not wait for images and other subresources), then until the DOM has had no change for 200 ms (1 s at most), timed by the extension, so a background tab is as fast as a visible one. It then waits for the page to settle (the same wait an action does), so the read that follows the navigation sees the page as it drew. A 204 or a download ends the wait at once. The result has `tabId: <id>`, `url: <final address>`, `status: <code>` and `title: …`, and `loading: true` if the page is still loading at 15 s. A network failure fails `NAVIGATION_FAILED`; with nothing to go back or forward to, `NO_HISTORY_ENTRY`. A frozen tab is replaced: the result has a `note:` line with the new `tabId`, and a failure after the replacement names the new tab too. A cancelled call fails `TIMEOUT`.

### `browser_tabs`

- `action`: `list` (default), `close`, `focus` or `session`. `close` and `focus` need `tabId`.
- `tabId`: the tab to close or focus.
- `browser`: `"auto"` (the default profile) or a browser id, selected for the session before the action runs.
- `isolation` (`session` only): `trusted` (the default) or `isolated`.
- `access` (`session` only): `full` (the default) or `read-only`.

`action: "session"` reads the session's own policy, and changes it when `isolation` or `access` is given. The result is `session policy: isolation=…; access=…`.

- **`trusted` (the default).** The agent may act in any tab, including the user's own, with the user's own logged-in sessions. This is what most work needs: an agent that has to use your signed-in session cannot do it any other way.
- **`isolated`.** The agent may only touch the tabs it opened itself. A call that names another tab fails `TAB_NOT_OWNED`, and the tab list shows the session's own tabs only: the user's are counted, not shown. This is the mode the in-app browser has by construction.
- **`read-only`.** The agent may read, navigate and scroll, but every call that changes something (click, type, fill, page code, a dialog, a mock, an emulation) fails `READ_ONLY` until the session is opened for writing again. Navigation stays allowed: opening a page changes no data.

Both settings are per session and last until the session ends.

`list` prints one line per tab: `123 [own] "Title" host/path`. A tab that one of your tabs opens (a `target="_blank"` link, `window.open`) is yours too; Chrome makes it the active tab, and the tab the user was on is made active again (unless the user was looking at the tab that opened it). `[user, focused]` is the user's focused tab. Tabs that another session owns or drives are not listed: they are counted in one line, `+N tabs used by other agents`. Other user tabs are listed as `[other]`, with title and address. With several profiles connected, a first block lists them and marks the selected one. `close` closes a tab you may act on; `focus` activates the tab and brings its window forward. Another session's tab fails `TAB_LOCKED`.

### `browser_snapshot`

- `tabId` (required).
- `target`: the subtree root to read.
- `query`: keeps the elements that hold every word of the query in their role, name or value (whole-word matches first, else substring matches), with their ancestor lines. `save button` finds `button "Save draft"`.
- `maxChars` (8000; 200–50000): the cut. The last line says how much was left out. Refs past the cut are not issued.

One element per line, indented by depth: `role "name" [e12]`, then state such as `value="…"`, `checked`, `disabled`, `expanded`, `selected`, `level=2`, `required`. Passwords are masked, cross-origin iframes show as `iframe "cross-origin https://…" (not readable)`, and open shadow roots and same-origin iframes are read. Refs (`e<n>`) are stable per element while its page lives.

### `browser_text`

- `tabId` (required); `target` (the element); `maxChars` (20000; 100–100000).

The visible text, in reading order, with hidden text left out, including same-origin iframes and open shadow roots. A `target` that is hidden fails `ELEMENT_HIDDEN`. Over the cap the text is cut with a `… truncated` note.

### `browser_screenshot`

- `tabId` (required); `target` (crop to the element's box); `region` (`{x, y, width, height}` in CSS px, crop to a rectangle).

One JPEG whose longest side is at most 1568 px. A tab that is active in its window is captured from the window; a background tab is captured over CDP without being activated. The text line gives the size, for example `1280x800 jpeg, viewport`. On a frozen tab the call fails `TAB_WEDGED` after 8 s instead of hanging (1.5 s when an earlier call already found the tab frozen).

### `browser_inspect_element`

- `tabId`, `target` (required).
- `properties`: up to 100 style names (`"*"` = all, capped).
- `rules` (false): the CSS rules that match the element, highest priority first, with file:line and the declarations they overrode. Uses the debugger.
- `listeners` (false): the event listeners on the element and on its ancestors, with the script URL and line. Uses the debugger.

With no flags the result is the computed styles that differ from browser defaults, which needs no debugger.

### `browser_safety`

- `enabled` (required): turn the optional safety policy on or off for this MCP session.
- `defaultAction` (`ask`): `allow`, `ask` or `block` for submit, delete and upload actions. Unknown point and drag clicks also use this rule.
- `siteRules` (empty by default): exact host rules as `{"example.com": "allow"}`. A site rule overrides the default.

Settings live for the current MCP session and reset when it ends. `ask` uses MCP elicitation; if the client cannot show a confirmation, the action is refused. The classifier checks native submit controls, common submit labels, file inputs, and common delete/remove labels. Custom page actions may not be recognized, so treat this as a useful guard rather than a complete security boundary.

### `browser_click`

- `tabId`, `target` (required; a point `x,y` is allowed).
- `button`: `left` (default), `right` or `middle`. `count`: 1–3. `modifiers`: any of `Alt`, `Control`, `Meta`, `Shift`.
- `expect`: optional `{urlIncludes, textIncludes}` postcondition. The page is checked after the click returns, and then polled for up to 1.5 s, so a page that redraws a moment later still meets it. A mismatch reports `EXPECTATION_FAILED` (an unavailable snapshot reports `EXPECTATION_UNAVAILABLE`); the click already happened, so inspect the page before retrying. Use `browser_wait` for delayed page changes.
- `observe: "diff"`: include added and removed snapshot lines in the structured receipt.
- `hover` (false): move the pointer only. `dragTo`: a second target; the press is at `target`, the release at `dragTo`, with 10 moves between. Any text selection is cleared before the press, and the tab keeps drawing frames while the drag runs, so a drag in a background tab takes about as long as in a visible one. When the page starts an HTML5 drag (`draggable="true"`, a link, an image), Chrome hands it back instead of starting its own, and the rest of the gesture is sent as `dragenter`, `dragover` and `drop` at the same points; the result then has an `html5:` line. `hover` and `dragTo` cannot be combined.
- `brief` (false): return the gesture line alone — `clicked <target>` — without the lines after it (where it navigated, the print request, the warning for a point outside the viewport). A `dialog:` or `fileChooser:` line is still added when the page opened one, because that says what the page did. Without it the result keeps every line it has today.
- `settle` (`'fast'` default · `'full'` · `'none'`): how long the gesture waits for a navigation or a dialog before it answers. `fast` returns as soon as one shows, and a navigation that starts after its short grace window is not reported — pass `'full'` (the whole 300 ms) for a page that navigates late. `'none'` skips the gesture's own wait; the read that follows the action still waits for the page to stop changing.

The target is checked first: hidden, disabled or covered elements fail (`ELEMENT_HIDDEN`, `ELEMENT_DISABLED`, `ELEMENT_COVERED`) and nothing is clicked. A target already in full view is not scrolled. After a scroll, or while a CSS animation or transition runs on the target or an element around it, the target is measured again until it holds still (up to 1 s). The click is a trusted mouse event at the element's centre; a press that lands on another element (the target moved) fails `CLICK_MISSED`, and a press the page never got fails `INPUT_BLOCKED`. While the gesture is waiting, the result reports `navigated: <url>` or `dialog: <type> "<message>"` (up to 300 ms after the press), so a click that opens an alert never hangs the call. With the default `settle: 'fast'` the gesture stops waiting shortly after the press, so a navigation that starts later is not reported — pass `settle: 'full'` for that. When the click started a page load that has no response yet, the call waits up to 2 s more for it. A response that is a file (`Content-Disposition: attachment`) adds `download: true (file <name>); Chrome saves it to the Downloads folder, the tab did not navigate` and a `download` field; a slower navigation is reported as `navigated:`. A point outside the viewport gets a warning line.

### `browser_type`

- `tabId` (required); `target`; `text`; `key`; `clear` (false); `submit` (false); optional `expect: {urlIncludes, textIncludes}` and `observe: "diff"`. Give at least one of `text`, `key`, `clear` or `submit`.
- `brief` (false): return the gesture line alone — `typed N chars into <target>` — without the `value: "…"` read-back.
- `settle` (`'fast'` default · `'full'` · `'none'`): the same wait as `browser_click` — see there.

With `target`, the element is focused by a trusted click first if it is not focused yet. Controls a click would change (a slider, checkbox, radio, select, button or link) are focused without a click. Without it, `text` and `clear` go to the focused field (`NO_FOCUS` if none is a field); a `key` alone goes to whatever has focus. `clear` selects all and deletes. `text` is inserted in one step. `key` is one key or a combo (`Enter`, `Tab`, `Escape`, `ArrowDown`, `Control+a`, `Shift+Tab`), or several separated by spaces, pressed in order (`ArrowDown ArrowDown Enter`). Every name is checked before anything is sent: an unknown name fails `UNKNOWN_KEY`. A dialog that a key opens ends the sequence, and the result reads `pressed N of M keys`. In a combo the modifiers are held like a person holds them: each one's own keydown first, its keyup last. `Control+a` and `Meta+a` select all in the focused field on every OS. `submit` presses Enter last. A dialog that the input opens is reported in a `dialog:` line, and the call returns at once. The result gives `typed N chars into <target>` and `value: "…"` (the first 100 characters; a password field shows `••••`, or `""` when it is empty). A read-only field fails `ELEMENT_READONLY` before anything is typed. Text that leaves the value unchanged fails `VALUE_NOT_SET` with the value the field kept (and its `maxlength` when it is full). A click or key the page never got fails `INPUT_BLOCKED`.

### `browser_fill`

- `tabId` (required); `fields` (1–50 entries of `{target, value}`; `value` is a string, a number, a boolean or an array of strings).
- Optional `expect: {urlIncludes, textIncludes}` checks the resulting page; `observe: "diff"` adds a compact snapshot diff to the structured receipt.
- `brief` (false): return the gesture line alone — `filled N fields` — without the lines after it (where the page navigated, the notes).
- `settle` (`'fast'` default · `'full'` · `'none'`): the same wait as `browser_click` — see there.

Each field is handled by its kind:

- text inputs, text areas and editable regions: a string is typed in (an empty string clears);
- `select`: a string, or an array for a multiple select. Each value matches an option's value exactly, else its label case-insensitively; a miss fails `OPTION_NOT_FOUND` with up to five labels;
- date, time, datetime-local, month, week, colour and range inputs: the whole value as a string (a number for range), set as the picker sets it. A value the browser rejects (a bad date, an off-step range) fails `VALUE_NOT_SET`;
- checkbox or radio, or an element with role `checkbox`, `radio` or `switch`: a boolean (a radio takes `true` only). The element is clicked only when its state differs. An ARIA widget whose `aria-checked` does not change fails `VALUE_NOT_SET`;
- file input: an array of absolute paths (`~/` is expanded). In a file input, a relative path fails `INVALID_ARGUMENT`. Before anything is sent, the server refuses hidden and credential files: the whole call fails `FILE_NOT_ALLOWED`. The check runs on any field value whose item contains a path separator or starts with `~/`, so a select value such as `/en` is looked at too, but a bare word is not. A symlink is resolved before the check. In a file input, a path that is missing or unreadable fails `FILE_NOT_FOUND`, and nothing is filled.

`browser_fill` never submits. Fields are filled in order, and one failing field does not stop the rest. If any field fails, the result is `FILL_FAILED: n of m fields failed`, with one line per failed field: `target: CODE: message`. Success reads `filled N fields`. A read-only text field fails `ELEMENT_READONLY`, and nothing is typed into it. A text field whose value does not read back (a page that rejects input) fails `VALUE_NOT_SET`, shown as `kept "…"`. A click that focuses a field and never reaches the page fails `INPUT_BLOCKED`. A dialog that a field's input opens stops the fill: the fields after it fail `DIALOG_OPEN`.

### `browser_scroll`

- `tabId` (required); `target`; `dy` and `dx` (pixels).

`target` alone brings the element into view, instantly, without a wheel. With `dy` or `dx` the call sends a real wheel (the tab keeps drawing frames until it settles, so a background tab answers as fast as a visible one) at the target's centre (or the page centre), which needs the debugger (`DEBUGGER_UNAVAILABLE` otherwise). The result reports the scrolled position and whether it reached the end. If nothing moved, the call fails `NOT_SCROLLABLE` and says why: already at that edge, or nothing scrollable there.

### `browser_wait`

- `tabId` (required); exactly one of `target`, `url`, `ms` or `until`; `gone` (false; with `target`); `timeout` (10000; 1–50000).

- `target`: waits until it is visible; with `gone: true`, until it is hidden or removed. Polls the page and its same-origin iframes.
- `url`: a substring of the page address, or a glob over the whole URL when it contains `*`.
- `ms`: a plain delay. It must not be longer than `timeout` (`INVALID_ARGUMENT`).
- `until: "stable"`: waits until the page stops changing. The page is fingerprinted every 100 ms; two identical readings mean it settled. A page that never settles (a clock, a live feed) reaches the timeout and fails `TIMEOUT: the page was still changing after … ms`.
- `until: "user-done"`: waits for the user to hand a taken-over tab back (see "Taking control yourself" in [usage.md](usage.md)). It returns at once when the user is not in control, returns after **Done** once the shield is restored, and at `timeout` reports still waiting so the agent can call it again. The flow is `USER_IN_CONTROL` → `browser_wait {until:"user-done"}` → fresh `browser_snapshot`; an idle MCP client is not guaranteed to wake on Done, so agents must wait or poll rather than assume a notification.

Not met in time fails `TIMEOUT`.

### `browser_evaluate`

- `tabId`, `expression` (required); `timeout` (5000; 1000–30000).

The source is one expression, or statements that `return` a value; top-level `await` works. Statements without `return` give `null`. The value comes back as JSON; DOM nodes, functions and cycles come back as readable descriptions, and long results are cut. It runs over CDP, so the page's CSP does not block it. If the debugger cannot attach, it runs in the page's main world through `chrome.scripting` instead, marked `via: scripting`, which a strict CSP can reject. A throw fails `SCRIPT_ERROR`. A source that closes its wrapper early (for example `1)); f(); ((0`) is refused before it runs, with `SCRIPT_ERROR: … nothing was run`. A run past `timeout` fails `TIMEOUT`: the page may still be running it, but the call returns so the tab is free. A script that opens a JavaScript dialog returns at once with a `dialog:` line: the script stays paused until `browser_handle_dialog` answers the dialog. With a dialog already open, the call fails `DIALOG_OPEN` and nothing runs.

### `browser_fetch_many`

- `tabId` (required); `urls` (1–50); `fields` (optional: a map of name → CSS selector to extract); `text` (optional boolean: add up to 4,000 characters of page text per page); `timeout` (optional, 1,000–30,000 ms).

Fetches the URLs in one call. Same-origin URLs carry the session's cookies; cross-origin URLs are fetched without them. Relative URLs resolve from the site root. These are real GET requests — a state-changing GET endpoint can change server state, so treat it as a read you are responsible for, not a guarantee of no effect.

### `browser_handle_dialog`

- `tabId`, `accept` (required, boolean); `promptText` (answer for a prompt).

Answers the alert, confirm or prompt open on the tab. Chrome answers only the debugger session that saw the dialog open, so a dialog that opened before the debugger attached fails `NO_DIALOG`, as does a tab with no dialog. A dialog that is not answered within 3 s fails `TIMEOUT`. The dialog's message is cut at 200 characters in the `dialog:` line and in this result.

### `browser_logs`

- `tabId` (required); `kind`: `console` or `network` (omitted = both); `filter` (a substring of the message text, or of the URL for network); `errors` (false: console errors, and failed or 4xx/5xx requests); `limit` (50; 1–200); `clear` (false); `since` (a request id: only the requests after it); `all` (false: requests of earlier pages too); `requestId` (one request in full); `bodies` (false).

Console lines look like `error 12:01:02 message (src:line)`, with a short stack for errors; uncaught errors and unhandled rejections are included. The console covers the current page since it loaded: the page's own console calls and errors. Messages Chrome writes itself (`Failed to load resource`, CSP and deprecation warnings) are not in it; a failed load shows in the network list.

The network list covers the current page: the requests since its last top-level load. Requests of earlier pages in the tab are counted in a line `… N from earlier pages not shown (all: true lists them)`. The agent already has what it read before, so a later call need not send it again: pass the last id it saw as `since` (`since: "r42"`) to get only the requests after it. Network lines look like `r17 GET 200 xhr 1.2kB 120ms https://…`; a failed request shows its error instead of the status. With `requestId`, the result gives one request: headers (redacted), timing and the payload preview. `bodies: true` with a `requestId` adds the response body, if capture was on. Without a `requestId`, `bodies: true` turns on response-body capture for the tab's later document, XHR and fetch responses, and `bodies: false` turns it off. `clear` cannot be combined with `requestId`, and `since` and `all` apply to the network list only.

### `browser_mock`

- `tabId` (required); `rules` (up to 50 entries; omitted = list; `[]` = clear).

Each rule has `match` (a URL glob with `*`, or a substring), and either `block: true` (the request fails as blocked by the client) or an answer built from `status` (200 by default; 100–599), `body` (up to 20,000 characters) and `headers` (a map of strings). `block` cannot be combined with `status`, `body` or `headers`. A request that matches no rule goes on unchanged; the first matching rule answers.

`rules` replaces all of the tab's rules. Rules apply only while the tab's debugger session is attached: when the user closes the banner, the rules are kept and the list says `inactive (debugger detached)`. Listing shows each rule with its hit count. Rules affect this tab only.

### `browser_emulate`

- `tabId` (required). All other fields are optional and apply to this tab only:
  - `viewport`: `{width, height, deviceScaleFactor?, mobile?}` (100–10000 px). It never resizes the user's window.
  - `network`: `offline`, `slow-3g`, `fast-3g` or `none`.
  - `cpuThrottling`: 1 (off) to 20.
  - `geolocation`: `{latitude, longitude, accuracy?}`, or `null` to clear. The tab's debugger cannot grant the geolocation permission, so the page reads the emulated position only when the site already has geolocation allowed in Chrome's site settings. The result says when it does not: `geolocation permission: not decided for this site` (the first request waits on Chrome's prompt for the user) or `blocked for this site` (requests fail with `PERMISSION_DENIED`), with a `permission` field.
  - `colorScheme`: `light`, `dark` or `none`. `reducedMotion`: `reduce` or `none`.
  - `userAgent`: up to 1000 characters.
  - `reset`: `true` clears every override.

The debugger session stays attached while an override is active. If Chrome ends the session anyway (the banner was closed, or DevTools opened), the dropped overrides are reported as `lost` on the next call and are not re-applied. `reset: true` clears every override and reports them: `cleared:`, then one line per override, or `no overrides`. It keeps the debugger attached while a mock or a body capture uses the session. Overrides end with the session that set them: when that session disconnects, or the tab closes, they are cleared. If two sessions set overrides on one tab, the last session that set an override wins.

### `browser_memory`

- `tabId` (required); `kind` (`all`, `facts` or `visits`); `cursor` (from the previous page's `next`).

Read-only. Returns up to 50 notes (4,000 characters) about the origin of the tab's current page, this profile's first. Notes from another profile show the origin and month only and are marked `not verified in this profile`. Fails with `MEMORY_DISABLED`, `MEMORY_EXCLUDED`, `MEMORY_SCOPE_UNKNOWN`, `MEMORY_NOT_SUPPORTED` or `MEMORY_UNAVAILABLE`. See [Website memory](usage.md#website-memory-off-by-default).

### `browser_site_map`

- `tabId` or `origin` (exactly one; `origin` is a host such as `shop.example` or an origin such as `https://shop.example`); `query` (words to find, up to 100 characters); `cursor` (from the previous answer's `next`).

Read-only. With `query`, returns up to 20 remembered pages (4,000 characters) whose title, path or control names match, ignoring case and Arabic diacritics, each with its controls, a ready `browser_click` locator, when it was last seen and whether its last use worked. Without `query`, returns an outline of up to 10 lines. A named-origin lookup never reads the browser. Fails with `MEMORY_DISABLED`, `MAP_DISABLED`, `MEMORY_EXCLUDED`, `MEMORY_SCOPE_UNKNOWN`, `MEMORY_NOT_SUPPORTED`, `MAP_UNAVAILABLE`, `MEMORY_CORRUPT` or `INVALID_ARGUMENT`. See [Site map](usage.md#site-map-off-by-default-per-browser-profile).

### `browser_memory_policy`

- `action` (required: `enable`, `disable`, `exclude`, `include`, `inspect`, `export`, `delete`, or a site map action: `map_enable`, `map_disable`, `map_exclude_path`, `map_include_path`, `map_inspect`, `map_export`, `map_delete`); `tabId` (required for origin actions, rejected for `enable`, `disable`, `map_enable` and `map_disable`, optional for `map_inspect`, `map_export` and `map_delete`); `path` (map actions only: required for `map_exclude_path` and `map_include_path`, optional for `map_delete`, and it needs a `tabId`).

Asks the owner to change memory or site map policy. The owner confirms in the MCP client; the agent cannot supply the confirmation. Fails with `CLIENT_CONFIRMATION_UNAVAILABLE` or `ACTION_NOT_CONFIRMED` and changes nothing. Not allowed inside `browser_batch`.

### `browser_batch`

- `actions` (required; 1–50 entries of `{tool, params}`; `browser_safety` and `browser_batch` cannot be nested); `tabId` (optional default); `maxChars` (optional; cap on the batch's whole text, default 120 000); `onError` (optional; `stop` — the default — or `continue`).

Steps run in order. By default the batch stops at the first failing step. `onError: "continue"` runs the rest of the steps anyway, and the answer then names every failure (`STEP_FAILED: 2 step(s) failed, 3 completed`) with each one under its own step label; the result is still an error, so the agent knows something went wrong. The whole batch has a 50 s budget, and each step gets at most the time left in it. A step still running when the budget ends is cut off, though it may still finish in the page. The cut reads `step i/n <tool>: TIMEOUT: batch budget used; k skipped`. A `tabId` on the batch fills every step that omits its own (not `browser_tabs`). Without one, a step that opens a tab (a `browser_navigate` without `tabId`) becomes the default for the steps after it. A `browser_wait` with only `ms` sleeps inside the batch, capped at 10 s.

Every step's result comes back, each under its own step label — the label line, then the step's own text under it — so a batch never drops what an earlier step read. `structuredContent` carries one entry per step: its number, tool, status and a one-line summary, plus the receipt fields of a click/type/fill. The batch's whole text is capped at 120 000 characters (`maxChars` changes it); past the cap the later steps are cut and the cut is said out loud, so the agent knows to read that step again. Reading several fields of one page in a single `browser_evaluate` costs less than a read step each.

A failure reads `step 2/4 browser_click: ELEMENT_HIDDEN: …; 2 skipped`, with the steps that already ran under it as context. The session's own rules apply to the steps too: a read-only session's batch refuses its writing steps, and an isolated session's batch refuses a tab it does not own.

---

