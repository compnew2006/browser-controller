# User-Control Takeover Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the owner click an empty area of a shielded agent tab to take input control, press Done in a notch, and have ordinary MCP calls and browser tasks wait and safely continue.

**Architecture:** The extension owns a persisted per-tab control state machine and gates every tab-targeted call before dispatch; a protected isolated-world page script renders the pill/notch and detects empty-area clicks. The daemon mirrors idempotent started/finished events for task pause/resume and best-effort MCP-client notification, while `browser_wait {until:"user-done"}` is the reliable ordinary-call wait.

**Tech Stack:** Chrome MV3 extension JavaScript, TypeScript MCP server/daemon, Vitest, existing WebSocket/IPC protocols, no new runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-12-14-user-control-takeover-design.md`

## Global Constraints

- Feature active only when `agentMouseMovementLock` is enabled and a movement shield is active.
- No new runtime dependency and no twenty-ninth MCP tool; extend `browser_wait` with `until:"user-done"` and keep `tools/list <= 22,000` chars.
- The extension is authoritative for control; the agent retains tab ownership while the user borrows input.
- While takeover is pending, active, or resuming, the owning agent cannot act on or observe the tab except status/list metadata and the user-done wait.
- Done restores the shield before waiters/tasks are told to continue.
- Page script and agent CDP input cannot spoof takeover or press Done.
- No push, merge, publish, or direct change to `main`; branch protection requires a PR and the owner is the final gate.
- Follow TDD: failing test first for each behavior, then minimal implementation, then targeted and full gates.

## Review Focus

- A click on a full-screen CAPTCHA/iframe or an interactive element must not be misclassified as empty; the pill remains the fallback.
- Takeover during a mutating call, batch, navigation, screenshot, or verification read must not race, leak the page, or blindly replay the step.
- Done faster than the daemon/task runner observes started must still resume exactly once.
- Navigation, worker recycle, daemon reconnect, tab replacement/close, and agent disconnect must not strand UI or resume a dead/wrong session.
- A page script or the agent itself trying to synthesize empty-area/Done clicks must fail closed.

---

### Task 1: Extension control state machine and persistence

**Files:**
- Create: `extension/lib/user-control.js`
- Modify: `extension/lib/state.js`
- Test: `tests/user-control-state.test.ts`

**Interfaces:**
- Produces: `beginTakeover(tabId, context)`, `markUserControl(tabId, takeoverId)`, `beginResume(tabId, takeoverId)`, `finishTakeover(tabId, takeoverId)`, `userControlFor(tabId)`, `isUserControlled(tabId)`, `userControlGate(tabId, tool, params)`, `waitForUserDone(tabId, timeoutMs, signal)`, `moveUserControl(fromTabId, toTabId)`, `forgetUserControl(tabId)`, `releaseUserControlForSession(sessionId)`, `restoreUserControlState(raw)`, `serializeUserControlState()`.
- Record: `{ takeoverId, epoch, tabId, sessionId, agentName, taskId, phase, startedAt, finishedAt }` with phase `takeover-pending|user|resuming`.

- [ ] Write failing tests for legal/illegal transitions, idempotent finish, epoch monotonicity, wait timeout/abort/resolve, gate exceptions, move/forget/session release, and persistence round-trip/corrupt input.
- [ ] Run `npm test -- tests/user-control-state.test.ts` and verify RED for missing module/behavior.
- [ ] Implement the smallest state module; persist through existing session-state save/load without creating import cycles.
- [ ] Run the targeted test and verify GREEN.
- [ ] Commit `feat(extension): add user-control state machine`.

### Task 2: Protected pill/notch and empty-area detection

**Files:**
- Create: `extension/control/user-control-notch.js`
- Create: `extension/lib/user-control-ui.js`
- Modify: `extension/lib/overlay.js`
- Modify: `extension/events.js`
- Test: `tests/user-control-notch.test.ts`
- Test: `tests/extension-shield.test.ts`

**Interfaces:**
- Page script global: `__bcUserControl.configure(config)`, `.showAgentPill()`, `.showPending()`, `.showUserNotch()`, `.hide()`.
- Runtime messages: `{type:"userControlTakeover", token}` and `{type:"userControlDone", token}`; background validates extension id, tab, frame, document where available, token, phase, and trusted UI state.
- Overlay records shield context `{sessionId, agentName, taskId}` and installs/refreshes UI only for movement shields.

- [ ] Write failing DOM tests: empty body/container takes over; button/link/input/iframe/canvas/contenteditable/role/cursor-pointer do not; pill click takes over; Done sends once; synthetic/agent-permit events and covered/moved notch fail; navigation config restores correct phase.
- [ ] Run targeted tests and verify RED.
- [ ] Implement isolated-world UI in a closed shadow root with Arabic/English strings, keyboard-accessible Done, arm delay, visibility/cover checks, and no page-visible token.
- [ ] Wire background validation and overlay lifecycle; keep vault card behavior unchanged.
- [ ] Run targeted tests and verify GREEN.
- [ ] Commit `feat(extension): add empty-area takeover notch`.

### Task 3: Router/CDP gate, in-flight interruption, lifecycle

**Files:**
- Modify: `extension/dispatch/router.js`
- Modify: `extension/lib/cdp-session.js`
- Modify: `extension/lib/connection.js`
- Modify: `extension/events.js`
- Modify: `extension/handlers/tabs.js`
- Modify: `extension/handlers/inspection.js`
- Modify: `mcp-server/src/core/error-codes.ts`
- Regenerate: `extension/lib/generated-contract.js`
- Test: `tests/user-control-router.test.ts`
- Test: `tests/extension-router.test.ts`
- Test: `tests/extension-shield.test.ts`

**Interfaces:**
- Error: `USER_IN_CONTROL: The user is controlling tab <id>. Wait with browser_wait {tabId:<id>, until:"user-done"}; then take a fresh snapshot before acting.`
- Extension-to-daemon frame: `{type:"userControl", phase:"started"|"finished", takeoverId, epoch, tabId, sessionId, taskId, startedAt, finishedAt}`; daemon ack `{type:"userControlAck", takeoverId, phase, ok}`.
- `browser_wait {until:"user-done"}` is exempt from the gate and resolves from extension state.

- [ ] Write failing tests for gate coverage including bypass tools and observation, wait exemption/timeout, queued call refusal, in-flight abort/result suppression, other-session `TAB_LOCKED`, CDP input block except releases, tab list metadata, navigation/worker restore, replacement/close/session release, and event resend after reconnect.
- [ ] Run targeted tests and verify RED.
- [ ] Implement gate before mutex/dispatch and in CDP input dispatch; track active call tab/session/task for takeover abort; transform takeover aborts to `USER_IN_CONTROL` with started/not-started evidence.
- [ ] Implement Done transition: resuming -> reinstall shield -> finish state -> resolve waiters -> emit finished event. On shield failure return to user phase with retry UI.
- [ ] Run targeted tests and verify GREEN.
- [ ] Commit `feat(extension): gate agent work during user control`.

### Task 4: MCP wait surface, daemon event mirror, client notification

**Files:**
- Modify: `mcp-server/src/tools/wait.ts`
- Create: `mcp-server/src/bridge-user-control.ts`
- Modify: `mcp-server/src/bridge.ts`
- Modify: `mcp-server/src/daemon-bridge.ts`
- Modify: `mcp-server/src/daemon.ts`
- Modify: `mcp-server/src/index.ts`
- Modify: `mcp-server/src/register-tools.ts` only if needed for logging notification wiring
- Test: `tests/user-control-wait.test.ts`
- Test: `tests/bridge-user-control.test.ts`
- Test: `tests/v3-server.test.ts`

**Interfaces:**
- `browser_wait` schema: `until: z.enum(["stable", "user-done"])`; timeout remains capped at 50,000 ms and still-waiting is a successful structured text result instructing the agent to call again.
- Bridge handler type: `(event: UserControlEvent) => void | Promise<unknown>` with validation and ack.
- IPC event: `{kind:"userControl", phase, tabId, takeoverId, taskId?}` sent only to the owning live session; MCP client logs it and sends a logging notification best-effort if the SDK/client supports it.

- [ ] Write failing tests for schema/description budget, wait forwarding/result text, malformed/duplicate frames, ack behavior, owning-session-only IPC event, and instructions naming the wait flow.
- [ ] Run targeted tests and verify RED.
- [ ] Implement wait mode without adding a tool; keep tools/list at 28 and within 22,000 chars by trimming only redundant wording if required.
- [ ] Implement bridge validation/ack and daemon-to-client event; correctness must not depend on notification delivery.
- [ ] Run targeted tests and verify GREEN.
- [ ] Commit `feat(server): wait for user control to finish`.

### Task 5: Task pause, reconcile, and automatic resume

**Files:**
- Modify: `mcp-server/src/tasks/types.ts`
- Modify: `mcp-server/src/tasks/store.ts`
- Modify: `mcp-server/src/tasks/runner.ts`
- Modify: `mcp-server/src/tasks/evidence.ts`
- Modify: `mcp-server/src/tasks/tools.ts`
- Modify: `mcp-server/src/tasks/wiring.ts`
- Create: `mcp-server/src/tasks/user-control.ts`
- Modify: `mcp-server/src/daemon-bridge.ts`
- Test: `tests/tasks/user-control.test.ts`
- Test: `tests/tasks/runner.test.ts`
- Test: `tests/tasks/tools.test.ts`

**Interfaces:**
- `TaskState` adds `paused-user-control`.
- `Task.userControl?: { takeoverId, tabId, sessionId, phase:"user"|"finished", startedAt, finishedAt? }`.
- `handleUserControlEvent(event, bridge)` records started/finished idempotently, pauses planned/running tasks, and resumes paused tasks once in the background.
- Runner treats `USER_IN_CONTROL` before dispatch as pause with step not-run; in-flight interruption as pause with step `unknown`; stored paused state wins over a stale runner save.

- [ ] Write failing tests for state/store validation, pause between steps, pause during mutating/verification step, fast Done before pause save, duplicate events, resume reconcile, approval preservation, status/report text, manual resume refusal while user still controls, and wrong-session/task events.
- [ ] Run targeted tests and verify RED.
- [ ] Implement task event handling and runner guards with the smallest cross-process state checks; resume re-reads the page before continuing.
- [ ] Run targeted tests and verify GREEN.
- [ ] Commit `feat(tasks): pause and resume for user control`.

### Task 6: Popup fallback, settings copy, docs, changelog

**Files:**
- Modify: `extension/popup/popup.html`
- Modify: `extension/popup/popup.js`
- Modify: `extension/popup/open-tabs-view.js`
- Modify: `extension/lib/connection.js`
- Modify: `README.md`
- Modify: `llms.txt`
- Modify: `.cursor/rules/project.mdc` only if inventory/instructions change
- Modify: `CHANGELOG.md`
- Test: `tests/popup-open-tabs.test.ts`
- Test: `tests/tool-inventory.test.ts`

**Interfaces:**
- Status payload includes `userControls: Array<{tabId, sessionId, agentName, taskId, phase, takeoverId}>`.
- Popup row shows user control and a return-control action routed through the same background Done transition.

- [ ] Write failing tests for status rendering, return action, settings hint, and documentation inventory consistency.
- [ ] Run targeted tests and verify RED.
- [ ] Implement popup fallback and update user-facing docs/changelog without claiming an idle MCP client is guaranteed to wake.
- [ ] Run targeted tests and verify GREEN.
- [ ] Commit `feat(extension): expose user control in popup`.

### Task 7: Real-Chrome fixture, full gates, independent review

**Files:**
- Create or modify: `scripts/pages/user-control-fixture.html`
- Create or modify: `scripts/smoke-user-control.mjs`
- Modify: `package.json` only if a named smoke script is justified
- Test: all targeted suites above plus full suite

**Interfaces:**
- Fixture contains empty area, interactive controls, same-page verification, navigation/redirect, and an iframe.
- Smoke proves pill -> empty click -> user input -> agent blocked -> Done -> shield restored -> agent snapshot succeeds. It must not use the owner's normal profile unless explicitly authorized; prefer isolated Chrome/profile.

- [ ] Add fixture/smoke and run it against the built extension; record exact evidence and any environment limitation.
- [ ] Run `npm run lint`, `npm run typecheck`, `npm run build`, `npm run test:coverage`, `npm run security:audit`, `npm run context:lint`, `npm run context:measure`, and `npm run arch:check`.
- [ ] Dispatch an independent whole-branch reviewer against the spec; fix Critical/Important findings with regression tests and scoped re-review.
- [ ] Verify `git status`, commit list, and diff scope; report branch and evidence without pushing or merging.
