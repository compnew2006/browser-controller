/**
 * Background side of the user-control pill/notch (design 2026-12-14, Task 2):
 * which tab shows the protected UI, for which shield context, and the
 * validation that turns its runtime messages into Task 1 state transitions.
 *
 * The page script (control/user-control-notch.js) runs in every frame's
 * isolated world. A takeover/Done message is accepted only from this
 * extension, the recorded tab, a frame the UI was installed into (Done:
 * the top frame), the recorded document where the sender carries one, with
 * the per-installation token, in the phase that message belongs to. The
 * token is never exported from this module and never enters the page DOM.
 *
 * Shield mechanics stay in lib/overlay.js, which registers suspend/restore
 * hooks here (overlay imports this module, never the reverse). Suspending
 * removes the shield's input listeners so the owner can type; restoring
 * reinstalls them BEFORE finishTakeover resolves any waiter. The router/CDP
 * gate that freezes the agent during user control is lib/user-control-gate.js
 * plus dispatch/router.js: the freeze fires from beginTakeover itself, and
 * the daemon started/finished frames hang off the event hooks below.
 */
import {
  beginResume, beginTakeover, finishTakeover, markUserControl, userControlFor,
} from './user-control.js';

const NOTCH_SCRIPTS = ['control/user-control-notch-assets.js', 'control/user-control-notch.js'];

/**
 * tabId -> { token, context: {sessionId, agentName, taskId}, phase,
 *            expiresAt, frames: Map<frameId, documentId|null> }
 */
const uiByTab = new Map();

/**
 * tabId -> {kind, promise}: the one takeover/resume completion in flight.
 * A duplicate caller for the same transition (navigation refresh racing the
 * message handler) joins it instead of running a second suspend/restore
 * whose loser would paint the wrong phase; the opposite transition chains
 * after it, so a Done pressed while the takeover is still configuring the
 * notch cannot be overwritten by that configure landing late.
 */
const completionByTab = new Map();

function completeOnce(tabId, kind, run) {
  const existing = completionByTab.get(tabId);
  if (existing?.kind === kind) return existing.promise;
  const promise = (async () => {
    if (existing) await existing.promise.catch(() => null);
    return run();
  })();
  const slot = { kind, promise };
  completionByTab.set(tabId, slot);
  const clear = () => { if (completionByTab.get(tabId) === slot) completionByTab.delete(tabId); };
  promise.then(clear, clear);
  return promise;
}

let shieldHooks = { suspend: null, restore: null };
let eventHooks = { started: null, finished: null };

/** Overlay registers how to suspend/restore the input shield around user control. */
export function registerUserControlShieldHooks(hooks) {
  shieldHooks = { suspend: hooks?.suspend ?? null, restore: hooks?.restore ?? null };
}

/**
 * Daemon started/finished frames hang off these hooks (the router registers
 * them into lib/user-control-events.js). `started(record)` runs after
 * markUserControl; `finished(record)` after finishTakeover (shield already
 * restored, waiters already resolved). A throwing hook never strands the tab.
 */
export function registerUserControlEventHooks(hooks) {
  eventHooks = { started: hooks?.started ?? null, finished: hooks?.finished ?? null };
}

function emit(hook, record) {
  try { hook?.(record); } catch { /* notification is best-effort; state is durable */ }
}

const cleanContext = (context) => (context && typeof context.sessionId === 'string' && context.sessionId
  ? {
    sessionId: context.sessionId,
    agentName: typeof context.agentName === 'string' && context.agentName ? context.agentName : null,
    taskId: typeof context.taskId === 'string' && context.taskId ? context.taskId : null,
  }
  : null);

function newToken() {
  return globalThis.crypto?.randomUUID?.() ?? `uc-ui-${Date.now()}-${Math.random()}`;
}

function configFor(entry) {
  return {
    token: entry.token,
    phase: entry.phase,
    agentName: entry.context.agentName,
    lang: chrome.i18n?.getUILanguage?.() || 'en',
    expiresAt: entry.phase === 'agent' ? entry.expiresAt : null,
  };
}

/** Runs in the frame's isolated world, where control/user-control-notch.js defined the UI. */
function configureUi(config) {
  return globalThis.__bcUserControl?.configure(config) === true;
}
function hideUi() {
  return globalThis.__bcUserControl?.hide() === true;
}

/**
 * Inject the page script (idempotent there) and configure it, in all frames
 * or one frame. Records which frame/document accepted it: that set is the
 * trusted UI state message validation checks senders against.
 */
async function pushUi(tabId, entry, frameId = null, { install = true } = {}) {
  const target = frameId == null ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] };
  try {
    const installed = install
      ? await chrome.scripting.executeScript({ target, world: 'ISOLATED', files: NOTCH_SCRIPTS })
      : [];
    const configured = await chrome.scripting.executeScript({
      target, world: 'ISOLATED', func: configureUi, args: [configFor(entry)],
    });
    let accepted = false;
    const installByFrame = new Map();
    for (const result of Array.isArray(installed) ? installed : []) {
      if (Number.isInteger(result?.frameId)) installByFrame.set(result.frameId, result);
    }
    // A frame is trusted only when its configure actually answered true: an
    // install result alone, or a missing/undefined configure result (frame
    // navigated mid-inject, script absent), proves nothing about that frame.
    for (const result of Array.isArray(configured) ? configured : []) {
      if (!Number.isInteger(result?.frameId) || result.result !== true) continue;
      const installResult = installByFrame.get(result.frameId);
      entry.frames.set(result.frameId,
        typeof result.documentId === 'string' ? result.documentId
          : typeof installResult?.documentId === 'string' ? installResult.documentId
            : entry.frames.get(result.frameId) ?? null);
      accepted = true;
    }
    // Configure-only push to a document that lost the script: install once.
    if (!accepted && !install) return pushUi(tabId, entry, frameId);
    return accepted;
  } catch {
    return false; // protected page / closed tab: the shield decides how to report
  }
}

/**
 * Install or refresh the pill for a movement shield. Only a shield with a
 * recorded owning session gets a pill: without one there is nobody to freeze
 * or resume, and a pill that cannot work is worse than none. A live takeover
 * record wins over the requested phase, so reinstalling a shield can never
 * relabel user control as agent control.
 */
export async function installUserControlUi(tabId, context, { expiresAt = null, frameId = null } = {}) {
  const clean = cleanContext(context);
  const record = userControlFor(tabId);
  const existing = uiByTab.get(tabId);
  if (!clean && !record && !existing) return false;
  const entry = existing ?? {
    token: newToken(),
    context: clean ?? { sessionId: record.sessionId, agentName: record.agentName, taskId: record.taskId },
    phase: 'agent',
    expiresAt: null,
    frames: new Map(),
  };
  if (clean && !record) entry.context = clean;
  if (clean && record && clean.sessionId === record.sessionId) entry.context = clean;
  entry.phase = record ? record.phase : 'agent';
  entry.expiresAt = expiresAt;
  uiByTab.set(tabId, entry);
  // Per-call shield renewals reconfigure only; navigation refresh installs.
  return pushUi(tabId, entry, frameId, { install: !existing || existing.frames.size === 0 });
}

/**
 * Refresh the UI after navigation (one frame) or worker recycle. With no
 * registry entry but a restored takeover record, the entry is rebuilt from
 * the record so the notch returns in the correct phase. A pending takeover
 * whose suspend was interrupted by navigation completes here; a resuming
 * one retries the restore. Returns false when this tab has no UI at all.
 */
export async function refreshUserControlUi(tabId, frameId = null) {
  const record = userControlFor(tabId);
  let entry = uiByTab.get(tabId);
  if (!entry) {
    if (!record) return false;
    entry = {
      token: newToken(),
      context: { sessionId: record.sessionId, agentName: record.agentName, taskId: record.taskId },
      phase: record.phase,
      expiresAt: null,
      frames: new Map(),
    };
    uiByTab.set(tabId, entry);
  }
  entry.phase = record ? record.phase : 'agent';
  const pushed = await pushUi(tabId, entry, frameId);
  // Re-read after the push: it may have straddled a whole takeover/Done
  // cycle, and completing from the stale snapshot would suspend the shield
  // in agent phase (or restore it over a new user phase). The completion
  // functions revalidate again at their start, after any chaining delay.
  const current = userControlFor(tabId);
  if (current?.phase === 'takeover-pending' || current?.phase === 'resuming') {
    if (current.phase === 'takeover-pending') await completeTakeover(tabId, entry, current);
    else await completeResume(tabId, entry, current);
    // This refresh's first push may have landed after the completion it
    // joined configured the final phase; re-push so the page ends correct.
    entry.phase = userControlFor(tabId)?.phase ?? 'agent';
    await pushUi(tabId, entry, frameId, { install: false });
  } else if (entry.phase !== (current?.phase ?? 'agent')) {
    // The cycle finished under this refresh's push: repaint the real phase
    // instead of leaving the stale snapshot's phase on the page.
    entry.phase = current?.phase ?? 'agent';
    await pushUi(tabId, entry, frameId, { install: false });
  }
  return pushed;
}

/** Record refreshed shield context (e.g. a task lease retained after install). */
export async function updateUserControlContext(tabId, context) {
  const entry = uiByTab.get(tabId);
  const clean = cleanContext(context);
  if (!entry || !clean) return false;
  if (entry.context.sessionId !== clean.sessionId) return false;
  entry.context = {
    ...entry.context, ...clean,
    agentName: clean.agentName ?? entry.context.agentName,
    taskId: clean.taskId ?? entry.context.taskId,
  };
  return pushUi(tabId, entry, null, { install: false });
}

/** The shield linger moved: the pill must expire with the shield it belongs to. */
export async function updateUserControlExpiry(tabId, expiresAt) {
  const entry = uiByTab.get(tabId);
  if (!entry) return false;
  entry.expiresAt = expiresAt;
  return pushUi(tabId, entry, null, { install: false });
}

/** Take the UI down with its shield (agent phase) and forget the token. */
export async function hideUserControlUi(tabId) {
  const entry = uiByTab.get(tabId);
  uiByTab.delete(tabId);
  completionByTab.delete(tabId);
  if (!entry) return false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true }, world: 'ISOLATED', func: hideUi,
    });
    return true;
  } catch {
    return false;
  }
}

/** Forget the UI without touching the page (tab closed/replaced away). */
export function forgetUserControlUi(tabId) {
  completionByTab.delete(tabId);
  return uiByTab.delete(tabId);
}

/** Tab replacement: the UI identity follows the tab, like the shield does. */
export function moveUserControlUi(fromTabId, toTabId) {
  const entry = uiByTab.get(fromTabId);
  if (!entry || fromTabId === toTabId) return false;
  uiByTab.delete(fromTabId);
  uiByTab.set(toTabId, entry);
  const completion = completionByTab.get(fromTabId);
  if (completion) { completionByTab.delete(fromTabId); completionByTab.set(toTabId, completion); }
  entry.frames.clear(); // documents did not survive the replacement
  return true;
}

/** Public view for overlay/tests: phase + context, never the token. */
export function userControlUiFor(tabId) {
  const entry = uiByTab.get(tabId);
  if (!entry) return null;
  return { phase: entry.phase, context: { ...entry.context }, expiresAt: entry.expiresAt };
}

/** The phase the UI must show for a tab, or null when it has no UI/record. */
export function userControlPhaseFor(tabId) {
  return userControlFor(tabId)?.phase ?? uiByTab.get(tabId)?.phase ?? null;
}

async function configureAll(tabId, entry) {
  return pushUi(tabId, entry, null, { install: false });
}

/** takeover-pending -> user: suspend the shield first, then release the owner. */
function completeTakeover(tabId, entry, record) {
  return completeOnce(tabId, 'takeover', () => runCompleteTakeover(tabId, entry, record));
}

async function runCompleteTakeover(tabId, entry, record) {
  // Revalidate phase + takeoverId at the start (N1): a stale snapshot whose
  // push or chaining straddled a full cycle must not suspend the shield in
  // agent phase and strand it suspended.
  const current = userControlFor(tabId);
  if (!current || current.takeoverId !== record.takeoverId || current.phase !== 'takeover-pending') return null;
  entry.phase = 'takeover-pending';
  await configureAll(tabId, entry);
  const suspended = shieldHooks.suspend ? await shieldHooks.suspend(tabId, entry.context).catch(() => false) : true;
  if (!suspended) return null;
  const marked = markUserControl(tabId, record.takeoverId);
  if (!marked) return null;
  entry.phase = 'user';
  entry.expiresAt = null;
  await configureAll(tabId, entry);
  emit(eventHooks.started, marked);
  return marked;
}

/**
 * resuming -> agent: reinstall the shield BEFORE finishTakeover, so waiters
 * and (Task 3) tasks are told to continue only once input is protected
 * again. On failure the owner stays in control and can press Done again.
 */
function completeResume(tabId, entry, record) {
  return completeOnce(tabId, 'resume', () => runCompleteResume(tabId, entry, record));
}

async function runCompleteResume(tabId, entry, record) {
  // Mirror revalidation (N1): never restore the shield over a newer takeover
  // or after this one already finished/failed back to user.
  const current = userControlFor(tabId);
  if (!current || current.takeoverId !== record.takeoverId || current.phase !== 'resuming') return null;
  entry.phase = 'resuming';
  await configureAll(tabId, entry);
  const restored = shieldHooks.restore
    ? await shieldHooks.restore(tabId, entry.context).catch(() => false)
    : true;
  const ok = restored === true || restored?.ok === true;
  if (!ok) {
    const back = markUserControl(tabId, record.takeoverId);
    entry.phase = 'user';
    await configureAll(tabId, entry);
    return back ? { failed: true, record: back } : null;
  }
  const finished = finishTakeover(tabId, record.takeoverId);
  if (!finished) return null;
  entry.phase = 'agent';
  entry.token = newToken(); // the Done token dies with the takeover
  entry.expiresAt = typeof restored?.expiresAt === 'number' ? restored.expiresAt : null;
  await configureAll(tabId, entry);
  emit(eventHooks.finished, finished);
  return { failed: false, record: finished };
}

/** The recorded UI a message claims to come from, or null when it is not trusted. */
function trustedEntry(msg, sender) {
  if (!msg || typeof msg !== 'object' || typeof msg.token !== 'string') return null;
  if (Object.keys(msg).some((key) => key !== 'type' && key !== 'token')) return null;
  const tabId = sender?.tab?.id;
  if (!sender || sender.id !== chrome.runtime.id || !Number.isInteger(tabId)) return null;
  if (!Number.isInteger(sender.frameId)) return null;
  const entry = uiByTab.get(tabId);
  if (!entry || entry.token !== msg.token) return null;
  if (!entry.frames.has(sender.frameId)) return null;
  const documentId = entry.frames.get(sender.frameId);
  if (documentId && typeof sender.documentId === 'string' && sender.documentId !== documentId) return null;
  return { tabId, entry };
}

/**
 * Runtime messages from the page script: {type:"userControlTakeover",token}
 * and {type:"userControlDone",token}. Returns true when handled (the reply
 * is async); anything else returns false for the next listener branch.
 * Duplicates in the phase they already reached answer idempotently; a
 * message in the wrong phase is refused and changes nothing.
 */
export function handleUserControlMessage(msg, sender, respond) {
  if (msg?.type !== 'userControlTakeover' && msg?.type !== 'userControlDone') return false;
  const trusted = trustedEntry(msg, sender);
  if (!trusted) {
    respond({ success: false, code: 'USER_CONTROL_UNTRUSTED' });
    return true;
  }
  const { tabId, entry } = trusted;
  const record = userControlFor(tabId);
  entry.phase = record ? record.phase : 'agent';

  if (msg.type === 'userControlTakeover') {
    if (record?.phase === 'user') {
      respond({ success: true, phase: 'user' });
      return true;
    }
    if (record && record.phase !== 'takeover-pending') {
      respond({ success: false, code: 'USER_CONTROL_PHASE' });
      return true;
    }
    const begun = record ?? beginTakeover(tabId, entry.context);
    if (!begun) {
      respond({ success: false, code: 'USER_CONTROL_CONTEXT' });
      return true;
    }
    completeTakeover(tabId, entry, begun).then((marked) => {
      respond(marked
        ? { success: true, phase: 'user' }
        : { success: false, code: 'USER_CONTROL_SUSPEND_FAILED', phase: 'takeover-pending' });
    }).catch(() => respond({ success: false, code: 'USER_CONTROL_SUSPEND_FAILED' }));
    return true;
  }

  // Done: the notch is top-frame only, so a child frame can never return control.
  if (sender.frameId !== 0) {
    respond({ success: false, code: 'USER_CONTROL_FRAME' });
    return true;
  }
  if (record?.phase === 'resuming') {
    respond({ success: true, phase: 'resuming' });
    return true;
  }
  if (!record || record.phase !== 'user') {
    respond({ success: false, code: 'USER_CONTROL_PHASE' });
    return true;
  }
  doneTransition(tabId, entry, record).then(respond);
  return true;
}

/**
 * The one Done transition, shared by the page notch and the popup's
 * return-control fallback: user -> resuming, shield reinstalled BEFORE
 * finishTakeover resolves waiters / emits the finished hook. A failed
 * restore leaves the user in control to retry. `record` must be in the
 * user phase; anything else is refused and changes nothing.
 */
async function doneTransition(tabId, entry, record) {
  const resuming = beginResume(tabId, record.takeoverId);
  if (!resuming) {
    return { success: false, code: 'USER_CONTROL_PHASE', phase: userControlFor(tabId)?.phase ?? 'agent' };
  }
  const result = await completeResume(tabId, entry, resuming).catch(() => null);
  return result && !result.failed
    ? { success: true, phase: 'agent' }
    : { success: false, code: 'USER_CONTROL_SHIELD_RESTORE_FAILED', phase: 'user' };
}

/**
 * Popup fallback for Done (plan Task 6): the side panel's Return control,
 * for when the notch is unavailable. Caller (events.js) has already
 * verified the popup sender; the takeoverId must still name the live
 * record, so a stale row can never return a later takeover. Runs the same
 * doneTransition as the notch — no parallel path. A takeover still
 * pending (suspend interrupted/failed) is rescued the same way: join the
 * in-flight completion, then return. Already-finished is a harmless
 * success; a restore failure keeps the user in control for a retry.
 */
export async function returnUserControlFromPopup(tabId, takeoverId) {
  if (!Number.isInteger(tabId)) return { success: false, code: 'USER_CONTROL_PHASE' };
  let record = userControlFor(tabId);
  if (!record) return { success: true, phase: 'agent' };
  if (typeof takeoverId !== 'string' || record.takeoverId !== takeoverId) {
    return { success: false, code: 'USER_CONTROL_PHASE', phase: record.phase };
  }
  let entry = uiByTab.get(tabId);
  if (!entry) {
    // Worker recycle lost the registry while the record lived: rebuild it
    // from the record, exactly as refreshUserControlUi does for the notch.
    entry = {
      token: newToken(),
      context: { sessionId: record.sessionId, agentName: record.agentName, taskId: record.taskId },
      phase: record.phase,
      expiresAt: null,
      frames: new Map(),
    };
    uiByTab.set(tabId, entry);
  }
  // Join an in-flight takeover/resume completion instead of racing it.
  if (record.phase !== 'user') {
    await completionByTab.get(tabId)?.promise.catch(() => null);
    record = userControlFor(tabId);
    if (!record) return { success: true, phase: 'agent' };
    if (record.takeoverId !== takeoverId) {
      return { success: false, code: 'USER_CONTROL_PHASE', phase: record.phase };
    }
    if (record.phase === 'takeover-pending') {
      // Suspend never completed, so the notch Done could never fire:
      // mark user-held and let the Done transition restore the shield.
      record = markUserControl(tabId, takeoverId) ?? record;
    }
    if (record.phase === 'resuming') {
      // Still resuming after joining: no completion was in flight (Done
      // began, then the worker recycled). Run the restore here instead of
      // refusing — the same completion the notch Done would have joined.
      entry.phase = 'resuming';
      const result = await completeResume(tabId, entry, record).catch(() => null);
      return result && !result.failed
        ? { success: true, phase: 'agent' }
        : { success: false, code: 'USER_CONTROL_SHIELD_RESTORE_FAILED', phase: 'user' };
    }
  }
  if (record.phase !== 'user') {
    return { success: false, code: 'USER_CONTROL_PHASE', phase: record.phase };
  }
  entry.phase = 'user';
  return doneTransition(tabId, entry, record);
}

/**
 * Shield context for a tab: the caller's explicit context wins, then the
 * live controller (router ordinary calls), then a task lease (between task
 * steps / after recycle). Null when no owning session is known.
 */
export function deriveShieldContext(explicit, controller, leases) {
  const lease = Array.isArray(leases) ? leases[0] : undefined;
  const sessionId = explicit?.sessionId ?? controller?.sessionId ?? lease?.sessionId ?? null;
  if (!sessionId) return null;
  return {
    sessionId,
    // Never cross-attribute: the controller's name belongs to its session only.
    agentName: explicit?.agentName
      ?? (controller?.sessionId === sessionId ? controller?.agentName : null) ?? null,
    taskId: explicit?.taskId ?? (lease?.sessionId === sessionId ? lease.taskId : null),
  };
}

/**
 * Suspend the shield's input blocking in every frame so the owner can type.
 * The frame element stays (the notch lives inside it, snapshot-excluded with
 * it); only the capture listeners and hit-testing go. False when no frame
 * accepted, so the takeover stays pending instead of stranding the owner
 * behind a shield that still blocks them.
 */
export async function suspendShieldPage(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        window.__bcMouseMovementLockActive = false;
        window.__bcAgentInputPermit = null;
        window.__bcAgentInputUntil = 0;
        clearTimeout(window.__bcAgentPermitTimer);
        const root = document.documentElement;
        const bound = root?.__bcShieldDocListeners;
        if (bound && typeof bound.fn === 'function' && Array.isArray(bound.types)) {
          clearTimeout(bound.timer);
          for (const type of bound.types) document.removeEventListener(type, bound.fn, { capture: true });
          root.__bcShieldDocListeners = null;
        }
        if (window === window.top) {
          const frame = document.getElementById('__bc-lock-shield');
          if (frame) frame.style.pointerEvents = 'none';
        }
        return true;
      },
    });
    return Array.isArray(results) && results.some(({ result }) => result === true);
  } catch {
    return false;
  }
}

/**
 * Draw the visual frame alone on a fresh document while the user controls
 * the tab (navigation): green, pointer-events none, no input listeners, so
 * the notch re-installs inside it and the owner is never re-blocked.
 */
export async function injectUserControlFrame(tabId, frameId = null) {
  try {
    await chrome.scripting.executeScript({
      target: frameId == null ? { tabId } : { tabId, frameIds: [frameId] },
      func: () => {
        if (window !== window.top) return true;
        const root = document.documentElement;
        let frame = document.getElementById('__bc-lock-shield');
        if (!frame) {
          frame = document.createElement('div');
          frame.id = '__bc-lock-shield';
          root.appendChild(frame);
        }
        frame.style.cssText =
          'position:fixed;inset:0;z-index:2147483647;pointer-events:none;'
          + 'background:'
          + 'linear-gradient(to right, rgba(22,163,74,.48) 0%, transparent 4%),'
          + 'linear-gradient(to left, rgba(22,163,74,.48) 0%, transparent 4%),'
          + 'linear-gradient(to bottom, rgba(22,163,74,.48) 0%, transparent 5%),'
          + 'linear-gradient(to top, rgba(22,163,74,.48) 0%, transparent 5%);'
          + 'box-shadow:inset 0 0 35px 7.5px rgba(22,163,74,.25);';
        return true;
      },
    });
    return true;
  } catch {
    return false;
  }
}
