/**
 * The agent freeze during user control (design 2026-12-14, Task 3): the
 * refusal every tab-targeted call gets while the user holds the tab, the
 * active-call registry a takeover interrupts, and the CDP gate.
 *
 * The router consults gateRefusal() before the mutex/dispatch and again
 * inside the mutex, so a queued call is refused when it reaches the front.
 * A call that was already dispatching when the takeover began is aborted and
 * answered USER_IN_CONTROL with its result suppressed; a call that had not
 * started is refused before dispatch and stays refused even if Done lands
 * before it reaches the front (its intent predates the user's changes).
 * The wire evidence distinguishing the two, for the task runner (Task 5):
 *
 *   {success:false, error:"USER_IN_CONTROL: …",
 *    result:{success:false, error:"USER_IN_CONTROL: …", code:"USER_IN_CONTROL",
 *            userControl:{code, tabId, takeoverId, epoch, sessionId, taskId,
 *                         phase, dispatchState:"not-started"|"in-flight",
 *                         started:boolean}}}
 *
 * not-started = the handler never ran, the step is not-run; in-flight = the
 * handler had begun, its outcome is unknown and must be reconciled after
 * Done, never blindly replayed. The bridge/daemon preserve `result` on the
 * rejection (unified error channel), so the runner reads it off the error.
 * Other sessions get plain TAB_LOCKED with no evidence: ownership is retained
 * by the owning session, and the takeoverId is not theirs to learn.
 */
import { ERROR_CODES } from './generated-contract.js';
import { registerCdpGate } from './cdp-session.js';
import { tabLockedMessage } from './tab-concurrency.js';
import {
  registerUserControlFreezeHook, userControlFor, userControlGate,
} from './user-control.js';

/** The exact USER_IN_CONTROL line the owning agent is answered with. */
export function userInControlMessage(tabId) {
  return `${ERROR_CODES.USER_IN_CONTROL}: The user is controlling tab ${tabId}. `
    + `Wait with browser_wait {tabId:${tabId}, until:"user-done"}; then take a fresh snapshot before acting.`;
}

/** The structured evidence object carried beside the error line. */
export function userControlEvidence(record, { started = false, taskId = null } = {}) {
  return {
    code: ERROR_CODES.USER_IN_CONTROL,
    tabId: record.tabId,
    takeoverId: record.takeoverId,
    epoch: record.epoch,
    sessionId: record.sessionId,
    taskId: taskId ?? record.taskId ?? null,
    phase: record.phase,
    dispatchState: started ? 'in-flight' : 'not-started',
    started: started === true,
  };
}

/** An Error carrying the exact line plus `.code` and `.userControl` evidence. */
export function userInControlError(record, options) {
  const err = new Error(userInControlMessage(record.tabId));
  err.code = ERROR_CODES.USER_IN_CONTROL;
  err.userControl = userControlEvidence(record, options);
  return err;
}

/** The wire response body for a USER_IN_CONTROL refusal (error + result payload). */
export function userInControlResponse(err) {
  return {
    success: false,
    error: err.message,
    result: { success: false, error: err.message, code: err.code, userControl: err.userControl },
  };
}

/**
 * May this call run on the tab now? Null when it may (no takeover, or an
 * exempt list/status/wait call). The owning session gets USER_IN_CONTROL;
 * any other session gets TAB_LOCKED — the agent keeps ownership while the
 * user borrows input. `grant` is the tab's lock grant when one exists, so
 * the TAB_LOCKED line names the owner exactly as runOnTab's would.
 */
export function gateRefusal(tabId, tool, params, sessionId, { started = false, taskId = null, grant = null } = {}) {
  if (!Number.isInteger(tabId)) return null;
  const record = userControlFor(tabId);
  if (!record) return null;
  const gate = userControlGate(tabId, tool, params);
  if (!gate.blocked) {
    // List/status metadata is exempt for everyone (other tabs are only
    // counted there). The user-done wait is the owning agent's wait: another
    // session waiting on the tab is still locked out of it.
    if (!(tool === 'browser_wait' && params?.until === 'user-done' && sessionId !== record.sessionId)) return null;
  }
  if (sessionId !== record.sessionId) {
    const owner = grant && grant.sessionId === record.sessionId
      ? grant
      : { sessionId: record.sessionId, agentName: record.agentName, since: record.startedAt };
    const err = new Error(tabLockedMessage(tabId, owner));
    err.code = ERROR_CODES.TAB_LOCKED;
    return err;
  }
  return userInControlError(record, { started, taskId });
}

/** Exempt calls are never interrupted by a takeover: list metadata and the wait. */
function isExempt(tool, params) {
  return (tool === 'browser_tabs' && (params?.action === undefined || params?.action === 'list'))
    || (tool === 'browser_wait' && params?.until === 'user-done');
}

/**
 * Calls the router has accepted and not yet answered, by request id. An entry
 * is created before the mutex (queued), marked started the moment dispatch
 * begins, and finished when its answer is sent. `interrupted` holds the
 * USER_IN_CONTROL error a takeover assigned it; `wake` resolves the race in
 * raceInterruption() so an in-flight call is answered promptly even when its
 * handler ignores the abort signal (the zombie's result is then suppressed,
 * and the mutex stays held until it settles, so nothing runs beside it).
 */
const activeCalls = new Map();

export function trackActiveCall({ id, tabId, sessionId, taskId = null, tool, params, controller }) {
  const entry = {
    // Tool and vault ids live in different namespaces; key by both.
    key: `${tool}:${String(id)}`,
    id, tabId, sessionId, taskId, tool, params, controller,
    started: false,
    interrupted: null,
    wake: null,
    interruptedPromise: null,
  };
  entry.interruptedPromise = new Promise((resolve) => { entry.wake = resolve; });
  if (id !== undefined && id !== null) activeCalls.set(entry.key, entry);
  return entry;
}

/** Dispatch is beginning: from here an interruption is in-flight/unknown. */
export function markCallStarted(entry) {
  if (entry) entry.started = true;
}

/** The call has been answered (or abandoned): stop tracking it. */
export function finishActiveCall(entry) {
  if (entry && activeCalls.get(entry.key) === entry) activeCalls.delete(entry.key);
}

/** Tab replacement: tracked calls follow the tab, like the record does. */
export function moveActiveCalls(fromTabId, toTabId) {
  for (const entry of activeCalls.values()) {
    if (entry.tabId === fromTabId) entry.tabId = toTabId;
  }
}

/**
 * Freeze the owning agent the moment a takeover begins (registered as the
 * state machine's freeze hook): abort its in-flight call on the tab and mark
 * its queued calls refused. Exempt calls (list, user-done wait) and other
 * sessions' calls are left alone — other sessions meet TAB_LOCKED at the
 * gate when they reach the front, and may run normally after Done.
 */
export function abortActiveCallsForTakeover(record) {
  for (const entry of activeCalls.values()) {
    if (entry.tabId !== record.tabId || entry.sessionId !== record.sessionId) continue;
    if (entry.interrupted || isExempt(entry.tool, entry.params)) continue;
    entry.interrupted = userInControlError(record, { started: entry.started, taskId: entry.taskId });
    try { entry.controller?.abort(entry.interrupted); } catch { /* already settled */ }
    entry.wake(entry.interrupted);
  }
}

registerUserControlFreezeHook(abortActiveCallsForTakeover);

/**
 * Race a dispatch promise against this call's takeover interruption.
 * Resolves {kind:'result', value} | {kind:'error', error} |
 * {kind:'interrupted', error}. The losing dispatch promise keeps a catch
 * attached, so a zombie handler settling later can neither leak its result
 * nor surface as an unhandled rejection; `onZombieSettled` runs when it does
 * settle after an interruption (mutex/cleanup bookkeeping).
 */
export function raceInterruption(entry, promise, onZombieSettled) {
  const settled = Promise.resolve(promise).then(
    (value) => ({ kind: 'result', value }),
    (error) => ({ kind: 'error', error }),
  );
  if (!entry) return settled;
  if (entry.interrupted) {
    void settled.then(() => onZombieSettled?.());
    return Promise.resolve({ kind: 'interrupted', error: entry.interrupted, settled });
  }
  return Promise.race([
    settled,
    entry.interruptedPromise.then((error) => {
      void settled.then(() => onZombieSettled?.());
      return { kind: 'interrupted', error, settled };
    }),
  ]);
}

/**
 * Input that cannot start a press: a release ends one already under way, so
 * it is let through (a button/key must not stay down because the user took
 * control mid-press). Turning drag interception OFF is cleanup; turning it
 * on would intercept the user's own drags, so only the off direction passes.
 */
function isInputRelease(method, params) {
  return (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased')
    || (method === 'Input.dispatchKeyEvent' && params?.type === 'keyUp')
    || (method === 'Input.dispatchTouchEvent' && (params?.type === 'touchEnd' || params?.type === 'touchCancel'))
    || (method === 'Input.dispatchDragEvent' && params?.type === 'cancel')
    || (method === 'Input.setInterceptDrags' && params?.enabled === false);
}

/**
 * CDP that only undoes agent machinery, allowed while the user controls the
 * tab so cleanup (session release, a zombie's finally, mock/body teardown)
 * can still run: input releases, letting a paused request through untouched,
 * switching a domain/interception/screencast off, and clearing an override
 * back to the page's own values. Everything else — observing (evaluate,
 * screenshot, getResponseBody, console replay), mutating (dialog answer,
 * file-input files, emulation overrides), or installing machinery that
 * would act/observe later (Fetch/Network/Runtime/Page enable, file-chooser
 * interception on) — is refused. The list is default-deny on purpose: a
 * method nobody classified must not reach the user's tab.
 */
function isCleanupCdp(method, params) {
  if (isInputRelease(method, params)) return true;
  if (method.endsWith('.disable')) return true; // Fetch/Network/Runtime/CSS/DOM/Debugger/…
  switch (method) {
    case 'Fetch.continueRequest': // the paused request goes on exactly as sent
    case 'Runtime.releaseObjectGroup':
    case 'Page.stopScreencast':
      return true;
    case 'Page.setInterceptFileChooserDialog':
    case 'Emulation.setFocusEmulationEnabled':
      return params?.enabled === false;
    case 'Emulation.clearDeviceMetricsOverride':
    case 'Emulation.clearGeolocationOverride':
      return true;
    case 'Emulation.setCPUThrottlingRate':
      return Number.isFinite(params?.rate) && params.rate <= 1;
    case 'Emulation.setUserAgentOverride':
      return params?.userAgent === '';
    case 'Emulation.setEmulatedMedia':
      return Array.isArray(params?.features)
        && params.features.every((feature) => feature?.value === '');
    case 'Network.emulateNetworkConditions': // the "none" preset: throttling off
      return params?.offline === false && params?.latency === 0
        && params?.downloadThroughput === -1 && params?.uploadThroughput === -1;
    case 'Debugger.setSkipAllPauses':
      return params?.skip === false;
    default:
      return false;
  }
}

/**
 * The CDP gate (registered into lib/cdp-session.js below): while a takeover
 * is pending, active, or resuming, agent CDP is refused except the cleanup
 * allowlist above — a handler that ignores its abort signal (a zombie) can
 * neither click/type, press Done, answer the user's dialog, install
 * mock/body/emulation machinery, nor observe the tab with its later steps.
 * New calls are already refused by the router gate; this is the backstop
 * for steps not yet sent when the freeze landed.
 */
export function userControlCdpGate(tabId, method, params) {
  if (typeof method !== 'string' || isCleanupCdp(method, params)) return null;
  const record = userControlFor(tabId);
  return record ? userInControlError(record, { started: true }) : null;
}

/**
 * Commit guard for handlers that store tab settings (mock rules, body
 * capture, navigate steps): a zombie that was gated mid-handler must not
 * commit its change after the freeze, or the setting would be live after
 * Done and owned by nobody. Throws the exact USER_IN_CONTROL error.
 */
export function assertNotUserControlled(tabId) {
  const record = userControlFor(tabId);
  if (record) throw userInControlError(record, { started: true });
}

export { isInputRelease };

// Registered on import (overlay/router/tabs all import this module, so the
// gate is live before any handler can dispatch): cdp-session cannot import
// this module back without cycling through state.js.
registerCdpGate(userControlCdpGate);
