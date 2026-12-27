## FAQ

<details>
<summary>Does it work with my logged-in sessions?</summary>

That's the whole point. The extension runs inside your actual Chrome — same cookies, same sessions, same local storage. No re-authentication needed.

</details>

<details>
<summary>Does it send data anywhere?</summary>

Browser Controller itself sends nothing anywhere: the daemon and extension talk over localhost (IPC socket + WebSocket), with no analytics, telemetry, or cloud component. Page content is returned to your MCP client — what that client or its model provider does with it is outside Browser Controller's boundary, as with any MCP tool. See [SECURITY.md](../SECURITY.md) for the threat model, auth design, and the first-contact window.

</details>

<details>
<summary>Which AI clients work?</summary>

Any MCP-compatible client. Cursor, Claude Desktop, Claude Code, Windsurf, Cline, and anything else that speaks the MCP protocol. Several of them can run at once against the same daemon.

</details>

<details>
<summary>Can two agents really work at the same time without breaking each other?</summary>

Yes. Each agent connects to the shared daemon, gets its own `sessionId`, and targets a specific `tabId`. Actions on the same tab serialize through a per-tab mutex; actions on different tabs run in parallel. A tab that one session opens with `browser_navigate` is owned by that session: another session's call on it fails at once with `TAB_LOCKED` until the tab closes.

</details>

<details>
<summary>What if the agent acts on the wrong tab?</summary>

It can't — not silently. Every page tool requires a `tabId`, and if it's missing you get a clear `tabId is required` error. The agent can never accidentally act on the tab you happen to be looking at. `browser_navigate` without a `tabId` opens a new background tab for the session rather than acting on the active one.

</details>

<details>
<summary>Why are there two secrets (enrollment + token)?</summary>

Without them, any local process on your machine could open a WebSocket to port 7225 and drive your authenticated browser sessions (your bank, your email, your company SSO). The enrollment secret pairs the extension with the daemon out-of-band, before any WebSocket exists — delivered by the local pairing helper (`npm run setup:pairing`) or pasted by hand; the auth token, which the extension then fetches with it, authenticates every connection. Both live in `~/.browser-controller/` with mode `0600`.

</details>

<details>
<summary>How is this different from Playwright MCP or browser-use?</summary>

They drive a browser or profile the tool launches or attaches to; persistent profiles and attach modes can carry sessions after setup, but it is still another browser context to sign into and keep in sync — not the Chrome you already have open. This connects to the browser you already have open with everything already loaded.

</details>

---

