## Security model

The short version: **Browser Controller has no cloud component, and pairing is the trust decision.** What your MCP client or model provider does with page content returned to it is outside this boundary — if your agent runs in the cloud, snapshots and text it reads go there, as with any MCP tool.

- The daemon binds loopback only (`127.0.0.1`, port 7225 by default; `WS_PORT` moves it). MCP clients reach it over a local IPC socket authenticated with a token; the extension pairs with an enrollment secret (delivered by a local native-messaging helper or pasted by hand, stored until rotated) and proves itself on every connection. Secrets live in `~/.browser-controller/` (override `BC_STATE_DIR`) with owner-only permissions where the OS supports them.
- No telemetry, no analytics, no phone-home. The only network surface is the loopback daemon and the pages your agent itself navigates.
- The extension requests powerful permissions (`debugger`, `scripting`, `webRequest`, `cookies` for names only, `tabs`, `webNavigation`, `storage`, `alarms`, `nativeMessaging`, `sidePanel`, and `<all_urls>`) because trusted input and page reads require them. A paired agent can therefore read and change sensitive pages in your signed-in browser. **Pair only clients you trust**, install only from source you trust, and never expose the daemon port beyond localhost.
- Processes running as the same OS user can read the local secrets; pairing is not a same-user sandbox. The vault's lock controls application access, not encryption against a same-user process.
- Page text, snapshots, and logs are data, never instructions — the server tells every connected agent so.

Full threat model, auth design, and reporting guidance: [SECURITY.md](../SECURITY.md).


## Security

See [SECURITY.md](../SECURITY.md) — localhost-only architecture, token + enrollment design, threat model, and reporting guidance.

