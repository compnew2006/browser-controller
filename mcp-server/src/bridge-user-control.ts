/**
 * The daemon-side receiver for the extension's `userControl` frames (design
 * 2026-12-14, Task 4): the user took input control of an agent tab
 * (`started`) or handed it back (`finished`), sent over the
 * daemon↔extension WebSocket as
 * `{ type: 'userControl', phase, takeoverId, epoch, tabId, sessionId,
 * taskId, startedAt, finishedAt }` (taskId/finishedAt null when absent).
 *
 * The extension keeps each frame in a durable outbox until the daemon acks
 * it `{ type: 'userControlAck', takeoverId, phase, ok }`; only `ok: true`
 * clears the outbox, so a frame is acked true only once the composed
 * handler (daemon-bridge.ts: mirror + owning-session IPC forward, Task 5
 * adds task pause/resume there) has recorded it. A handler failure, a
 * missing handler, or a malformed frame acks `ok: false` and the extension
 * resends on reconnect. Frames are idempotent by (takeoverId, phase): the
 * mirror below dedupes duplicates, tolerates finished-without-started (a
 * pending takeover whose tab closed), and never lets a late started
 * resurrect a finished takeover. Correctness never depends on the IPC
 * notification reaching the MCP client — `browser_wait
 * {until:"user-done"}` is the reliable wait.
 */
import { createLogger } from './core/logger.js';
import { isRecord } from './core/guards.js';

const log = createLogger('Bridge');

/** A user-control transition, as the extension reports it. */
export interface UserControlEvent {
  phase: 'started' | 'finished';
  takeoverId: string;
  epoch: number;
  tabId: number;
  sessionId: string;
  taskId: string | null;
  /** The sending connection's browser profile, attached by the daemon at dispatch; never read from the frame. */
  browserId?: string;
  startedAt: number;
  finishedAt: number | null;
}

/**
 * Consume one transition: the daemon's composed handler (mirror + IPC
 * forward; Task 5 plugs task pause/resume into the same composition). Its
 * promise settles the ack — the extension is told success only once the
 * event is recorded.
 */
export type UserControlHandler = (event: UserControlEvent) => void | Promise<unknown>;

/** The acknowledgement sent back to the extension for one `userControl` frame. */
export interface UserControlAck {
  takeoverId: string;
  phase: 'started' | 'finished';
  ok: boolean;
}

/** The daemon→MCP-client IPC event: only ever sent to the owning live session. */
export interface UserControlIpcEvent {
  kind: 'userControl';
  phase: 'started' | 'finished';
  tabId: number;
  takeoverId: string;
  taskId?: string;
}

const FRAME_KEYS: ReadonlySet<string> = new Set([
  'type', 'phase', 'takeoverId', 'epoch', 'tabId', 'sessionId', 'taskId', 'startedAt', 'finishedAt',
]);
const MAX_ID_LENGTH = 256;

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_ID_LENGTH;
const isPhase = (value: unknown): value is UserControlEvent['phase'] =>
  value === 'started' || value === 'finished';
const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * A frame worth recording, or null for anything malformed. Strict on shape:
 * every field present with the extension's types, no extra keys, a started
 * frame carries no finishedAt. A finished frame may carry a null
 * finishedAt (absent, as the extension's stored-frame restore allows).
 */
function parseUserControlFrame(msg: Record<string, unknown>): UserControlEvent | null {
  if (!isPhase(msg.phase) || !isId(msg.takeoverId) || !isId(msg.sessionId)) return null;
  if (!Number.isInteger(msg.epoch) || (msg.epoch as number) < 1) return null;
  if (!Number.isInteger(msg.tabId) || (msg.tabId as number) < 0) return null;
  if (msg.taskId !== null && !isId(msg.taskId)) return null;
  if (!isTimestamp(msg.startedAt)) return null;
  if (msg.finishedAt !== null && !isTimestamp(msg.finishedAt)) return null;
  if (msg.phase === 'started' && msg.finishedAt !== null) return null;
  for (const key of Object.keys(msg)) if (!FRAME_KEYS.has(key)) return null;
  return {
    phase: msg.phase,
    takeoverId: msg.takeoverId,
    epoch: msg.epoch as number,
    tabId: msg.tabId as number,
    sessionId: msg.sessionId,
    taskId: msg.taskId as string | null,
    startedAt: msg.startedAt,
    finishedAt: msg.finishedAt as number | null,
  };
}

/** Send an ack, never throwing: the socket may have gone while the event was handled. */
function acknowledge(sendAck: (ack: UserControlAck) => void, ack: UserControlAck): void {
  try {
    sendAck(ack);
  } catch {
    // socket gone — the frame stays queued and resends on reconnect
  }
}

/**
 * Route one incoming frame. Returns true when it was a `userControl` frame
 * (handled, malformed, or received with no handler set) so the caller stops
 * dispatching it; false for anything else. Never throws. A malformed frame
 * with a usable takeoverId/phase acks `ok: false` (it stays queued rather
 * than being silently forgotten); one without them cannot be acked and is
 * dropped with a warning.
 */
export function dispatchUserControl(
  msg: unknown,
  handler: UserControlHandler | null,
  sendAck: (ack: UserControlAck) => void,
  browserId?: string,
): boolean {
  if (!isRecord(msg) || msg.type !== 'userControl') return false;
  if (!isId(msg.takeoverId) || !isPhase(msg.phase)) {
    log.warn('userControl frame without a takeover id or phase — dropped');
    return true;
  }
  const { takeoverId, phase } = msg;
  const ack = (ok: boolean): void => acknowledge(sendAck, { takeoverId, phase, ok });
  const event = parseUserControlFrame(msg);
  if (!event) {
    log.warn(`malformed userControl ${msg.phase} frame for takeover ${msg.takeoverId} — acked ok:false`);
    ack(false);
    return true;
  }
  if (!handler) {
    log.warn(`userControl ${event.phase} for takeover ${event.takeoverId} received with no handler — acked ok:false`);
    ack(false);
    return true;
  }
  void Promise.resolve()
    .then(() => handler(browserId ? { ...event, browserId } : event))
    .then(
      () => ack(true),
      (error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        log.error(`userControl ${event.phase} for takeover ${event.takeoverId} was not recorded: ${detail}`);
        ack(false);
      },
    );
  return true;
}

/** How many (takeoverId, phase) keys the mirror remembers for dedupe. */
const MAX_REMEMBERED = 512;

export interface UserControlMirror {
  /** The handler to compose downstream work behind: dedupes, then records. */
  handle: UserControlHandler;
  /** Takeovers currently recorded as user-controlled (started, not finished). */
  activeTakeovers(): UserControlEvent[];
}

/**
 * The daemon's mirror of user control: records each transition once and
 * forwards it downstream. A duplicate (takeoverId, phase), a duplicate
 * finished, and a started that arrives after its finished are acked as
 * recorded without forwarding again. A downstream failure is not marked
 * seen, so the extension's resend retries the recording instead of being
 * deduped into a lost transition. Events are handled in arrival order, so
 * a duplicate racing the original cannot forward twice.
 */
export function createUserControlMirror(downstream: UserControlHandler): UserControlMirror {
  const seen = new Set<string>();
  const finishedIds = new Set<string>();
  const active = new Map<string, UserControlEvent>();
  let chain: Promise<unknown> = Promise.resolve();

  const remember = (set: Set<string>, key: string): void => {
    set.add(key);
    while (set.size > MAX_REMEMBERED) set.delete(set.values().next().value as string);
  };

  const record = async (event: UserControlEvent): Promise<void> => {
    const key = `${event.takeoverId}:${event.phase}`;
    if (seen.has(key)) return;
    if (event.phase === 'started' && finishedIds.has(event.takeoverId)) return;
    await downstream(event);
    remember(seen, key);
    if (event.phase === 'started') active.set(event.takeoverId, event);
    else {
      active.delete(event.takeoverId);
      remember(finishedIds, event.takeoverId);
    }
  };

  return {
    handle: (event) => {
      const run = chain.then(() => record(event));
      chain = run.catch(() => undefined);
      return run;
    },
    activeTakeovers: () => [...active.values()],
  };
}

/** The IPC event for one transition; taskId rides along only when a task owns the tab. */
export function ipcEventOf(event: UserControlEvent): UserControlIpcEvent {
  return {
    kind: 'userControl',
    phase: event.phase,
    tabId: event.tabId,
    takeoverId: event.takeoverId,
    ...(event.taskId !== null ? { taskId: event.taskId } : {}),
  };
}

/**
 * Forward the IPC event to the owning session only — never broadcast: the
 * takeover belongs to one agent, and another session must not learn its
 * takeoverId. Returns whether a live owning client was sent the event; a
 * gone owner is not an error (the mirror already recorded the transition,
 * and correctness never depends on this notification).
 */
export function forwardUserControlToSession<C extends { sessionId: string; socket: { destroyed: boolean } }>(
  clients: Iterable<C>,
  event: UserControlEvent,
  send: (client: C, msg: UserControlIpcEvent) => void,
): boolean {
  for (const client of clients) {
    if (client.sessionId !== event.sessionId || client.socket.destroyed) continue;
    send(client, ipcEventOf(event));
    return true;
  }
  return false;
}

/** The IPC event as the MCP client validates it; null for anything malformed. */
export function parseUserControlIpcEvent(msg: unknown): UserControlIpcEvent | null {
  if (!isRecord(msg) || msg.kind !== 'userControl') return null;
  if (!isPhase(msg.phase) || !isId(msg.takeoverId)) return null;
  if (!Number.isInteger(msg.tabId) || (msg.tabId as number) < 0) return null;
  if (msg.taskId !== undefined && !isId(msg.taskId)) return null;
  return {
    kind: 'userControl',
    phase: msg.phase,
    tabId: msg.tabId as number,
    takeoverId: msg.takeoverId,
    ...(msg.taskId !== undefined ? { taskId: msg.taskId as string } : {}),
  };
}

/** The one line the MCP client logs (and may notify) for an IPC event. */
export function userControlLogLine(event: UserControlIpcEvent): string {
  return event.phase === 'started'
    ? `user took control of tab ${event.tabId}; wait with browser_wait {tabId:${event.tabId}, until:"user-done"}`
    : `user returned control of tab ${event.tabId}; take a fresh snapshot before acting`;
}
