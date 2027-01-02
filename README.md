<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/wordmark-light.svg">
    <img src="assets/wordmark-light.svg" alt="Browser Controller" width="560">
  </picture>
</p>

<p align="center">
  <strong>Your AI agent wrote the code. Now let it verify the fix — in your real browser.</strong>
</p>

<p align="center">
  An MCP server + Chrome extension that gives AI agents eyes and hands in the browser you already have open:<br/>
  your tabs, your sessions, your logins, your SSO. No headless copy, no fresh profile, no replaying login flows for a robot.
</p>

<p align="center">
  <a href="https://github.com/compnew2006/browser-controller"><img src="https://img.shields.io/github/stars/compnew2006/browser-controller?style=flat&labelColor=1a1b27&color=667eea&logo=github" alt="GitHub stars" /></a>
  <a href="https://github.com/compnew2006/browser-controller/releases"><img src="https://img.shields.io/badge/version-3.5.2-667eea?style=flat&labelColor=1a1b27" alt="v3.5.2" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-764ba2?style=flat&labelColor=1a1b27" alt="License: MIT" /></a>
  <a href="https://github.com/compnew2006/browser-controller/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/compnew2006/browser-controller/ci.yml?branch=main&label=CI&style=flat&labelColor=1a1b27" alt="CI" /></a>
  <img src="https://img.shields.io/badge/node-22.18%2B%20%7C%2024.11%2B%20%7C%2026%2B-339933?style=flat&labelColor=1a1b27&logo=nodedotjs&logoColor=white" alt="Node 22.18+, 24.11+, or 26+" />
  <img src="https://img.shields.io/badge/MCP-28%20tools-6f42c1?style=flat&labelColor=1a1b27" alt="28 MCP tools" />
  <a href="https://glama.ai/mcp/servers/compnew2006/browser-controller"><img src="https://glama.ai/mcp/servers/compnew2006/browser-controller/badges/score.svg" alt="Browser Controller MCP server on Glama" /></a>
</p>

<p align="center">
  <a href="https://compnew2006.github.io/browser-controller/"><strong>Website</strong></a> ·
  <a href="docs/getting-started.md"><strong>Getting Started</strong></a> ·
  <a href="#quick-start"><strong>Quick Start</strong></a> ·
  <a href="docs/comparison.md"><strong>Comparison</strong></a> ·
  <a href="docs/tool-reference.md"><strong>Tool Reference</strong></a> ·
  <a href="docs/security-model.md"><strong>Security</strong></a> ·
  <a href="CHANGELOG.md"><strong>Changelog</strong></a>
</p>

---


<p align="center"><a href="https://compnew2006.github.io/browser-controller/"><img src="assets/demo.gif" alt="Demo: an AI agent verifies its own fix in a real logged-in Chrome tab, the user takes control for a 2FA code, presses Done, and the agent resumes" width="100%" /></a></p>

---
## The problem

Your agent ships a fix and says: *"Done — please verify."*

So you alt-tab to Chrome, navigate to the page, log in again, click through the flow, and hunt for the bug yourself. The agent wrote the code, but it cannot see the one place the code has to work: **your browser, with your real session.**

A separate automation browser doesn't close that gap by itself. Even with a persistent profile or an attach mode, it is another browser context to set up, sign into, and keep in sync — while the tab you actually care about (the admin panel behind corporate login, the CRM with your data, the checkout with your account) sits open in your Chrome.

**Browser Controller removes the alt-tab.** Any MCP-compatible agent — Cursor, Claude Desktop, Claude Code, Windsurf, Cline — drives the Chrome you already have open, tab by tab, with trusted input the page treats as a person's. When a step needs *you* (a 2FA code, a consent click, a captcha) and the input shield is on, you take the tab back with one click in an empty area, do your step while the agent is frozen out, press **Done**, and it continues. That handoff is a first-class part of the design, not an afterthought.

## See it in action

**The agent verifies its own fix**

> **You:** "The invoice total is wrong when a discount applies. Fix it and check it in the browser."
>
> The agent edits the code, opens your already-logged-in admin tab, snapshots the page, fills the invoice form, submits, reads the total, and reports: *"Total now reads 1,180.00 with the 10% discount — verified on the live page. No console errors from the page; the failing request from before returns 200."*
>
> You never left your editor. You never logged in for it.

**The human handoff**

> With *Block manual page input during agent control* enabled, the agent reaches a step-up authentication prompt. You click an empty area of the shielded page — control is yours, the click never reaches the page, and the agent can neither act on nor observe the tab. You enter the code, press **Done** on the notch, the shield is reinstalled, and the agent takes a fresh snapshot before continuing. A running task pauses as `paused-user-control` and resumes by itself after re-reading the page; an interrupted step is reconciled, never blindly replayed.

**Two agents, one browser, no collisions**

> Cursor drives tab 10 while Claude drives tab 11 through one shared local daemon. Page calls name their `tabId`; a tab one session opened belongs to that session, and another session's call on it fails at once with `TAB_LOCKED` instead of racing. Tabs another session opened are fenced off with `TAB_LOCKED`; an agent you want kept away from your own tabs can fence itself into isolated mode.

## Why not a headless browser?

Headless automation is excellent for CI and scraping, and modern browser MCPs can persist profiles or attach to a running Chrome. Browser Controller's bet is different: **the browser you already use is the product surface** — with tab ownership, a human handoff, and an authenticated local connection designed around several agents sharing it.

| | Browser Controller | Headless / separate-browser MCP tools |
|---|---|---|
| Browser | The Chrome you already have open, every connected profile | A browser or profile the tool launches or attaches to |
| Sessions, cookies, SSO | Already there — nothing to replay or sync | Persistent/attach modes can carry them, after setup |
| Human step (2FA, consent) | Built-in handoff: empty-area click, Done notch, agent frozen out (shield setting on) | You intervene in that browser window yourself |
| Multiple agents at once | Yes — shared daemon, per-tab ownership, `TAB_LOCKED` | Typically one driver per browser |
| Tab discipline | Page calls name a `tabId`; other sessions' tabs are fenced off | Usually one active page per driver |
| Local connection auth | Token + enrollment secret; no unauthenticated debug port | Debug-port attach modes are unauthenticated by design |
| Data flow | No cloud/telemetry component; page content returns to your MCP client (see [security model](docs/security-model.md)) | Depends on the tool and client |
| Setup | Build from source + load unpacked extension | Often one command |

If you need a disposable browser for tests, use a headless tool. If you need your agent to work where *you* work, this is built for that.

## What you get

**28 MCP tools** — 23 browser tools and 5 task tools — grouped by what they do for you:

### 👀 See the real page
Accessibility-tree snapshots with stable element refs (`e12`), visible text, JPEG screenshots (viewport, element, or region), element inspection (computed styles, matching CSS rules, listeners), console logs with stacks, and network requests (one request in detail, with redacted headers and a response body when capture was on). A snapshot too large for its budget keeps the head **and** the tail of the page — on a long chat, the newest message survives the cut.

### 🖱️ Act like a person
Clicks, hover, drag, typing, key combos, and wheel scroll go through trusted CDP input (`isTrusted`), with focus/Tab/`change` semantics; form filling handles up to 50 fields in one call — text, select, date/time, colour, range, checkbox, radio, switch, and file inputs. Gestures are verified on arrival: a click the page never got fails `INPUT_BLOCKED`, text the field rejected fails `VALUE_NOT_SET`, instead of a false success. A visible cursor glides to the target first — on by default during tasks, optional otherwise — so you can watch the agent work.

### 🤝 Hand control back and forth
While an agent drives a tab you see a shield frame. Turn on *Block manual page input during agent control* (off by default) and your input is blocked so you can't fight the agent by accident — and clicking an empty area takes the tab back for a login or verification step. The agent freezes before your input is released: no acting, no observing, not even console or network data from your window, and that exclusion survives an extension worker recycle. Press **Done** and it resumes from a fresh read of the page.

### 🧭 Verified tasks with evidence
The task layer turns a goal into a small verified plan — today that means navigating to a URL named in the goal (or listing tabs) and reading the page back, each step checked after it runs, with an evidence record of what was done and what proved it. Tasks pause instead of failing: for a login wall, for your answer to a question, or as `paused-user-control` while you hold the tab, then resume after re-reading the page. `browser_task_start / status / answer / cancel / resume` run in the background while you keep working. Honest scope: the public planner emits read-only steps; mutating work is done with the browser tools above, and the approval/prepare/reconcile machinery guards the steps a task does run.

### 🔐 Credentials without exposure
A per-profile vault encrypted with AES-256-GCM. The agent asks by opaque handle; passwords never pass through the tool call. You approve a site on a card page scripts cannot read (session approval, or always-allow if you choose it), and a fill never clicks Submit — though a site's own input handlers may submit on input, as they would for you.

### 🧪 Debug and simulate in place
Console-style JavaScript evaluation (top-level `await`, CSP does not block it over CDP), request mocking/blocking per tab, device emulation (viewport, offline/slow network, CPU throttling, geolocation, colour scheme, user agent), dialog handling, a print guard so `window.print()` can't hang a call, and batches of up to 50 calls in one round trip. Hypervisor and appliance consoles work too — there is a [field guide for ESXi guest consoles](docs/esxi-vm-console-automation.md).

### 🧠 Memory that respects its owner
Optional website memory and a per-profile site map (both **off by default**) let agents reuse how a site is laid out instead of rediscovering it — structural facts such as control names, masked paths, form shapes, and visit counts, never form values or credentials — and only with the owner's confirmation to enable.

### 🛡️ Guardrails, not vibes
Optional per-session safety rules (allow / ask / block submit, delete, upload by site), read-only and isolated session modes an agent can fence itself into, per-tab concurrency with ownership, honest `CODE: message` failures from one registry, per-tool timeouts, and no automatic retry of non-idempotent tools on timeout — the bridge never re-fires a click on its own.

## Proof, not promises

- **~3,300 automated tests** across 231 test files, run in CI on the minimum and latest Node 22, 24, and 26 releases, plus a Chromium smoke roundtrip in an isolated profile and CodeQL on every PR (OpenSSF Scorecard on main).
- **Architecture gates in CI**: layering boundaries and import cycles are proved from the real import graph; a wrong dependency fails the build.
- **MIT licensed**, TypeScript strict, no cloud component, no telemetry. Browser Controller itself has no cloud component: the daemon binds loopback only (`127.0.0.1`, port 7225 by default), and clients authenticate with a token plus an enrollment secret.

## Honest limits

Marketing that hides limits wastes your time, so here they are:

- **The extension loads unpacked.** Not on the Chrome Web Store yet: install the server from npm (or build from source), load the extension folder, pair once. Documented step by step below.
- **Chrome shows the yellow "being debugged" banner** while trusted input is attached. It detaches after about 30 s idle, unless an override, dialog, or capture keeps the session attached.
- **Pairing grants powerful, unsandboxed control.** A paired agent can read and change sensitive pages in your signed-in browser. Pair only clients you trust; the [security model](docs/security-model.md) explains the boundary.
- **An idle MCP client is not guaranteed to wake** when you press Done. The contract is the explicit `browser_wait {until:"user-done"}` wait and durable state, not a push notification.
- **Cross-origin iframes are listed as not readable**, and Chrome-protected pages (`chrome://`, the Web Store, DevTools) cannot be scripted.


## 🔐 The credential vault — passwords your agent never sees

Logins are where "real browser" gets sensitive, so credentials get their own vault:

- **AES-256-GCM encrypted, stored locally** per Chrome profile. Nothing leaves your machine.
- **The agent asks by opaque handle** — passwords never enter the tool call, the agent's context, or your chat.
- **You approve each site** on a card page scripts cannot read (session approval, or always-allow if you choose it).
- **A fill never clicks Submit**, and in the task layer the username shown in the form is checked before submit — wrong account pauses and asks you.

Honest limit: pairing still grants a trusted agent powerful, unsandboxed control of your signed-in browser. The vault keeps passwords out of the agent's hands; it does not sandbox the agent. See the [security model](docs/security-model.md).

## How it compares

| | Browser Controller | mcp-chrome | BrowserMCP | browser-tools-mcp |
|---|---|---|---|---|
| Local auth | Token + enrollment, loopback only | Endpoint reported unauthenticated | Pairing code + loopback | v2 bearer token (v1 RCE fixed) |
| Multi-agent tab ownership | ✅ `TAB_LOCKED` | — | — | — |
| Human handoff (2FA) | ✅ Done notch (shield on) | — | — | — |
| Task layer + evidence | ✅ | — | — | — |
| Credential vault | ✅ AES-256-GCM | — | — | — |
| Install | npm + unpacked ext. | npm + unpacked ext. | ✅ Chrome Web Store | npx + unpacked ext. |

They are far better known (thousands of stars each, checked 2026-12-27) and BrowserMCP is in the Web Store. The difference is the combination none of them document together: tab ownership, handoff, task evidence, and vault. Full dated comparison: [docs/comparison.md](docs/comparison.md).

**By the numbers — tokens, time, accuracy:**

- **~5,500 tokens** for the whole tool catalog: `tools/list` is 21,997 chars, hard-capped at 22,000 by a CI test (chars÷4 estimate). A small catalog that sits in context, not a per-action cost.
- **≤8,000 chars (~2,000 tokens est.) per snapshot** by default, head **and** tail kept when a page is longer — the newest message survives the cut. Page text caps at 20,000 chars.
- **Compact text receipts**, not screenshot-per-step: actions return a line of text (`brief: true` = first line only); screenshots are on demand.
- **50 calls, 1 round trip**: `browser_batch` runs up to 50 tool calls in one trip; form fill does 50 fields in one call. Separate calls on different tabs run in parallel; same tab serializes (batch steps themselves run in order).
- **Accuracy is verified, not assumed**: trusted CDP input (`isTrusted`), value read-back (`VALUE_NOT_SET` when a field rejects text), `INPUT_BLOCKED` when a click never lands, honest `CODE: message` failures, and a succeeded mutation is never replayed after a handoff.
- **600 calls/minute** measured rate limit (216-page sweep, 0 refusals in 3.9 min); **~3,300 tests / 231 files** in CI; 1 loopback daemon on port 7225; **0 passwords** in agent context.

**Measured head-to-head vs a production agent's live browser tool (2026-12-26).**
Same three interactive tasks, run in the same real Chrome on the same machine,
against Muse's live browser tool. Response sizes are characters returned to the
agent (a token proxy, not a token count); both sides had **0 miss elements**.

| Task | Browser Controller | Muse live browser |
|---|---|---|
| Open Library: search + open first result | 4 commands, ~2,451 chars; reached and opened the result, then the site's human-verification stopped it | ~11 steps; succeeded after moving to a cloud browser, redoing steps, ~7 min wait |
| DemoQA form fill (no submit) | 3 commands, ~987 chars, first-try success | 2 steps, then repeated after the browser move |
| DemoQA small modal open/read/close | 5 commands, ~1,125 chars, first-try success | 3 steps, then repeated after the browser move |
| Chrome Remote Desktop session check (2026-12-27): open a signed-in remote-desktop session in a new tab, wait 5 s, report title/state, close the test tab | 6 steps, **10.82 s** total (incl. session start + the 5 s wait), 3,883 chars returned, 0 miss steps; proved "connected, no PIN prompt" from the title/snapshot, but the desktop canvas text itself was unreadable | 6 steps, **<1 min** (~37 s dispatch-to-result), 0 miss steps; its screenshot read the sharing banner, remote tabs, and taskbar, small canvas text illegible; internal token use is not exposed, so no token figure is claimed |

An earlier extraction measurement the same day: targeted reads returned
**~800–1,000 chars** where fetching the full page text returned
**~13,000–14,000 chars** for the same answer. Credit where due: the agent's
tool cleared the human-verification by moving to its cloud browser — an escape
hatch Browser Controller deliberately does not have, because it never leaves
your browser. For work inside your own signed-in tabs, the measured cost per
task was lower here; for public sites with bot checks, the cloud fallback wins.
Method and caveats: [docs/comparison.md](docs/comparison.md#measured-head-to-head-2026-12-26).

Born from watching a production agent browse from *outside* (cloud browser, fresh profile, re-login everywhere) and porting its careful behaviors — prepare-before-click, username check, ask-don't-guess panels, visible cursor, takeover handoff — into the browser you already use. Detail: [docs/comparison.md](docs/comparison.md#born-from-watching-an-agent-browse).

## Quick Start

Node.js 22.18+/24.11+/26+ and Chrome/Chromium/Edge. No npm account needed — install straight from GitHub with `npx` (the extension still loads unpacked — not on the Chrome Web Store yet):

```bash
npx -y github:compnew2006/browser-controller setup   # prints the extension folder + pairing steps
```

The scoped npm package `@compnew2006/browser-controller` follows once the maintainer's npm account is set up; until then the GitHub path above is the supported install.

Or from source: `git clone https://github.com/compnew2006/browser-controller.git`, then `npm install && npm run build && npm run setup:pairing`.

1. Open `chrome://extensions`, enable **Developer mode**, **Load unpacked** → select the `extension/` folder, then **Reload** it after pairing. The dot turns green once your MCP client starts the daemon (next step).
2. Add the MCP server to your client (Cursor, Claude Desktop/Code, Windsurf, any MCP client), from a source checkout use `node` with the absolute path to `mcp-server/dist/index.js` instead:

```json
{
  "mcpServers": {
    "browser-controller": {
      "command": "npx",
      "args": ["-y", "github:compnew2006/browser-controller"]
    }
  }
}
```

Full walkthrough, pairing details and troubleshooting: [docs/getting-started.md](docs/getting-started.md).

## The handoff contract

With *Block manual page input during agent control* on, clicking an empty area of the shielded page hands the tab to you; the owning agent gets `USER_IN_CONTROL` and can neither act nor observe, other agents still get `TAB_LOCKED`. Press **Done** on the notch and the agent resumes from a fresh snapshot; agents wait with `browser_wait {until:"user-done"}`, and a running task pauses as `paused-user-control` and reconciles instead of replaying. Honest limit: an idle MCP client is not guaranteed to wake on Done — the explicit wait is the contract.

## Documentation

- 🌐 [Project website](https://compnew2006.github.io/browser-controller/)
- [Getting started](docs/getting-started.md) — install, pairing, client setup
- [Comparison](docs/comparison.md) — dated, with numbers
- [Usage](docs/usage.md) — workflow, targets, tab ownership, side panel, memory
- [Tool reference](docs/tool-reference.md) — all 28 tools
- [Task layer](docs/task-layer.md) · [Security model](docs/security-model.md) · [Configuration & timeouts](docs/configuration.md)
- [Architecture](docs/architecture.md) · [Development](docs/development.md) · [FAQ](docs/faq.md)
- [ESXi console field guide](docs/esxi-vm-console-automation.md) · [Changelog](CHANGELOG.md)

## Community

Questions, bug reports, and ideas are welcome — please open an issue before larger changes so the design can be discussed first. Security reports go through [SECURITY.md](SECURITY.md), never a public issue.

- 🐛 [Report a bug](https://github.com/compnew2006/browser-controller/issues/new)
- 💡 [Request a feature](https://github.com/compnew2006/browser-controller/issues/new)
- ⭐ Star the repo if Browser Controller saves you an alt-tab — it genuinely helps other agent builders find it.

<p align="center">
  <a href="https://github.com/compnew2006/browser-controller/graphs/contributors">
    <img src="https://contrib-circles.vercel.app/compnew2006/browser-controller?padding=16&borders=none&transparent=true" alt="Browser Controller contributors" />
  </a>
</p>

## Credit

README layout inspired by [React Bits](https://github.com/DavidHDev/react-bits). The browsing behaviors ported here — prepare-before-click, username check, ask-don't-guess, visible cursor, takeover handoff — were learned from watching a production agent browse; see [the comparison notes](docs/comparison.md#born-from-watching-an-agent-browse).

## License

MIT — see [LICENSE](LICENSE).
