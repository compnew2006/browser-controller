## Development

```bash
git clone https://github.com/compnew2006/browser-controller.git
cd browser-controller
npm install
npm run build
npm test
npm run lint
npm run arch:check
npm run test:coverage
npm audit --omit=dev
```

| Command | What it does |
|---------|---------|
| `npm run build` | Compile TypeScript → `mcp-server/dist/` |
| `npm run dev` | Watch mode |
| `npm test` | Run the full test suite |
| `npm run test:coverage` | Run the suite with coverage over the whole production surface (`mcp-server/src/**/*.ts` and `extension/**/*.js`), with the thresholds pinned at the coverage the tree actually reaches — a ratchet on reality, not a target |
| `npm run lint` | Lint the TypeScript server, extension, and tests with zero warnings allowed; the layering boundaries are enforced here too |
| `npm run arch:check` | Run the architectural fitness functions: the layering boundaries are proved from the real import graph, so a wrong dependency fails the build |
| `npm run release:check -- vX.Y.Z` | Read an annotated local tag and check its versions, version-setting commit, and tagged changelog notes without publishing |
| `npm run typecheck` | Type check without emitting |
| `npm run smoke:ci` | Test an authenticated WebSocket handshake and browser tool roundtrip with a disposable daemon, Chromium profile, extension copy, and synthetic page; the native pairing host is not exercised |
| `npm run smoke:real-chrome` | Against your own Chrome (extension enrolled, after `npm run build`): restarts the daemon, then checks snapshot, click, type, logs, upload and the five drags of [`scripts/pages/drag-and-drop.html`](../scripts/pages/drag-and-drop.html). HTML5 drag and drop depends on the operating system, so run it on Windows, macOS and Linux. You can also open that page and drag by hand: it judges each drag itself. |
| `npm audit --omit=dev` | Check the installed production dependency graph for known vulnerabilities |
| `npm run setup:cursor` | Install Cursor rule + command |
| `npm run setup:claude` | Install Claude Code `AGENTS.md` |
| `npm run setup:pairing` | Register the native messaging pairing helper so the extension pairs itself |
| `npm run pairing:status` | Show which browsers the helper is registered with and the extension ID it allows |
| `npm run pairing:uninstall` | Remove the helper registration |

The suite covers the WebSocket bridge (including token-auth rejection and the unified error channel), the tool registry, daemon lifecycle (heartbeat eviction, rate limiting, IPC auth), per-tab concurrency (same-tab serialization + cross-tab parallelism), and extension behavior via a mocked `chrome` API (router dispatch, shield semantics, evaluate round-trip, iframe piercing, dialog rescue). CI runs the suite on the declared minimum and latest Node 22, 24 and 26 releases, plus the architecture check, CodeQL and Scorecard scans.

### Updating an existing install

```bash
git pull
npm install
npm run build
```

Then two manual steps: **reload the extension** in `chrome://extensions` (a running service worker never picks up file changes by itself), and **restart the daemon** — it's long-lived and doesn't reload `dist/` either (kill it, or just restart your MCP client, and the next run respawns it on the new build).

Coming from a version without automatic pairing? Run `npm run setup:pairing` once before reloading the extension (see [Pair the extension with the daemon](getting-started.md#4-pair-the-extension-with-the-daemon)). A secret you pasted earlier keeps working.

The MCP clients, the daemon and the extension must all be 3.0. After you pull the update, stop the old daemon, restart your MCP clients so the 3.0 daemon starts, and reload the extension. A pre-3.0 peer is refused with one of these reasons:

- A 3.0 MCP client meets a running 2.x daemon: `The running Browser Controller daemon is older than 3.0: stop it (npm run daemon:stop, or end the pid in its daemon.lock), then restart your MCP client so the 3.0 daemon starts.`
- A 2.x MCP client meets a 3.0 daemon: `This MCP client is older than 3.0: restart your MCP client so it starts the 3.0 client.`
- A 3.0 extension meets a 2.x daemon: `The Browser Controller daemon is older than 3.0: restart your MCP client so it starts the 3.0 daemon.`
- A 2.x extension meets a 3.0 daemon: `The Browser Controller extension is older than 3.0: reload it at chrome://extensions.`

If the popup reports an incompatible protocol, a missing capability, or repeated handshake timeouts, the server and extension are usually from different checkouts/builds:

1. Run `npm install && npm run build` in the repository used by your MCP configuration.
2. Stop the existing daemon or all MCP clients that own it, then restart the MCP client so a daemon starts from the new `dist/` output.
3. Open `chrome://extensions`, find Browser Controller, and click **Reload** so Chrome replaces the long-lived MV3 service worker.
4. Reopen the popup. If authentication rather than compatibility is failing, check `npm run pairing:status` and the port, or re-enter the enrollment secret; do not paste secrets into issue reports.

Restarting only one side is not sufficient after a protocol-changing update. Application-version differences can be harmless, but an explicit protocol-major mismatch will stay disconnected until the stale daemon or extension is replaced.

---


## Contributing

Bug reports, feature requests, and PRs are welcome at [the issue tracker](https://github.com/compnew2006/browser-controller/issues). Open an issue first for larger changes.

## Publishing to npm (maintainer)

`@compnew2006/browser-controller` is published by the
[`Publish to npm` workflow](../.github/workflows/publish-npm.yml), never by hand:

- **Normal release:** publish the GitHub release for tag `vX.Y.Z` (the tag must
  match `package.json` version). The workflow builds and runs
  `npm publish --access public --provenance`.
- **First publish / re-run:** Actions → *Publish to npm* → *Run workflow*
  (`workflow_dispatch`). It refuses clearly if that exact version is already
  on npm.

One-time setup, done by the maintainer only:

1. On npmjs.com, create a granular access token with publish rights for the
   `@compnew2006` scope (automation token if your account still offers one).
2. Add it as the repository secret `NPM_TOKEN` at
   <https://github.com/compnew2006/browser-controller/settings/secrets/actions>.
   Never paste the token into chat, issues, or commits.
3. Run the workflow once via *Run workflow*, then verify from a clean folder:
   `npx -y @compnew2006/browser-controller setup`.
4. After the package exists, publish the official MCP Registry entry:
   `mcp-publisher login github` then `mcp-publisher publish` (uses the
   repo-root `server.json`).

**Tokenless migration (after the first publish):** npm Trusted Publishing
(OIDC) needs the package to exist before a trusted publisher can be attached
to it. Once 3.5.1 is live, open the package settings on npmjs.com → *Trusted
publisher* → GitHub Actions, repository `compnew2006/browser-controller`,
workflow `publish-npm.yml`. Then delete the `NPM_TOKEN` secret and the
`NODE_AUTH_TOKEN` env from the workflow; provenance keeps working via
`id-token: write`.
