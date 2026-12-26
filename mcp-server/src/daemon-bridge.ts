/**
 * The daemon's extension bridge, built in one place (extracted from
 * `Daemon.initialize`: `daemon.ts` sits exactly on the 600-line
 * maintenance gate, so the bridge construction — and the task-answer
 * wiring that came with it — lives here instead of growing that file).
 *
 * The wiring is the daemon side of the human question protocol (specs/
 * 011-professional-browsing-layer, Design §5):
 * - the popup's `taskAnswer` frames are routed to `answerQuestion` with
 *   a `runTask` continuation on the daemon's bridge host
 *   (`createTaskAnswerContinuation`, `tasks/wiring.ts`): the answer is
 *   recorded and the task resumes from the same step, as the session
 *   recorded on the task. The resume runs in the background, so the
 *   popup's ack settles once the answer is recorded, not once the
 *   resumed task finishes.
 * - pending questions are restored from disk before the bridge starts
 *   listening, so a daemon restart neither loses them nor wedges their
 *   tasks; a reconnecting extension is re-asked them when it becomes
 *   ready (the bridge's provider hook), so the popup card returns.
 * - the extension's `userControl` started/finished frames are recorded by
 *   one composed handler (`composeUserControlHandler`): the mirror dedupes
 *   them, task pause/resume (`tasks/user-control.ts`) records the
 *   transition, and the daemon forwards an IPC event to the owning
 *   session — one composition, never a second ack path.
 * - on the first extension-ready (helloAck proves the extension adopted
 *   this daemon instance and cleared/suppressed the old one's takeovers),
 *   stranded pre-restart user-control pauses are swept to `finished` for
 *   a safe manual resume (`tasks/user-control-sweep.ts`); never
 *   auto-resumed as the dead session.
 */
import { ExtensionBridge } from './bridge.js';
import { DEFAULT_WS_HOST, DEFAULT_WS_PORT } from './daemon-config.js';
import { pendingQuestions, restorePendingQuestions } from './tasks/questions.js';
import { pushTaskStatus } from './tasks/task-status.js';
import { createStrandedUserControlSweep } from './tasks/user-control-sweep.js';
import { createTaskAnswerContinuation, createUserControlTaskResume } from './tasks/wiring.js';
import {
  handleUserControlEvent,
  type HandleUserControlOptions,
  type UserControlBridge,
} from './tasks/user-control.js';
import {
  createUserControlMirror,
  type UserControlEvent,
  type UserControlHandler,
} from './bridge-user-control.js';
import { createLogger } from './core/logger.js';

const log = createLogger('DaemonBridge');

export interface DaemonBridgeOptions {
  token: string;
  enrollmentSecret: string;
  /** How long a call waits for the extension right after the start or a drop. */
  reconnectWaitMs: number;
  /** The daemon's live session ids, sent to each extension connection when it becomes ready. */
  sessionRoster: () => string[];
  /** Forward one recorded transition to its owning live session (best-effort IPC event). */
  onUserControl: (event: UserControlEvent) => void;
}

/**
 * The single composition point for user-control events: mirror (dedupe +
 * record) around the downstream work — task pause/resume beside the IPC
 * forward, so every transition is recorded once and acked once. The task
 * handler runs first: if the forward then throws, the resend retries it
 * against an idempotent task transition; if the task handler throws, the
 * frame stays unacked and neither side records a half-transition.
 */
export function composeUserControlHandler(
  forward: (event: UserControlEvent) => void,
  bridge?: UserControlBridge,
  taskOptions?: HandleUserControlOptions,
): UserControlHandler {
  const mirror = createUserControlMirror(async (event) => {
    log.info(
      `user control ${event.phase} on tab ${event.tabId} (takeover ${event.takeoverId}, session ${event.sessionId}` +
      `${event.taskId ? `, task ${event.taskId}` : ''})`,
    );
    await handleUserControlEvent(event, bridge, {
      ...taskOptions,
      resume:
        taskOptions?.resume ??
        (bridge ? createUserControlTaskResume(bridge, taskOptions?.tasksDir) : undefined),
    });
    forward(event);
  });
  return mirror.handle;
}

/** Build the daemon's bridge, wire the task-answer receiver, and restore the pending questions. */
export async function createDaemonBridge(options: DaemonBridgeOptions): Promise<ExtensionBridge> {
  const bridge = new ExtensionBridge({
    port: DEFAULT_WS_PORT,
    host: DEFAULT_WS_HOST,
    token: options.token,
    enrollmentSecret: options.enrollmentSecret,
    // The extension retries after 1, 2 and 4 s: a call right after a daemon restart waits for it.
    reconnectWait: { ms: options.reconnectWaitMs },
  });
  bridge.setSessionRoster(options.sessionRoster);
  bridge.setTaskAnswerHandler(createTaskAnswerContinuation(bridge));
  bridge.setUserControlHandler(composeUserControlHandler(options.onUserControl, bridge));
  // The provider runs in the bridge's markExtensionReady on every
  // (re)connect, so the task-list push rides the same moment: a
  // reconnecting extension gets the list fresh from the task files, and
  // the Tasks/Evidence panels rehydrate instead of showing what this
  // session has seen. No second hook: bridge.ts sits at the 600-line
  // maintenance gate, and a new setter would push it over.
  bridge.setPendingTaskQuestionsProvider(() => {
    void pushTaskStatus(bridge);
    return pendingQuestions();
  });
  bridge.setExtensionReadyHandler(
    createStrandedUserControlSweep({ liveSessionIds: options.sessionRoster }),
  );
  try {
    await restorePendingQuestions();
  } catch (error) {
    // A restore failure must not keep the daemon from starting: the tasks
    // stay visibly `paused-question` and answerable once re-asked or via
    // the MCP tool, and the next restore retries.
    const detail = error instanceof Error ? error.message : String(error);
    log.warn(`pending task questions could not be restored: ${detail}`);
  }
  return bridge;
}
