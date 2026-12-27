/**
 * Tool router (extracted from background.js): routes daemon WS messages to
 * handlers through the per-tab mutex + lock layer, and owns in-flight abort
 * controllers. The handler registry is a module-level constant — the old
 * dispatch() rebuilt the tool map on every call.
 */
import { runOnTab as runOnTabLib, tabLockedMessage, CONTROL_LINGER_MS } from '../lib/tab-concurrency.js';
import {
  tabLocks, tabMutex, tabControl, persistSessionState, wedgedTabs, sessionAgentNames,
  releaseSessionSettings, sessionSettingOwners, isSessionStateUnavailable,
} from '../lib/state.js';
import { sendJson, updateBadge, broadcastStatus, isWsConnected, setCurrentActivity } from '../lib/connection.js';
import {
  showLockShield, hideLockShield, discardLockShieldState, agentCursorEnabled, agentMouseMovementLockEnabled, clearAgentCursor,
  hasTaskLockShield, lingerLockShield, retainTaskLockShield, setTaskCursorEnabled, beginTaskCursorCall, endTaskCursorCall, shieldUnavailableMessage,
} from '../lib/overlay.js';
import {
  releaseTaskLockShields, releaseTaskLockShieldsForSession, taskShieldOwners,
} from '../lib/task-locks.js';
import { getOpenDialog } from '../lib/cdp-session.js';
import { handleNavigate } from '../handlers/navigation.js';
import { handleClick, handleType } from '../handlers/interaction.js';
import { handleFill, handleDialog } from '../handlers/interaction-advanced.js';
import { handleWait, handleScroll, handleSnapshot, handleGetPageText } from '../handlers/inspection.js';
import { handleEvaluate } from '../handlers/evaluate.js';
import { handleTabs } from '../handlers/tabs.js';
import { handleScreenshot } from '../handlers/screenshot.js';
import { handleEmulate } from '../handlers/emulate.js';
import { handleLogs } from '../handlers/logs.js';
import { handleMock } from '../handlers/mock.js';
import { handleInspectElement } from '../handlers/inspect.js';
import { handleClassifyAction } from '../handlers/action-safety.js';
import { isPrivateVaultTab } from '../lib/vault-actions.js';
import { releaseUserControlForSession, serializeUserControlState, userControlFor } from '../lib/user-control.js';
import { hideUserControlUi, registerUserControlEventHooks } from '../lib/user-control-ui.js';
import {
  finishActiveCall, gateRefusal, markCallStarted, raceInterruption, trackActiveCall,
  userInControlResponse,
} from '../lib/user-control-gate.js';
import {
  handleUserControlAck, queueUserControlEvent, setUserControlEventSender,
} from '../lib/user-control-events.js';
import { handleVaultMessage } from './vault-router.js';
import { clearTabSetting, noteTabSetting } from './tab-settings.js';
import { buildSiteContext, captureTabUrlBounded } from '../lib/site-context.js';
import { handleMemoryContext } from '../handlers/memory-context.js';
import { beginActivity, createInputActivity, finishActivity, finishActivityBatch } from '../lib/activity-log.js';
import { isTaskQuestionMessage, recordTaskQuestion, resolveTaskAnswerAck } from '../lib/task-questions.js';
import { withDialogLine, withFileChooserLine } from './result-lines.js';
import { isTaskStatusMessage, recordTaskStatus } from '../lib/task-status.js';

// sessionId arrives as a first-class top-level field on the WS message (audit
// M1) — the daemon no longer injects it into params. We read it here so the
// per-tab mutex + lock layer can attribute the call; it never reaches a tool
// handler. (Previously it was smuggled through params.__sessionId, which
// coupled the multiplexer to the extension's wire format.)

/**
 * In-flight call abort controllers, keyed by request id. The bridge forwards a
 * `cancel` control message when a call is aborted (client gone / timeout), and
 * the `cancel` handler aborts the matching controller so the in-flight handler
 * short-circuits and releases the tab mutex immediately. Without this, a slow
 * navigate (55s onUpdated wait) keeps the tab mutex pinned after the caller is
 * already gone, blocking every later call on the same tab. Set/cleared in
 * handleMessage's try/finally so it can't leak.
 */
const activeControllers = new Map();

// User-control wiring (Task 3): the daemon frame sender and the
// started/finished hooks the notch transitions emit through. The freeze and
// the CDP gate are registered by lib/user-control-gate.js on import;
// the freeze fires from beginTakeover, before human input is released.
setUserControlEventSender(sendJson);
registerUserControlEventHooks({
  started: (record) => queueUserControlEvent('started', record),
  finished: (record) => queueUserControlEvent('finished', record),
});

// Static registry: built once at module load. Legacy wire-name aliases are gone:
// the tool files send their canonical .name, so aliases would only mask future drift
// (audit C1).
const HANDLERS = {
  browser_navigate: handleNavigate,
  browser_tabs: handleTabs,
  browser_snapshot: handleSnapshot,
  browser_text: handleGetPageText,
  browser_screenshot: handleScreenshot,
  browser_click: handleClick,
  browser_type: handleType,
  browser_fill: handleFill,
  browser_scroll: handleScroll,
  browser_wait: handleWait,
  browser_evaluate: handleEvaluate,
  browser_handle_dialog: handleDialog,
  browser_emulate: handleEmulate,
  browser_logs: handleLogs,
  browser_mock: handleMock,
  browser_inspect_element: handleInspectElement,
  browser_classify_action: handleClassifyAction,
  browser_memory_internal_context: handleMemoryContext,
};

/** Handlers that are not MCP tools; the daemon sends them itself. */
const INTERNAL_ONLY = new Set(['browser_classify_action', 'browser_memory_internal_context']);

/**
 * Public wire tools (exported for the drift-guard test); internal preflight stays private.
 * browser_classify_action is deliberately in HANDLERS but not here: it is not an MCP tool, yet
 * the server's action-safety gate (mcp-server/src/tools/action-support.ts) calls it through the
 * bridge before every click/type/fill, so dispatch must keep reaching it. It only reads the page.
 * browser_memory_internal_context is the daemon's read of a tab's siteContext for browser_memory.
 */
export const dispatchedTools = Object.freeze(Object.keys(HANDLERS).filter((name) => !INTERNAL_ONLY.has(name)));

export async function dispatch(tool, params, sessionId, agentName, signal, observe = false, activityContext) {
  const handler = HANDLERS[tool];
  if (!handler) throw new Error(`Unknown tool: ${tool}`);
  const watching = observe === true && OBSERVED_TOOLS.has(tool);
  const urlBefore = watching && typeof params?.tabId === 'number' ? await captureTabUrlBounded(params.tabId) : null;
  const activity = await beginActivity(tool, params, activityContext);
  const inputActivity = createInputActivity(tool, params);
  let result;
  try {
    result = await handler(params, sessionId, agentName, signal, inputActivity, activityContext);
  } catch (error) {
    await finishActivity(activity, null, error, inputActivity);
    throw error;
  }
  result = await finishActivity(activity, result, null, inputActivity);
  const observed = watching ? await withSiteContext(tool, params, urlBefore, result) : result;
  return withDialogLine(params?.tabId, withFileChooserLine(params?.tabId, observed));
}

/**
 * The calls that report siteContext when the daemon asks for it (specs/003-website-agent-memory R-05). A click
 * reports the light block (specs/004-site-navigation-map R-06); the daemon asks for it only for the site map.
 */
const OBSERVED_TOOLS = new Set(['browser_navigate', 'browser_snapshot', 'browser_click']);

/**
 * Add siteContext to a successful navigate or snapshot result. The block is built after the
 * handler, from the tab the result names (a navigate without tabId opens its own, and a navigate
 * may replace a frozen tab), else the tab the call asked for; the daemon picks the same tab.
 * Observation never changes the outcome of the call, and stays within its time budget.
 */
async function withSiteContext(tool, params, urlBefore, result) {
  if (!result || result.success === false) return result;
  // A zombie settling during user control must not probe the page for
  // siteContext; its result is suppressed anyway.
  if (typeof params?.tabId === 'number' && userControlFor(params.tabId)) return result;
  const tabId = typeof result.tabId === 'number' ? result.tabId : params?.tabId;
  if (typeof tabId !== 'number') return result;
  // A URL taken from another tab (the one a navigate replaced) says nothing about this one.
  const before = tabId === params?.tabId ? urlBefore : null;
  const siteContext = await buildSiteContext(tabId, { urlBefore: before, navigated: tool === 'browser_navigate', light: tool === 'browser_click' });
  return { ...result, siteContext };
}

const OVERLAY_MS = 1_500;
function overlayStep(promise) {
  let timer;
  return Promise.race([promise, new Promise((r) => { timer = setTimeout(r, OVERLAY_MS); })])
    .catch(() => {})
    .finally(() => clearTimeout(timer));
}

function sendResponse(id, response) {
  sendJson({ id, ...response });
}

/**
 * Unified error channel (architecture): handlers signal failure EITHER by
 * throwing OR by returning {success:false,...}. Both must reach the daemon as
 * wire-level failures so clients detect them uniformly — the in-band payload
 * (e.g. REF_GONE freshRefs) travels alongside as `result` so the tool layer
 * can surface it verbatim instead of a bare message.
 */
/** A thrown/refused error as the wire failure; USER_IN_CONTROL carries its evidence payload. */
function sendErrorResponse(id, err) {
  if (err?.userControl) sendResponse(id, userInControlResponse(err));
  else sendResponse(id, { success: false, error: err?.message || String(err) });
}

function sendToolResponse(id, result) {
  if (result && typeof result === "object" && result.success === false) {
    sendResponse(id, {
      success: false,
      error: String(result.error || "Tool failed"),
      result,
    });
  } else {
    sendResponse(id, { success: true, result });
  }
}

/** The error a call answers with when its caller cancelled it before it ran (X1). */
function cancelledError() {
  return new Error('TIMEOUT: the call was cancelled before it ran (its caller had left), so the tab was not touched');
}

/** Which tabId does this call target? null = tab-agnostic (tabs list/create). */
function extractTabId(_tool, params) {
  return typeof params.tabId === "number" ? params.tabId : null;
}

/**
 * Whether a call's tab can take the show step. A frozen page cannot run it, and neither can a
 * page a JavaScript dialog blocks: the step would wait out its overlay budget for nothing.
 * The hide step does not use this: see the call's finally.
 */
const canDrawShield = (tabId) => !wedgedTabs.has(tabId) && !getOpenDialog(tabId);

/** Every session id that owns a lock or a tab setting, or that this worker has seen call. */
function knownSessionOwners() {
  const owners = new Set(sessionAgentNames.keys());
  for (const { sessionId } of tabLocks.snapshot()) owners.add(sessionId);
  for (const { sessionId } of tabControl.entries.values()) if (sessionId) owners.add(sessionId);
  for (const owner of sessionSettingOwners()) owners.add(owner);
  for (const owner of taskShieldOwners()) owners.add(owner);
  for (const { sessionId } of serializeUserControlState().records) owners.add(sessionId);
  return owners;
}

/** Free everything `owner` (a daemon session id) holds: locks, control, tab settings, name. */
async function releaseSessionOwner(owner) {
  if (!owner) return;
  // User control first, UI before record: remove the pill/notch while the
  // takeover is still live (hideLockShield deliberately no-ops then), then
  // clear the record so the dead agent never regains control and its waiters
  // resolve. Bounded: a frozen page must not strand the release.
  const takeovers = serializeUserControlState().records.filter((r) => r.sessionId === owner);
  for (const record of takeovers) await overlayStep(hideUserControlUi(record.tabId));
  for (const record of releaseUserControlForSession(owner)) queueUserControlEvent('finished', record);
  // releaseByOwner is synchronous and returns the released tabIds before
  // any shield calls below run — no async race (review NOTE 7a).
  const released = tabLocks.releaseByOwner(owner);
  const controlled = tabControl.releaseByOwner(owner); // a gone agent no longer "controls" anything
  const taskShieldTabs = releaseTaskLockShieldsForSession(owner);
  // Tab settings it set (mock rules, emulation overrides, body capture) go with it (L1).
  for (const { tabId, kind } of releaseSessionSettings(owner)) clearTabSetting(tabId, kind);
  sessionAgentNames.delete(owner);
  // Persist: without this, a service-worker recycle after the disconnect
  // would restore the just-released lock from session storage and
  // resurrect stale exclusivity (spec-review finding).
  persistSessionState();
  for (const tabId of new Set([...released, ...controlled, ...taskShieldTabs, ...takeovers.map((r) => r.tabId)])) {
    // Another live controller must keep its own indicator.
    if (tabControl.controller(tabId) || hasTaskLockShield(tabId)) continue;
    hideLockShield(tabId);
    clearAgentCursor(tabId);
  }
  if (released.length) {
    broadcastStatus(
      `Released ${released.length} lock(s) from disconnected agent ${owner}`,
    );
  }
}

export async function handleMessage(msg) {
  if (msg.type === 'vaultAction' || msg.type === 'vaultActionCancel') {
    await handleVaultMessage(msg);
    return;
  }
  if (msg.type === 'userControlAck') {
    handleUserControlAck(msg);
    return; // control message — no response expected
  }
  if (msg.type === 'activityBatchFinished') {
    finishActivityBatch(msg);
    return;
  }
  // Control messages (non-tool) from the daemon. These carry a `type` and no
  // `tool`; handle them here before the tool-dispatch path assumes a tool call.
  if (msg.type === "releaseSession") {
    // Session ids are unique even when two live clients share a display name.
    // Releasing one session therefore cannot unlock its sibling's tabs.
    await releaseSessionOwner(msg.sessionId);
    return; // control message — no response expected
  }
  if (msg.type === "taskLockRelease") {
    if (typeof msg.sessionId === 'string' && typeof msg.taskId === 'string') {
      await releaseTaskLockShields(msg.taskId, msg.sessionId, hideLockShield);
    }
    return; // control message — no response expected
  }
  if (msg.type === "taskCursor") {
    // Gap D: the runner enables the cursor at run start and disables it only at settle/cancel (a pause is a taskLockRelease, not this). Malformed: dropped.
    if (typeof msg.taskId === 'string' && typeof msg.enabled === 'boolean') {
      await setTaskCursorEnabled(msg.taskId, msg.enabled);
    }
    return; // control message — no response expected
  }
  if (msg.type === "sessionRoster") {
    // The daemon's live sessions, sent when this connection became ready. A release the daemon
    // sent while this worker was disconnected was lost: free what absent sessions still own (F4-2).
    const ids = msg.sessionIds;
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) return;
    const live = new Set(ids);
    for (const owner of knownSessionOwners()) if (!live.has(owner)) await releaseSessionOwner(owner);
    return; // control message — no response expected
  }
  if (msg.type === "cancel") {
    // The daemon/bridge aborted a call (client gone / timeout). Abort the
    // in-flight handler so it short-circuits and releases the tab mutex NOW —
    // otherwise a slow navigate (55s) blocks every later call on the same tab
    // even though the originating client is already gone. The handler's own
    // try/finally still runs (CDP detach, overlay hide), only its long await is
    // interrupted via the AbortSignal it was given.
    const cancelledId = msg.id;
    if (cancelledId && activeControllers.has(cancelledId)) {
      try {
        activeControllers.get(cancelledId).abort();
      } catch {
        /* already settled */
      }
    }
    return; // control message — no response expected
  }
  if (msg.type === "ping") {
    // already handled in onmessage, but be defensive
    return;
  }
  if (msg.type === "taskQuestion") {
    // A task paused for the user's answer (Design §5): record the question
    // so the popup can render its card, then broadcast so the popup
    // refreshes at once instead of waiting for its next poll. The card
    // lives in the popup — outside the shielded tab — never in the page.
    // A malformed question is dropped, not recorded: the task stays
    // paused-question and answerable through the MCP tool instead.
    if (isTaskQuestionMessage(msg)) {
      recordTaskQuestion(msg.question);
      broadcastStatus(`Task ${msg.question.taskId} is waiting for your answer`).catch(() => {});
    }
    return; // control message — no response expected
  }
  if (msg.type === "taskAnswerAck") {
    // The daemon's verdict on a `taskAnswer` frame (Design §5): resolve the
    // waiter `events.js` registered when the popup answered, so the popup
    // is told success only once the daemon actually accepted the answer.
    // An ack with no waiter (late, or for another browser) is ignored.
    resolveTaskAnswerAck(msg);
    return; // control message — no response expected
  }
  if (msg.type === "taskStatus") {
    // The daemon's task list (FR-018): record it for the Tasks/Evidence panels
    // and broadcast so the popup refreshes at once. A malformed payload is dropped.
    if (!isTaskStatusMessage(msg)) return; // control message — no response expected
    recordTaskStatus(msg.tasks);
    broadcastStatus('Task list updated').catch(() => {});
    return; // control message — no response expected
  }

  const { id, tool, params } = msg;
  const p = { ...(params || {}) };
  const taskId = typeof msg.activityContext?.taskId === 'string' ? msg.activityContext.taskId : null;
  const sessionId = msg.sessionId || null;
  const agentName = msg.agentName || null;
  // Remember who a session is: a lock it takes is then shown to others by name.
  if (sessionId && agentName) sessionAgentNames.set(sessionId, agentName);

  // navigate without tabId opens a tab of its own (handleNavigate): there is no
  // tab to queue on or lock-check yet, so it runs with the tab-less calls below.
  const tabId = extractTabId(tool, p);

  // A tool call without an id can never be answered: it used to collide in
  // activeControllers under key `undefined` (aborting the wrong controller)
  // and leave the caller hanging until its timeout. Refuse it up front —
  // raw-WS clients only; the daemon always sends ids.
  if (id === undefined || id === null) {
    sendResponse(null, { success: false, error: 'tool call is missing id — no response can be correlated' });
    return;
  }

  // The saved lock state could not be read (F4-3): ownership is unknown, not empty. Serving the
  // call could ignore another agent's lock, so refuse it until a retry of the read succeeds.
  if (isSessionStateUnavailable()) {
    sendResponse(id, { success: false, error: 'STATE_UNAVAILABLE: the saved tab-lock state could not be read yet, so tab ownership is unknown. Retry in a few seconds.' });
    return;
  }

  if (Number.isInteger(tabId) && isPrivateVaultTab(tabId)) {
    sendResponse(id, { success: false, error: 'VAULT_CONTEXT_PROTECTED: The private credential vault page is unavailable to browser tools.' });
    return;
  }

  // User-control gate, before the mutex/dispatch and before every bypass
  // path: while the user holds the tab the owning agent must not act on or
  // observe it (close/focus/dialog/navigate and observation included), other
  // sessions stay TAB_LOCKED, and only list/status metadata plus the
  // user-done wait are exempt. Rechecked inside the mutex below.
  const gateError = gateRefusal(tabId, tool, p, sessionId,
    { taskId, grant: Number.isInteger(tabId) ? tabLocks.grantOf(tabId) : null });
  if (gateError) {
    sendErrorResponse(id, gateError);
    return;
  }
  const exemptCall = (tool === 'browser_tabs' && (p.action === undefined || p.action === 'list'))
    || (tool === 'browser_wait' && p.until === 'user-done');

  // Bypass-path calls hold no mutex: one interrupted in flight by a takeover
  // can still settle after Done, beside the resumed agent's next call. That
  // is the spec's in-flight unknown-outcome case; reconciliation (Task 5)
  // must not assume the mutex-held guarantee for these paths.
  // ESCAPE HATCH (field report: frozen-tab deadlock): tabs close/focus must
  // NEVER queue behind the per-tab mutex. A page frozen by a native dialog
  // (GWT-style) pins its mutex forever — an in-flight executeScript can't be
  // aborted — so anything routed through runOnTab on that tab deadlocks,
  // including close (which needs NO page cooperation: chrome.tabs.remove)
  // and even handle_dialog. Close/focus retain their ownership checks inside
  // handleTabs; dialog handling uses CDP directly and must reach the native
  // prompt without waiting for page execution to settle.
  // A wedged tab's queue may still hold calls waiting on a frozen page:
  // navigate/reload are the recovery path and need no page cooperation.
  const bypassesMutex = (tool === 'browser_tabs' && (p.action === 'close' || p.action === 'focus'))
    || tool === 'browser_handle_dialog'
    || (tool === 'browser_navigate' && wedgedTabs.has(tabId))
    // Exempt metadata/wait calls read no page: they must not queue behind a
    // zombie handler the takeover interrupted, or the wait could not answer.
    || exemptCall;

  // Skipping the queue must not skip lock ownership: runOnTab enforces it for
  // queued calls, so the frozen-tab navigate and the dialog paths check it here
  // (a plain in-memory lookup, so it cannot wait on a frozen page).
  if ((tool === 'browser_navigate' || tool === 'browser_handle_dialog'
    || (tool === 'browser_wait' && p.until === 'user-done')) && bypassesMutex) {
    const owner = tabLocks.owner(tabId);
    if (owner && owner !== sessionId) {
      sendResponse(id, { success: false, error: tabLockedMessage(tabId, tabLocks.grantOf(tabId)) });
      return;
    }
  }

  // Tools without a tabId (tabs list/create, console-less) run directly.
  if (tabId == null || bypassesMutex) {
    const controller = new AbortController();
    activeControllers.set(id, controller);
    const entry = trackActiveCall({ id, tabId, sessionId, taskId, tool, params: p, controller });
    // tabs close/focus/reload and dialogs name a tab but skip the queue: they
    // still count as the agent acting on it (tabs list/create have no tab).
    // Skipping the queue also skips runOnTab's ownership gate, so a caller the
    // tab's lock would refuse is not recorded as its controller. Exempt
    // metadata/wait calls never mark the agent as controlling the tab.
    const lockOwner = tabId == null ? undefined : tabLocks.owner(tabId);
    const call = tabId != null && !exemptCall && (lockOwner === undefined || lockOwner === sessionId)
      ? tabControl.begin(tabId, sessionId, agentName)
      : null;
    const cleanup = () => {
      activeControllers.delete(id);
      finishActiveCall(entry);
      tabControl.end(call);
    };
    markCallStarted(entry);
    const outcome = await raceInterruption(entry,
      dispatch(tool, p, sessionId, agentName, controller.signal, p?.observe === true, msg.activityContext),
      cleanup);
    if (outcome.kind !== 'interrupted') cleanup();
    if (outcome.kind === 'result') sendToolResponse(id, outcome.value);
    else sendErrorResponse(id, outcome.error);
    return;
  }

  // Acquire this tab's mutex and honor the unique session's lock ownership.
  const controller = new AbortController();
  activeControllers.set(id, controller);
  const entry = trackActiveCall({ id, tabId, sessionId, taskId, tool, params: p, controller });
  runOnTabLib(
    tabLocks,
    tabMutex,
    tabId,
    sessionId,
    async () => {
      // A queued call a takeover interrupted is refused not-started when it
      // reaches the front — even if Done already landed, its intent predates
      // the user's changes. The gate recheck covers other sessions (TAB_LOCKED).
      if (entry.interrupted) throw entry.interrupted;
      const refused = gateRefusal(tabId, tool, p, sessionId, { taskId, grant: tabLocks.grantOf(tabId) });
      if (refused) throw refused;
      // X1: a call its caller cancelled while it queued behind the tab's mutex never runs.
      if (controller.signal.aborted) throw cancelledError();
      // Record that this agent is acting on the tab so the popup's Open Tabs
      // list shows it as controlled rather than "free" (a plain call takes no
      // lock). Started only once the call really runs, not while it queues;
      // the outer finally ends it whatever the rest of this task throws.
      const call = tabControl.begin(tabId, sessionId, agentName);
      beginTaskCursorCall(tabId, taskId);
      try {
        setCurrentActivity(tool);
        updateBadge('active');
        let movementLockEnabled = null;
        try { movementLockEnabled = await agentMouseMovementLockEnabled(); } catch { /* fail closed below */ }
        if (taskId && sessionId && movementLockEnabled === false) {
          await releaseTaskLockShields(taskId, sessionId, hideLockShield);
        }
        let shieldPromise = null;
        let shieldInstalled = false;
        // Agent control shows the blue input shield;
        // the label names the AGENT (user request: "agent {name} controlling the tab"), not the
        // running tool. agentName is a top-level WS field (audit M1); fall back
        // to a generic label for anonymous direct-WS callers.
        // A disabled movement lock keeps the historical best-effort shield. When
        // the user enabled it, the action must not run unless the shield is active.
        let shieldFailure = null;
        if (canDrawShield(tabId)) {
          const showCursor = !!(await overlayStep(agentCursorEnabled(tabId)));
          shieldPromise = showLockShield(tabId, agentName ? `agent ${agentName} controlling the tab` : 'agent controlling the tab', showCursor, movementLockEnabled === true, { sessionId, agentName, taskId });
          // Distinguish a slow injection from a refused one: the bare
          // overlayStep timeout used to read as an unexplained failure.
          const outcome = await Promise.race([
            shieldPromise.then((v) => ({ v }), (e) => ({ e })),
            new Promise((r) => setTimeout(() => r({ timeout: true }), OVERLAY_MS)),
          ]);
          shieldInstalled = outcome.v === true;
          if (outcome.timeout) shieldFailure = `shield injection did not answer within ${OVERLAY_MS}ms (page busy, frozen, or still loading)`;
          else if (outcome.e) shieldFailure = outcome.e?.message || String(outcome.e);
          if (shieldInstalled && movementLockEnabled === true && taskId && sessionId) {
            shieldInstalled = retainTaskLockShield(tabId, sessionId, taskId);
          }
          if (!shieldInstalled) {
            // A timed-out injection cannot be cancelled. Remove a late shield
            // once its promise settles so it cannot outlive this call.
            void shieldPromise.then((installed) => installed && hideLockShield(tabId)).catch(() => {});
          }
        } else {
          shieldFailure = wedgedTabs.has(tabId)
            ? 'the tab is wedged/frozen, so no shield can be drawn on it'
            : 'a JavaScript dialog is open on the tab, so no shield can be drawn yet';
        }
        try {
          // A takeover during the shield step refuses the call not-started,
          // ahead of the shield/setting errors it also caused.
          if (entry.interrupted) throw entry.interrupted;
          const refusedNow = gateRefusal(tabId, tool, p, sessionId, { taskId, grant: tabLocks.grantOf(tabId) });
          if (refusedNow) throw refusedNow;
          if (movementLockEnabled === null) {
            throw new Error('MOUSE_MOVEMENT_LOCK_UNAVAILABLE: could not read the mouse-movement lock setting, so the tab was left untouched. Fix: reload the Browser Controller extension in this profile (chrome://extensions), then retry.');
          }
          if (movementLockEnabled && !shieldInstalled) {
            throw new Error(shieldFailure
              ? `MOUSE_MOVEMENT_LOCK_UNAVAILABLE: could not install the input shield (${shieldFailure}), so the tool action was not sent. `
                + 'The mouse-movement lock is on in this Chrome profile and refuses to run unshielded. '
                + 'Fix: reload the page or the Browser Controller extension in this profile (chrome://extensions), '
                + 'or turn the mouse-movement lock off in the extension settings.'
              : shieldUnavailableMessage(tabId));
          }
          // The shield step above can take a while: check again before the handler sends anything.
          if (controller.signal.aborted) throw cancelledError();
          markCallStarted(entry);
          const outcome = await raceInterruption(entry,
            dispatch(tool, p, sessionId, agentName, controller.signal, p?.observe === true, msg.activityContext));
          if (outcome.kind === 'result') {
            sendToolResponse(id, outcome.value);
            noteTabSetting(tool, p, sessionId, outcome.value);
          } else {
            sendErrorResponse(id, outcome.error);
            // Answered, result suppressed; the mutex stays held until the
            // zombie handler settles so nothing runs beside it.
            if (outcome.kind === 'interrupted') {
              const settled = await outcome.settled;
              // A setting the zombie installed before the freeze (mock,
              // emulation, body capture) is still this session's: claim it
              // so session release clears it instead of leaving it live and
              // unowned after Done. A refused/failed zombie claims nothing.
              if (settled.kind === 'result') noteTabSetting(tool, p, sessionId, settled.value);
            }
          }
        } catch (err) {
          sendErrorResponse(id, err);
        } finally {
          setCurrentActivity(null);
          updateBadge(isWsConnected() ? 'connected' : 'disconnected');
          // Keep blocking manual input while the tab still shows as controlled.
          // Task shields have their own lifetime; an ordinary call gets the control linger.
          // A wedged renderer cannot run cleanup; discard its state so the next document is not re-locked.
          if (entry.interrupted) {
            // The Done restore owns the shield now; this call's cleanup must
            // not linger/hide it out from under the owner or the resumed agent.
          } else if (wedgedTabs.has(tabId)) {
            discardLockShieldState(tabId);
          } else if (shieldInstalled && movementLockEnabled && !taskId && tabControl.canLinger(call)) {
            const linger = lingerLockShield(tabId, CONTROL_LINGER_MS);
            if (!getOpenDialog(tabId)) await overlayStep(linger);
          } else {
            const visible = tabControl.canLinger(call) && await overlayStep(agentCursorEnabled(tabId));
            // Owned tabs remain controlled until release; shared tabs use the normal activity linger.
            const linger = visible ? (sessionId && tabLocks.owner(tabId) === sessionId ? -1 : CONTROL_LINGER_MS) : 0;
            const removeShield = () => linger ? hideLockShield(tabId, linger) : hideLockShield(tabId);
            // A JavaScript dialog blocks removal until answered, so submit that cleanup without awaiting.
            // Otherwise overlayStep bounds the removal wait.
            if (getOpenDialog(tabId)) removeShield().catch(() => {});
            else await overlayStep(removeShield());
          }
        }
      } finally {
        tabControl.end(call);
        endTaskCursorCall(tabId, taskId);
      }
    },
  )
    .catch((err) => {
      sendErrorResponse(id, err);
    })
    .finally(() => {
      activeControllers.delete(id);
      finishActiveCall(entry);
    });
}
