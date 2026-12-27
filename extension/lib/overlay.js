/**
 * Page overlays (extracted from background.js). The lock shield is a
 * translucent full-viewport input-capture layer with a blue inner frame. The
 * router can retain the input block during the control linger or between task
 * steps. With movement protection off, the agent cursor can keep a visual-only
 * frame. A tab lock draws no frame alone.
 * The agent cursor (drawn by the shared page runtime, lib/page-dom.js) is opt-in
 * (popup setting, see agentCursorEnabled) and only needs hiding from screenshots.
 * A running task turns it on for its own calls when the setting was never
 * touched (lib/task-cursor.js) — an explicit opt-out is never overridden.
 */
import { persistSessionState, tabControl, taskLockShields } from './state.js';
import { disableTaskCursor, enableTaskCursor } from './task-cursor.js';
export { AGENT_CURSOR_KEY, agentCursorEnabled, beginTaskCursorCall, endTaskCursorCall, isTaskCursorEnabled } from './task-cursor.js';
import { serializeUserControlState, userControlFor } from './user-control.js';
import { isInputRelease, userControlCdpGate } from './user-control-gate.js';
import {
  deriveShieldContext, forgetUserControlUi, hideUserControlUi, injectUserControlFrame,
  installUserControlUi, moveUserControlUi, refreshUserControlUi, registerUserControlShieldHooks,
  suspendShieldPage, updateUserControlContext, updateUserControlExpiry, userControlPhaseFor,
} from './user-control-ui.js';
import { clearAgentInputPermit, createAgentInputPermit, installAgentInputPermit } from './agent-input-permit.js';
import {
  discardTaskLockShields, forgetTaskLockShield, hasTaskLockShield as hasTaskLockLease, moveTaskLockShield,
  releaseTaskLockShields, retainTaskLockShield as retainTaskLockLease,
} from './task-locks.js';

export const AGENT_MOUSE_MOVEMENT_LOCK_KEY = 'agentMouseMovementLock';

const activeShields = new Map();
const activeShieldAliases = new Map();
// Why the last shield install on a tab failed, in Chrome's own words. The
// movement lock fails closed, so this reason is the only diagnosis the
// caller gets; swallowing it left a bare MOUSE_MOVEMENT_LOCK_UNAVAILABLE.
const shieldInstallFailures = new Map();

export function shieldInstallFailure(tabId) {
  return shieldInstallFailures.get(resolveShieldTabId(tabId)) ?? shieldInstallFailures.get(tabId) ?? null;
}

function noteShieldFailure(tabId, reason) {
  shieldInstallFailures.set(tabId, String(reason || 'unknown error'));
}

/** The fail-closed refusal, with the recorded cause and the actionable fixes. */
export function shieldUnavailableMessage(tabId, what = 'the input shield', consequence = 'the tool action was not sent') {
  const reason = shieldInstallFailure(tabId);
  return `MOUSE_MOVEMENT_LOCK_UNAVAILABLE: could not install ${what}`
    + (reason ? ` (${reason})` : '')
    + `, so ${consequence}. The mouse-movement lock is on in this Chrome profile and refuses to run unshielded. `
    + 'Fix: reload the Browser Controller extension in this profile (chrome://extensions), '
    + 'grant it site access if Chrome withheld it, use a regular web tab (protected pages such as chrome:// or the Web Store cannot take a shield), '
    + 'or turn the mouse-movement lock off in the extension settings.';
}

function resolveShieldTabId(tabId) {
  return activeShieldAliases.get(tabId) ?? tabId;
}

/** Resolve a replaced tab id before looking up its task lease. */
export function hasTaskLockShield(tabId, sessionId, taskId) {
  return hasTaskLockLease(resolveShieldTabId(tabId), sessionId, taskId);
}

/** Add a task lease to the current tab id, even if navigation replaced its source tab. */
export function retainTaskLockShield(tabId, sessionId, taskId) {
  const retained = retainTaskLockLease(resolveShieldTabId(tabId), sessionId, taskId);
  if (retained) void updateUserControlContext(resolveShieldTabId(tabId),
    deriveShieldContext({ sessionId, taskId }, tabControl.controller(tabId), null));
  return retained;
}

/** Install a task lease on a newly-created or newly-selected tab before returning it to the task runner. */
export async function ensureTaskLockShield(tabId, sessionId, taskId, label) {
  let enabled;
  try {
    enabled = await agentMouseMovementLockEnabled();
  } catch (err) {
    noteShieldFailure(tabId, `could not read the mouse-movement lock setting: ${err?.message || err}`);
    return false;
  }
  if (!enabled) {
    await releaseTaskLockShields(taskId, sessionId, hideLockShield);
    return true;
  }
  if (hasTaskLockShield(tabId, sessionId, taskId)) return true;
  if (!await showLockShield(tabId, label, false, true, { sessionId, taskId })) return false;
  return retainTaskLockShield(tabId, sessionId, taskId);
}

/** Reinstall persisted task shields after Chrome recycles the MV3 service worker. */
export async function restoreTaskLockShields() {
  if (taskLockShields.size === 0) return true;
  let enabled = null;
  try {
    enabled = await agentMouseMovementLockEnabled();
  } catch {
    // A failed preference read must not reopen a page whose persisted task lease
    // says the shield was active. The next routed call fails closed if unreadable.
  }
  if (enabled === false) {
    taskLockShields.clear();
    persistSessionState();
    return true;
  }

  let restored = true;
  let changed = false;
  for (const [tabId, leases] of [...taskLockShields]) {
    if (leases.size === 0 || !await chrome.tabs.get(tabId).catch(() => null)) {
      taskLockShields.delete(tabId);
      changed = true;
      continue;
    }
    const lease = [...leases.values()][0];
    // A takeover restored with the leases keeps the notch, not the shield.
    const phase = userControlPhaseFor(tabId);
    const installed = phase && phase !== 'agent'
      ? await injectUserControlFrame(tabId) && await refreshUserControlUi(tabId)
      : await showLockShield(tabId, 'agent controlling the tab', false, true,
        lease ? { sessionId: lease.sessionId, taskId: lease.taskId } : null);
    if (!installed) restored = false;
  }
  if (changed) persistSessionState();
  return restored;
}

/**
 * Rebuild pill/notch state for every restored takeover after a worker
 * recycle: the records persisted, but the UI registry and shield state did
 * not, so without this the page notch's Done would fail sender validation
 * and the tab would strand in user control. refreshLockShield restores the
 * correct phase per record and completes an interrupted pending/resuming
 * transition. Runs at startup after loadSessionState (connection.js).
 */
export async function restoreUserControlShields() {
  let restored = true;
  for (const record of serializeUserControlState().records) {
    if (!await chrome.tabs.get(record.tabId).catch(() => null)) continue;
    if (!await refreshLockShield(record.tabId)) restored = false;
  }
  return restored;
}

/**
 * Task-mode cursor override (Gap D): the runner enables the cursor when a
 * task starts and disables it only when the task settles (done/failed) or is
 * cancelled — a pause (taskLockRelease) never reaches here, so the cursor
 * stays visible while the task waits for the user. Disabling removes the
 * cursor element from every tab the task drove, at once, instead of leaving
 * it to the page's 30 s idle fade. It never fights the linger timer: after a
 * step the linger path may hide the cursor, and the next task step re-shows it.
 */
export async function setTaskCursorEnabled(taskId, enabled) {
  if (typeof taskId !== 'string' || typeof enabled !== 'boolean') return false;
  if (enabled) return enableTaskCursor(taskId);
  const tabIds = disableTaskCursor(taskId);
  for (const tabId of tabIds) {
    // Never throws (clearAgentCursor swallows page errors); awaited so a
    // settle that follows immediately sees the cursor gone.
    await clearAgentCursor(tabId);
  }
  return true;
}

/** The optional pointer-movement shield, read once when each tool call starts. */
export async function agentMouseMovementLockEnabled() {
  return (await chrome.storage.local.get(AGENT_MOUSE_MOVEMENT_LOCK_KEY))?.[AGENT_MOUSE_MOVEMENT_LOCK_KEY] === true;
}

/** Dispatch one CDP input while briefly letting it reach the page through the shield. */
export async function dispatchAgentInput(tabId, send, method, params) {
  const targetTabId = resolveShieldTabId(tabId);
  const shieldState = activeShields.get(targetTabId);
  // While the user holds the tab, agent input is refused (the agent cannot
  // press Done); a release still goes out so no press stays down. In the user
  // phase the shield listeners are suspended and the frame lets input through,
  // so a release needs no permit; in pending/resuming it does, but clearing
  // that permit must not restore the frame's hit-testing over the owner.
  const refused = userControlCdpGate(targetTabId, method, params);
  if (refused) throw refused;
  const phase = userControlPhaseFor(targetTabId);
  const userHeld = phase && phase !== 'agent';
  if (userHeld && phase === 'user' && isInputRelease(method, params)) return send(method, params);
  if (!shieldState?.options.blockMouseMovement) return send(method, params);
  if (!shieldState.readiness || !await shieldState.readiness) {
    throw new Error('AGENT_INPUT_SHIELD_UNAVAILABLE: the movement shield is not installed in the current tab.');
  }

  const permit = createAgentInputPermit(method, params);
  if (userHeld) permit.restoreMouseTarget = false;
  const frameIds = await installAgentInputPermit(targetTabId, permit);

  try {
    return await send(method, params);
  } finally {
    try {
      await clearAgentInputPermit(targetTabId, permit.id, {
        restoreMouseTarget: permit.restoreMouseTarget ?? permit.allowMouseTarget, frameIds,
      });
    } catch {
      // The page may have navigated or closed while the input was in flight.
    }
  }
}

// Lock-shield: a full-viewport translucent frame with a blue inner glow. The frame is
// normally visual only: pointer-events:none keeps it out of hit-testing, so
// the page keeps its hover state. The optional movement lock switches hit-
// testing on to suppress CSS :hover, and temporarily switches it off for one
// trusted agent CDP dispatch.
// The USER's input is blocked by capture-phase listeners on `document`, which
// cancel pointer, key and wheel events before any page handler sees them. The
// agent's own synthetic events (isTrusted:false) and its CDP input pass through.
// Focus events are not intercepted: swallowing them broke the page's
// focus handlers. See specs/tab-control-lock/.
// `label` (optional) renders a status badge INSIDE the frame (the router passes
// the agent's name). Returns whether the injection succeeded — on protected pages
// (chrome:// …) it silently never appears, and callers must be able to say so
// instead of reporting a protected lock (audit HIGH #4).
async function injectLockShield(tabId, options, frameId = null, expiresAt = null) {
  try {
    const results = await chrome.scripting.executeScript({
      target: frameId != null
        ? { tabId, frameIds: [frameId] }
        : options.blockMouseMovement ? { tabId, allFrames: true } : { tabId },
      func: (lbl, cursorActive, blockMouse, deadline) => {
        if (deadline && deadline <= Date.now()) return false;
        const isTopFrame = window === window.top;
        const root = document.documentElement;
        const previous = root.__bcShieldDocListeners;
        if (previous && typeof previous.fn === 'function' && Array.isArray(previous.types)) {
          clearTimeout(previous.timer);
          for (const type of previous.types) document.removeEventListener(type, previous.fn, { capture: true });
        }
        root.__bcShieldDocListeners = null;

        let el = isTopFrame ? document.getElementById('__bc-lock-shield') : null;
        // An idle visual frame has no input listeners; replace it with a fresh
        // active shield so this call gets its own blocking lifetime.
        if (el && !previous) {
          clearTimeout(el.__bcVisualTimer);
          el.remove();
          el = null;
        }
        if (isTopFrame && cursorActive) {
          const cursor = document.querySelector('[data-bc-cursor]');
          if (cursor) {
            clearTimeout(cursor.__bcIdle);
            cursor.style.opacity = '1';
          }
        }
        if (isTopFrame && !el) {
          el = document.createElement('div');
          el.id = '__bc-lock-shield';
          el.style.cssText =
            'position:fixed;inset:0;z-index:2147483647;pointer-events:none;' +
            'background:' +
              'linear-gradient(to right,  rgba(37,99,235,.48) 0%, transparent 4%),' +
              'linear-gradient(to left,   rgba(37,99,235,.48) 0%, transparent 4%),' +
              'linear-gradient(to bottom,rgba(37,99,235,.48) 0%, transparent 5%),' +
              'linear-gradient(to top,    rgba(37,99,235,.48) 0%, transparent 5%);' +
            'box-shadow:inset 0 0 35px 7.5px rgba(37,99,235,.25);';
          root.appendChild(el);
        }
        if (el) {
          el.__bcBlockMouseMovement = blockMouse;
          el.style.background =
            'linear-gradient(to right, rgba(37,99,235,.48) 0%, transparent 4%),'
            + 'linear-gradient(to left, rgba(37,99,235,.48) 0%, transparent 4%),'
            + 'linear-gradient(to bottom, rgba(37,99,235,.48) 0%, transparent 5%),'
            + 'linear-gradient(to top, rgba(37,99,235,.48) 0%, transparent 5%)';
          el.style.boxShadow = 'inset 0 0 35px 7.5px rgba(37,99,235,.25)';
          // Hit-testing this transparent frame suppresses page :hover styles as
          // well as mouse events. Agent CDP dispatches briefly pass through it.
          el.style.pointerEvents = blockMouse ? 'auto' : 'none';
        }
        window.__bcMouseMovementLockActive = blockMouse;

        const block = (e) => {
          // Synthetic page events remain available to browser_evaluate.
          if (e.isTrusted === false) return;
          // Agent CDP events are admitted only for the current dispatch.
          const permit = window.__bcAgentInputPermit;
          const matchesPermit = permit
            && permit.until > Date.now()
            && Array.isArray(permit.eventTypes)
            && permit.eventTypes.includes(e.type)
            && (window !== window.top || permit.x == null || (
              Number.isFinite(e.clientX) && Number.isFinite(e.clientY)
              && Math.abs(e.clientX - permit.x) <= 1
              && Math.abs(e.clientY - permit.y) <= 1
            ));
          if (matchesPermit) {
            e.__bcAgentInputPermitId = permit.id;
            return;
          }
          if (!blockMouse && window.__bcAgentInputUntil > Date.now()) return;
          // An owner can still answer a vault approval card during an agent call.
          if (typeof e.composedPath === 'function' && e.composedPath().some((node) => node && (node.__bcVaultHost === true || node.__bcUserControlHost === true))) return;
          e.preventDefault();
          e.stopImmediatePropagation();
        };
        const pointerTypes = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'];
        const movementTypes = blockMouse ? [
          'pointermove', 'pointerover', 'pointerout', 'pointerenter', 'pointerleave',
          'mousemove', 'mouseover', 'mouseout', 'mouseenter', 'mouseleave',
          'dragstart', 'drag', 'dragend', 'dragenter', 'dragleave', 'dragover', 'drop',
        ] : [];
        const keyWheelTypes = ['keydown', 'keyup', 'wheel'];
        for (const type of [...pointerTypes, ...movementTypes]) document.addEventListener(type, block, { capture: true });
        for (const type of keyWheelTypes) document.addEventListener(type, block, { capture: true, passive: false });
        // Store per frame: document listeners survive removing the visual element.
        const binding = {
          fn: block,
          types: [...pointerTypes, ...movementTypes, ...keyWheelTypes],
          expireAt(at) {
            clearTimeout(binding.timer);
            binding.timer = setTimeout(() => {
              if (root.__bcShieldDocListeners !== binding) return;
              for (const type of binding.types) document.removeEventListener(type, block, { capture: true });
              root.__bcShieldDocListeners = null;
              window.__bcMouseMovementLockActive = false;
              if (isTopFrame) {
                clearTimeout(window.__bcShieldBadgeTimer);
                el.remove();
                const cursor = document.querySelector('[data-bc-cursor]');
                if (cursor) cursor.style.opacity = '0';
              }
            }, Math.max(0, at - Date.now()));
          },
        };
        root.__bcShieldDocListeners = binding;
        if (deadline) binding.expireAt(deadline);

        if (!isTopFrame) return;
        let badge = el.querySelector('.__bc-shield-label');
        if (lbl) {
          if (!badge) {
            badge = document.createElement('div');
            badge.className = '__bc-shield-label';
            badge.style.cssText =
              'position:fixed;top:12px;right:12px;background:linear-gradient(135deg,#667eea,#764ba2);color:#fff;' +
              'padding:6px 14px;border-radius:16px;font:500 13px system-ui,sans-serif;' +
              'box-shadow:0 4px 12px rgba(0,0,0,.15);pointer-events:none;';
            el.appendChild(badge);
          }
          badge.textContent = lbl;
          clearTimeout(window.__bcShieldBadgeTimer);
          window.__bcShieldBadgeTimer = setTimeout(() => badge.remove(), 60000);
        } else if (badge) {
          clearTimeout(window.__bcShieldBadgeTimer);
          badge.remove();
        }
      },
      args: [options.label, options.keepCursor, options.blockMouseMovement, ...(expiresAt ? [expiresAt] : [])],
    });
    const installed = Array.isArray(results) && results.some(({ result }) => result !== false);
    if (installed) shieldInstallFailures.delete(tabId);
    else noteShieldFailure(tabId, 'script injection ran but no frame accepted the shield (protected page, or the document was replaced)');
    return installed;
  } catch (err) {
    // Protected page / closed tab / withheld site access: keep Chrome's
    // message so the refusal can name the cause instead of guessing.
    noteShieldFailure(tabId, err?.message || String(err));
    return false;
  }
}

export async function showLockShield(tabId, label, keepCursor = false, movementLockOverride = undefined, context = null, restoring = false) {
  // While the user holds control the agent shield must not come back over
  // them; only the Done restore (restoring) may reinstall it. The router
  // gate that refuses the call itself is Task 3.
  if (!restoring && userControlPhaseFor(tabId) && userControlPhaseFor(tabId) !== 'agent') {
    noteShieldFailure(tabId, `the user holds control of this tab (phase: ${userControlPhaseFor(tabId)})`);
    return false;
  }
  const options = {
    label: label ?? null,
    keepCursor: keepCursor === true,
    blockMouseMovement: typeof movementLockOverride === 'boolean'
      ? movementLockOverride
      : await agentMouseMovementLockEnabled(),
  };
  const shieldContext = deriveShieldContext(context, tabControl.controller(tabId),
    [...(taskLockShields.get(tabId)?.values() ?? [])]);
  const shieldState = { options, readiness: null, expiresAt: null, context: shieldContext };
  activeShields.set(tabId, shieldState);
  const installation = injectLockShield(tabId, options);
  shieldState.readiness = installation;
  if (!await installation) {
    await hideLockShield(tabId);
    return false;
  }
  const activeTabId = resolveShieldTabId(tabId);
  if (activeShields.get(activeTabId) === shieldState && shieldState.readiness === installation) {
    shieldState.readiness = Promise.resolve(true);
  }
  // The takeover pill belongs to movement shields only; a visual-only frame
  // (movement lock off) takes any stale pill down with it.
  if (options.blockMouseMovement && shieldContext) {
    await installUserControlUi(tabId, shieldContext, { expiresAt: shieldState.expiresAt });
  } else if (!options.blockMouseMovement) {
    await hideUserControlUi(tabId);
  }
  return true;
}

/** Let the page release itself after a normal call, even if the worker has stopped. */
export async function lingerLockShield(tabId, lingerMs) {
  const targetTabId = resolveShieldTabId(tabId);
  const shieldState = activeShields.get(targetTabId);
  if (!shieldState?.options.blockMouseMovement || hasTaskLockShield(targetTabId)) return;
  const phase = userControlPhaseFor(targetTabId);
  if (phase === 'user' || phase === 'takeover-pending') return;
  const expiresAt = Date.now() + lingerMs;
  void updateUserControlExpiry(targetTabId, expiresAt);
  shieldState.expiresAt = expiresAt;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: targetTabId, allFrames: true },
      func: (deadline) => document.documentElement.__bcShieldDocListeners?.expireAt(deadline),
      args: [expiresAt],
    });
  } catch {
    if (activeShields.get(targetTabId) === shieldState) await hideLockShield(targetTabId);
  }
}

/** Reapply the active shield when a top-level or child document commits. */
export async function refreshLockShield(tabId, frameId = null) {
  const phase = userControlPhaseFor(tabId);
  if (phase === 'user') {
    await injectUserControlFrame(tabId, frameId);
    await refreshUserControlUi(tabId, frameId);
    return true;
  }
  let shieldState = activeShields.get(tabId);
  if (!shieldState && (phase === 'takeover-pending' || phase === 'resuming')) {
    // Worker recycle lost the shield state; the restored record rebuilds it.
    const record = userControlFor(tabId);
    shieldState = {
      options: { label: 'agent controlling the tab', keepCursor: false, blockMouseMovement: true },
      readiness: null, expiresAt: null,
      context: { sessionId: record.sessionId, agentName: record.agentName, taskId: record.taskId },
    };
    activeShields.set(tabId, shieldState);
  }
  if (!shieldState) return false;
  const { options, expiresAt } = shieldState;
  if (expiresAt && expiresAt <= Date.now()) return false;
  if (!options.blockMouseMovement && frameId != null && frameId !== 0) return true;
  const installation = injectLockShield(tabId, options, frameId, expiresAt);
  shieldState.readiness = installation;
  const installed = await installation;
  if (activeShields.get(tabId) !== shieldState) {
    if (!activeShields.has(tabId)) await hideLockShield(tabId);
    return false;
  }
  if (shieldState.readiness === installation) shieldState.readiness = Promise.resolve(installed);
  if (installed && options.blockMouseMovement) await refreshUserControlUi(tabId, frameId);
  return installed;
}

/** Move the in-flight shield state before Chrome completes its tab replacement. */
export function moveLockShield(fromTabId, toTabId) {
  if (fromTabId === toTabId) return false;
  const shieldState = activeShields.get(fromTabId);
  if (!shieldState) {
    // No shield state (user phase after a worker recycle): the takeover UI
    // still follows the tab, and the caller refreshes it on the replacement.
    return moveUserControlUi(fromTabId, toTabId);
  }
  activeShields.delete(fromTabId);
  activeShields.set(toTabId, shieldState);
  moveTaskLockShield(fromTabId, toTabId);
  for (const [alias, target] of activeShieldAliases) {
    if (target === fromTabId) activeShieldAliases.set(alias, toTabId);
  }
  activeShieldAliases.set(fromTabId, toTabId);
  moveUserControlUi(fromTabId, toTabId);
  return true;
}

export function forgetLockShield(tabId) {
  activeShields.delete(tabId);
  forgetTaskLockShield(tabId);
  forgetUserControlUi(tabId);
  // A removed source tab may still be the id captured by an in-flight router
  // finally block. Keep that alias until hideLockShield resolves its replacement.
  for (const [alias, target] of activeShieldAliases) {
    if (target === tabId) activeShieldAliases.delete(alias);
  }
}

export function discardLockShieldState(tabId) {
  const targetTabId = resolveShieldTabId(tabId);
  activeShields.delete(tabId);
  activeShields.delete(targetTabId);
  discardTaskLockShields(tabId, targetTabId);
  for (const [alias, target] of activeShieldAliases) {
    if (alias === tabId || target === targetTabId) activeShieldAliases.delete(alias);
  }
}

export async function hideLockShield(tabId, lingerMs = 0) {
  const targetTabId = resolveShieldTabId(tabId);
  // Done (or Task 3 session-release lifecycle) ends user control, never a
  // per-call shield cleanup landing while the owner is typing.
  if (userControlPhaseFor(targetTabId) && userControlPhaseFor(targetTabId) !== 'agent') return;
  // A browser_task may issue several independent MCP calls. Per-call cleanup
  // must not reopen the page between those steps while its task lease is live.
  if (hasTaskLockShield(targetTabId)) return;
  discardLockShieldState(tabId);
  try {
    await chrome.scripting.executeScript({
      // The service worker may have restarted and lost which frames held the active shield.
      target: { tabId: targetTabId, allFrames: true },
      func: (linger) => {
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
        if (window !== window.top) return;
        const el = document.getElementById('__bc-lock-shield');
        if (!el) return;
        clearTimeout(el.__bcVisualTimer);
        clearTimeout(el.__bcAgentPermitTimer);
        el.style.pointerEvents = 'none';
        el.__bcBlockMouseMovement = false;
        if (linger) {
          // The frame may remain as a visual cue, but never retains hit-testing.
          if (linger > 0) el.__bcVisualTimer = setTimeout(() => el.remove(), linger);
          const cursor = document.querySelector('[data-bc-cursor]');
          if (cursor) {
            clearTimeout(cursor.__bcIdle);
            if (linger > 0) cursor.__bcIdle = setTimeout(() => { cursor.style.opacity = '0'; }, linger);
          }
        } else {
          el.remove();
        }
      },
      ...(lingerMs !== 0 ? { args: [lingerMs] } : {}),
    });
  } catch {}
  await hideUserControlUi(targetTabId);
}

/** Temporarily hide the visual frame during screenshots without changing input protection. */
export async function setLockShieldHidden(tabId, hidden) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (hide) => {
        const frame = document.getElementById('__bc-lock-shield');
        if (frame) frame.style.opacity = hide ? '0' : '';
      },
      args: [hidden],
    });
  } catch {}
}

/** Remove the pointer when its controlling session or tab lock is released. */
export async function clearAgentCursor(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const cursor = document.querySelector('[data-bc-cursor]');
        if (cursor) {
          clearTimeout(cursor.__bcIdle);
          cursor.remove();
        }
      },
    });
  } catch {}
}

/**
 * Hide or restore the agent cursor (lib/page-dom.js) around a screenshot, so
 * it never covers what the agent is looking at. Cosmetic: never throws, and
 * bounded so a page that stops answering can't hold the screenshot hostage.
 */
export async function setAgentCursorHidden(tabId, hidden) {
  let timer;
  const toggle = (async () => {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: (h) => {
          // display, not visibility: the cursor's parts reset inherited styles.
          const el = document.querySelector('[data-bc-cursor]');
          if (el) el.style.display = h ? 'none' : 'block';
        },
        args: [hidden],
      });
    } catch {}
  })();
  await Promise.race([toggle, new Promise((r) => { timer = setTimeout(r, 1000); })]);
  clearTimeout(timer);
}

// User-control handover mechanics (lib/user-control-ui.js owns validation and
// phase transitions): suspend removes input blocking so the owner can type;
// restore reinstalls the movement shield, then lingers it like a finished
// call unless a task lease holds it, and reports the pill expiry.
registerUserControlShieldHooks({
  suspend: (tabId) => suspendShieldPage(tabId),
  restore: async (tabId, context) => {
    const label = context.agentName ? `agent ${context.agentName} controlling the tab` : 'agent controlling the tab';
    if (!await showLockShield(tabId, label, false, true, context, true)) return { ok: false };
    await lingerLockShield(tabId, 30_000);
    return { ok: true, expiresAt: activeShields.get(tabId)?.expiresAt ?? null };
  },
});
