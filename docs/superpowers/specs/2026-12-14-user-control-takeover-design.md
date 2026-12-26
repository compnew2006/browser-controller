# User-control takeover design

Status: approved by the owner on 2026-12-14 for ordinary MCP calls and `browser_task` runs.

## Why

When **Block manual page input during agent control** is enabled, the owner may need to complete a verification, login, consent, or other human-only step in the tab an agent is holding. Today the shield correctly stops the owner as well as accidental input, so helping the agent requires breaking the control model. The owner asked for a Muse-like handoff: click an empty area to take control, see a notch with **Done**, and have the agent wait and then continue.

## Approaches considered

1. **Extension-authoritative control state (chosen).** The extension owns the shield, tab locks, task shield leases, and the router, so it is the only place that can atomically stop agent input and release human input. The daemon mirrors events for task pause/resume and best-effort client notification.
2. **Task-only reuse of `paused-login`.** Smaller, but ordinary MCP calls are the common case and “user took control” is not the same state as “session expired”.
3. **Popup-only takeover button.** Easier to secure, but it does not provide the requested in-page empty-area click and notch, and it fails when the page has no convenient route back to the popup.

## User experience

- The feature is active only while the movement/input shield is active.
- While the agent controls a tab, a small top-centre pill says the agent is controlling the tab and that clicking an empty area takes control. The pill itself is also a takeover target for full-screen pages with no empty area.
- A primary-button click on a non-interactive area is consumed by the shield and requests takeover. It never reaches the page.
- Clicking an interactive element does not take control; the pill pulses with a hint to click an empty area.
- During transition the pill says control is being handed over. Agent input is frozen before human input is released.
- In user control, the frame changes colour and a notch says the user is controlling the tab and the agent is waiting. It has one primary **Done** button.
- Done reinstalls the agent shield before the agent is told to continue. If shield installation fails, the user remains in control and can retry.
- There is no forced timeout that returns control while the user is typing. The popup/side panel is a fallback return path if the notch is unavailable.

## Control model

Per tab, the extension is authoritative:

`agent -> takeover-pending -> user -> resuming -> agent`

A takeover record contains `takeoverId`, monotonically increasing `epoch`, `tabId`, `sessionId`, optional `agentName`, optional `taskId`, phase, and timestamps. The agent keeps tab ownership; the user borrows input control. Other sessions therefore still receive `TAB_LOCKED`, while the owning session receives `USER_IN_CONTROL` for tab work.

While phase is `takeover-pending`, `user`, or `resuming`, the owning agent must not act on or observe the tab. This includes snapshot, text, screenshot, evaluate, logs, network/body capture, mock/emulate changes, navigation, focus, close, dialog handling, vault fill, and internal page reads. Allowed exceptions are status/list metadata and `browser_wait {until:"user-done"}`.

An in-flight call is aborted where possible and answered `USER_IN_CONTROL`. A call that had not started is refused before dispatch. A mutating call already in flight has an unknown outcome and must be reconciled after Done; it is never blindly replayed by the takeover machinery.

## Empty-area detection

The injected control script runs in the isolated world in every frame. For a trusted primary click with minimal movement, it inspects the element stack under the point, ignoring Browser Controller UI. The area is not empty when the meaningful element or an ancestor is a link, button, form control, label, summary, editable region, iframe, canvas, video, object/embed, interactive ARIA role, non-negative tabindex, or a pointer/grab/text cursor. Otherwise it is treated as empty. The click is consumed either way while the shield is active.

The notch and pill use a closed shadow root, a per-takeover token, trusted-event checks, visibility/cover checks, and sender validation in the background. Page script must not be able to spoof takeover or Done, and agent CDP input must not be able to press Done.

## Agent notification and waiting

MCP does not guarantee that an idle model will be woken by a server notification. The design therefore uses durable state plus explicit waiting:

- An in-flight ordinary call returns `USER_IN_CONTROL` with instructions to call `browser_wait {tabId, until:"user-done", timeout}` and then take a fresh snapshot.
- `browser_wait {until:"user-done"}` returns immediately when the user is not in control, waits until Done, or returns a still-waiting result at timeout so the agent can call it again. Extending `browser_wait` avoids a twenty-ninth tool and keeps `tools/list` inside its existing character ceiling.
- The daemon receives idempotent `userControl` started/finished frames and acknowledges them. It forwards a best-effort IPC event to the owning MCP client, which may surface an MCP logging notification when supported. Correctness never depends on that notification.
- `browser_tabs` list/status metadata exposes user control so an agent that returns later can discover it.

## Task behaviour

Tasks gain `paused-user-control`. A step call refused before dispatch remains not-run. A step interrupted in flight is recorded `unknown` and reconciled after Done using the existing unknown-step machinery. The daemon records started/finished events idempotently by `takeoverId`, pauses a running/planned task, and resumes a paused task in the background after Done. Resume re-reads the page before continuing; mutation approvals are not bypassed.

Fast Done, daemon restart, extension worker recycle, tab replacement, navigation, tab close, and agent disconnect must not strand the tab or resume the wrong session. If the owning session is gone, Done simply frees the tab.

## Persistence and lifecycle

Takeover state and shield context persist in `chrome.storage.session`. Navigation and worker recycle reinstall the correct pill/notch. Tab replacement moves the record. Tab close deletes it and notifies the daemon. Releasing a session clears its takeover only after removing page UI; a disconnected agent never regains control.

## Out of scope

- Agent-initiated “please take control” requests.
- Automatic CAPTCHA solving or credential entry.
- Forced return after a timeout.
- Takeover when the manual-input shield setting is off.
- Remote/multi-user arbitration beyond the existing per-session tab ownership.

## Acceptance criteria

1. With the shield on, clicking an empty area transfers input to the user without delivering that click to the page; clicking a control does not.
2. While the user controls the tab, the owning agent cannot act on or observe it, another agent remains locked out, and Done cannot be pressed by agent input or page script.
3. Ordinary calls receive `USER_IN_CONTROL`; `browser_wait {until:"user-done"}` waits and returns only after the shield is restored or reports still waiting at timeout.
4. A task pauses in `paused-user-control`, preserves progress, reconciles an interrupted step, and resumes after Done without bypassing approvals.
5. Navigation, worker recycle, daemon reconnect, tab replacement/close, and agent disconnect leave no stale shield, notch, waiter, or wrong-session resume.
6. Existing lint, typecheck, build, coverage, architecture, context, and security gates pass; a real-Chrome fixture proves the visible flow.
