# Changelog

## Unreleased

Run `npm run build`, reload the extension at `chrome://extensions` and restart the daemon after updating.

Phases A–D of spec 012 (`specs/012-interaction-fidelity-and-latency`): the gesture's timing, the answer it gives, and the call budget.

### Added
- A drag sends its first move inside the pressed element, so a widget that reads its direction from the pointer under it (a resize handle reads its axis on `mouseover`) starts the gesture in the right direction: a diagonal drag on a jQuery UI resize handle now changes width and height together and keeps `axis=se`, where it used to change only one of them.
- A trusted print guard. `window.print` and `execCommand('print'|'printpreview'|'saveas')` are intercepted inside the page, the request is reported in the gesture's result (`print: requested (window.print); the native print dialog was suppressed`) and the native dialog never opens — so an action that prints returns instead of hanging until the timeout. Every other `execCommand` reaches the page unchanged, the `alert`/`confirm`/`prompt` path is untouched, and the request is delivered on a `data-bc-print` attribute on `<html>` — the one thing the page's world and the extension's isolated world share — rather than in a node of its own.
- `settle` on `browser_click`, `browser_type` and `browser_fill`. `fast` (the default) waits for the page to go quiet and returns as soon as a navigation or a dialog appears; `full` keeps the old 300 ms wait for a page that is still moving; `none` skips the gesture's own wait, for a batch that chains steps (the read that follows the action still waits for the page to stop changing). A batch step that asked for `none` still keeps the default settle when it is the batch's first step or when it navigated, because the page is still changing under the next step.
- `brief: true` on `browser_click`, `browser_type` and `browser_fill`: the result carries the gesture line alone (`clicked <target>`, `typed N chars into <target>`, `filled N fields`), without the lines after it (where it navigated, the print request, the warning for a point outside the viewport). Without it the result keeps every line it has today, so a caller that parses the answer is unaffected. A `dialog:` or `fileChooser:` line is still added when the page opened one, because that says what the page did rather than describing the gesture.
- `ajv` and `@babel/parser` are declared dev dependencies. Both were imported by tooling in this repository but were absent from `package.json`, so they resolved only through npm hoisting: `tests/extension-activity-log.test.ts` imports `ajv/dist/2020.js` (ajv was present only as a transitive dependency of `@modelcontextprotocol/sdk`) and `docs/audit/tools/extract2.cjs` requires `@babel/parser` (present only through `@babel/core` and `@vitest/coverage-v8`). The versions each consumer resolves today are now declared directly — ajv 8.18.0, `@babel/parser` 7.29.9 — so those two imports stop depending on hoisting. The resolved tree is unchanged: eslint keeps its nested ajv 6.15.0 and `@babel/core` keeps its nested `@babel/parser` 8.1.3.
- The build now fails on dead code in the server program. `noUnusedLocals` and `noUnusedParameters` are on in `mcp-server/tsconfig.json`, so the first compiler pass of `npm run build` and `npm run typecheck` rejects an unused local or an unused parameter. Nothing enforced them before: eslint turns `no-unused-vars` off for TypeScript because "the TypeScript compiler owns symbol and type validation", and the compiler did not enable them either, so the hole was open on both sides. A test in `tests/architecture-maintenance.test.ts` reads the tsconfig and asserts both flags are true, so removing either one fails the suite.
- The unused-symbol gate says what it cannot see, and it is bound to the build. `noUnusedLocals` ignores exported declarations, so an export nobody imports still passes the gate silently — `getSessionPolicy` (`mcp-server/src/tools/session-mode.ts:27`) is that case in this tree today, and no module imports it. The gate's comment claimed the two flags enforce "the deletion work this branch exists to finish"; it now states that the flags catch an unused local or an unused parameter in the `mcp-server/src` program, states that they do not catch an unconsumed export, and names the live counterexample. The same test now also asserts that `scripts.build` and `scripts.typecheck` still pass `-p mcp-server/tsconfig.json` — nothing bound them before, so repointing the build at another project file would have left the gate inert while the test stayed green.
- The repository's import-cycle tool sees the cycles that exist. The collector matched only `ImportExpression`, but the parser it loads (the top-level `@babel/parser` 7.29.9) parses `import('…')` as a `CallExpression` whose callee is an `Import` node, so no dynamic import was ever recorded and the one real runtime cycle was invisible; the collector now records both shapes. Its traversal also stopped at the top level of each file — an `else` bound to the inner `if` meant a node held in a function body, where the real dynamic import lives, was never visited — and it now descends into every node. `import type`, `export type` and `export type * from` edges are marked as erased at compile time and left out of the cycle graph, because the compiler removes them and they cannot close a runtime cycle; the five cycles that existed in the tree are all closed by such an edge.
- CI counts import cycles. `npm run arch:cycles` builds the real module graph and fails on a new runtime cycle, and the step runs after `npm run build`; it extracts into a temporary directory outside the repository and writes nothing into it. Exactly one runtime cycle is allowed: the registry loads the runner's tools lazily, a load-order seam documented at `mcp-server/src/tasks/runner.ts:230-238`. The allowlist is matched by that cycle's exact edge set *and* by each edge's kind, so a different cycle over the same files is still reported, and so is this cycle if its closing edge stops being a dynamic import — turning the lazy `import('../tools/registry.js')` at `mcp-server/src/tasks/runner.ts:238` into a static import now fails the gate, because the reason the exception exists would no longer hold. Anything else fails the check.

### Fixed
- A client can no longer take over another client's daemon socket. The daemon now enforces socket ownership and accepts only a valid probe frame, so a stray or replayed connection cannot displace a live MCP session (this fix shipped in the range but had no release note).
- The agent cursor no longer changes the page's `[id]` fingerprint. It carries a data attribute instead of an id, so an agent that reads the page's ids sees the same page before and after a click. On a 216-page sweep the raw fingerprint changed 457 times and the neutral one 457 times — zero spurious changes, against 151 before the fix.
- The target is measured where the input goes, not where it was when the call started: a target the page moves while the cursor glides is measured again until it holds still (up to 1 s), so the click lands where the element is rather than where it was.
- The decorative cursor no longer delays the real input. The drag's moves used to line up with the glide's animation, and the glide could take up to 650 ms; the glide is capped at 150 ms and the moves go out as soon as they are ready. Measured on the 216-page sweep after the last fix: `interaction_ms` median 334.6 ms (p90 375.8) and `target_resolution_ms` median 2.8 ms (p90 5.8).
- The security audit no longer blocks the whole CI run. `npm audit --omit=dev --audit-level=high` runs before every other check, and three transitive advisories through `@modelcontextprotocol/sdk@1.32.2` made it exit 1 — cross-spawn 7.0.6 (critical), hono 4.13.14 and `@hono/node-server` 2.1.5 (moderate) — so that failed step skipped lint, `arch:check`, typecheck, build and the test suite and cancelled the rest of the Node matrix. Every fixed release already satisfies the SDK's declared ranges (cross-spawn `^7.0.5`, hono `^4.11.4`, `@hono/node-server` `^1.19.9 || ^2.0.5`), so only the lockfile moved: cross-spawn 7.0.6 → 7.1.2, hono 4.13.14 → 4.13.23, `@hono/node-server` 2.1.5 → 2.1.11, plus minimatch 11.0.9 → 11.0.10 in the development tree. No `package.json` change and no SDK change. The server path loads none of the three: it runs `StdioServerTransport`, and inside the SDK hono is imported only by `server/streamableHttp.js` and cross-spawn only by `client/stdio.js` (this fix shipped in the range but had no release note).
- The daemon no longer proves ownership of its socket and info files with a number a replacement could borrow. `releaseOwnedSocket` and `releaseOwnedInfo` read `dev+ino` from the path, but an inode number is handed to the next file created at that path as soon as the inode is freed, so a file that replaced the daemon's could wear its number and be deleted by a daemon that was only stopping. On ext4 that is not a rare race: the ownership test failed on Node 22 and Node 24.11 in CI while passing on APFS, where 200 unlink-then-create rounds never reused a number. The owned file is now pinned with an open descriptor while the ownership is claimed, so its inode cannot be freed and no other file can be given its number, and the release compares `fstat()` on that descriptor against the path; `publishDaemonInfo` drops the previous publish's pin before taking the new one. `mcp-server/src/lock-file.ts` already documented the same hazard and defends against it with `mtime`, which does not help here because the owned file and its replacement are written microseconds apart, inside one kernel tick. Two cases keep the recorded `dev+ino` comparison because they cannot be pinned: a bound unix socket answers `ENXIO` to `open()` and its inode is kept alive by the daemon's own listening descriptor until the release runs, and on win32 an open handle would block another process from renaming over the file. One limit is unchanged and now documented: the check and the unlink are still two steps, so a replacement landing between them is still removed (this fix shipped in the range but had no release note).
- The source-reference check is covered again. Deleting the unwired knowledge read surface also removed the five test cases that exercised `safeReference` in `mcp-server/src/memory/knowledge-entry.ts` — the check that refuses credentials, a query string or a fragment in an evidence reference — leaving the branch live and reachable through `validateKnowledgeRecord` with nothing testing it: the one surviving reference in the suite carries a query string, so `safeText` rejects it first and `safeReference` returns before its own checks run. Three cases restore the coverage through the public boundary: an absolute reference with no credentials, query or fragment is accepted, and a non-http protocol and a value that is not a URL are both refused without echoing the rejected value.
- The test suite no longer depends on the shell's umask. `readPolicy` refuses a policy file another user can write — it checks `st.mode & 0o022` — and the test helpers wrote `policy.json` without a mode, so under a group-writable umask (`0007`, `0002`) the file came out `0660` and the reader refused it: 34 tests across five files failed that way — `memory-policy` (8), `memory-daemon` (19), `memory-daemon-integration` (3), `memory-privacy` (3) and `memory-queue` (1). The product's own writer was never affected, because it writes the file `0600`. The fixtures set the mode themselves now, so a case's verdict depends on the file's contents and not on the machine it runs on; the cases that need a loose file still set one on purpose.
- The `arch-cycles` case that collects the real repository tree has a timeout of its own. It ran under vitest's 5 s default while the two spawns inside it declare 120 s and 60 s, so a slower machine could fail a run those spawns would have allowed: the case takes about 2 s here and was reported at up to 6.3 s on a slower one. It now gets the sum of the two budgets, 180 s. Its assertions are unchanged — the collector's exit code, the checker's exit code and the allowed cycle in the checker's output.
- `specs/008-site-knowledge/tasks.md` cancels `T025` with the other unchecked tasks that presuppose the deleted surface. Its case asked for `prepare`/`preview`/`confirm`/`cancel` tests, which is the lifecycle of the deleted drafts and service, while the note claimed that every remaining unchecked task neither names nor presupposes the deleted modules. `T025` presupposed them.
- The commit before this one is titled `fix(deps): bump @babel/parser and @babel/core to ^8.1.5`, and its message says it updated the declared ranges and pinned the top-level parser in the lockfile. It changed neither `package.json` nor `package-lock.json`: dependabot had already moved both ranges to `^8.1.5` in PR #45, eighty-one minutes earlier, and the two files are byte-identical across the two commits. What that commit actually changed is the audit tool's dependency note and the three changes recorded in this section.

### Changed
- The default rate limit per client rose from 120 to 600 calls per minute. The limit is resource throttling, not a permission boundary: a paired client already has unsandboxed control of the browser, so the rate does not widen the trust boundary. Measured on the 216-page sweep: at 120 the sweep made 2333 calls, was rejected 19 times and took 19.3 minutes; at 600 it made 2314 calls, was rejected zero times and took 3.9 minutes. `BC_RATE_LIMIT_PER_MIN=0` still disables the limit explicitly, and the rejection message and mechanism are unchanged.
- The published tool schemas dropped five parameter descriptions, so the `tools/list` payload stays under its 22 000-character ceiling with the new options in it — 21 959 characters. Three of them repeated words the tool's own description already carried; the other two (`timings` on `browser_click` and `browser_batch`) are described by the parameter's name alone, and the batch's "step and batch" scope is no longer stated anywhere. No parameter, bound, default or behaviour changed.
- The site-knowledge read/write surface is gone from the tree. Seven modules — `mcp-server/src/memory/knowledge-context.ts`, `knowledge-draft.ts`, `knowledge-policy-store.ts`, `knowledge-policy.ts`, `knowledge-route.ts`, `knowledge-scope.ts` and `knowledge-service.ts` — were deleted, together with the exports that existed only to serve them: `createRelatedSiteProposal` and the schema only it used, `createKnowledgeProposal`, `validateKnowledgeProposal`, the proposal schema only the first used, and the `KnowledgeEntry` type. Nobody reading the tool surface sees a difference: no MCP tool, no wire frame and no daemon route was wired to those modules, so they were unreachable from every production entry point and only their own tests exercised them. The eight surviving knowledge modules stay, two of them losing only the exports the deletion orphaned. `specs/008-site-knowledge/tasks.md` now carries a note marking the deleted surface as superseded, so its unchecked tasks cannot be used to bring it back, while saying that the other unchecked tasks — the ones that introduce new modules, update the docs, measure p95, run the checks and refresh the codebase-memory index — do not describe the deleted surface and are not cancelled by it.
- Twelve unused symbols and one dead file are gone from the server program. The removals are import sites and module-private symbols only: `fs`, `WebSocket` and `WebSocketServer` in `mcp-server/src/daemon.ts`, `ALLOWLIST`, `CommitMode` and `failureCode` in `mcp-server/src/memory/service.ts`, `z` in `mcp-server/src/register-tools.ts`, `getSessionPolicy` in `mcp-server/src/tools/tabs.ts`, `INTERNAL_ACTIONS` in `mcp-server/src/vault/service-common.ts`, and `VaultStorageError`, `VaultPrivateRequest` and `safeCode` in `mcp-server/src/vault/service-core.ts` — plus `mcp-server/src/tasks/index.ts`, a barrel of `export *` that nothing imported. Six of the twelve are import sites whose names stay exported and used elsewhere (`getSessionPolicy` inside `session-mode.ts` itself, the rest from other modules), so no dependency changed and the `ws` and `zod` dependencies remain live elsewhere in the program. The other six are removed outright: the `fs`, `WebSocket`, `WebSocketServer` and `z` imports, and two module-private definitions that nothing called — `failureCode` in `mcp-server/src/memory/service.ts` and `INTERNAL_ACTIONS` in `mcp-server/src/vault/service-common.ts`, both deleted with nothing left behind. No runtime behaviour changed. The one unused parameter was renamed in place rather than deleted: `handleHttp` keeps its parameter but spells it `_req`.
- The declared devDependency range for `@babel/parser` moved from `^7.29.9` to `^8.1.5`, and for `@babel/core` from `^8.1.3` to `^8.1.5` (dependabot PR #45). `package-lock.json` now pins the top-level `@babel/parser` to `8.1.5`, which `@babel/core` and its children share, so nothing is nested under `@babel/core` any more; `magicast` still requires `^7.29.7` and keeps its own nested `7.29.17`, which `docs/audit/tools/extract2.cjs` does not load. The entries above that name `7.29.9` and "the nested `@babel/parser` 8.1.3 under `@babel/core`" describe the tree at their own commits and no longer describe the tree that ships; the dependency note in `docs/audit/tools/README.md` and the collector's comment were corrected to match. Nothing in the module graph changed: the collector records both dynamic-import shapes, and the graph parsed by 8.1.5 is identical to the one parsed by 7.29.9 — 472 modules, 1393 runtime edges, 1125 `import`, 20 `re-export`, 176 `import-type`, 2 `re-export-type` and 248 `dynamic-import`.

## 3.5.0

Run `npm run build`, reload the extension at `chrome://extensions` and restart the daemon after updating.

### Changed
- The extension toolbar icon opens the Chrome side panel. The panel adapts to the available width, keeps pending questions above the active section, and supports keyboard navigation between sections.
- Settings groups agent controls separately from connection settings and explains when the optional mouse movement shield takes effect.

## 3.4.0

Run `npm run build`, reload the extension at `chrome://extensions` and restart the daemon after updating.

### Added
- A professional task layer on top of the existing tools: a task engine (planner + runner) that plans multi-step browsing tasks, verifies each step after it runs, and keeps an evidence record for the whole task.
- A session and login agent: when a task hits a login page it pauses, and a production `browser_task_resume` MCP tool resumes it after the user signs in, with the resume re-checking the expected site.
- A human question protocol: a mutating step pauses and asks the user for approval first; the approval question carries tool and parameter key names only, never parameter values, so credentials can never leak into the question, the evidence, or the popup.
- A recovery policy for failed steps (bounded retries with reconciliation before retrying a mutating step) and a durable cancel that takes effect.
- New `browser_task_*` MCP tools (run, status, answer, cancel, resume) alongside the existing 23 tools (28 total).
- A responsive popup with Tasks, Evidence, and Questions panels, with touch targets of at least 44px.

## 3.3.0

Run `npm run build`, reload the extension at `chrome://extensions` and restart the daemon after updating.

### Added
- The extension's Activity tab shows a numbered, session-only timeline grouped by page visit and batch. Click entries include the resolved control label, DOM id, and confirmed/uncertain click count when available. Labels come only from resolved controls; form values and generic page content are not retained, and a privacy control erases labels and ids. Page snapshots, full URLs, tool arguments and results are not retained.
- Browser profile names identify which Chrome profile owns a tab, and the daemon routes tab operations to the matching profile.
- With `browser_snapshot` delta mode, the MCP server retains bounded keyed line digests and returns a line splice when it is smaller than the full snapshot; a benchmark and guide help measure browser action latency.
- Snapshot helpers identify named snapshot content and landmark roots, improving structure extraction.
- Site knowledge deletion now journals the existing owner `memory-admin` delete through `knowledge-delete-journal.json` (schema version 1, at most 5,000 origins and 512 KiB). Recovery keeps affected knowledge operations blocked until the deletion is verified; a concurrent duplicate answers `BROWSER_BUSY`, and an unverified outcome fails closed for recovery. The coordinator runs behind the existing owner authorization route and does not add a separate approval step.
- A read path for site knowledge with a signed cursor. The cursor is opaque to the agent: an HMAC over the offset, the record revision and the scope, with a per-process key, compared in constant time, so a cursor from another site, another session or an older revision is refused rather than silently reading someone else's page. A page is capped at 8 KiB. Like the rest of the layer, this route is imported by nothing outside its own tests — no tool, wire frame or daemon route reaches it yet.
- A knowledge context that notices when the ground moves under it. The context an agent is given is checked against the memory epoch and a fingerprint of the stored knowledge; if either changed while the context was being assembled, the context is discarded instead of served, so a deletion or a policy flip cannot be answered with a snapshot taken before it.

### Fixed
- IPC activity metadata now rejects non-string UUIDs and status values without coercing attacker-controlled objects or throwing before authentication.
- Activity records store only resolved control labels and ids, never generic page or form contents. Privacy changes invalidate in-flight details, click counts require confirmed press-and-release pairs, and completion markers wait for child activity writes without delaying browser responses.
- A completed batch remains marked incomplete when its earlier steps were evicted, and role locators prefer exact accessible-name matches over clipped snapshot previews.

### Changed
- The admin path's site-knowledge wiring left `MemoryService` and now sits in one module, `mcp-server/src/memory/knowledge-admin.ts`: the policy-change gate, the validated-request entry and the untrusted wire-line entry. `MemoryService` builds the admin context and hands it over; behavior, the gate's ordering and every error code are unchanged. The move is the 600-line module law, not a redesign — `memory/service.ts` had reached 604 lines, and it now sits at exactly the boundary, so the next module that grows it has to split something real.

## 3.2.0

Run `npm run build`, reload the extension at `chrome://extensions` and restart the daemon after updating.

### Added
- A CI Chromium smoke check uses a disposable browser profile and daemon for an authenticated extension handshake and browser tool roundtrip. It injects test enrollment and does not exercise native messaging pairing.
- The extension's protocol vocabulary and error-code registry are generated from the server contract during the build; handshake validation remains independent on both sides.
- `npm run release:check -- vX.Y.Z` verifies an annotated local tag, version files, the version-setting commit, and release notes from the tagged tree without publishing.
- Form shape facts (spec 007): for the form inside the page's `main` landmark, the website memory keeps how many fields it has, how many are required, which types they are (from a closed list) and whether one of them is visually hidden — so an agent fills the form it is looking at instead of the one it assumed. Counts and reviewed words only: no label, no name, no value, no placeholder, no id, no selector. A form outside `main` is never measured, a type outside the list is counted as `other` rather than guessed, and a site keeps at most eight of these shapes — the eight most recently seen, the oldest one making room for the newest, never at the cost of the site's other facts.
- A form's commit mode, learned from what an action did rather than from the markup: a write that moved the address gives `enter` when it pressed Enter and `button` when it clicked a button. It is stored with the shape at the next read of that path, and stays `unknown` until an action is seen.
- A hidden-control counter, per browser profile: the memory counts the actions this profile saw fail on a control it could not reach (`ELEMENT_HIDDEN`, `ELEMENT_COVERED`), so the next agent knows before it clicks. It holds no part of the failed action, it is never shared between profiles, and it is kept even on a site whose login state is visible, because it counts the profile's own actions rather than the page's content.
- A site knowledge layer, not yet reachable by any agent tool. What an agent learned about a site can be proposed as a draft and then committed to a record of one browser profile and one origin. A draft lives at most 5 minutes, at most 128 are held at once, and the preview of one is capped at 4 KiB. A record file is named by a hash of the browser and the origin, holds at most 128 KiB, and a profile keeps at most 500 of them; every write goes through the same atomic, owner-only JSON engine as the other stores, so a write that cannot be confirmed is reported rather than left half-applied. An entry is validated before it is saved: at most 2 KiB, no reference carrying a user, a password, a query or a fragment, and a screen for secret-shaped text (`password: …`, `api_key=…`, cookie and id forms, in Arabic and English) — a screen and nothing more, because the code says plainly that passing it does not prove the text holds no secret. Two error codes arrive with the layer: `STALE_REVISION` for a change written against a revision nobody holds, and `OUTCOME_UNKNOWN` for a write whose outcome the server cannot confirm. The policy is off by default, an origin can be excluded, and every change raises a generation counter so a decision taken against an older policy cannot be applied to a newer one; the owner approval a policy change needs is declared the caller's job, not this module's. Nothing under `mcp-server/src/tools/`, the wire frames or the extension imports these modules, so this release ships the layer with its tests and it stores nothing a tool can read or write.
- `browser_wait {until:"stable"}`: waits until the page stops changing, by fingerprinting its rendered text every 100 ms. Two identical readings mean the page settled; a page that never settles (a clock, a live feed) reaches the timeout and says so.
- `browser_tabs {action:"session"}`: the session's own policy, and the way to change it. `isolation:"isolated"` restricts the session to the tabs it opened itself (any other tab fails `TAB_NOT_OWNED`, and the tab list shows the session's own tabs only); `access:"read-only"` refuses every call that changes something with `READ_ONLY`, before anything is dispatched. Both are session settings, and the default stays trusted and writable.
- `browser_batch {onError:"continue"}`: the batch runs the steps after a failing one and names every failure (`STEP_FAILED: 2 step(s) failed, 3 completed`). The default is still `stop`.
- Site map routes (spec 005): the map remembers pages an agent read completely and whether each has its own address. A page reached through a content link or from another site is recorded once it is opened by its address.
- A click whose page changes address a moment later is credited with that destination, within 120 s and when no other action ran in the tab.
- Each map keeps up to 5 entrances: pages on other sites a click left from. `browser_site_map` lists them as `entered before from …`, and marks a page whose last direct open landed on a sign-in page as `sign-in expected`.
- Routes are computed when a map is read. The `browser_navigate` reminder lists up to 3 known addresses to open directly.
- Vault site approval (spec 006): one approval covers listing and filling the saved accounts of one site in one Chrome profile, for every agent session, until the vault locks, the owner revokes it, a backup is restored or the daemon restarts.
- The owner approves on a card that the extension draws on the requesting tab, in a closed shadow root that page scripts cannot read. It shows the site, the profile, the agent and whether the vault will be unlocked, never a password. It accepts a decision only from the user's own input, once the whole card has been visible and in place for 600 ms. A card the page covers, restyles or the window resizes waits again; a card the page moves or removes sends the owner to the vault page. Agent snapshots and locators do not see inside it. Only when the card cannot be shown does the extension page open, as before.
- While the card shows, agent input to that tab fails `VAULT_APPROVAL_PENDING`. A `browser_vault` `list` or `fill` call that started the card waits up to 40 s for the decision; Deny returns `VAULT_DECLINED`.
- Sites the owner always allows: added on the card or in the vault page's new "Site access" section, kept inside the encrypted vault, and never visible to agent tools. Listing and filling there need no request and write a grant audit event. Removing a site from the list ends every approval of that site in that profile at once, however it was given.
- When the agent session that asked ends while its card shows, even during the owner's decision, its call ends as cancelled, but the card stays until it expires. Allow there still approves the site and answers the other sessions' requests that joined the card. A new request for that site gets its own card, which names its own agent, and takes over the waiting requests. Requests still waiting when a card ends without a decision move to the vault page, so the owner can still decide them.
- A card the daemon already ended answers Allow and Deny with an error instead of going away as if they worked; "Decide on the vault page" opens the vault page. The daemon takes cards down through the browser connection that drew them, so a card in a second Chrome profile also closes after its session ended.
- The vault page's "Site access" section lists site approvals with how each was given, and revokes each one. Revoking a site's approval also takes the site off the always-allowed list, which would otherwise approve it again on the next call. The approval ends first: if the vault cannot be written, the owner sees the error and the list does not approve the site again until the owner allows it again or the vault locks. The page's notice says what a Revoke or Remove changed.
- New extension capability `vault-site-approval`.
- `npm run arch:check`: the architectural fitness functions as a command. It reads the real import graph of the server and fails when a layer boundary is crossed — `core/` stays neutral, the vault does not depend on the memory layer, the wire contract does not know the tools layer — so a wrong dependency fails the build instead of waiting for a review to notice it. CI runs it as a step.

- A field guide for driving a guest through a hypervisor console: `docs/esxi-vm-console-automation.md` covers opening an ESXi guest console, the canvas coordinate space, the keys that reach the guest, and administering the host or creating a VM.

### Changed
- Dependabot updates no longer enable auto-merge: a lockfile-only change can affect runtime dependencies, so updates require a manual merge. `CODEOWNERS` identifies the owner of sensitive paths; branch settings still determine whether reviews are enforced.
- The website memory keeps two new kinds of data (spec 007): a form's shape, and a per-profile count of the actions that failed on a control the agent could not reach. A daemon from an earlier version quarantines a record that holds them as `MEMORY_CORRUPT` — the whole record, not only the new fields — so run `npm run memory -- delete --all` before downgrading.
- An action now waits for the page to settle before the call returns: the page's rendered text is read inside the page until it stops changing. A read that follows an action sees what the action produced, not the page before it — an SPA that redraws a list in place no longer answers with the old list.
- `browser_navigate` waits for the page the same way. The load event is not the end of the page: an app that renders after it is still empty when the navigation returns, and the read that follows would see it empty.
- An `expect` is polled for up to 1.5 s instead of being read once, so a page that changes a moment after the click still meets it. The result says how long it waited.
- `ELEMENT_HIDDEN` now says how to go on (`use browser_evaluate to act on it, or hover it first`) instead of leaving the agent to guess.
- "No current window" (a Chrome window that closed under the session) now names the browsers that still have a window, so the agent can pick one instead of retrying the same call.
- A fill writes the saved username into the one username field of the same form, then the password. With several fields that look like a username, the password goes alone. A first step that shows only a username field gets the username alone. The result reports `filled_fields` and never a value.
- Parallel vault calls on one tab no longer replace each other's page inspection, which made the first fill end `VAULT_OUTCOME_UNKNOWN`.
- Map files may hold `entrances` and `read` pages. An older daemon quarantines such a file as `MEMORY_CORRUPT`; before downgrading, run `npm run memory -- map delete --all`.
- An earlier daemon cannot read a vault that holds an always-allowed site. Remove every always-allowed site in the vault page before downgrading.
- `scripts/smoke-vault-isolated.mjs` checks the card flow, the always-allowed list and the username fill. New `npm run smoke:vault-card` checks the card's own guards in Chromium with real mouse input; it needs no daemon or extension.
- The tool descriptions are 1,158 characters shorter, so `tools/list` is back under its 20 000-character budget (it had reached 21 033): the locator text that every element tool repeats ten times lost its per-field `nth` description, and seven descriptions lost enumerations their own parameters already carry. No parameter, bound, default or behaviour changed, and `tools/list` now reads 19 992 characters: `browser_memory`'s description, which the form-shape facts had grown, was shortened with it.
- The server is layered, and the tree says so. `mcp-server/src/core/` is a new neutral layer: the shared type guards, the one registry of error codes, the shared atomic-write and owner-only file engine, the shared bounded-queue engine and the structured logger. `mcp-server/src/protocol/` is a new package that owns the wire contract: the protocol version and capabilities, the frames, the handshake proofs, the wire tool names and the generated tool-name list. The old top-level `protocol.ts` and `wire-tools.ts` no longer exist — their content moved into that package, with the same protocol version, the same capability lists and the same frames. `bridge-auth.ts` still exports the same names, so no importer changed.
- The vault no longer depends on the memory layer. It used to reach into `memory/` for a type guard that had nothing to do with memory; the guard now lives in `core/guards.ts`, and the vault's file writes go through the same shared atomic-write and owner-only engine as the other JSON stores instead of a private copy, so there is one implementation of that path to audit.
- The memory writer and the site-map writer run on one queue engine now (`core/bounded-queue.ts`). Each of them is a profile of it — what an operation is, how operations fold, which policy judges them, what a commit writes — instead of a second copy of the queue, so a fix to the engine reaches both.
- Every error code is typed, not a string. The codes live in one registry (`mcp-server/src/core/error-codes.ts`, 84 codes), and a failure that names a code nobody registered is not a coded message at all: it becomes `INTERNAL_ERROR` instead of reaching the agent as a code nothing produces. The text the agent reads did not change.
- The tool inventory is derived from the code. The 22 tool names in `mcp-server/src/protocol/tool-names.ts` are generated from `mcp-server/src/tools/registry.ts` by `scripts/generate-tool-names.mjs`, and the wire checks a name against that generated list instead of importing the tools layer. `llms.txt` and `.cursor/rules/project.mdc` list exactly those 22 names (they listed 17 before). A drift test fails the build when the registry, the generated list and the AI-facing inventories diverge.
- The coverage gate measures the whole production surface now (`mcp-server/src/**/*.ts` and `extension/**/*.js`) instead of 4 files, and `reportOnFailure` is on, so the thresholds are evaluated even when a test fails. The thresholds are pinned at the coverage the tree reaches today: a ratchet on reality, not a target — the aspirational number is still an open owner decision.
- Server-side failures carry a per-request correlation id (`cid=…`) on the log lines they write, so the lines of one request can be followed as one thread. The scope prefixes (`[Bridge]`, `[browser-controller-daemon]`) and the message text are unchanged; the id is an extra field after the message.
- The build output is now cleaned before it is written, and the test run builds first. `tsc` overwrites the files it produces and leaves the files of sources that no longer exist, so a module that moved — `protocol.ts` became `protocol/` — left the old `dist/protocol.js` next to the new `dist/protocol/index.js`. A stale artifact of that kind is loaded as if it were current: the memory CLI could not find the module it imports and the whole memory-admin suite failed with fifteen errors that looked like a product defect. The output now describes exactly the sources that were compiled, and `npm test` always runs against the current source.
- `browser_vault` could time out on the owner's own decision. The tool's limit and the wait for the approval card were both 40 s, so a decision that arrived a moment late became a timeout instead of an answer. The tool's limit is 80 s now, which covers the card wait and the fill's own budget.
- The R-16 locality gate now lets `mcp-server/src/memory/**` import `zod`, which the site knowledge schemas validate with. The law is about I/O, not about npm: the gate still bans `net`, `http`, `https`, `http2`, `dns`, `dgram`, `tls`, `child_process`, `cluster`, `worker_threads`, `ws`, `undici` and `node-fetch`, still applies that ban to every specifier including `zod`, and still fails a memory module that calls `fetch` or opens a `WebSocket`. The widened list changes which validator a memory module may use, not what can leave the machine.

### Security
- `@hono/node-server` goes from 2.1.1 to 2.1.5, clearing the moderate advisory GHSA-rmxm-3fg6-px4f: its `serveStatic` decodes the request path a second time, so a crafted path can slip past middleware on a static route. The package arrives only through the MCP SDK, and this repository never calls `serveStatic` — the only `serveStatic` in the tree is a local test helper — so no reachable path was affected. The fix lands anyway, because the SDK's own range (`^1.19.9 || ^2.0.5`) allows it with nothing broken. `npm audit --omit=dev` now reports no findings, and the CI gate `npm run security:audit` no longer passes a moderate advisory under its `high` threshold.
- The lint toolchain's own advisory is cleared as well: GHSA-g3hv-75wg-m249 (`minimatch` before 11.0.1, denial of service through glob-parts amplification) reached the tree through `eslint` → `@eslint/config-array` → `minimatch`. The automatic fix would have downgraded `@eslint/js` — npm calls that a breaking change — so `package.json` instead pins `"overrides": { "minimatch": "^11.0.1" }`, which resolves to 11.0.3 and changes no tool. `npm audit` over the whole tree now reports no findings, and `npm run lint` stays at zero on the same config and the same targets it already used. The override pushes `@eslint/config-array` outside the range it declares, so it is worth revisiting when ESLint is next upgraded.

### Fixed
- A memory or map queue group that times out after a provisional success no longer counts that operation as committed or records its ID as complete.
- On POSIX, existing daemon logs and their rotated copy are checked as owner-owned regular files and restricted to mode `0600` on startup; symbolic links and hard links to the log are rejected.
- The credential vault refused every file on Windows: it compared POSIX owner and mode bits, which that platform does not have, so the vault's own directory came back as "permissions allow other users" and the vault could not store, unlock or fill anything. That rule now applies only where the platform has the bits to compare — the same rule the website memory already applies — and the checks that do not depend on the platform still run everywhere: a symbolic link, or a path that is not a plain file, is refused on Windows too.
- The tests counted upwards from a fixed port base, so two test workers running side by side could pick the same port and the second one failed to bind it (`EACCES`) for a reason that had nothing to do with the code. The ports now come from the operating system, and one helper serves every suite that needs one. The daemon tests that picked a port by arithmetic — a random pick out of a narrow window, or a band derived from the process id — shared the same failure (the daemon will not evict the owner of a port, so the whole test file died with a bare `EADDRINUSE`); they take their ports from the operating system now too.
- A delete that landed while a read was in flight could make the read fail on Windows. The file that is being deleted cannot be opened there (the open fails with `EPERM` rather than `ENOENT`), so the read reported `MEMORY_UNAVAILABLE` instead of answering "no record". The website memory and the site map now treat a file that is on its way out as gone, and a permission problem on a file that is still there still fails closed. The rule was made safe by default: `isVanished` counts only `ENOENT` as a missing file, because Windows reports `EPERM`, `EACCES` or `EBUSY` for both a pending deletion and an unreadable file and an error code alone cannot tell them apart. The readers ask the filesystem instead of guessing (`isGoneAfterError`): on Windows an ambiguous error whose `lstat` finds the file gone reads as "no record", and one whose `lstat` finds the file still there fails closed — so a write never replaces data it could not read.
- The coverage claim in the release checklist was wrong. It said the code that needs a real extension runtime — the Chrome lifecycle, the popup, the native debugger plumbing — is covered by integration tests. No such test runs in the pipeline: the only checks that reach that code are the local smoke scripts, and the pipeline does not run them either. The checklist now names the smoke scripts, says that a green pipeline does not prove those paths, and lists the three gates the pipeline actually runs (`context:lint`, `context:measure`, `arch:check`) that the checklist had left out. `AGENTS.md` now lists the same gates, so an agent running the checks runs the ones CI runs.
- The memory tool's contract listed a failure code it cannot produce. `VAULT_CONTEXT_PROTECTED` belongs to the vault's own guard, which does not cover the memory tools; a profile the vault protects fails closed to `MEMORY_SCOPE_UNKNOWN` there. The contract now says so.
- A failed tool whose first line named a code the registry does not know was logged as the literal `FAILED` — a string no other part of the vocabulary produces, which defeated the one-registry rule the logging was meant to follow. It is logged as `INTERNAL_ERROR` now, matching what the agent already sees.
- Dependabot merged a pull request while its pipeline was still running, and that pipeline failed afterwards. `gh pr merge --auto` merges as soon as the repository's *required* checks are green, and there are none while `main` is unprotected, so the merge happened seconds after the pull request opened. The workflow now waits for the checks to report and then for them to pass before it merges.
- `browser_batch` dropped every step but the last one: a batch that read the page twice answered with the second read only, and the first read — and any screenshot step before it — was lost. Every step's result comes back now, each under its own step label, and `structuredContent` carries one entry per step. A failing step keeps the steps that already ran as context. The batch's whole text is capped at 120 000 characters (`maxChars` changes it); past the cap the later steps are cut and the cut is said out loud, so the agent knows to read that step again.
- A website memory or site map delete could lose its tombstone when the queue emptied in the same millisecond as the delete. Work enqueued in that millisecond could then bring the deleted site back. Tombstones now stay until the queue empties at a later time.
- `npm run memory -- map` commands failed `MEMORY_UNAVAILABLE` when `map-counters.json` could not be read, because each result reports the counters. They now run, report no counters and name the failure in `mapCountersError`. A profile's `delete --all` deletes its maps and leaves that file's counters for the profile in place.
- `browser_site_map` named the site map when it could not read the memory policy. It now names the policy that failed.
- The installed dependency tree was one release behind the lockfile: `@modelcontextprotocol/sdk` 1.32.1 was on disk while `package.json` asked for `^1.32.2`, so `npm ls` reported it as invalid and a fresh `npm ci` produced a different tree than the machine running the tests. The tree is back in step with the lockfile and with what the manifest asks for.
- A `fill` with a handle that names no saved account answered with the same code as a site that was never approved, so the agent could not tell "that account is not in this vault" from "this site has no grant". It answers `VAULT_HANDLE_NOT_FOUND` now, and the message says to list the site's accounts again.
- The daemon's log held nothing about the vault: an allow, a deny or a fill left no trace for the operator, and the trail existed only inside the encrypted store. Every vault call, and every decision the owner makes on the private page, writes one line now — the operation and its outcome, with the site and the request id, never a handle, an account name or a password.
- A vault request that failed was reported as `failed` and nothing else: no code, no message, no log line, so neither the owner nor the agent could tell why it had failed. The reason travels with the request now, and `browser_vault {action:'status'}` answers it in the vault's own words — never a local path.
- A read that did not answer while an approval card was open on its tab came back as a bare `TIMEOUT`, with nothing to say what was waiting. The timeout names the open card and says that the owner has not decided yet. The silence itself is still unexplained — the same read answered at once on another tab with the same card open — so the message says what is waiting, not what caused it.
- The three places the owner allows a site did not say how long each allowance lasts. The save form's box said "until the vault locks" and meant it, while the card's "Always allow this site" and the vault page's "Always allow" are permanent. The save form now says what its box does under the box, the card says that the always-allowed list survives a lock, and the README names all three.

## 3.1.1

Reload the extension at `chrome://extensions` and restart the daemon after updating.

### Added
- Site map, off by default and enabled per Chrome profile (spec 004): with website memory on, the daemon remembers a site's structural pages, the controls in its header, navigation, sidebar and footer, and where they lead, for that profile only. Page text, form values, queries and content areas are never stored; personal-looking path segments are masked. See README "Site map".
- `browser_site_map {tabId | origin, query?, cursor?}` (read-only): matching pages with ready `browser_click` locators, or an outline of the site. `browser_navigate` reminders add the page's known controls. The tool count is now 22.
- `browser_memory_policy` takes `map_enable`, `map_disable`, `map_exclude_path`, `map_include_path`, `map_inspect`, `map_export` and `map_delete`, each confirmed by the owner, and a `path` parameter.
- `npm run memory -- map status | enable | disable | exclude-path | include-path | inspect | export | delete`: owner CLI for the map. `delete <origin>` and `delete --all` also delete the matching maps.
- `scripts/map-bench.mjs` and `specs/004-site-navigation-map/baseline.md` for the map performance baseline.
- ADR-0004 (map storage and the profile boundary) and ADR-0005 (observing clicks), both proposed.

### Changed
- With the map on, `browser_click` is observed: the extension reports the tab URL before and after the click (no page script, no cookies). New extension capability `site-map`; an older extension keeps working, and the map then learns no click destinations.
- Shared JSON store helpers moved from `memory/store.ts` to `memory/record-files.ts`, without a behavior change.
- Roles follow HTML-AAM more closely: a `<header>` or `<footer>` inside `article`, `aside`, `main`, `nav` or `section` is `generic`, not `banner` or `contentinfo`, and `<article>` is `article`. `browser_snapshot` prints an unnamed `article` line where a post starts, and role locators see the new roles. `browser_text` article mode now keeps a `<header>` inside an `<article>` or `<main>`, as its tag rule intended.

## 3.1.0

### Added
- Website memory, off by default: agents sharing one Chrome profile can reuse a small set of allowlisted facts about a site (page language, search box, login form, well-known control names), stored locally under `<state dir>/memory/`. See README "Website memory".
- `browser_memory {tabId}` (read-only) and a labelled reminder on `browser_navigate` results when memory is on.
- `browser_memory_policy {action, tabId?}`: an agent can ask to enable, disable, exclude, include, inspect, export or delete memory; the owner must approve a prompt in the MCP client.
- `npm run memory -- status | enable | disable | exclude | include | inspect | export | delete`: owner CLI over the daemon's local socket.
- `scripts/memory-bench.mjs` for the memory performance baseline.

### Changed
- The extension requests the `cookies` permission (cookie names only, never values) to tell whether a page is anonymous. Chrome will ask to approve it: reload the extension at `chrome://extensions` and restart the daemon after updating. The tool count is now 21.

### Fixed
- A click, key, drag or `browser_evaluate` script that makes the page open a file chooser (an upload button, `input.click()`) no longer opens the native file dialog, which an agent cannot answer and which covered the user's screen on Windows. While agent input or a script runs, and for 0.5 s after it, Chrome intercepts the chooser and the page gets a cancel; the next result says `fileChooser:` and points to `browser_fill` with absolute paths. The user's own clicks show the dialog as before. Extension reload needed.

## 3.0.9

Reload the extension at `chrome://extensions` and restart the daemon (`npm run daemon:restart`) after updating.

### Added
- `browser_navigate` with `incognito: true` opens the new tab in a private window: an open one, else a new background window. It needs "Allow in Incognito" for the extension at `chrome://extensions`; without it the call fails `INCOGNITO_NOT_ALLOWED`. The window stays open when the session ends. `browser_tabs` marks private tabs with `incognito`, and a normal new tab never opens in a private window the user has focused. Extension reload needed.

### Changed
- `browser_wait` reads the names other browser tools use: `text` (a `text=` target), `textGone` (the same with `gone: true`), `time` (seconds) and `selector`. `browser_screenshot` ignores `scale`, `format` and `quality`. Each result says how the name was read, so the next call can use the 3.0 form. Any other unknown parameter fails as before, and the error now lists the parameters the tool takes.
- A `browser_wait` `TIMEOUT` says when the target matched nothing (a wrong selector) or only hidden elements.
- Right after the daemon starts, and within 60 s of an extension dropping, a call waits up to 15 s for the extension to reconnect, instead of failing `NOT_CONNECTED` after 5 s. With no extension seen for longer, the wait stays 5 s. `BC_RECONNECT_WAIT_MS` sets the longer wait; `0` keeps 5 s.

## 3.0.8

After updating: run `npm run build`, restart the daemon (`npm run daemon:restart`), reload the extension at `chrome://extensions`, and restart MCP clients that still run an older build.

### Security
- The daemon and the extension authenticate each other with the enrollment secret. The extension proves itself before the daemon accepts its connection, and the daemon signs its nonce-bound hello, so another local process or extension cannot pose as either side. `/pair` hands out the auth token only for a fresh proof under the secret. The secret reaches the extension through the native pairing host (`npm run setup:pairing`) or is pasted once in the popup; it is never sent over HTTP.
- `npm run pairing:rotate` replaces the enrollment secret and the daemon auth token and prints neither. Restart the daemon after it. Running MCP clients pick up the new token on their next reconnect.
- With safety mode on, `browser_evaluate` follows the site's effective action (`block`, `ask` or `allow`), as click, type and fill do.
- With safety mode on, click, type and fill check the classified element again just before the input. If the page swapped it, the call fails `SAFETY_TARGET_CHANGED` and no input is sent.
- Request and response bodies use one secret-key redaction policy, and every scalar under a secret key is hidden except numeric counters. JSON-escaped, URL-encoded and base64 forms of vault secrets of 8 or more characters are scrubbed too. `browser_evaluate` results are still not a secret-safe channel.
- Only the newest three vault recovery backups are kept. Each backup holds the key and every credential it had.
- The daemon refuses a tool name it does not know from an IPC client (`UNKNOWN_TOOL`).
- A malformed HTTP request target no longer crashes the daemon; it gets 400.
- Four transitive advisories under the MCP SDK are cleared (`npm audit` reports 0).

### Fixed
- `browser_fill` uploads to a hidden file input, as on Odoo. Target the input by selector (`input[type=file]`), its label, or the visible upload button, with absolute paths. No page fetch and no Chrome "Local network access" prompt is involved. The safety policy treats such a fill as an upload. Extension reload needed.
- With safety mode on, click, type and fill on an element failed in real pages: the classifier used patterns that Chrome does not send with the page function. Extension reload needed.
- A focused Enter inside a closed shadow root no longer fails `SAFETY_TARGET_CHANGED`.
- `browser_wait` ends with its own `TIMEOUT` inside the tool timeout on a frozen page, and a cancel stops it at once.
- An oversized `browser_evaluate` object result is cut in the page, so it no longer crosses the debugger in full.
- A tab lock no longer outlives its session when a release was lost while the extension was disconnected: the daemon sends its live sessions on each connect and the extension frees the others. A failed read of the stored lock state fails tool calls with `STATE_UNAVAILABLE` until a read succeeds, instead of starting empty. A late successful read keeps what happened meanwhile.
- A socket that never proved itself can no longer fail agents' calls during a reconnect. A connection that never answers the handshake is reported as such, with the reload hint, not as an older extension.
- Calls on a backed-up extension socket (over 4 MiB buffered) fail `BROWSER_BUSY` instead of queueing. An IPC client that sends no hello within 10 s is disconnected.
- A daemon or vault lock is taken over only once when stale, and a reused pid no longer blocks the daemon from starting. `npm run daemon:stop` keeps a live or starting daemon's lock, and `status` and `stop` report a missing build instead of "not running".
- `browser_batch` says a write step cut by the batch budget may have completed.
- A failed vault action reports its own reason (`DOCUMENT_CHANGED`, `ORIGIN_MISMATCH`, `VAULT_PAGE_UNRESPONSIVE`, `VAULT_ORIGIN_UNSUPPORTED`) instead of claiming the page has no password field.
- The popup says the daemon rejected the enrollment secret instead of "daemon not reachable".

## 3.0.7

### Added
- `browser_vault` gets private credential help for the current site. A call carries only an action (`status`, `list`, `fill`, `save_login`, `unlock`), a tab id and an opaque account handle: passwords are typed in the extension's **Open vault** page and never reach the tool call, its result or the daemon's log. A `fill` writes one saved password once and never submits the page.
- Accounts are kept per browser in an AES-256-GCM encrypted store whose key is a separate file with owner-only permissions. The Open vault page covers unlock, review, replacing and removing accounts, session grants, protected local recovery snapshots and restore. A recovery snapshot holds both the encrypted accounts and the key, so anyone with a copy can recover the accounts; keep that folder private. This is local app access, not encryption against another process running as the same OS user.
- A document that took a fill stays marked as protected after it, across worker and daemon reconnects, until the vault is locked or the tab is closed. While a protected or uncertain recovery state is live, profile-wide evaluation, mocks, raw logs and screenshots are blocked, and text and interaction results are redacted. A fill that cannot be proven safe fails `VAULT_OUTCOME_UNKNOWN` and leaves the document marked for recovery instead of guessing.
- No browser tool can read, click in or navigate the private vault page, and its tab is not listed as an ordinary tab. Extension reload needed.
- `browser_click`, `browser_type` and `browser_fill` accept optional `expect` postconditions and `observe: "diff"`; each returns a structured action receipt while keeping its existing text output. `browser_batch` collects receipts for those steps.
- `browser_safety` configures optional per-MCP-session allow/ask/block rules for recognized submit, delete and upload actions. `ask` uses client elicitation and fails closed if confirmation is unavailable.
- Element targets accept `{ role, name, nth? }` alongside the existing string locators. Names match exactly, and `nth` is zero-based.

### Changed
- `browser_tabs list` lists the user's other tabs (not focused, not owned by any session) as `[other]` lines with title and address. Before, they were counted as `+N other tabs`. Tabs that another session owns or drives are still only counted, in `+N tabs used by other agents`.

## 3.0.6

### Fixed
- `text=` matched a substring of an accessible name (an aria-label such as `Like, thumbs up` on a send-like icon button) and clicked it, so a click could send a message. It now matches only shown text: a containing match needs the words in the text that shows, and an accessible name counts only when it equals the words. Extension reload needed.

## 3.0.5

### Changed
- `browser_logs` lists the network requests of the current page only: the requests since the tab's last top-level load. Before, every call sent the tab's whole history again (up to 200 requests), although the agent already had what it read. Requests of earlier pages are counted in one line, `… N from earlier pages not shown (all: true lists them)`. Two new parameters:
  - `since: "r42"` lists only the requests after `r42`, so a later call sends only what is new.
  - `all: true` lists earlier pages too.

  `since` and `all` apply to the network list only, and not with `requestId`.

### Fixed
- A click, hover or key that the page never got was reported as done. Chrome shows its own dialog over a tab after a login with a password found in a data breach ("Change your password"). Permission prompts do the same. While it is open, the page gets none of the debugger's mouse and key input, but the input itself does not fail. Each input is now checked when it arrives, and one the page never got fails `INPUT_BLOCKED`, which says to close the dialog or use a new tab. Playwright does not meet this, because its fresh profile has no breach check.
- `browser_type` and `browser_fill` into a read-only field said `typed`. They now fail `ELEMENT_READONLY`, and nothing is typed.
- `browser_type` with text that left the field unchanged said `typed`. This happens when the page refuses the text, or the field is already at its `maxlength`. It now fails `VALUE_NOT_SET`, with the value the field kept, and its `maxlength` when it is full.
- An empty password field read `value: ••••`, so it looked filled. It now reads `value: ""`. `browser_fill` shows `kept ""` the same way.
- `text=` matched text that the page hides inside an element, for example a closed submenu or a `display: none` caption. Only text that is shown counts now. Open tabs get the new matching on their next call.
- A click on a link to a file said only `clicked`. When the click starts a page load, the call now waits up to 2 s for its response. A file adds `download: true (file <name>); Chrome saves it to the Downloads folder, the tab did not navigate` and a `download` field. A navigation slower than the 300 ms check is reported as `navigated:`.
- `browser_emulate` with `geolocation` said nothing when the site may not read the location, and the page's request then waited on Chrome's prompt or failed. The result now says `geolocation permission: not decided for this site` or `blocked for this site`, with a `permission` field. Only the user can allow it.
- An MCP client reconnected to the daemon once only. After a second `npm run daemon:restart`, every call of a client that had used its reconnect failed `NOT_CONNECTED: Not connected to daemon` until its MCP host restarted it (5 clients, 3 sessions back). A client now reconnects after every drop. Tries back off from 0.25 s to 5 s, up to 8 tries; then the next tool call tries again. A call made while the client reconnects waits up to 10 s for it, instead of failing at once. A client starts a daemon at most 3 times a minute: one that cannot stay up is not restarted in a loop, and calls then fail `NOT_CONNECTED: Not connected to daemon: the daemon was started 3 times in 60 s and did not stay up; see <path>/daemon.log`.
- During a restart, each client that found no daemon started one, and each but the first died with `Fatal: Error: Browser Controller daemon lock is held by live process <pid>` and a full stack. `~/.browser-controller/daemon.log` reached 228 MB. Now:
  - A client waits for a daemon whose `daemon.lock` names a live PID, instead of starting another.
  - A daemon that loses the lock writes one line (`… lock is held by live process <pid>; this daemon exits and clients use that one`) and exits with code 0. Its client connects to the first daemon.
  - A daemon that read the lock while the first one was still writing it took it as stale and removed it, so two daemons ran on one lock. A lock younger than 5 s that cannot be read now counts as held.
  - `daemon.log` larger than 5 MB moves to `daemon.log.1` before a daemon starts, from a client or from `npm run daemon:start`. One old copy is kept.
- The popup's ✕ on an agent that is still running: the agent connects again, as a new session. Before, this happened the first time only.
- A tab id that no longer named a tab failed `INTERNAL_ERROR: Tab 566237764 not found, call browser_tabs list first.`. A tab that `browser_navigate` replaced (a frozen tab) now fails `TAB_REPLACED` and names the new tab id; a tab that is gone fails `TAB_NOT_FOUND`. A tab that Chrome replaces (`chrome.tabs.onReplaced`: a discarded or prerendered tab) passes the session's lock and control to the new tab, as a frozen-tab replacement already did. The replacement map is in memory: after a worker restart an old id fails `TAB_NOT_FOUND`.

### Documented
- The console list has the page's own console calls and errors. Messages that Chrome writes itself (`Failed to load resource`, CSP and deprecation warnings) are not in it; a failed load shows in the network list.

## 3.0.4

### Fixed
- `browser_type` into a same-origin iframe editor (TinyMCE) said `typed` but nothing changed. A frame that does not have the focus still has an active element (its `<body>`), and that counted as focused, so no click focused the editor. Focus is now read from the top document. Real Chrome, `/tinymce` on the-internet: the text is in the editor.
- `browser_click` on a target that moves:
  - A target already in full view is no longer scrolled. A scroll runs the page's scroll handlers, and a menu that follows the scroll moved away from the point that had just been measured.
  - After a scroll, or while a CSS animation or transition runs on the target or an element around it (a dialog that grows into place), the target is measured again until it holds still (up to 1 s).
  - A press that lands on another element now fails `CLICK_MISSED` and names that element. Before, the result said `clicked`.
  - Real Chrome: on `/floating_menu`, scroll 1500 px and click `News` now reaches `#news` (before: nothing happened). The `/entry_ad` dialog closes while its `popin` animation runs.
- `browser_type` with a `target` that is a slider, checkbox, radio, select, button or link that does not have the focus: the click that focused it also changed it. It moved a slider to its centre and toggled a checkbox. Such controls are now focused without a click. Real Chrome: a slider at 4.5 takes `ArrowLeft` and reads 4; `Space` toggles a checkbox once.
- `browser_evaluate` with several statements and no `return` gave `undefined` with no hint. The description now says statements need `return`, and such a result carries a `note:` that shows how.
- `browser_navigate` with `snapshot: true` on a page of frames showed only the frame that loaded first. Navigation now waits up to 3 s for same-origin child frames to load. On `/nested_frames` the snapshot has LEFT, MIDDLE, RIGHT and BOTTOM.
- `browser_scroll` with `dy` right after a navigation in a background tab could fail `NOT_SCROLLABLE`, because the wheel had not started yet. When the page has room to scroll, the scroll now waits up to 1.5 s for the wheel to start. This was seen once and not reproduced; the fix follows the code.
- A tab that one of the agent's tabs opened (a `target="_blank"` link, `window.open`) was listed as `[user, focused]` and took the focus from the user. It now belongs to the agent (`[own]`), and the tab the user was on is made active again, unless the user was looking at the tab that opened it. The opener comes from `webNavigation`, because Chrome's `openerTabId` names the active tab when the opener is in the background. This adds the `webNavigation` permission. Chrome words its warning like the `tabs` permission already does ("Read your browsing history"), so no new prompt appears. Reload the unpacked extension at `chrome://extensions`.
- Key combos sent only the main key. Each modifier now gets its own keydown and keyup, held around the key as a person holds it. On `/key_presses`, `Shift+a` reports `SHIFT` then `A`.
- A target whose own box its content collapses failed `ELEMENT_HIDDEN`. Examples: a list of floats (0 px high), or a column squeezed to 0 px wide with its text overflowing it. A box that does not clip its overflow is now visible when a child element or its own text is. Real Chrome: `ul` on `/disappearing_elements`, `#sibling-50.3` on `/large`.
- `ELEMENT_DISABLED` from `browser_type` said `nothing was clicked`. It now says `nothing was typed`. A failing `browser_batch` step no longer reads `.;` before `N skipped`.

## 3.0.3

### Added
- `scripts/pages/drag-and-drop.html`: a page that judges five drags by itself (a card onto a column that accepts it, a card onto one that refuses it, a sortable list, a link onto a drop zone, a plain mouse drag). Results are in a table, in `5 of 5 passed`, and in `window.dndResults`. A wrong drag reads `FAIL: <why>`, so the page cannot pass a drag that did not happen.
- `npm run smoke:real-chrome` runs those five drags in your own Chrome and names the platform (`drag and drop ok: 5 of 5 (win32)`). HTML5 drag and drop depends on the operating system: this is the check to run on Windows and macOS.

### Fixed
- `npm run smoke:real-chrome` on Windows: it looked for the daemon at a Unix socket path; it now uses the named pipe the daemon listens on (`\\.\pipe\browser-controller`). It also reads the daemon's folder from `BC_STATE_DIR` when that is set.
- `npm run smoke:real-chrome` never exited after `PASS` when your daemon was already running: it restarted the daemon as its own child and waited on it (Ctrl+C then stopped the daemon too). The restarted daemon now runs on its own and keeps running after the test.

## 3.0.2

### Fixed
- `browser_click` `dragTo` on an HTML5 drag source (`draggable="true"`, a link, an image). Chrome hands such a drag to the operating system's drag loop, which follows the real mouse and not the debugger's; on Windows and macOS it ended at once, with no drop. Drags are now intercepted: Chrome gives the drag's data back (`Input.setInterceptDrags`), and the rest of the gesture is sent as `dragenter`, `dragover` and `drop` at the same points. The source still gets `dragend`, a target that does not accept the drop gets none, and the result says `html5:`. A plain mouse drag is unchanged. Checked in a real Chrome, headless and with a window (Linux): a card dropped on a column, a sortable list, a link onto a drop zone, a refused drop, then a plain drag and a click. Windows and macOS were not available to test.
- `browser_scroll` with `dy`/`dx` in a tab that had been in the background a few seconds said `NOT_SCROLLABLE: nothing moved` although the page did scroll (the wheel waited for the tab's next frame, about a second). The tab now draws frames while the wheel settles: 395 ms and the right position, in a tab hidden for 16 s.

## 3.0.1

### Fixed
- `browser_navigate` in a background tab (every tab it opens without `tabId`) took about 1 s even for a small page. Chrome runs a hidden page's timers at most once a second, and the 200 ms quiet-DOM wait ran on a page timer. Its clock now runs in the extension; the page only records when its DOM last changed. In a real Chrome a small page in a background tab went from 1,000 ms to 240 ms, the same as in a visible tab.
- `browser_click` `dragTo` in a background tab took 1.4 to 9.5 s and could fail `TIMEOUT` after the drag had run. Chrome holds each mouse move of a hidden tab until its next frame, about one a second once the tab has been hidden a few seconds. A small screencast now keeps the tab drawing frames while the drag runs: 0.5 s per drag in a tab hidden for 16 s, every move delivered.
- `browser_click` `dragTo` said `dragged` when the page never got the mouse release. A drag over text leaves that text selected, and a press on selected text starts Chrome's own text drag, which ends without a `mouseup`. Any text selection is now cleared before the press.

## 3.0.0

### Breaking
- The server exposes 17 tools (was 35 + `browser_tools`). Removed tools no longer exist; use the mapping below.
- Element parameters (`ref`, `selector`, `x`/`y`) are one `target` string: `e12` (a ref from `browser_snapshot`), `text=Sign in`, `x,y` (viewport CSS px) or a CSS selector.
- Failures are `isError` results whose text is `CODE: message`. Reads return plain text lines, not JSON.
- Tab ownership is implicit: a tab that `browser_navigate` opens without `tabId` belongs to that session. Another session's call on it fails with `TAB_LOCKED`. There are no lock or unlock calls.
- The blue shield shows only while a tool call runs on a tab. A tab a session owns no longer keeps the frame between calls, so the user's input on it is not blocked then.
- Input is always trusted CDP input. If the debugger cannot attach, input fails with `DEBUGGER_UNAVAILABLE`; there is no synthetic-event fallback.
- Progressive mode (`BROWSER_CONTROLLER_PROGRESSIVE`) is removed; every tool is listed.
- Update the MCP clients, the daemon and the extension together. Every peer must send an explicit `protocolVersion` and the `tools-v3` capability before any tool call is routed. There is no legacy window: a pre-3.0 peer is refused. After you pull 3.0, stop the old daemon, restart your MCP clients so the 3.0 daemon starts, and reload the extension. The refusal texts are:
  - A 3.0 MCP client meets a running 2.x daemon: `The running Browser Controller daemon is older than 3.0: stop it (npm run daemon:stop, or end the pid in its daemon.lock), then restart your MCP client so the 3.0 daemon starts.`
  - A 2.x MCP client meets a 3.0 daemon: `This MCP client is older than 3.0: restart your MCP client so it starts the 3.0 client.`
  - A 3.0 extension meets a 2.x daemon: `The Browser Controller daemon is older than 3.0: restart your MCP client so it starts the 3.0 daemon.`
  - A 2.x extension meets a 3.0 daemon: `The Browser Controller extension is older than 3.0: reload it at chrome://extensions.`
- The `?token=` query on the WebSocket upgrade is removed. The token travels only in the `bc-auth.<token>` WebSocket subprotocol.
- Unknown parameters fail `INVALID_ARGUMENT: unknown parameter <name>`. A removed 2.x name gets a short hint, for example `unknown parameter ref (use target with the ref from browser_snapshot)`.
- The extension no longer requests the `declarativeNetRequest` and `declarativeNetRequestFeedback` permissions.

| 2.x | 3.0 |
|---|---|
| `browser_find` | `browser_snapshot {query}` |
| `browser_observe`, `browser_act` | `browser_snapshot` + `browser_click` / `browser_type` / `browser_fill` |
| `browser_click_text` | `browser_click {target: "text=…"}` |
| `browser_hover` | `browser_click {hover: true}` |
| `browser_drag` | `browser_click {dragTo}` |
| `browser_press_key` | `browser_type {key}` |
| `browser_select`, `browser_fill_form`, `browser_upload_file` | `browser_fill` |
| `browser_run_action` | `browser_evaluate` |
| `browser_shortcuts` | `browser_batch` |
| `browser_resize_window` | `browser_emulate {viewport}` |
| `browser_list_browsers`, `browser_select_browser` | `browser_tabs {browser}` |
| `browser_console`, `browser_network` | `browser_logs` |
| `browser_intercept` | `browser_mock` (tab-scoped; no global, DNR, log rules or HAR) |
| `browser_gif`, `browser_webmcp_list`, `browser_webmcp_call`, `browser_tools` | removed |
| `ref` / `selector` / `x`,`y` params | `target` |
| `browser_tabs` create / reload / lock / unlock | `browser_navigate` (no tabId / `url: "reload"`); ownership is implicit |
| `browser_handle_dialog {action}` | `{accept, promptText}` |

### Added
- `browser_fill`: up to 50 fields in one call. Text, select (by value, else label), checkbox and radio (boolean), and file inputs (absolute paths, checked before anything is sent: `FILE_NOT_FOUND`).
- `browser_fill` also sets date, time, datetime-local, month, week, colour and range inputs (the whole value, as the picker sets it; a rejected value fails `VALUE_NOT_SET`), and elements with role `checkbox`, `radio` or `switch` (boolean; an unchanged `aria-checked` fails `VALUE_NOT_SET`). A value may be a number.
- `browser_type` `key` takes several keys in order, separated by spaces (`ArrowDown ArrowDown Enter`). Every name is checked before anything is sent.
- `browser_logs`: console (with uncaught errors and stacks) and network in one tool. `requestId` reads one request; `bodies` adds response bodies.
- `browser_mock`: per-tab response rules (`block`, or `status`, `body`, `headers`). `rules` replaces the set; listing shows hit counts.
- `browser_navigate`: `url` may be `back`, `forward` or `reload` (these need `tabId`); `snapshot: true` appends a snapshot.
- `browser_tabs` `browser` parameter: picks the Chrome profile for the session. With several profiles connected, `list` shows them first.
- `browser_emulate` `viewport`: sets the page viewport without resizing the window.
- `browser_snapshot` `query`: the elements that hold every word of the query in their role, name or value (whole-word matches first, else substring), with their ancestor lines. `save button` finds `button "Save draft"`.
- `browser_fill` refuses hidden and credential file paths before anything is sent (`FILE_NOT_ALLOWED`). A field that keeps its old value fails `VALUE_NOT_SET`, and input on a tab with an open dialog fails `DIALOG_OPEN`.
- Named failure codes `RATE_LIMITED`, `NOT_CONNECTED`, `INSPECT_FAILED`, `NOT_FOUND` and `INTERNAL_ERROR`. A failure with no code of its own reads `INTERNAL_ERROR`. The README lists the codes.

### Changed
- `browser_click`: `hover: true` only moves; `dragTo` drags to a second target. The result adds `navigated:` or `dialog:` when either happens within 300 ms of the press.
- `browser_type`: `target` is optional (default: the focused element). A `key` alone goes to whatever has focus. `submit` presses Enter last.
- `browser_wait`: exactly one of `target`, `url`, `ms`. `ms` longer than `timeout` fails `INVALID_ARGUMENT`. A `url` with `*` is a glob over the whole URL; otherwise a substring.
- `browser_evaluate`: statement bodies run as an async function body (use `return`). Default `timeout` 5000 ms (min 1000, max 30000). Falls back to `chrome.scripting` (`via: scripting`) when the debugger cannot attach.
- `browser_handle_dialog`: `accept` (boolean) and `promptText` replace `action`.
- `browser_snapshot`: `maxChars` default 8000, max 50000; refs past the cut are not issued.
- `browser_screenshot`: JPEG, longest side at most 1568 px. Background tabs are captured over CDP without activating them.
- `browser_batch`: up to 50 steps, any tool except `browser_batch`. Its `tabId` fills steps that omit it. A failure reports `step i/n <tool>: CODE: message; k skipped`.
- Refs are `e<n>`, stable per element for the life of the page. A re-rendered element is found again by its snapshot description, and the result adds a `note:` line. `REF_GONE` means take a new `browser_snapshot`.
- Tool definitions are shorter. The 17 `tools/list` definitions are 11,050 characters of JSON: 2,630 tokens, plus 260 for the server instructions (2,890 in all, o200k), down from 7,406 in 2.8.0.
- `browser_navigate` waits for the new page's DOM to be ready, then until the DOM has had no change for 200 ms (1 s at most). It no longer waits for images and other subresources, and the fixed 500 ms pause is gone. In a real Chrome, a plain local page went from 520 ms to 220 ms (median of 5), and a page with a 2 s image from 2,526 ms to 309 ms. The landed URL, `status`, `NAVIGATION_FAILED` and the 204 and download results are unchanged.
- A JavaScript dialog no longer stalls page reads: snapshot, text, wait, scroll, screenshot, inspect_element and evaluate fail `DIALOG_OPEN` at once on a tab with an open dialog (before, they waited about 8 s and failed `TAB_WEDGED`). Any other result on such a tab gets a `dialog:` line.
- `browser_evaluate` with a script that opens a dialog returns at once with a `dialog:` line; the script stays paused until `browser_handle_dialog` answers it (before, it waited for the whole timeout).
- While the daemon is down, the extension checks its `/status` address before it opens the WebSocket, so `chrome://extensions` no longer fills with `ERR_CONNECTION_REFUSED` errors. The check sends no token or secret.
- Shared conventions (targets, errors, input, page data) are sent once in the server instructions.
- `browser_tabs list`: tabs of other sessions are not listed. They are counted in one line, `+N tabs used by other agents`.
- Mock rules, emulation overrides and response-body capture end with the session that set them: they are cleared when that session disconnects, and a closed tab forgets them. A disconnect never clears another session's settings.
- `browser_evaluate` refuses a source that closes its wrapper early before it runs (`SCRIPT_ERROR: … nothing was run`).
- `browser_emulate` `reset: true` clears every override and reports each one (`cleared:` and one line per override), or `no overrides`.
- `browser_screenshot` on a frozen tab fails `TAB_WEDGED` after 8 s instead of hanging.
- `browser_emulate` `geolocation`: the tab's debugger cannot grant the geolocation permission. The page reads the emulated position only when the site already has geolocation allowed in Chrome.

### Removed
- Tools: `browser_find`, `browser_observe`, `browser_act`, `browser_click_text`, `browser_hover`, `browser_drag`, `browser_press_key`, `browser_select`, `browser_fill_form`, `browser_upload_file`, `browser_run_action`, `browser_shortcuts`, `browser_gif`, `browser_resize_window`, `browser_list_browsers`, `browser_select_browser`, `browser_webmcp_list`, `browser_webmcp_call`, `browser_console`, `browser_network`, `browser_intercept`, `browser_tools`.
- Progressive mode and `BROWSER_CONTROLLER_PROGRESSIVE`.
- WebMCP support, GIF recording, saved shortcuts.
- Global and declarative net-request rules, HAR export and capture ledger.
- `npm run smoke:webmcp` and its script.
- Explicit tab locks (`lock`, `unlock`, `create`, `reload` on `browser_tabs`).
- Synthetic input (`trusted: false`), and the screenshot options `fullPage`, `scale`, `format`, `quality`, `maxWidth`.
- `browser:true` on logs (Chrome-reported messages and DevTools Issues).
- `source: "native"` snapshots.
- Element refs in formats other than `e<n>`.
- Response fields `freshRefs`, `via: "fallback"`, `isNew` and `refsMayBeStale`.

## 2.7.0

### Added
- `browser_inspect_element`: computed styles, the CSS rules that match (with file:line and overridden declarations), and event listeners of one element.
- `browser_network captureBodies: true`: keeps response bodies of document/XHR/fetch requests; `requestId` then returns `responseBody` (credentials in JSON redacted, binary and >5 MB skipped).
- `browser_intercept` mock rules: the page really receives the mocked status, body and headers (CORS preflights answered).
- `browser_observe maxChars` (default 20 000): caps the element list and says `truncated: true`.

### Changed
- `browser_console` reads the page's console from Chrome through the debugger. It now includes uncaught errors and promise rejections with their stack, and starts empty on each new page. It covers the current page from its load, up to 200 entries; console output of cross-origin iframes is not included.
- The extension no longer injects any script into the pages you browse. Before, it wrapped every page's `console`, so a site's own `console.error` (for example GitHub's "Error reading query stream") showed up as an error of the extension at `console-main.js:32`. After updating, reload tabs that were open before, since they still hold the old wrapper.
- Tool descriptions are shorter (the full tool list is about 7,100 tokens). In progressive mode `browser_tools list` returns names and summaries only; per-tool guidance comes with `search` and `details`.
- `browser_observe` results are leaner (no default-valued fields, rounded boxes).
