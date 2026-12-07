# Repository Guidelines

## Project Structure

- `mcp-server/src/` holds the TypeScript MCP server, daemon/bridge, tools, and credential vault.
- `extension/` is Chrome MV3: background modules wire events; `dispatch/` routes calls, `lib/` holds shared state, handlers implement browser behavior.
- `tests/` has Vitest suites and Chrome mocks; `scripts/` has daemon, pairing, and smoke utilities; `scripts/pages/` has fixtures.
- `agent-config/`, `specs/`, `docs/`, and `deploy/` contain editor setup, feature designs, project/audit docs, and supervisor examples.

## Architecture and Security

MCP clients connect to a local daemon that validates calls and routes them over authenticated WebSockets to the paired extension. Keep schemas under `mcp-server/src/tools/`, registration in `mcp-server/src/tools/registry.ts`, and browser behavior in matching handlers. Preserve timeouts and tab ownership. Pairing grants trusted clients powerful, unsandboxed browser control. Never commit secrets/private configuration; report vulnerabilities through `SECURITY.md`. Vault fill never clicks Submit, though site handlers may submit on input.

## Build, Test, and Development

- `npm ci` installs locked dependencies (Node.js 22.18+, 24.11+, or 26+); `npm run dev` watches TypeScript; `npm run build` compiles to `mcp-server/dist/`.
- `npm test` runs Vitest; focus one with `npm test -- tests/v3-mock.test.ts`.
- CI runs `npm run lint`, `npm run typecheck`, `npm run build`, `npm run test:coverage`, `npm run security:audit`, `npm run context:lint`, `npm run context:measure`, and `npm run arch:check` on the declared minimum and latest Node 22, 24, and 26 releases. Run the same set before calling a change done.
- `npm run smoke:real-chrome` requires a built server and enrolled extension; it restarts the daemon and uses the normal Chrome profile.
- Code-graph indexes are machine-local output: `.codebase-memory/` and `graphify-out/` stay uncommitted, and a clone that still tracks the former clears it once with `rm -rf .codebase-memory` before pulling past `8777e78`. The tool rebuilds the index on the next run.
- A release is an annotated tag `vX.Y.Z` on the commit that sets that version, with notes read from the tagged tree's `CHANGELOG.md` section, never from the working tree.

## Style and Testing

Use ES modules, two spaces, semicolons, and nearby naming. Keep tools and handlers focused; Vitest files end in `*.test.ts`. Add regressions for protocol, tab ownership, timeouts, and credential redaction; prefer isolated tests. Use real-Chrome smoke checks when needed. `docs/lessons.md` holds the five engineering laws this codebase learned from shipped defects — read it before adding a parallel config table, an alias, or a comment that claims behavior the code does not have.

## Spec Kit, Evidence, and Agent Workflow

Spec Kit is configured under `.specify/`; Codex skills are under `.agents/skills/`. Use `$speckit-specify`, `$speckit-plan`, `$speckit-tasks`, and `$speckit-implement`; the workflow pauses for spec and plan review. Root `constitution.md` is proposed pending gates A–D and token tests; `.specify/memory/constitution.md` mirrors that proposal and is not adopted policy. Check the mirror's source fingerprint against the root file before relying on it. Requirements define intended behavior; source shows current implementation; tests/runtime cover exercised paths. Treat Graphify and codebase-memory as maps; verify claims against source, configuration, and tests. Scope delegated work; findings are evidence, not approval; independently review behavior/security changes.

## Commits and Pull Requests

Use scoped Conventional Commits, e.g. `refactor(vault): ...` or `docs(audit): ...`. PRs describe behavior, scope, and checks; note protocol/security changes, include UI screenshots, and link issues. Open an issue before larger changes, as `README.md` requests. A change to `main` lands through a pull request: the branch protection requires one, and a direct push skips the required checks.

## Active Technologies
- TypeScript/JavaScript ESM on Node.js `^22.18.0 || ^24.11.0 || >=26.0.0`; existing `zod`, `ws`, and Node built-in `node:crypto` / `node:fs`.
- Credential Vault persists browser-scoped encrypted files and local recovery snapshots; the portable-backup plan keeps transfer state in bounded memory.

## Recent Changes
- 012-interaction-fidelity-and-latency (phases A–E merged): the agent cursor no longer changes the page's id fingerprint (it carries a data attribute, not an id); a drag starts its gesture inside the pressed element; a trusted print guard reports a print request instead of hanging; the settle is adaptive (`fast` / `full` / `none`); the per-client rate limit is 600 calls/min (measured on the 216-page sweep: 2314 calls, 0 rejections, 3.9 minutes, against 2333 calls and 19 rejections in 19.3 minutes at the old limit); and `brief: true` returns the gesture result's first line. Every phase had an independent review, and the owner's decisions are recorded in `docs/adr/0009-the-gesture-contract-and-the-call-budget.md`.
- 008-site-knowledge (plan, security checklist, and dependency-ordered tasks prepared for review; execution remains gated by owner review and P0 UI proof).
- 010-portable-vault-backup (tasks stage): Approved plan for passphrase-protected export/import using existing crypto and private vault transport; implementation has not started.
