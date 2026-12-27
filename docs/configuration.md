# Configuration, timeouts and migration

## Status and roadmap

Browser Controller is at **3.5.1** and actively developed. The tool inventory (28 tools), the tab-first model, and the user-control handoff are the current contract; the protocol refuses pre-3.0 peers with an actionable error instead of failing mysteriously. Next directions are driven by issues — mutating task plans on top of the verified task machinery are the known frontier, stated here so nobody buys the roadmap as a feature.

Known gaps, stated plainly: installation is from source (no Chrome Web Store or npm package yet), cross-origin iframes are not readable, and an idle MCP client cannot be woken on **Done** — agents wait explicitly. Issues and proposals are welcome; open an issue first for larger changes so the design conversation happens before the code.

## Migrating from 2.x

3.0 removes the tools below; the replacements are listed in [CHANGELOG.md](../CHANGELOG.md) with every other change.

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

Progressive mode (`BROWSER_CONTROLLER_PROGRESSIVE`) is removed; all tools are always listed.

---

## Timeouts and retries

Each tool declares its transport timeout next to its definition (`mcp-server/src/tools/`).

| Timeout | Tools |
|---------|-------|
| 5 s | `browser_handle_dialog` |
| 10 s | `browser_tabs`, `browser_click`, `browser_scroll`, `browser_emulate`, `browser_logs`, `browser_mock` |
| 15 s | `browser_snapshot`, `browser_text`, `browser_screenshot`, `browser_type`, `browser_inspect_element` |
| 20 s | `browser_navigate` |
| 30 s | `browser_fill` (a file set can take a while) |
| 35 s | `browser_evaluate` (always longer than its own `timeout`, up to 30 s) |
| 50 s (batch budget) | `browser_batch`: each step gets at most the time left in the budget |
| 55 s | `browser_wait` (its `timeout` is up to 50 s) |

Only the read-only tools are **retried on timeout**: `browser_snapshot`, `browser_text`, `browser_screenshot` and `browser_inspect_element`. Every other tool is never retried, so a click cannot fire twice.

---


## Configuration

| Env var | Default | What it does |
|---------|---------|-------------|
| `WS_PORT` | `7225` | WebSocket port the daemon uses for the extension connection |
| `MCP_AGENT_NAME` | (auto: IDE name) | Override the agent name shown in the popup (same as `--agent`) |
| `BROWSER_CONTROLLER_DAEMON_MODE` | `spawn` | `connect` (or `managed`): the MCP client only connects to a daemon that a supervisor runs; it never starts one. See `deploy/systemd/` |
| `BC_RATE_LIMIT_PER_MIN` | `600` | Calls per minute per client connection; `0` disables the limit. `BC_RATE_LIMIT_WINDOW_MS` (default `60000`) is the window it is spent in. |
| `BC_RECONNECT_WAIT_MS` | `15000` | Within 60 s of the daemon start or of an extension drop, how long a call waits for the extension before `NOT_CONNECTED` (otherwise 5 s); `0` keeps the 5 s wait |
| `BC_MAX_WS_MESSAGE_BYTES` | `1000000` | Largest extension frame; a bigger response fails that call with `RESPONSE_TOO_LARGE` |

### Daemon state files

The daemon keeps everything in `~/.browser-controller/` (Windows: `%USERPROFILE%\.browser-controller\`):

| File              | Purpose                                                                              |
| ----------------- | ------------------------------------------------------------------------------------ |
| `enrollment.json` | One-time pairing secret for the extension (mode `0600`)                              |
| `token.json`      | Auth token the extension must present on every WebSocket connection (mode `0600`)    |
| `daemon.sock`     | The IPC socket thin clients connect to (AF_UNIX on mac/linux; named pipe on Windows) |
| `daemon.json`     | Daemon metadata (pid, port, start time) — used to detect a running daemon            |
| `daemon.log`      | Daemon stdout/stderr when started by a client or `daemon:start`; past 5 MB it moves to `daemon.log.1` at the next start |

To fully reset: stop your MCP clients, delete the folder, and the next run recreates it with fresh secrets.

### Reliability

- The daemon is **auto-spawned** the first time any client runs and left running detached. A client that loses it reconnects, and starts it again when none is alive (see [Runtime lifecycle](getting-started.md#runtime-lifecycle-authoritative-daemon)).
- Connection drops use exponential backoff (1s → 30s), ping/pong health checks every 10s; a client that misses 3 pongs is evicted.
- Per-client rate limit of 600 calls/min (`BC_RATE_LIMIT_PER_MIN`) protects the browser from a runaway client loop: a refused call never reaches the extension, so it cannot freeze a page. Each step of a batch counts as one call.
- Per-tool timeouts (see [Timeouts and retries](configuration.md#timeouts-and-retries)), co-located with each tool's definition so they can't drift from the registry.
- **Idempotent read tools** (snapshot, text, screenshot, inspect_element) are retried on timeout; **every other tool** is never retried, so a click can't fire twice.
- A browser response over the WebSocket message limit fails that one call with `RESPONSE_TOO_LARGE`; the connection stays up.
- If another process already holds port 7225, the daemon refuses to start rather than killing a process it didn't spawn — it reports the conflict so you can resolve it deliberately.
- **A server-side failure carries a correlation id.** Request-scoped client, daemon and bridge logs share a `cid=…` field, so those lines can be followed together. Unrelated background logs need not carry it, and it is not sent to the extension. The scope prefixes (`[Bridge]`, `[browser-controller-daemon]`) and messages are unchanged.

### Protocol compatibility

After transport authentication, the daemon and the extension each send an explicit protocol version and their capabilities. A peer must advertise the `tools-v3` capability before any tool call is routed to it. There is no legacy window: a peer with no explicit protocol version, or without `tools-v3`, is from before 3.0 and is refused with a clear reason. The same check runs on the IPC socket between the MCP client and the daemon. An explicitly different protocol major is refused. Application-version differences are diagnostic only. Update the server, the daemon and the extension together; see [Updating an existing install](development.md#updating-an-existing-install).

<details>
<summary>Multiple Chrome profiles</summary>

Run two daemons on different ports by setting `WS_PORT` per client:

```json
{
  "mcpServers": {
    "browser-work": {
      "command": "node",
      "args": ["/path/to/browser-controller/mcp-server/dist/index.js"]
    },
    "browser-personal": {
      "command": "node",
      "args": ["/path/to/browser-controller/mcp-server/dist/index.js"],
      "env": { "WS_PORT": "9333" }
    }
  }
}
```

Update the port in each extension popup to match.

</details>

---

