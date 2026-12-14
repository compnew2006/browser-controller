/**
 * Extension -> daemon userControl frames (design 2026-12-14, Task 3): the
 * durable outbox behind the started/finished notifications the daemon mirrors
 * for task pause/resume (Task 4/5). The extension stays authoritative; these
 * frames are idempotent by (takeoverId, phase), so a duplicate is harmless
 * and a lost one is not:
 *
 *   {type:"userControl", phase:"started"|"finished", takeoverId, epoch,
 *    tabId, sessionId, taskId, startedAt, finishedAt}
 *
 * A frame stays in the outbox until the daemon acks it
 * ({type:"userControlAck", takeoverId, phase, ok:true}); an ok:false ack, a
 * dropped socket, or a worker recycle keeps it queued, and reconnecting
 * resends everything unacked in order. The outbox persists in
 * chrome.storage.session through lib/state.js (registered section), so a
 * recycle cannot lose a finished frame and strand a paused task. Frames from
 * a previous daemon instance are dropped on restore/adoption: that daemon's
 * sessions and tasks are gone, and the new daemon never knew the takeover.
 *
 * The socket sender is injected by the router (setUserControlEventSender):
 * connection.js imports this module to resend on reconnect, so importing
 * connection.js back would cycle.
 */
import { persistSessionState, registerPersistedSection } from './state.js';
import { serializeUserControlState } from './user-control.js';

const MAX_PENDING = 200;

/** `${takeoverId}:${phase}` -> frame, in queue order. */
const outbox = new Map();
/** Keys acked in this worker: reconcile must not resend them on reconnect. */
const acked = new Set();
/**
 * TakeoverIds whose frames belong to a previous daemon instance: queueing
 * and reconcile are suppressed for them, so a Done press (or a reconnect
 * resend) during daemon-instance clearing cannot announce the old daemon's
 * takeover to the new one. Ids are unique per takeover; bounded like acked.
 */
const suppressed = new Set();
let sender = null;

/** The router injects sendJson; it returns false only when the frame did not leave. */
export function setUserControlEventSender(fn) {
  sender = typeof fn === 'function' ? fn : null;
}

const keyOf = (frame) => `${frame.takeoverId}:${frame.phase}`;

/** The exact wire frame for a takeover record at `phase`. */
export function userControlFrame(phase, record) {
  return {
    type: 'userControl',
    phase,
    takeoverId: record.takeoverId,
    epoch: record.epoch,
    tabId: record.tabId,
    sessionId: record.sessionId,
    taskId: record.taskId ?? null,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt ?? null,
  };
}

function trySend(frame) {
  if (!sender) return false;
  try { return sender({ ...frame }) !== false; } catch { return false; }
}

/**
 * Queue a started/finished frame for `record` and try to send it at once.
 * Queueing the same (takeoverId, phase) twice is a no-op: the first frame is
 * the record of that transition, and the daemon dedupes by the same key.
 */
export function queueUserControlEvent(phase, record) {
  if (!record || typeof record.takeoverId !== 'string' || !record.takeoverId) return null;
  if (suppressed.has(record.takeoverId)) return null;
  if (phase !== 'started' && phase !== 'finished') return null;
  const frame = userControlFrame(phase, record);
  const key = keyOf(frame);
  if (acked.has(key)) return frame;
  if (outbox.has(key)) return { ...outbox.get(key) };
  outbox.set(key, frame);
  while (outbox.size > MAX_PENDING) {
    // Bounded is right, silent is not: a dropped finished frame can strand
    // a paused task, so the drop leaves a trace in the worker console.
    console.warn('[BrowserController] userControl outbox full; dropping oldest frame', outbox.keys().next().value);
    outbox.delete(outbox.keys().next().value);
  }
  persistSessionState();
  trySend(frame);
  return { ...frame };
}

/** Unacked frames, oldest first (copies). */
export function pendingUserControlEvents() {
  return [...outbox.values()].map((frame) => ({ ...frame }));
}

/**
 * The daemon's ack. Only ok:true clears the frame; ok:false (or a malformed
 * ack) keeps it queued for the next reconnect — the daemon rejected or never
 * recorded it, so dropping it here would lose the transition. Returns true
 * when the message was an ack for a queued frame.
 */
export function handleUserControlAck(msg) {
  if (msg?.type !== 'userControlAck') return false;
  if (typeof msg.takeoverId !== 'string' || (msg.phase !== 'started' && msg.phase !== 'finished')) return false;
  const key = `${msg.takeoverId}:${msg.phase}`;
  if (!outbox.has(key)) return false;
  if (msg.ok === true) {
    outbox.delete(key);
    acked.add(key);
    while (acked.size > MAX_PENDING) acked.delete(acked.values().next().value);
    persistSessionState();
  }
  return true;
}

/**
 * Reconnect: resend every unacked frame in order, and reconcile live
 * takeovers whose started frame may never have been queued in this worker
 * (restored record, started hook lost to a recycle). A pending record is not
 * reconciled: human input has not been released yet, so its started frame is
 * not due. Stops at the first frame the socket refuses.
 */
export function resendUserControlEvents() {
  for (const record of serializeUserControlState().records) {
    if (suppressed.has(record.takeoverId)) continue;
    if (record.phase === 'user' || record.phase === 'resuming') {
      const frame = userControlFrame('started', record);
      if (!outbox.has(keyOf(frame)) && !acked.has(keyOf(frame))) {
        outbox.set(keyOf(frame), frame);
        persistSessionState();
      }
    }
  }
  for (const frame of outbox.values()) {
    if (suppressed.has(frame.takeoverId)) continue;
    if (!trySend(frame)) break;
  }
}

/**
 * A new daemon instance adopted: its predecessor's frames must not reach
 * it. Unacked frames are dropped and every live takeover (plus any frame
 * already queued) is suppressed, so neither the reconnect resend nor a
 * Done/finish during the clearing window can re-queue one. Runs
 * synchronously at adoption, before the hello ack and any resend.
 */
export function dropUserControlEvents() {
  for (const record of serializeUserControlState().records) suppressed.add(record.takeoverId);
  for (const frame of outbox.values()) suppressed.add(frame.takeoverId);
  while (suppressed.size > MAX_PENDING) suppressed.delete(suppressed.values().next().value);
  acked.clear();
  if (!outbox.size) return;
  outbox.clear();
  persistSessionState();
}

/** A stored frame worth restoring; null for anything corrupt. */
function validStoredFrame(raw) {
  if (!raw || typeof raw !== 'object' || raw.type !== 'userControl') return null;
  if (raw.phase !== 'started' && raw.phase !== 'finished') return null;
  if (typeof raw.takeoverId !== 'string' || !raw.takeoverId) return null;
  if (!Number.isInteger(raw.epoch) || raw.epoch < 1) return null;
  if (!Number.isInteger(raw.tabId) || raw.tabId < 0) return null;
  if (typeof raw.sessionId !== 'string' || !raw.sessionId) return null;
  return {
    type: 'userControl',
    phase: raw.phase,
    takeoverId: raw.takeoverId,
    epoch: raw.epoch,
    tabId: raw.tabId,
    sessionId: raw.sessionId,
    taskId: typeof raw.taskId === 'string' && raw.taskId ? raw.taskId : null,
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : 0,
    finishedAt: Number.isFinite(raw.finishedAt) ? raw.finishedAt : null,
  };
}

registerPersistedSection('userControlEvents', {
  serialize: () => ({ version: 1, frames: pendingUserControlEvents() }),
  restore: (raw, context) => {
    // Frames queued for a previous daemon instance (or cleared state) are
    // dropped: sending them to the new daemon could pause a task it owns
    // under a takeover it never saw. A closed tab or released session keeps
    // its finished frame — notifying the daemon is the point of queueing it.
    if (context?.stale || !raw || typeof raw !== 'object' || !Array.isArray(raw.frames)) return;
    for (const entry of raw.frames) {
      const frame = validStoredFrame(entry);
      if (frame && !outbox.has(keyOf(frame)) && outbox.size < MAX_PENDING) outbox.set(keyOf(frame), frame);
    }
  },
});
