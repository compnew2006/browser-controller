# Getting started

## Quick Start

Two parts: the **MCP server** (runs on your machine, talks to your AI agent) and the **Chrome extension** (sits in your browser, executes commands; it is not on the Chrome Web Store, so it loads unpacked).

**Prerequisites:** [Node.js](https://nodejs.org/) 22.18+ within the 22.x line, 24.11+ within the 24.x line, or 26+; and Chrome/Chromium/Edge. CI tests the minimum and latest releases of the 22, 24, and 26 lines. Later Node.js major versions are allowed by `engines` but are not covered by the current CI matrix.

### 1. Install the MCP server

Straight from GitHub with `npx` — no npm account needed:

```bash
npx -y github:compnew2006/browser-controller setup   # prints the extension folder + pairing steps
```

The scoped npm package `@compnew2006/browser-controller` follows once the maintainer's npm account is set up; until then the GitHub path above is the supported install.

Or from source:

```bash
git clone https://github.com/compnew2006/browser-controller.git
cd browser-controller
npm install
npm run build        # compiles TypeScript → mcp-server/dist/
```

### 2. Load the Chrome extension

1. Open `chrome://extensions` and enable **Developer mode** (toggle in the top right)
2. Click **Load unpacked** and select the extension folder printed by `browser-controller setup` (from source: the `extension/` folder in the clone)
3. Pin the Browser Controller icon to your toolbar

Gray dot = waiting for the daemon. Green = connected.

### 3. Add the MCP server to your client

Cursor: Settings → MCP → "Add new MCP server". Claude Desktop: edit `claude_desktop_config.json`. Windsurf: Settings → MCP. Any MCP-compatible client works.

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

From a source checkout instead, use `"command": "node"` with the **absolute path** of your clone as the only arg: `"/path/to/browser-controller/mcp-server/dist/index.js"` (Windows: `C:\\path\\to\\browser-controller\\mcp-server\\dist\\index.js`).

<details>
<summary><b>Name your agent (shows in the popup)</b></summary>

By default the daemon names each connection after its parent IDE ("Cursor", "Claude", …). To override — e.g. when several agents share one IDE, or to label them by project — pass `--agent <name>` in the args. It takes priority over every auto-detection:

```json
{
  "mcpServers": {
    "browser-controller": {
      "command": "npx",
      "args": [
        "-y",
        "github:compnew2006/browser-controller",
        "--agent",
        "My Project Agent"
      ]
    }
  }
}
```

The name appears in the popup's **Connected Agents** list. (You can also set the `MCP_AGENT_NAME` env var — equivalent.) Reconnecting with the same name replaces the old entry, so IDE restarts don't pile up duplicates.

</details>

### 4. Pair the extension with the daemon

Run this once, from the same install you loaded the extension from:

```bash
npx -y github:compnew2006/browser-controller setup --pairing   # npx install
npm run setup:pairing               # source checkout, from the repo root
```

Then click **Reload** on Browser Controller in `chrome://extensions`. The extension pairs itself — nothing to copy or paste. Green dot = you're connected. Your agent can now see your browser.

What the command sets up:

- A small local helper (a Chrome **native messaging host**, `mcp-server/dist/native-host.js`), registered with every Chromium browser it finds: Chrome (stable, Beta, Canary), Chromium, Edge and Brave. It is a per-user install (on Windows, under `HKCU\Software\…\NativeMessagingHosts`) and needs no admin rights.
- Chrome lets only this extension's ID start the helper. An unpacked extension's ID comes from its folder path; the command prints the ID it computed, and it must match the one shown in `chrome://extensions`. If you loaded the extension from another folder, pass its ID: `browser-controller setup --pairing --extension-id <id>` (source: `npm run setup:pairing -- --extension-id <id>`).
- A launcher in `.native-host/` that pins the current `node`, because a browser started from the Dock or Start menu does not see your shell's `PATH`.

The extension asks the helper only when the daemon refuses its secret — the first time, and after you rotate the secrets — so a rotation needs no action either. From a source checkout, check the setup with `npm run pairing:status` (it never prints the secret) and remove it with `npm run pairing:uninstall`. Run the pairing command again after moving the install or switching Node installations, since the launcher pins both paths. When pairing cannot happen, the popup's activity log says why and what to run.

<details>
<summary><b>Pair by hand instead</b></summary>

Only the enrollment secret is needed — the extension fetches the auth token from the daemon by itself.

1. Start the daemon once by asking your agent to "list my browser tabs". It creates the secrets in `~/.browser-controller/` (Windows: `%USERPROFILE%\.browser-controller\`), and the MCP client prints the enrollment secret to its log on first run.
2. Copy the `secret` value:
   ```bash
   cat ~/.browser-controller/enrollment.json
   ```
3. Click the extension icon → **Settings** tab → paste it into **Enrollment Secret** (leave the port at `7225` unless you changed `WS_PORT`).

</details>

> These secrets protect the local control channel. To rotate them without deleting vault and memory data, use `npm run pairing:rotate` and then restart the daemon as described in [SECURITY.md](../SECURITY.md). Processes running as the same OS user can read the secrets; pairing is not a same-user sandbox.

### Runtime lifecycle (authoritative daemon)

The **daemon** is the only process that owns the extension-facing runtime. MCP
clients are thin stdio adapters and may start it automatically, but deployment
scripts should use the lifecycle commands below so there is one restart owner.
Do not run a second `daemon.js` or install a launch supervisor that competes for
port `7225`.

```bash
npm run build
npm run daemon:start      # start, or report the already-running PID
npm run daemon:status     # JSON health/runtime information
npm run daemon:health     # authenticated daemon + extension check; exit 1 if unhealthy
npm run daemon:stop       # graceful SIGTERM; removes runtime metadata
npm run daemon:restart    # stop, then start; preserves token/enrollment
```

The daemon survives browser/Chrome restarts: token, enrollment secret, and
pairing remain in `~/.browser-controller/` (override with `BC_STATE_DIR`), and
the extension reconnects to the same endpoint. The lifecycle wrapper reads the
`daemon.json` PID and is safe to run repeatedly; a stale lock is removed only
when its recorded PID is not alive.

For service monitoring, backup boundaries and recovery drills, see the
[operations and recovery runbook](operations-recovery.md).

MCP clients reconnect after every drop of their daemon connection (a restart,
a crash). Each try connects to the daemon that answers, or waits for one that
is starting (its `daemon.lock` names a live PID), or, when none is alive,
starts one (never with `BROWSER_CONTROLLER_DAEMON_MODE=connect`). Tries back
off from 0.25 s to 5 s; after 8 failed tries the client waits for its next tool
call to try again. A tool call made while the client reconnects waits up to
10 s for it. A call that was running when the connection dropped fails
`NOT_CONNECTED: daemon connection closed` and is not repeated: it may have run.
A client starts a daemon at most 3 times a minute, so a daemon that cannot stay
up is not restarted in a loop; calls then fail `NOT_CONNECTED: Not connected to
daemon: …` with the reason and the path of `daemon.log`.

When several clients start a daemon at the same moment, the first one takes
`daemon.lock`. Each other one writes one line, `… lock is held by live process
<pid>; this daemon exits and clients use that one`, and exits with code 0; its
client connects to the first. A `daemon.log` larger than 5 MB is moved to
`daemon.log.1` before the next daemon starts (one old copy is kept).

### Expected endpoints

- **MCP endpoint:** stdio, launched as `node mcp-server/dist/index.js` (the
  standard `mcpServers` command/args form is shown above).
- **Extension runtime:** `ws://127.0.0.1:7225` by default, with HTTP
  `/pair`, `/status`, and `/kill?sessionId=...` on the same port. These are
  daemon/popup endpoints, not an MCP HTTP transport.
- **MCP client IPC:** `~/.browser-controller/daemon.sock` on Unix or
  `\\.\pipe\browser-controller` on Windows. It is internal and token-authenticated.
- **State:** `~/.browser-controller/{daemon.json,daemon.lock,token.json,
  enrollment.json,daemon.log}`. `WS_PORT`, `WS_HOST`, and `BC_STATE_DIR` are the
  supported configuration overrides.

This preserves the real Chrome session workflow: no Playwright/headless browser
is launched, and the existing Chrome profile, cookies, logins, and tabs remain
the browser being controlled.

### Permission and trust boundary

The unpacked extension deliberately requests Chrome's powerful `debugger`, `scripting`, `webRequest`, and `<all_urls>` permissions, plus `nativeMessaging`, which it uses only to ask the local pairing helper for the enrollment secret, and `webNavigation`, which it uses only to know which tab opened a new one. Together they let a connected MCP agent read network metadata, run functions in the pages you select, drive trusted input and evaluate JavaScript through the debugger, and answer requests in a tab with mock responses. A connected MCP agent can therefore read and change sensitive pages in your signed-in browser. Install the extension only from source you trust, pair it only with a trusted local daemon, and do not expose the daemon port beyond localhost. Chrome-protected pages such as `chrome://`, the Web Store, and DevTools remain inaccessible.

---

