# How Browser Controller compares

Numbers checked 2026-12-27. Star counts are GitHub's, fetched that day; they measure
discovery, not capability — the tools below are far better known than this one, and
BrowserMCP is on the Chrome Web Store while Browser Controller still loads unpacked.

## Against other real-browser MCP tools

| | Browser Controller | [mcp-chrome](https://github.com/hangwin/mcp-chrome) | [BrowserMCP](https://github.com/BrowserMCP/mcp) | [browser-tools-mcp](https://github.com/AgentDeskAI/browser-tools-mcp) |
|---|---|---|---|---|
| GitHub stars (2026-12-27) | new | 12,601 | 7,549 | 7,350 |
| Install | npm + load unpacked extension | npm bridge + unpacked extension | Chrome Web Store + npx | npx + unpacked extension |
| Local connection auth | Token + enrollment secret, loopback only (`127.0.0.1:7225`) | Local endpoint reported unauthenticated (issues #400/#405 open) | Pairing code + loopback daemon (documented) | v2: bearer token + loopback (v1 had a critical RCE, fixed) |
| Open issues+PRs (2026-12-27) | — | 246; last push 2026-01-06 | 16 | 9 |
| Several agents, tab ownership | Yes — shared daemon, per-tab ownership, `TAB_LOCKED` | Not a documented feature | Not a documented feature | Not a documented feature |
| Human handoff (2FA) | Built in: empty-area click, Done notch, agent frozen out (shield setting on) | — | — | — |
| Task layer with evidence | Yes — verified steps, pause/resume, evidence record | — | — | — |
| Credential vault | AES-256-GCM local vault, per-site approval, fill never clicks Submit | — | — | — |
| Telemetry | No cloud/telemetry component | — | Anonymous analytics acknowledged Apr 2025; none found in current repo code | — |

"—" means not documented as a feature when checked, not proof of absence. Corrections
welcome by issue — this table is dated and will be updated.

The giants are a different category: [Playwright MCP](https://github.com/microsoft/playwright-mcp)
(41,495 stars) and [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)
(64,799 stars) drive a browser the tool launches or attaches to. If you need a
disposable browser for CI, use them. Browser Controller is for the browser you
already work in.

## Born from watching an agent browse

This project was shaped by studying how a production AI agent (Muse) browses —
cloud browser, fresh profile, no sessions, re-login for every site — and porting
the behaviors that made that browsing careful into a tool that runs in *your*
browser instead:

- **Prepare before click** — scroll the target into view, reveal hover menus, one
  honest retry, instead of clicking blind.
- **Check the username before submit** — in the task layer, after a login fill,
  verify the account shown in the form is the one you meant; a mismatch pauses and asks.
- **Ask, don't guess** — question and evidence panels pause the task for your
  answer instead of improvising through a login wall.
- **Visible cursor** — glides to its target during tasks so you can follow along.
- **Takeover handoff** — you grab the tab for the human step (2FA, consent),
  press **Done**, and the agent resumes from a fresh read, never replaying a
  step that already succeeded.

The agent browses from outside; Browser Controller browses from inside. They are
not competitors for the same job — the agent is the mind, this is the road into
your real browser.

## Measured head-to-head (2026-12-26)

Three interactive tasks run the same day in the same real Chrome on the same
machine: Browser Controller driven over SSH (each command carried ~3.5 s of SSH
overhead, included in its wall time) against Muse's live browser tool.
Response sizes are characters returned to the agent — a token proxy, not a
token count. Both sides had **0 miss elements** (no missing or wrongly clicked
element) across all three tasks.

| Task | Browser Controller | Muse live browser |
|---|---|---|
| Open Library: search "Pride and Prejudice", open first result | 4 commands, ~2,451 chars, 0 miss steps; reached and opened the first matching result, then the site's human-verification page stopped it | ~11 steps; succeeded, but the verification blocked in the user's browser, the tool moved to a cloud browser and redid the search/result steps there, ~7 min wait |
| DemoQA practice form: fill 4 fields, no submit | 3 commands, ~987 chars, first-try success, values verified by re-read | 2 steps originally, repeated once after the browser move because unsaved entries did not carry over |
| DemoQA small modal: open, read, close | 5 commands, ~1,125 chars, first-try success, close verified | 3 steps originally, repeated once after the browser move |

Earlier the same day, targeted extraction (read one fact / first table rows)
returned **~800–1,000 chars** through Browser Controller where fetching the
full page text returned **~13,000–14,000 chars** for the same answer — the
difference between asking the page a question and reading the whole page.

Fair credit: Muse's tool finished the Open Library task because it can leave
the user's browser for a cloud browser when a bot check blocks it. Browser
Controller has no such escape hatch by design — it works in your browser or
stops and says why. If your work is public sites with bot checks, that
fallback is a real advantage. If your work is your own signed-in tabs
(localhost admin panels, CRM, ERP), the measured per-task cost above is the
relevant number, and it favored staying in the real browser.

Caveats: one run per task, one machine, one day; character counts are a
proxy; the cloud-browser move makes the Muse side not purely "the same
browser" for tasks 2–3 repeats. Treat this as a dated measurement, not a
benchmark suite.

### Remote-desktop session check (2026-12-27)

One more identical task, both sides in the same signed-in Chrome profile on
the same Mac, neither in a cloud browser: open a Chrome Remote Desktop
session (a Windows server) in a new tab, wait ~5 s, report the page title
and visible state, enter no PIN, click nothing inside the desktop, close
only the test tab.

| Measure | Browser Controller (one MCP session) | Muse live browser (Chrome extension) |
|---|---|---|
| Wall time | **10.82 s** total, incl. 3.04 s session start (SSH) and the deliberate 5.24 s wait | **<1 min** by harness measure; ~37 s from dispatch to result |
| Steps | 6 task steps (+ initialize) | 6 reported steps |
| Returned size | 3,883 chars received, 1,119 sent (5,002 total ≈ 1,250 tokens, chars÷4 estimate) | ~1,600-char final report; the tool's internal token use is not exposed, so no token comparison is claimed |
| Miss steps | 0 in the measured run | 0 |
| Miss elements | The desktop is a canvas: `browser_text` returned a single icon character. The snapshot still proved title = the server name, state = connected, no PIN prompt | Small text inside the canvas was not fully legible, but the screenshot read the sharing banner, the remote Chrome tabs, and the Windows taskbar |
| Outcome | Connected, no PIN prompt, test tab closed, original sessions untouched | Account verified from the account button, connected, no PIN prompt, test tab closed |

Setup misses on the Browser Controller side, before the measured run, count
against it: `node` was not on the SSH session's PATH; `browser_batch` is an
MCP-server tool and is not reachable through the direct daemon driver;
profile selection is scoped to one MCP session, so separate driver commands
fall back to the default profile (the measured run therefore used one MCP
session, the normal way an agent drives it); SSH to the Mac dropped twice
during setup. The Muse run also benefited from the profile/device mapping
established during that setup.

Reading: for proving state inside a signed-in tab (connected? which title?
which buttons?) Browser Controller was faster with a small, countable
receipt. For seeing *inside* a canvas, the screenshot-based tool read more.
One run each, one machine, one day — a dated measurement, not a benchmark
suite.

## By the numbers — tokens, time, accuracy

Measured from this codebase; token figures are chars÷4 estimates, labeled as such.
Competitor token/time figures are not published in a comparable form, so none are
invented here.

- **Token cost of the catalog:** `tools/list` = 21,997 chars ≈ **5,500 tokens**,
  hard-capped at 22,000 chars by a CI test — a small catalog that sits in context.
- **Token cost per look:** snapshot default cap **8,000 chars ≈ 2,000 tokens**,
  head and tail preserved on overflow; page text cap 20,000 chars. Actions return
  compact text receipts (`brief: true` = first line), screenshots only on demand —
  no image tokens burned per step.
- **Time:** `browser_batch` = up to **50 calls in 1 round trip**; form fill =
  50 fields in 1 call; separate calls on different tabs run in parallel, same tab
  serializes (batch steps run in order); settle waits return when the page stops changing, not on a fixed sleep.
- **Throughput:** 600 calls/minute per-client rate limit, measured on a 216-page
  sweep (0 refusals, 3.9 min).
- **Accuracy:** trusted CDP input (`isTrusted`); every gesture verified on arrival —
  `INPUT_BLOCKED`, `VALUE_NOT_SET`, `REF_GONE`, `TAB_LOCKED`, `USER_IN_CONTROL` are
  honest failures, not false successes; a succeeded mutation is never replayed
  after a human handoff; task steps carry evidence records.
- **Proof:** ~3,300 tests across 231 files, CI on min+latest Node 22/24/26,
  Chromium smoke, CodeQL; architecture gates fail the build on a wrong dependency.
- **0 passwords** ever enter agent context (vault fills by opaque handle).
