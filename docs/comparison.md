# How Browser Controller compares

Numbers checked 2026-12-27. Star counts are GitHub's, fetched that day; they measure
discovery, not capability — the tools below are far better known than this one, and
BrowserMCP is on the Chrome Web Store while Browser Controller still loads unpacked.

## Against other real-browser MCP tools

| | Browser Controller | [mcp-chrome](https://github.com/hangwin/mcp-chrome) | [BrowserMCP](https://github.com/BrowserMCP/mcp) | [browser-tools-mcp](https://github.com/AgentDeskAI/browser-tools-mcp) |
|---|---|---|---|---|
| GitHub stars (2026-12-27) | new | 12,601 | 7,549 | 7,350 |
| Install | npm + load unpacked extension | npm bridge + unpacked extension | Chrome Web Store + npx | npx + unpacked extension |
| Local connection auth | Token + enrollment secret, loopback only (`127.0.0.1:7225`) | Local endpoint reported unauthenticated (DNS-rebinding reports open) | — | v1 had a critical RCE, fixed in v2 |
| Open issues (2026-12-27) | — | 246; last push 2026-01-06 | 16 | 9 |
| Several agents, tab ownership | Yes — shared daemon, per-tab ownership, `TAB_LOCKED` | Not a documented feature | Not a documented feature | Not a documented feature |
| Human handoff (2FA) | Built in: empty-area click, Done notch, agent frozen out (shield setting on) | — | — | — |
| Task layer with evidence | Yes — verified steps, pause/resume, evidence record | — | — | — |
| Credential vault | AES-256-GCM local vault, per-site approval, fill never clicks Submit | — | — | — |
| Telemetry | No cloud/telemetry component | — | Telemetry questions raised on its Show HN thread | — |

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
- **Check the username before submit** — after a vault fill, verify the account
  shown in the form is the account you meant, and stop before submitting if not.
- **Ask, don't guess** — question and evidence panels pause the task for your
  answer instead of improvising through a login wall.
- **Visible cursor** — glides to its target during tasks so you can follow along.
- **Takeover handoff** — you grab the tab for the human step (2FA, consent),
  press **Done**, and the agent resumes from a fresh read, never replaying a
  step that already succeeded.

The agent browses from outside; Browser Controller browses from inside. They are
not competitors for the same job — the agent is the mind, this is the road into
your real browser.

## By the numbers — tokens, time, accuracy

Measured from this codebase; token figures are chars÷4 estimates, labeled as such.
Competitor token/time figures are not published in a comparable form, so none are
invented here.

- **Token cost of the catalog:** `tools/list` = 21,997 chars ≈ **5,500 tokens**,
  hard-capped at 22,000 chars by a CI test — paid once per session.
- **Token cost per look:** snapshot default cap **8,000 chars ≈ 2,000 tokens**,
  head and tail preserved on overflow; page text cap 20,000 chars. Actions return
  compact text receipts (`brief: true` = first line), screenshots only on demand —
  no image tokens burned per step.
- **Time:** `browser_batch` = up to **50 calls in 1 round trip**; form fill =
  50 fields in 1 call; actions on different tabs run in parallel, same tab
  serializes; settle waits return when the page stops changing, not on a fixed sleep.
- **Throughput:** 600 calls/minute per-client rate limit, measured on a 216-page
  sweep (0 refusals, 3.9 min).
- **Accuracy:** trusted CDP input (`isTrusted`); every gesture verified on arrival —
  `INPUT_BLOCKED`, `VALUE_NOT_SET`, `REF_GONE`, `TAB_LOCKED`, `USER_IN_CONTROL` are
  honest failures, not false successes; a succeeded mutation is never replayed
  after a human handoff; task steps carry evidence records.
- **Proof:** ~3,300 tests across 230 files, CI on min+latest Node 22/24/26,
  Chromium smoke, CodeQL; architecture gates fail the build on a wrong dependency.
- **0 passwords** ever enter agent context (vault fills by opaque handle).
