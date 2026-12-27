# Architecture

## How it works

Three pieces, all on your machine. Browser Controller's own traffic stays on localhost — page content returns to your MCP client, as with any MCP tool. The daemon control plane is hard-bound to `127.0.0.1`; there is no supported remote/n8n listener.

```mermaid
flowchart LR
    subgraph Client["MCP client (Cursor / Claude / Windsurf)"]
        A["agent"]
    end

    subgraph Thin["thin MCP client — mcp-server/dist/index.js"]
        B["DaemonClient<br/>speaks MCP over stdio<br/>spawns daemon if not running<br/>gets its own sessionId"]
    end

    subgraph Daemon["daemon — single long-running process, owns port 7225"]
        C["daemon.ts<br/>multiplexes N clients → connected profiles<br/>sessions · rate limit · heartbeats"]
        D["bridge.ts (ExtensionBridge)<br/>HTTP /pair /status /kill /auth/challenge<br/>WebSocket for the extension"]
    end

    subgraph Ext["Chrome extension (Manifest V3 service worker)"]
        E["connection.js<br/>pairing · reconnect backoff"]
        F["dispatch/router.js<br/>tool dispatch"]
        G["tab-concurrency.js<br/>per-tab mutex · ownership · shield"]
        H["handlers/*<br/>interaction · inspection · evaluate · navigation · tabs<br/>logs · mock · emulate"]
        I["page-exec.js safeExec<br/>chrome.scripting func: — CSP-safe"]
        E --> F --> G --> H --> I
    end

    P["Page — your real sessions"]

    A -->|stdio MCP| B
    B -->|IPC socket + token| C
    C --> D
    D <-->|Authenticated WebSocket<br/>protocol version + capabilities| E
    I --> P
```

**Key idea:** the first time any agent runs, the thin client spawns a background **daemon** that owns port 7225 and the extension connection. Every subsequent agent (even from a different MCP client) connects to that same daemon over a local IPC socket and gets its own `sessionId`. The extension sees one stable connection and routes each call to the exact tab the caller specified.

---


## Architecture

Browser Controller has no cloud component. The extension connects to the daemon via an authenticated WebSocket on localhost; MCP clients connect to the daemon via a local IPC socket, and page content returns to the client that asked for it.

```
browser-controller/
├── mcp-server/          MCP server (TypeScript)
│   └── src/
│       ├── daemon.ts        Single multi-client daemon (owns WS :7225)
│       ├── daemon-config.ts IPC protocol, paths, auth/enrollment tokens
│       ├── index.ts         Thin stdio MCP client (spawns daemon, multiplexes)
│       ├── bridge.ts        Extension WS server + cross-platform port probe
│       ├── register-tools.ts Tool registration and argument validation
│       ├── native-host.ts   Native messaging pairing helper (npm run setup:pairing)
│       ├── core/            Neutral base layer: the type guards, the error-code registry, the
│       │                    shared JSON store, the bounded queue engine, the logger
│       ├── protocol/        The wire contract: the protocol version and capabilities, the frames,
│       │                    the handshake proofs, the wire tool names
│       ├── tasks/           The task layer: planner, runner, verification, evidence, questions
│       ├── vault/           The credential vault (AES-256-GCM, per-site approval)
│       ├── memory/          Website memory and site map (off by default)
│       └── tools/           The tool definitions (schema, description, timeout), one file per family
├── extension/           Chrome extension (Manifest V3, plain JS, ES modules)
│   ├── background.js        Wiring only: inject router, register events, connect
│   ├── dispatch/            router (dispatch + mutex/ownership + control shield), vault routing
│   ├── control/             The user-control takeover notch (Done) and its assets
│   ├── lib/                 state (buffers/ownership/persistence), connection (WS lifecycle),
│   │                        page-exec, page-dom (refs and target resolution), trusted-input
│   │                        (CDP input), cdp-session, overlay, tab-concurrency (pure, unit-tested)
│   ├── handlers/            One module per tool family: navigation, interaction, interaction-advanced,
│   │                        inspection, evaluate, inspect, screenshot, tabs, emulate, logs,
│   │                        action-safety, memory-context, snapshot-page
│   ├── vault/               The vault page and the per-site approval card
│   ├── utils/               navigation helpers
│   ├── events.js            chrome.* listeners (popup, webRequest, lifecycle)
│   └── popup/               Side panel (Tabs · Agents · Activity · Tasks · Settings)
├── agent-config/        Pre-built configs for Cursor + Claude Code
│   ├── cursor/              Rules and commands
│   ├── skills/              Browser automation skill
│   └── setup.mjs            One-command installer
└── tests/               Vitest suites (run npm test)
```

**Stack:** TypeScript (strict) · MCP SDK · WebSocket · Chrome Extension Manifest V3 · Vitest

### Layers

The server is layered, and the boundaries are checked instead of agreed:

- **`core/` is the base layer.** It may depend on the node builtins and on `core/` siblings only — the tools, memory, vault and wire layers all sit above it. It holds the shared mechanics: the type guards, the error-code registry, the atomic-write and owner-only file engine, the bounded queue engine and the logger.
- **`protocol/` is the wire contract.** It owns the protocol version, the capabilities, the frames, the handshake proofs and the tool names, and it may not import the tools, memory or vault layers: the transport can be read without knowing what the tools do.
- **`tools/` sits above the wire.** It may not import `protocol/` or the transport modules, and neither `memory/` nor `vault/` may import `tools/`.
- **`vault/` does not depend on `memory/`.** The credential vault used to reach into the memory layer for a check that had nothing to do with memory; both use the neutral `core/` layer now.

`npm run arch:check` proves those boundaries from the real import graph, and `npm run lint` enforces the same ones as `no-restricted-imports` rules, so a wrong dependency fails the build instead of waiting for a review to notice it.

The architecture decisions are indexed in [`docs/adr/README.md`](adr/README.md), and the remediation that produced this layout is written up in [`docs/audit/14-remediation-report.md`](audit/14-remediation-report.md). Both are written in Arabic. The [emergency exception runbook](emergency-bypass.md) describes the owner-controlled process for an exception to `main` protection.

### Life of a tool call

```mermaid
sequenceDiagram
    autonumber
    participant C as MCP client
    participant W as wrapHandler — register-tools.ts
    participant DC as DaemonClient — index.ts
    participant DM as daemon — daemon.ts
    participant BR as ExtensionBridge — bridge.ts
    participant RT as router.js — extension
    participant H as handler + safeExec

    C->>W: tool call (JSON-RPC over stdio)
    W->>DC: host.callTool(name, params)
    DC->>DM: { kind: "call", id, tool, params } over the IPC socket
    DM->>DM: rate-limit check + AbortController (per-tool timeout)
    DM->>BR: bridge.callTool(tool, params, sessionId)
    BR->>RT: WS { id, tool, params, sessionId, agentName }
    RT->>RT: per-tab mutex + ownership check + control shield
    RT->>H: dispatch to the handler for the tool
    H->>H: page function via chrome.scripting, or CDP input and evaluate
    H-->>C: result returns along the same path (failures as isError results)
```

Every hop is authenticated (IPC socket and WebSocket both require the token) and bounded (per-session rate limit, per-tool timeout). The extension connection also completes the version/capability handshake before tool frames are routed. Only the read-only tools are retried on timeout, so a click can never fire twice. See [Reliability](configuration.md#reliability) for the full list.

