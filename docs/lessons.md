# Engineering laws

Five rules this codebase learned the hard way. Each one cost a real defect, and
each one is now enforced by something that fails loudly instead of by a
reviewer's memory.

They are written as laws rather than as advice because each of them has a
mechanism behind it. A law without a mechanism is a wish.

| # | Law | Enforced by |
|---|---|---|
| 1 | If the same identifier appears in N places, a test must assert they agree. Aliases hide drift; delete them. | `tests/protocol-tool-names.test.ts` (the wire name is generated from the registry by `scripts/generate-tool-names.mjs`) |
| 2 | "Fail the call" must mean *cancel the work*, not *forget we asked*. If cleanup only updates bookkeeping, the side effect is still live. | one `AbortController` per call in `mcp-server/src/daemon.ts`; the close handler aborts it, the bridge honours it and stops retrying |
| 3 | A comment is a promise to the next reader. If the code does not do what the comment says, fix one of them — never ship the contradiction. | reviewed in `docs/audit/`; the extension's buffer docs state the in-memory-only behaviour instead of claiming persistence |
| 4 | Co-locate policy with the thing it describes. A parallel table is a license to forget. | idempotency and timeouts are derived from the tool registry in `mcp-server/src/tools/index.ts`, not kept in a second hand-maintained table |
| 5 | An extension's own decoration must not change what the page reports to anyone else. Hiding it from our own view is not enough — it must not alter the page's own attributes. | `tests/dom-fingerprint.test.ts` (the cursor keeps no id of its own — `expect(cursor.id).toBe('')` — the raw `[id]` fingerprint equals the neutral one, and `isExtensionNode` covers the marked element wherever it lives) and `tests/agent-cursor.test.ts` (the page finds the cursor by its `data-bc-cursor` marker, not by an id) |

## Where these came from

Each law is the residue of a defect that shipped and had to be fixed:

**2026-07-25 — tool-name drift silently disabled retry.** `find.ts` declared
`.name = 'browser_find'` while its handler called `bridge.callTool('find', …)`.
The extension's `dispatch()` papered over the difference with aliases, so
nothing errored and the drift was invisible. The idempotency-retry lookup
keyed on the `.name` form, so `isIdempotent('find')` was always false and
read-only tools never retried on timeout. The fix made each tool's
`callTool()` argument equal its `.name`, deleted the aliases, and added the
static drift-guard test.

**2026-07-25 — eviction orphaned non-idempotent actions.** The daemon's
`socket.on('close')` comment said "fail in-flight calls", but the body only
deleted the tracking entry, and reviewers trusted the comment. The underlying
`bridge.callTool` promise kept awaiting, so a click or a keystroke could fire in
the browser *after* the originating agent had been evicted as dead — a
correctness and safety bug. The fix introduced a per-call `AbortController`.

**2026-07-25 — a docstring promised persistence that was not implemented.** The
extension's background header claimed the console and network buffers were
"persisted to chrome.storage.session so they survive service-worker death".
`grep storage.session` returned zero hits: they were plain in-memory maps,
wiped on every service-worker recycle. The fix corrected the docstring rather
than inventing a write-heavy persistence layer, because the honest fix for a
comment that lies is to tell the truth.

**2026-07-25 — parallel config tables drifted from the registry.**
`IDEMPOTENT_TOOLS` and `TOOL_TIMEOUTS` lived in `daemon-config.ts` and
`bridge.ts`, apart from `allTools`, so adding a tool forced no decision about
its idempotency or its timeout. The set had drifted to include
`browser_console` and `browser_network`, which mutate state on `clear: true` —
a retry would have silently lost messages. The fix annotates each tool
definition and derives the lookups from the registry, so a new tool forces the
author to make the call.

**2026-12-05 — the agent cursor changed the page's id space.** The cursor was
injected with `id="__bc-agent-cursor"`. Every tool that reads the page
excluded it (`isExtensionNode`), so our own view looked right — but the page's
raw `[id]` set gained an entry the page never had, and an agent reading the
page's ids saw a change the page never made. On the 216-page sweep the raw
fingerprint changed 598 times against 447 neutral: 151 spurious changes on 96
pages. It was reproduced in real Chrome before the fix: after the first click
`__bc-agent-cursor` appeared in the `[id]` space, so `rawChanged` was true
while `neutralChanged` was false. The fix moved the marker to a data attribute
(`data-bc-cursor`) and left the cursor with no id at all; the exclusion filter
matches the marker as well as the id, so the cursor stays out of the tool's
view wherever it lives. After the fix the same 216 pages, measured again,
changed 457 times raw and 457 times neutral — zero spurious changes.

## Adding a law

When a defect teaches something that does not fit the five above, add it here
with the same shape: the trap, what reality turned out to be, the fix that
worked, the law, and the mechanism that now enforces it. A law without a
mechanism does not belong in this file.
