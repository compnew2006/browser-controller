/**
 * Shared chrome.debugger session per tab.
 *
 * Trusted input (clicks/keys the page sees as isTrusted:true), background-tab
 * screenshots and REPL evaluate all go through CDP. Attaching per call costs a
 * round-trip and flashes the "is being debugged" banner on every action, and two
 * handlers attaching the same tab at once fail with "Another debugger is already
 * attached". So one session is kept per tab and detached after IDLE_MS without use.
 *
 * Every session also enables focus emulation: the page believes it has focus
 * even while its window is in the background, so focus/blur/focusin/focusout
 * fire as they would for a real user (legacy grids and lookups depend on them).
 *
 * Every session enables the Page domain too, so a JavaScript dialog that opens
 * while the session is attached is recorded (see getOpenDialog). Chrome reports a
 * dialog only to a session that had Page enabled before it opened. While agent input
 * runs, the session also intercepts file choosers (see holdFileChooser).
 */

import { raceReject } from './timing.js';
import { cardInputGate, cardsReady } from './vault-card.js';

/**
 * The user-control CDP gate (lib/user-control-gate.js registers itself on
 * import): importing it here would cycle (gate -> user-control -> state ->
 * this module). While the user controls a tab it refuses agent CDP except
 * the cleanup allowlist (input releases, continue/disable/clear), so no
 * handler path — dispatchAgentInput or a bare sender — can click, type,
 * press Done, answer a dialog, install capture/mock machinery, or observe.
 */
let userControlGate = null;
export function registerCdpGate(gate) {
  userControlGate = typeof gate === 'function' ? gate : null;
}
function cdpRefusal(tabId, method, params) {
  return userControlGate?.(tabId, method, params) ?? cardInputGate(tabId, method, params);
}
/** The USER_IN_CONTROL error for the tab, or null when the agent may act. */
function userControlRefusal(tabId) {
  return userControlGate?.(tabId, 'Runtime.evaluate', {}) ?? null;
}

export const IDLE_MS = 30_000;
/** A CDP command on a frozen renderer never answers: bound the setup probes. */
const SETUP_MS = 5_000;

function bounded(promise, what) {
  return raceReject(promise, SETUP_MS, `CDP ${what} timed out (page not responding)`);
}

/** tabId -> { ready: Promise<void>, timer, busy, emulation } */
const sessions = new Map();

/** tabId -> { type, message, defaultPrompt, url }: the JavaScript dialog Chrome reported open. */
const openDialogs = new Map();

/** tabId -> { state, reason }: overrides Chrome dropped when its debugger session ended. */
const lostEmulation = new Map();

/** tabId -> { holds, timer, ready }: agent input is running, so a file chooser it opens is intercepted. */
const chooserHolds = new Map();

/** tabId -> { frameId, mode, backendNodeId }: the file chooser Chrome intercepted and did not show. */
const openedChoosers = new Map();

function armIdle(tabId) {
  const s = sessions.get(tabId);
  if (!s) return;
  clearTimeout(s.timer);
  if (s.busy > 0) return; // a long withCdp() call is still using the session
  if (s.emulation && Object.keys(s.emulation).length) return; // detaching would drop the overrides
  if (openDialogs.has(tabId)) return; // only this session can answer the open dialog
  if (s.pins?.size) return; // a capture (response bodies…) is running on it
  s.timer = setTimeout(() => { detachCdp(tabId); }, IDLE_MS);
}

/**
 * Keep the tab's live session attached for `reason` until unpinned. The pin
 * lives on the session, so it is gone once the session detaches (banner
 * closed, tab closed): isCdpPinned() then tells the caller its capture stopped.
 */
export function pinCdp(tabId, reason) {
  const s = sessions.get(tabId);
  if (!s) return false;
  (s.pins ||= new Set()).add(reason);
  clearTimeout(s.timer);
  return true;
}

export function unpinCdp(tabId, reason) {
  const s = sessions.get(tabId);
  if (!s?.pins?.delete(reason)) return;
  armIdle(tabId);
}

/** Pinned for `reason`, or for anything when no reason is given. */
export function isCdpPinned(tabId, reason) {
  const pins = sessions.get(tabId)?.pins;
  return reason === undefined ? !!pins?.size : !!pins?.has(reason);
}

/**
 * Whether something other than the idle timer needs the tab's session now: a CDP call in flight, a
 * capture or mock pin, or a JavaScript dialog Chrome reported open (only this session can answer it).
 */
export function isCdpInUse(tabId) {
  if (openDialogs.has(tabId)) return true;
  const s = sessions.get(tabId);
  return !!s && (s.busy > 0 || !!s.pins?.size);
}

/** Overrides browser_emulate set on the tab's live session ({} when none or detached). */
export function getCdpEmulation(tabId) {
  return { ...(sessions.get(tabId)?.emulation || {}) };
}

/** Record the active overrides; while any are set the session is not idle-detached. */
export function setCdpEmulation(tabId, state) {
  const s = sessions.get(tabId);
  if (!s) return;
  s.emulation = { ...state };
  armIdle(tabId);
}

/** Overrides Chrome removed when the tab's debugger session ended and nobody has been told yet. */
export function getLostEmulation(tabId) {
  const lost = lostEmulation.get(tabId);
  return lost ? { state: { ...lost.state }, reason: lost.reason } : null;
}

/** The lost overrides were reported to the agent (or deliberately reset). */
export function clearLostEmulation(tabId) {
  lostEmulation.delete(tabId);
}

/** browser_emulate reset: forget the overrides without reporting them as lost. */
export function clearCdpEmulation(tabId) {
  lostEmulation.delete(tabId);
  const s = sessions.get(tabId);
  if (s) s.emulation = {};
}

/** The JavaScript dialog Chrome reported open on the tab ({type, message, defaultPrompt, url}), or null. */
export function getOpenDialog(tabId) {
  const dialog = openDialogs.get(tabId);
  return dialog ? { ...dialog } : null;
}

/**
 * `confirm "Delete this item?"`: a dialog as a result line names it. The page wrote the message, so
 * it is one line (line breaks become spaces, as handle_dialog's shortMessage does) and cut at 200 characters.
 */
export function dialogLabel(dialog) {
  const chars = [...String(dialog.message ?? '').replace(/\s+/g, ' ').trim()];
  const shown = chars.length > 200 ? `${chars.slice(0, 200).join('')}…` : chars.join('');
  return `${dialog.type ?? 'dialog'} "${shown}"`;
}

/** The DIALOG_OPEN error a call gets while a JavaScript dialog blocks its tab (the wording of trusted-input's assertInputReady). */
export function dialogOpenError(tabId, dialog) {
  const err = new Error(`DIALOG_OPEN: a ${dialogLabel(dialog)} is open on tab ${tabId}; answer it with browser_handle_dialog first.`);
  err.code = 'DIALOG_OPEN';
  return err;
}

/** How long a file chooser stays intercepted after the last agent input on the tab ends. */
export const CHOOSER_GRACE_MS = 500;
/** The interception switch is answered by the browser, not the page: a stalled one is skipped. */
const CHOOSER_SETUP_MS = 1_000;

/**
 * Intercept file choosers on the tab while agent input runs. A click on an upload button
 * makes the page call input.click(), and Chrome would open the native file dialog, which
 * an agent cannot answer and which blocks the user's screen (Windows, macOS). Intercepted,
 * Chrome shows nothing, the page gets a cancel, and Page.fileChooserOpened is recorded (see
 * takeFileChooser). `send` is the tab's session sender. The input awaits `ready` before its
 * first dispatch; release() ends the hold, and once no hold is left the interception goes
 * off after CHOOSER_GRACE_MS (a page that opens the chooser a little after the click), so
 * the user's own clicks show the dialog again. A Chrome that refuses the switch shows the
 * dialog as before, and a switch-off Chrome refuses keeps the hold recorded so the next
 * release tries it again.
 */
export function holdFileChooser(tabId, send) {
  let h = chooserHolds.get(tabId);
  if (!h) {
    h = { holds: 0, timer: null, ready: null };
    chooserHolds.set(tabId, h);
    h.ready = raceReject(send('Page.setInterceptFileChooserDialog', { enabled: true, cancel: true }), CHOOSER_SETUP_MS, 'file chooser interception timed out')
      .then(() => true, () => false);
  }
  clearTimeout(h.timer);
  h.holds += 1;
  let released = false;
  return {
    ready: h.ready,
    release() {
      if (released) return;
      released = true;
      h.holds -= 1;
      if (h.holds > 0) return;
      h.timer = setTimeout(async () => {
        if (chooserHolds.get(tabId) !== h || h.holds > 0) return;
        if (!(await h.ready)) {
          // Chrome never took the switch on: there is nothing to switch off.
          chooserHolds.delete(tabId);
          return;
        }
        try {
          await send('Page.setInterceptFileChooserDialog', { enabled: false });
          chooserHolds.delete(tabId);
        } catch {
          // Keep the hold: the entry is the record that interception is still on, and the
          // next release retries the switch. Dropping it here would leave the tab cancelling
          // the user's own file dialogs with nothing left to turn that off.
        }
      }, CHOOSER_GRACE_MS);
    },
  };
}

/** The file chooser Chrome intercepted on the tab ({frameId, mode, backendNodeId}), once; then null. */
export function takeFileChooser(tabId) {
  const chooser = openedChoosers.get(tabId);
  openedChoosers.delete(tabId);
  return chooser ? { ...chooser } : null;
}

/** Forget the recorded dialog: it was answered, or Chrome says none is showing. */
export function clearOpenDialog(tabId) {
  openDialogs.delete(tabId);
  armIdle(tabId);
}

async function attach(tabId) {
  const target = { tabId };
  // A first attach during user control is refused in ensureCdp; this covers
  // an attach that was already in flight when the freeze landed: no banner
  // setup, focus emulation, or viewport override reaches the user's tab.
  const refused = userControlRefusal(tabId);
  if (refused) throw refused;
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch (err) {
    // A service-worker restart forgets the map but Chrome may keep our
    // attachment: probe it and reuse instead of failing.
    if (!/already attached/i.test(String(err?.message || err))) throw err;
    if (!userControlRefusal(tabId)) {
      await bounded(chrome.debugger.sendCommand(target, 'Runtime.evaluate', { expression: '1' }), 'attach probe');
    }
  }
  if (userControlRefusal(tabId)) return; // froze mid-attach: skip the setup below
  // Setup runs together and each call is bounded: Page.enable (enabled on every attach so a
  // dialog opened later is recorded) hangs while a dialog is already open, and a frozen tab
  // must cost one bound, not one per call. The viewport probe can fail while the page is
  // still loading; locateTarget retries it.
  await Promise.all([
    bounded(chrome.debugger.sendCommand(target, 'Page.enable'), 'page enable').catch(() => {}),
    bounded(chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: true }), 'focus emulation').catch(() => {}),
    ensureViewport(tabId).catch(() => {}),
  ]);
}

/**
 * A tab opened in the background and never shown has a 0x0 viewport: nothing
 * is laid out, so every element sits at negative coordinates and mouse input
 * or screenshots hit nothing. Give it its window's size for the session
 * (emulation overrides are dropped automatically on detach).
 */
export async function ensureViewport(tabId) {
  // A device-metrics override is an agent mutation of the user's tab.
  const refused = userControlRefusal(tabId);
  if (refused) throw refused;
  const target = { tabId };
  const { result } = await bounded(chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
    expression: 'innerWidth * innerHeight', returnByValue: true,
  }), 'viewport probe');
  if (result?.value > 0) return;
  const tab = await chrome.tabs.get(tabId);
  const win = await chrome.windows.get(tab.windowId);
  await chrome.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', {
    width: Math.max(800, (win.width || 1280) - 16),
    height: Math.max(600, (win.height || 900) - 140), // minus tab strip + toolbar
    deviceScaleFactor: 0,
    mobile: false,
  });
}

/** Attach (or reuse) the tab's session and return a `send(method, params)` helper. */
export async function ensureCdp(tabId, timings) {
  const start = timings ? performance.now() : 0;
  let s = sessions.get(tabId);
  // 0: a new attachment, 1: sharing an attachment in progress, 2: a ready
  // session from the registry. A dropped Chrome attachment may still fail on
  // its next command; this is a registry observation, not a live probe.
  if (timings) timings.connection_state = !s ? 0 : s.readyResolved ? 2 : 1;
  if (!s) {
    // No session yet and the user holds the tab: attaching would flash the
    // debugger banner and run Page/focus/viewport setup on their tab. An
    // existing session is reused — its sender's gate filters each method,
    // so cleanup (releases, continue/disable/clear) still runs.
    const refused = userControlRefusal(tabId);
    if (refused) throw refused;
    s = { ready: null, readyResolved: false, timer: null, busy: 0 };
    s.ready = attach(tabId).then(() => { s.readyResolved = true; });
    sessions.set(tabId, s);
    try {
      await s.ready;
    } catch (err) {
      sessions.delete(tabId);
      throw err;
    }
  } else {
    await s.ready;
  }
  if (timings) timings.connection_ms = performance.now() - start;
  armIdle(tabId);
  return async (method, params = {}) => {
    // While a vault approval card shows on the tab, the agent's input never reaches it (specs/006 D5).
    await cardsReady;
    const refused = cdpRefusal(tabId, method, params);
    if (refused) throw refused;
    return chrome.debugger.sendCommand({ tabId }, method, params).catch((err) => {
      // The debugger went away without its onDetach event (a detach this extension made, a
      // Chrome-side drop): forget the stale session, so the next call attaches again.
      if (DEBUGGER_GONE.test(String(err?.message || err))) endSession(tabId, 'detached');
      throw err;
    });
  };
}

/** A CDP error that says the debugger is no longer attached to the target. */
const DEBUGGER_GONE = /not attached|Detached while|No target with given id/i;

/**
 * Send on the tab's existing debugger attachment, without attaching one. Rejects
 * ("Debugger is not attached") when there is none, so a probe never shows the
 * debugger banner.
 */
export async function sendAttached(tabId, method, params = {}) {
  await cardsReady;
  const refused = cdpRefusal(tabId, method, params);
  if (refused) throw refused;
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

/** Run fn(send) with the tab's session; no idle detach while fn runs. */
export async function withCdp(tabId, fn) {
  const send = await ensureCdp(tabId);
  const s = sessions.get(tabId);
  if (s) { s.busy++; clearTimeout(s.timer); }
  try {
    return await fn(send);
  } finally {
    if (s) s.busy--;
    armIdle(tabId);
  }
}

/**
 * Drop a tab's session. Overrides still set are kept as lost, so the next
 * browser_emulate call reports them.
 */
function endSession(tabId, reason) {
  const s = sessions.get(tabId);
  if (s) {
    clearTimeout(s.timer);
    sessions.delete(tabId);
    if (s.emulation && Object.keys(s.emulation).length) lostEmulation.set(tabId, { state: s.emulation, reason });
  }
  openDialogs.delete(tabId);
  // The interception ended with the session: the next input switches it on again.
  clearTimeout(chooserHolds.get(tabId)?.timer);
  chooserHolds.delete(tabId);
}

export async function detachCdp(tabId) {
  const s = sessions.get(tabId);
  if (!s) return;
  endSession(tabId, 'detached');
  try { await chrome.debugger.detach({ tabId }); } catch { /* already gone */ }
}

export function hasCdp(tabId) {
  return sessions.has(tabId);
}

/** tabId -> Set<(method, params) => void> */
const eventSubscribers = new Map();

/**
 * Receive the tab's CDP events (method, params) until the returned function is
 * called. A subscriber that answers a Fetch.requestPaused returns true.
 */
export function subscribeCdpEvents(tabId, fn) {
  let subs = eventSubscribers.get(tabId);
  if (!subs) { subs = new Set(); eventSubscribers.set(tabId, subs); }
  subs.add(fn);
  return () => {
    subs.delete(fn);
    if (!subs.size) eventSubscribers.delete(tabId);
  };
}

if (typeof chrome !== 'undefined' && chrome.debugger?.onEvent) {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (method === 'Page.javascriptDialogOpening') {
      // A dialog the user is looking at is not recorded for the agent to
      // read (or answer) after Done; handle_dialog still reaches Chrome.
      if (userControlRefusal(source.tabId)) return;
      openDialogs.set(source.tabId, {
        type: params?.type,
        message: params?.message,
        defaultPrompt: params?.defaultPrompt ?? null,
        url: params?.url,
      });
      armIdle(source.tabId);
    } else if (method === 'Page.javascriptDialogClosed') {
      openDialogs.delete(source.tabId);
      armIdle(source.tabId);
    } else if (method === 'Page.fileChooserOpened') {
      if (!userControlRefusal(source.tabId)) {
        openedChoosers.set(source.tabId, { frameId: params?.frameId, mode: params?.mode, backendNodeId: params?.backendNodeId ?? null });
      }
    }
    const subs = eventSubscribers.get(source.tabId);
    let answered = false;
    if (subs) for (const fn of [...subs]) { try { if (fn(method, params) === true) answered = true; } catch { /* one bad subscriber must not starve the rest */ } }
    // A paused request nobody answers would hang the page for good (the worker
    // restarted and lost its mock rules, the rules were just cleared): let it
    // through and stop pausing.
    if (method === 'Fetch.requestPaused' && !answered) {
      const target = { tabId: source.tabId };
      chrome.debugger.sendCommand(target, 'Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
      chrome.debugger.sendCommand(target, 'Fetch.disable').catch(() => {});
    }
  });
}

// The user can dismiss the debugger banner, or the tab can close/navigate to a
// protected page: forget the session so the next call re-attaches cleanly. Overrides
// that were set are kept as lost so the next browser_emulate call says so.
if (typeof chrome !== 'undefined' && chrome.debugger?.onDetach) {
  chrome.debugger.onDetach.addListener((source, reason) => {
    endSession(source.tabId, reason || 'detached');
  });
}
if (typeof chrome !== 'undefined' && chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    endSession(tabId, 'target_closed');
    lostEmulation.delete(tabId);
    openedChoosers.delete(tabId);
  });
}
