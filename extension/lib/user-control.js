/**
 * User-control takeover state machine (design 2026-12-14): the extension is
 * authoritative per tab. The agent keeps tab ownership; the user borrows
 * input control:
 *
 *   agent -> takeover-pending -> user -> resuming -> agent
 *
 * While a record exists (any phase) the owning agent must not act on or
 * observe the tab; userControlGate() is that decision. Records persist in
 * chrome.storage.session through lib/state.js (registered section, so this
 * module imports state and state never imports back — no cycle, and no
 * overlay/router import here either).
 *
 * Transitions are guarded by takeoverId: a stale Done/takeover for an earlier
 * record can never move a later one. Illegal transitions return null and
 * change nothing. Every record handed out is a copy.
 */
import { persistSessionState, registerPersistedSection } from './state.js';
import { ERROR_CODES, TASK_ID_PATTERN } from './generated-contract.js';

const PHASES = new Set(['takeover-pending', 'user', 'resuming']);
const TASK_ID_RE = new RegExp(`^${TASK_ID_PATTERN}$`, 'u');

/** @type {Map<number, object>} tabId -> live takeover record */
const byTab = new Map();
/**
 * The last finished record per tab, in memory only, so a duplicate
 * finishTakeover (Done pressed twice, a retried notification) returns the
 * same finished record instead of looking like an unknown takeover.
 * @type {Map<number, object>}
 */
const lastFinishedByTab = new Map();
/**
 * Finished user-control windows per tab (bounded, persisted in the session
 * blob below): deferred observation must not reach back into them. The
 * console replay Chrome keeps for the current document is filtered against
 * these after Done (handlers/logs.js), and the network capture drops
 * completions that started inside one or whose start cannot be established
 * on a tab that has one (lib/network-capture.js); live records are the open
 * window. Persisting them is what keeps that exclusion across an MV3 worker
 * recycle — Chrome still replays the human window's console messages, and a
 * request started in it can still complete after Done, in the new worker.
 * Past MAX_WINDOWS_PER_TAB the oldest windows collapse into `floor`: every
 * timestamp at or before it is excluded. That over-excludes agent-era
 * entries from before the collapsed windows (fail closed, bounded storage)
 * instead of letting the oldest human window leak. Entries are pruned when
 * their tab closes, so storage tracks open tabs, not history.
 * @type {Map<number, {floor: number|null, windows: Array<{startedAt: number, finishedAt: number}>}>}
 */
const exclusionsByTab = new Map();
const MAX_WINDOWS_PER_TAB = 20;

/** Sort, merge overlapping windows, and collapse overflow into the floor. */
function normalizeExclusion(entry) {
  const windows = [...entry.windows]
    .filter((w) => Number.isFinite(w.startedAt) && Number.isFinite(w.finishedAt) && w.finishedAt >= w.startedAt)
    .sort((a, b) => a.startedAt - b.startedAt || a.finishedAt - b.finishedAt);
  const merged = [];
  for (const window of windows) {
    const last = merged[merged.length - 1];
    if (last && window.startedAt <= last.finishedAt) last.finishedAt = Math.max(last.finishedAt, window.finishedAt);
    else merged.push({ ...window });
  }
  let floor = Number.isFinite(entry.floor) ? entry.floor : null;
  while (merged.length > MAX_WINDOWS_PER_TAB) {
    const dropped = merged.shift();
    floor = floor === null ? dropped.finishedAt : Math.max(floor, dropped.finishedAt);
  }
  // Windows the floor already covers carry no information.
  return { floor, windows: floor === null ? merged : merged.filter((w) => w.finishedAt > floor) };
}

/** Union `incoming` into the tab's exclusion (restore / tab replacement). */
function mergeExclusion(tabId, incoming) {
  const current = exclusionsByTab.get(tabId) ?? { floor: null, windows: [] };
  const floors = [current.floor, incoming.floor].filter((f) => Number.isFinite(f));
  const entry = normalizeExclusion({
    floor: floors.length ? Math.max(...floors) : null,
    windows: [...current.windows, ...incoming.windows],
  });
  if (entry.floor === null && !entry.windows.length) exclusionsByTab.delete(tabId);
  else exclusionsByTab.set(tabId, entry);
  return entry;
}

/** @type {Map<string, Set<Function>>} takeoverId -> waiter resolvers */
const waitersByTakeover = new Map();
/** Highest epoch ever issued or restored; the next takeover gets epoch + 1. */
let lastEpoch = 0;

/**
 * Task 3 seam: the router registers how to freeze the owning agent (abort its
 * in-flight call, mark its queued calls refused). It runs synchronously the
 * moment a takeover record is created — before the shield is suspended and
 * human input released — whoever began the takeover (notch, popup, restore).
 * A throwing hook never blocks the takeover: the gate still refuses new work.
 */
let freezeHook = null;
export function registerUserControlFreezeHook(hook) {
  freezeHook = typeof hook === 'function' ? hook : null;
}
function freezeAgent(record) {
  try { freezeHook?.({ ...record }); } catch { /* the gate is the fail-closed backstop */ }
}

const copy = (record) => (record ? { ...record } : null);
const isTabId = (tabId) => Number.isInteger(tabId) && tabId >= 0;
const cleanOptional = (value) => (typeof value === 'string' && value ? value : null);

function newTakeoverId() {
  return globalThis.crypto?.randomUUID?.() ?? `uc-${lastEpoch}-${Date.now()}`;
}

/** Wake everyone waiting on this takeover; it no longer blocks the tab. */
function settleWaiters(record, reason) {
  const waiters = waitersByTakeover.get(record.takeoverId);
  if (!waiters) return;
  waitersByTakeover.delete(record.takeoverId);
  const result = {
    done: true, reason, takeoverId: record.takeoverId, epoch: record.epoch, tabId: record.tabId,
  };
  for (const resolve of waiters) resolve(result);
}

/** Remove a live record, stamp it finished, wake its waiters, persist. */
function endRecord(record, reason) {
  byTab.delete(record.tabId);
  record.finishedAt = Date.now();
  mergeExclusion(record.tabId, {
    floor: null,
    windows: [{ startedAt: record.startedAt, finishedAt: record.finishedAt }],
  });
  settleWaiters(record, reason);
  persistSessionState();
  return copy(record);
}

/**
 * Start a takeover: agent -> takeover-pending. Agent input is frozen from
 * this moment, before human input is released. Idempotent while a takeover
 * is live on the tab for the owning session: the existing record comes back,
 * no new epoch. A different session gets null, never the record — the
 * takeoverId is the bearer token for mark/resume/finish, so handing it to a
 * non-owner would let that session spoof Done (the owner gets
 * USER_IN_CONTROL, other sessions TAB_LOCKED; that separation starts here).
 * `context` is { sessionId, agentName?, taskId? } — the owning session.
 * Returns the record, or null for a malformed tabId/context.
 */
export function beginTakeover(tabId, context) {
  if (!isTabId(tabId) || !context || typeof context.sessionId !== 'string' || !context.sessionId) return null;
  const existing = byTab.get(tabId);
  if (existing) return existing.sessionId === context.sessionId ? copy(existing) : null;
  const taskId = cleanOptional(context.taskId);
  const record = {
    takeoverId: newTakeoverId(),
    epoch: ++lastEpoch,
    tabId,
    sessionId: context.sessionId,
    agentName: cleanOptional(context.agentName),
    taskId: taskId && TASK_ID_RE.test(taskId) ? taskId : null,
    phase: 'takeover-pending',
    startedAt: Date.now(),
    finishedAt: null,
  };
  byTab.set(tabId, record);
  lastFinishedByTab.delete(tabId);
  persistSessionState();
  freezeAgent(record);
  return copy(record);
}

/** The live record for a tab (any phase), or null when the agent controls it. */
export function userControlFor(tabId) {
  return copy(byTab.get(tabId));
}

/** True while the user holds (or is taking/returning) input control of the tab. */
export function isUserControlled(tabId) {
  return byTab.has(tabId);
}

/**
 * Was the tab user-controlled at `timestamp` (ms epoch)? The live record is
 * the open window; finished windows are remembered above. Callers filtering
 * deferred reads (console replay) drop entries inside a window: the agent
 * must not observe the human step after the fact either.
 */
export function wasUserControlledAt(tabId, timestamp) {
  if (!Number.isFinite(timestamp)) return false;
  const live = byTab.get(tabId);
  if (live && timestamp >= live.startedAt) return true;
  const entry = exclusionsByTab.get(tabId);
  if (!entry) return false;
  if (entry.floor !== null && timestamp <= entry.floor) return true;
  return entry.windows.some(
    (window) => timestamp >= window.startedAt && timestamp <= window.finishedAt,
  );
}

/**
 * Has this tab any user-control window (live or finished)? Callers that
 * cannot establish when an observation started (a request completing after
 * a worker recycle or a marker-cap eviction) fail closed on such a tab: the
 * start may have been inside the human window.
 */
export function hasObservationExclusion(tabId) {
  return byTab.has(tabId) || exclusionsByTab.has(tabId);
}

/**
 * A moment at or before which a user-control window on this tab had begun
 * (the floor, the oldest window's start, or the live record), or null.
 * Read-time filters use it for entries whose start cannot be established:
 * one completing at
 * or after this moment may have started inside a window.
 */
export function observationExclusionSince(tabId) {
  const starts = [];
  const live = byTab.get(tabId);
  if (live) starts.push(live.startedAt);
  const entry = exclusionsByTab.get(tabId);
  if (entry?.floor !== null && entry?.floor !== undefined) starts.push(entry.floor);
  if (entry?.windows.length) starts.push(entry.windows[0].startedAt);
  return starts.length ? Math.min(...starts) : null;
}

/** Guarded phase change; null when the takeover is gone, stale, or not in `from`. */
function transition(tabId, takeoverId, from, to) {
  const record = byTab.get(tabId);
  if (!record || record.takeoverId !== takeoverId || !from.includes(record.phase)) return null;
  record.phase = to;
  persistSessionState();
  return copy(record);
}

/**
 * Human input is now released: takeover-pending -> user. Also resuming ->
 * user when reinstalling the agent shield failed, so the user stays in
 * control and can press Done again.
 */
export function markUserControl(tabId, takeoverId) {
  return transition(tabId, takeoverId, ['takeover-pending', 'resuming'], 'user');
}

/** Done pressed: user -> resuming. The agent is still frozen until finish. */
export function beginResume(tabId, takeoverId) {
  return transition(tabId, takeoverId, ['user'], 'resuming');
}

/**
 * Shield reinstalled: resuming -> agent. Returns the finished record
 * (finishedAt stamped). Idempotent: finishing the same takeover again
 * returns the same record; an unknown/stale id returns null.
 */
export function finishTakeover(tabId, takeoverId) {
  const record = byTab.get(tabId);
  if (!record) {
    const finished = lastFinishedByTab.get(tabId);
    return finished && finished.takeoverId === takeoverId ? copy(finished) : null;
  }
  if (record.takeoverId !== takeoverId || record.phase !== 'resuming') return null;
  const finished = endRecord(record, 'finished');
  lastFinishedByTab.set(tabId, { ...finished });
  return finished;
}

/**
 * May `tool` run on this tab right now? While a takeover is live the owning
 * agent must not act on or observe the tab — snapshot, text, screenshot,
 * evaluate, logs, mock/emulate, navigation, focus, close, dialog handling,
 * vault fill, internal reads all block. The only exemptions are tab
 * list/status metadata (browser_tabs list, its default action) and
 * browser_wait {until:"user-done"}. Tool names are the router's wire names
 * (extension/dispatch/router.js HANDLERS); anything not exempt blocks,
 * including a tool this module has never heard of.
 *
 * Returns { blocked: false } or { blocked: true, code: 'USER_IN_CONTROL',
 * ...record fields } for the router to answer with.
 */
export function userControlGate(tabId, tool, params) {
  const record = byTab.get(tabId);
  if (!record) return { blocked: false };
  const exempt = (tool === 'browser_tabs' && (params?.action === undefined || params?.action === 'list'))
    || (tool === 'browser_wait' && params?.until === 'user-done');
  if (exempt) return { blocked: false };
  return {
    blocked: true,
    code: ERROR_CODES.USER_IN_CONTROL,
    takeoverId: record.takeoverId,
    epoch: record.epoch,
    tabId: record.tabId,
    sessionId: record.sessionId,
    agentName: record.agentName,
    taskId: record.taskId,
    phase: record.phase,
  };
}

/**
 * Wait until the user is done with this tab (browser_wait until:"user-done").
 * Resolves — never rejects — with { done: true, reason, takeoverId, epoch,
 * tabId } when the takeover ends (finished, forgotten with the tab, or its
 * session released), immediately when none is live, or
 * { done: false, timedOut: true, ... } / { done: false, aborted: true, ... }
 * so the caller can report still-waiting or cancellation and call again.
 * A missing/non-finite timeoutMs waits indefinitely; the wait follows the
 * record if the tab is replaced.
 */
export function waitForUserDone(tabId, timeoutMs, signal) {
  const record = byTab.get(tabId);
  if (!record) return Promise.resolve({ done: true, reason: 'not-controlled', tabId });
  const waiting = {
    done: false, takeoverId: record.takeoverId, epoch: record.epoch, tabId: record.tabId, phase: record.phase,
  };
  if (signal?.aborted) return Promise.resolve({ ...waiting, aborted: true });
  if (Number.isFinite(timeoutMs) && timeoutMs <= 0) return Promise.resolve({ ...waiting, timedOut: true });
  return new Promise((resolve) => {
    let timer = null;
    const done = (result) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      waitersByTakeover.get(record.takeoverId)?.delete(done);
      resolve(result);
    };
    const onAbort = () => done({ ...waiting, tabId: record.tabId, phase: record.phase, aborted: true });
    let waiters = waitersByTakeover.get(record.takeoverId);
    if (!waiters) {
      waiters = new Set();
      waitersByTakeover.set(record.takeoverId, waiters);
    }
    waiters.add(done);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (Number.isFinite(timeoutMs)) {
      timer = setTimeout(
        () => done({ ...waiting, tabId: record.tabId, phase: record.phase, timedOut: true }),
        timeoutMs,
      );
      timer.unref?.();
    }
  });
}

/**
 * Tab replacement: the record moves to the new tab, identity and phase
 * intact, waiters included. Refuses to overwrite a takeover already live on
 * the target tab. Returns the moved record or null.
 */
export function moveUserControl(fromTabId, toTabId) {
  const record = byTab.get(fromTabId);
  if (!record || !isTabId(toTabId)) return null;
  if (fromTabId === toTabId) return copy(record);
  if (byTab.has(toTabId)) return null;
  byTab.delete(fromTabId);
  record.tabId = toTabId;
  byTab.set(toTabId, record);
  moveExclusion(fromTabId, toTabId);
  lastFinishedByTab.delete(toTabId);
  persistSessionState();
  return copy(record);
}

/**
 * Tab closed (or takeover abandoned): drop the record and wake its waiters.
 * Returns the ended record, or null when none was live.
 */
export function forgetUserControl(tabId) {
  const record = byTab.get(tabId);
  lastFinishedByTab.delete(tabId);
  return record ? endRecord(record, 'forgotten') : null;
}

/** Move a tab's finished-window exclusion to its replacement tab. */
function moveExclusion(fromTabId, toTabId) {
  const entry = exclusionsByTab.get(fromTabId);
  if (!entry || fromTabId === toTabId) return;
  exclusionsByTab.delete(fromTabId);
  mergeExclusion(toTabId, entry);
}

/**
 * Tab replaced (state.js hook): the exclusion follows even when no takeover
 * is live — the replacement may carry the same document, console replay
 * included. A live record moves exactly as moveUserControl does.
 */
function moveUserControlTab(fromTabId, toTabId) {
  if (!isTabId(toTabId) || fromTabId === toTabId) return null;
  if (byTab.has(fromTabId)) return moveUserControl(fromTabId, toTabId);
  if (!exclusionsByTab.has(fromTabId)) return null;
  moveExclusion(fromTabId, toTabId);
  lastFinishedByTab.delete(toTabId);
  persistSessionState();
  return null;
}

/**
 * Tab closed (state.js hook): end any live takeover, then prune the
 * exclusion — the tab and its console replay are gone, and tab ids are
 * never reused. forgetUserControl alone (abandoned takeover, tab alive)
 * keeps the exclusion.
 */
function dropUserControlTab(tabId) {
  const ended = forgetUserControl(tabId);
  if (exclusionsByTab.delete(tabId)) persistSessionState();
  return ended;
}

/**
 * The owning session disconnected: clear its takeovers on every tab so a
 * gone agent never regains control and no tab stays frozen for it. Returns
 * the ended records. Callers remove page UI first, then release.
 */
export function releaseUserControlForSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return [];
  const released = [];
  for (const record of [...byTab.values()]) {
    if (record.sessionId === sessionId) released.push(endRecord(record, 'released'));
  }
  return released;
}

/**
 * The public shape of a takeover record (status payload, open-tab rows):
 * one serializer, so the two surfaces cannot drift apart (lessons law 1).
 */
export function publicUserControl(record) {
  return {
    tabId: record.tabId, sessionId: record.sessionId, agentName: record.agentName,
    taskId: record.taskId, phase: record.phase, takeoverId: record.takeoverId,
  };
}

/** The durable blob state.js stores in chrome.storage.session. */
export function serializeUserControlState() {
  return {
    version: 1,
    epoch: lastEpoch,
    records: [...byTab.values()].sort((a, b) => a.epoch - b.epoch).map(copy),
    // Per tab: a floor (or null) plus at most MAX_WINDOWS_PER_TAB windows.
    // It rides the existing session persists — no write per request or
    // console message — and stays small enough not to change their cost.
    exclusions: [...exclusionsByTab.entries()]
      .sort(([a], [b]) => a - b)
      .map(([tabId, entry]) => ({
        tabId,
        floor: entry.floor,
        windows: entry.windows.map((w) => [w.startedAt, w.finishedAt]),
      })),
  };
}

/** A stored exclusion entry worth restoring, normalized; null if corrupt. */
function validStoredExclusion(raw) {
  if (!raw || typeof raw !== 'object' || !isTabId(raw.tabId)) return null;
  const windows = (Array.isArray(raw.windows) ? raw.windows : [])
    .filter((w) => Array.isArray(w) && Number.isFinite(w[0]) && Number.isFinite(w[1]) && w[1] >= w[0])
    .map(([startedAt, finishedAt]) => ({ startedAt, finishedAt }));
  const floor = Number.isFinite(raw.floor) ? raw.floor : null;
  if (floor === null && !windows.length) return null;
  return { tabId: raw.tabId, ...normalizeExclusion({ floor, windows }) };
}

/** A stored record worth restoring, normalized; null for anything corrupt. */
function validStoredRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.takeoverId !== 'string' || !raw.takeoverId) return null;
  if (!isTabId(raw.tabId) || typeof raw.sessionId !== 'string' || !raw.sessionId) return null;
  if (!PHASES.has(raw.phase) || raw.finishedAt != null) return null;
  if (!Number.isInteger(raw.epoch) || raw.epoch < 1) return null;
  const taskId = cleanOptional(raw.taskId);
  return {
    takeoverId: raw.takeoverId,
    epoch: raw.epoch,
    tabId: raw.tabId,
    sessionId: raw.sessionId,
    agentName: cleanOptional(raw.agentName),
    taskId: taskId && TASK_ID_RE.test(taskId) ? taskId : null,
    phase: raw.phase,
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : 0,
    finishedAt: null,
  };
}

/**
 * Restore records and exclusions saved by serializeUserControlState
 * (worker recycle). Corrupt input restores nothing and never throws. A live record for a tab
 * wins over the stored one (a takeover begun before the load finished is
 * newer than storage). `context` comes from state.js on load (kept current
 * until a late registration claims the blob): tabs closed or unlocked,
 * sessions released, and stale (previous-daemon) state do not come back —
 * but the epoch floor always advances, so an epoch is never reused. A stored
 * live record discarded for any of those reasons (or superseded by a newer
 * live takeover) still leaves its [startedAt, now] window as an exclusion:
 * only a closed tab, whose replay is gone with it, leaves none.
 * Returns the records actually restored.
 */
export function restoreUserControlState(raw, context) {
  if (!raw || typeof raw !== 'object') return [];
  if (Number.isInteger(raw.epoch) && raw.epoch > lastEpoch) lastEpoch = raw.epoch;
  // Exclusions restore independently of the records: a stale daemon, an
  // unlocked tab, or a released session ends the takeover, but the human
  // window — finished, or live-at-recycle and discarded below — stays
  // unobservable to whoever reads the tab next. Only a closed tab prunes
  // one; a replaced tab's exclusion follows the replacement.
  if (Array.isArray(raw.exclusions)) {
    for (const entry of raw.exclusions) {
      const exclusion = validStoredExclusion(entry);
      if (!exclusion) continue;
      for (let hops = 0; context?.replacedTabs?.has(exclusion.tabId) && hops < 200; hops++) {
        exclusion.tabId = context.replacedTabs.get(exclusion.tabId);
      }
      if (!isTabId(exclusion.tabId) || context?.closedTabIds?.has(exclusion.tabId)) continue;
      mergeExclusion(exclusion.tabId, exclusion);
    }
  }
  if (!Array.isArray(raw.records)) return [];
  const restored = [];
  const seenTakeovers = new Set([...byTab.values()].map((r) => r.takeoverId));
  for (const entry of raw.records) {
    const record = validStoredRecord(entry);
    if (!record) continue;
    if (record.epoch > lastEpoch) lastEpoch = record.epoch;
    // The tab was replaced before the load finished: the record belongs to
    // the replacement, following the chain like state.js replacementOf.
    for (let hops = 0; context?.replacedTabs?.has(record.tabId) && hops < 200; hops++) {
      record.tabId = context.replacedTabs.get(record.tabId);
    }
    if (!isTabId(record.tabId) || context?.closedTabIds?.has(record.tabId)) continue;
    // The same takeover already live (begun before the load, or a duplicate
    // blob entry): nothing was discarded, so no finished window is recorded.
    if ([...byTab.values()].some((live) => live.takeoverId === record.takeoverId)) continue;
    // Discarded live-at-recycle record: stale daemon, the tab's lock
    // released, its session gone, or superseded by a newer live takeover.
    // The takeover does not come back, but the human was mid-window when
    // the worker died and nobody recorded Done — exclude [startedAt, now]
    // rather than making that window observable.
    if (context?.stale
      || context?.unlockedTabIds?.has(record.tabId)
      || context?.releasedSessionIds?.has(record.sessionId)
      || byTab.has(record.tabId)
      || seenTakeovers.has(record.takeoverId)) {
      mergeExclusion(record.tabId, {
        floor: null,
        windows: [{ startedAt: record.startedAt, finishedAt: Date.now() }],
      });
      continue;
    }
    byTab.set(record.tabId, record);
    seenTakeovers.add(record.takeoverId);
    restored.push(copy(record));
  }
  // A record restored into a worker that already has calls in flight freezes
  // its agent exactly like a fresh takeover does.
  for (const record of restored) freezeAgent(record);
  return restored;
}

registerPersistedSection('userControl', {
  serialize: serializeUserControlState,
  restore: restoreUserControlState,
  moveTab: moveUserControlTab,
  dropTab: dropUserControlTab,
});
