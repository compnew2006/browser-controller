/**
 * The Task 8 wiring: how a task run is driven, in either process.
 *
 * The product runs in two processes, and this module is where that split
 * is dealt with instead of being papered over:
 * - The MCP client process runs the `browser_task_*` tools. Its host is
 *   the daemon client, so a step runs as the agent's own session (the
 *   daemon attaches the session server-side), and a question reaches the
 *   extension through the internal wire action
 *   (`TASK_QUESTION_WIRE_ACTION`, intercepted by the daemon's `routeCall`
 *   and delivered with `bridge.sendControl` — the MCP process has no
 *   bridge of its own to call).
 * - The daemon process owns the bridge. Its answer receiver
 *   (`createTaskAnswerContinuation`) resumes a task the popup answered,
 *   driving steps through a `ToolHost` adapter over `bridge.callTool` as
 *   the session recorded on the task (`task.sessionId`) — the session
 *   that opened the task's tabs — and sending questions straight to
 *   `bridge.sendControl`.
 *
 * Both drivers run the task through `runTaskWithReport`: `runTask` plus
 * the save-into-task-record hook (`reporting.ts`), plus a guard for a
 * task cancelled from outside while the run was in flight (see below).
 * The resume is always backgrounded (`resumeTaskInBackground`): the
 * popup's answer is acknowledged once the answer is recorded, not once
 * the resumed task finishes — awaiting the whole resume would push the
 * ack past the popup's 5 s waiter and re-record an answered question.
 * The MCP answer tool backgrounds it for the same reason (a tool call
 * must not block on a whole task).
 *
 * In-flight tracking: `runTaskWithReport` marks a task running while it
 * executes, in this process's module state, and a second background
 * resume of a task already running here is dropped — a duplicate
 * user-control finished frame or manual resume must not run it twice.
 * `browser_task_cancel` refuses
 * a task that is running here — wait for it to pause or finish, then
 * cancel; a task that merely says `running` in its file but is not
 * running here (a stale record after a restart) can still be cancelled.
 * The set is per-process, so a daemon-side resume is invisible to the
 * MCP process's cancel and vice versa — but a cross-process cancel is
 * still durable: the cancel marks the stored record (`Task.cancelled`),
 * and the runner re-checks the stored record before every save
 * (`tasks/cancel-guard.ts`) and aborts at the next one, so the run
 * never overwrites the cancellation. The marker is cleared when this
 * wrapper saves the terminal record, so the stored record keeps the
 * cancellation as evidence, not as a live signal.
 *
 * The runner itself is injectable (`configureTaskRunner`) for tests:
 * production never calls it, and it restores the real runner when called
 * with no argument.
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '../core/logger.js';
import { TASK_CURSOR_WIRE_ACTION, TASK_LOCK_RELEASE_WIRE_ACTION, TASK_QUESTION_WIRE_ACTION } from '../protocol/wire-tools.js';
import type { ActivityContextFrame } from '../protocol/frames.js';
import type { TaskAnswerHandler } from '../bridge-task-answers.js';
import { createActivityContext, outcomeOf, rawResultOf, type ToolActivity, type ToolHost } from '../tools/types.js';
import { answerQuestion, askQuestion, type QuestionSendFn } from './questions.js';
import { runTask, type RunTaskOptions } from './runner.js';
import { loadTask } from './store.js';
import { saveTaskWithReport } from './reporting.js';
import { pushTaskStatus } from './task-status.js';
import { resumeAfterUserControl } from './user-control-resume.js';
import { pinHostToTakeoverBrowser } from './browser-pin.js';
import type { ResumeClaim } from './resume-claim.js';
import { pageSnapshotFromResult, resultText } from './verify.js';
import type { Task } from './types.js';

const log = createLogger('TaskWiring');

/** The daemon side of the wire: a bridge that can run tools and send control messages. */
export interface TaskBridge {
  callTool(
    tool: string,
    params: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
    agentName?: string,
    activityContext?: ActivityContextFrame,
  ): Promise<unknown>;
  sendControl(type: string, payload?: Record<string, unknown>): void;
}

/** The `ToolHost` the daemon drives a resumed task with: the bridge, as one session. */
export function daemonToolHost(bridge: TaskBridge, sessionId?: string): ToolHost {
  return {
    callTool: (tool, params, activity) =>
      bridge.callTool(tool, params, sessionId, undefined, undefined, toFrame(activity)),
  };
}

/** A tool activity as a protocol frame: a batch-finished marker is not a call context, so it is dropped. */
function toFrame(activity: ToolActivity | undefined): ActivityContextFrame | undefined {
  if (!activity || 'kind' in activity) return undefined;
  return activity;
}

/**
 * The `runTask` options for a driven run: the host, plus the question
 * protocol wired to `send` — the runner asks through it instead of
 * failing a mutating step outright, and the answer resumes from the same
 * step with the approval the answer recorded.
 */
export function taskRunOptions(
  host: ToolHost,
  send: QuestionSendFn,
  tasksDir?: string,
  taskId?: string,
  resumeClaim?: ResumeClaim,
): RunTaskOptions {
  const taskHost: ToolHost = taskId ? {
    ...(host.sessionId !== undefined ? { sessionId: host.sessionId } : {}),
    callTool: (tool, params, activity) => {
      if (tool === TASK_LOCK_RELEASE_WIRE_ACTION || tool === TASK_QUESTION_WIRE_ACTION) {
        return host.callTool(tool, params, activity);
      }
      if (activity && 'kind' in activity) return host.callTool(tool, params, activity);
      const needsTaskContext = tool.startsWith('browser_') && tool !== 'browser_batch' && !tool.startsWith('browser_task_');
      const context = activity ?? createActivityContext(tool) ?? (needsTaskContext ? { eventId: randomUUID() } : undefined);
      return host.callTool(tool, params, context ? { ...context, taskId } : activity);
    },
  } : host;
  return {
    ...(tasksDir !== undefined ? { tasksDir } : {}),
    ...(resumeClaim !== undefined ? { resumeClaim } : {}),
    host: taskHost,
    ...(taskId ? { releaseTaskLock: (settledTaskId: string) => host.callTool(TASK_LOCK_RELEASE_WIRE_ACTION, { taskId: settledTaskId }), setTaskCursor: (cursorTaskId: string, enabled: boolean) => host.callTool(TASK_CURSOR_WIRE_ACTION, { taskId: cursorTaskId, enabled }) } : {}),
    questions: {
      ask: (input) =>
        askQuestion(input.taskId, input.text, input.options, {
          ...(tasksDir !== undefined ? { tasksDir } : {}),
          kind: input.kind,
          context: input.context,
          send,
        }),
    },
  };
}

/** The question send for the MCP process: the internal wire action, which the daemon delivers to the extension. */
export function wireQuestionSend(host: ToolHost): QuestionSendFn {
  return async (message) => {
    await host.callTool(TASK_QUESTION_WIRE_ACTION, { question: message.question });
  };
}

/** Tasks this process is currently executing, by id. */
const runningTasks = new Set<string>();

/** Whether this process is currently executing the task. */
export function isTaskRunning(id: string): boolean {
  return runningTasks.has(id);
}

type TaskRunnerFn = (id: string, options: RunTaskOptions) => Promise<Task>;
let runTaskImpl: TaskRunnerFn = (id, options) => runTask(id, options);

/** Replace the runner (tests only); called with no argument it restores the real one. */
export function configureTaskRunner(fn?: TaskRunnerFn): void {
  runTaskImpl = fn ?? ((id, options) => runTask(id, options));
}

/**
 * Run a task and persist its evidence report on the settled record.
 * When the stored record was failed from outside while this run was in
 * flight — a cancel — the stored outcome wins: the run's result is
 * discarded and the stored task is reported instead. The marker decides,
 * not the state: a stored record carrying the cancel marker wins even
 * when the run failed a step on its own, so both records are `failed`
 * and the state comparison alone would let the run's record overwrite
 * the cancellation evidence with the step failure. That reconciliation
 * covers only the window between the runner's final save and this load:
 * a cancel landing earlier in the run is caught by the runner itself,
 * which re-checks the stored record before every save and aborts on
 * the cancel marker (`tasks/cancel-guard.ts`) instead of overwriting it.
 */
export async function runTaskWithReport(id: string, options: RunTaskOptions = {}): Promise<Task> {
  if (runningTasks.has(id)) {
    // Already running in this process: a duplicate resume (finished
    // frame resend, manual + automatic) must not execute it twice. A
    // transferred claim is released here — no runner will own it.
    options.resumeClaim?.release();
    const stored = await loadTask(id, options.tasksDir).catch(() => null);
    if (stored) return stored;
    throw new Error(`task ${id} is already running in this process`);
  }
  runningTasks.add(id);
  try {
    const task = await runTaskImpl(id, options);
    let stored: Task | null = null;
    try {
      stored = await loadTask(id, options.tasksDir);
    } catch {
      // The stored record cannot be read: keep the run's own result, which
      // the save below writes over whatever is there.
    }
    // The stored record wins when it carries the cancel marker — even
    // when the run failed a step on its own, so both records are
    // `failed` and the state comparison alone would let the run's
    // record overwrite the cancellation evidence with the step failure
    // — or when it was failed from outside while the run did not itself
    // fail. The marker did its job once the run returned; the terminal
    // record keeps the cancellation as evidence, not as a live signal.
    if (stored && (stored.cancelled === true || (stored.state === 'failed' && task.state !== 'failed'))) {
      delete stored.cancelled;
      return saveTaskWithReport(stored, options.tasksDir);
    }
    // User control (Task 5): a stored pause another process recorded, or
    // a stored record that already moved past this run's paused outcome
    // (Done resumed it), wins over the wrapper's report save — saving
    // here would resurrect a stale pause or erase a finished takeover.
    if (
      stored &&
      ((stored.state === 'paused-user-control' &&
        (task.state !== 'paused-user-control' ||
          stored.userControl?.takeoverId !== task.userControl?.takeoverId ||
          stored.userControl?.phase !== task.userControl?.phase)) ||
        (task.state === 'paused-user-control' && stored.state !== 'paused-user-control'))
    ) {
      return stored;
    }
    delete task.cancelled;
    return saveTaskWithReport(task, options.tasksDir);
  } finally {
    // Idempotent: the runner already released a claim it owned; this
    // covers a transferred claim whose runner never started.
    options.resumeClaim?.release();
    try {
      await options.releaseTaskLock?.(id);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log.warn(`task ${id} input-lock release failed: ${detail}`);
    }
    runningTasks.delete(id);
  }
}

/** Drive a task in the background: the caller returns at once, and a failed resume is logged, never thrown. Resolves when the run settles. */
export function resumeTaskInBackground(id: string, options: RunTaskOptions): Promise<void> {
  return runTaskWithReport(id, options).then(
    () => undefined,
    (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      log.warn(`background run of task ${id} failed: ${detail}`);
    },
  );
}

/**
 * The daemon answer receiver's continuation (Task 6 handoff): an answer
 * recorded by `answerQuestion` resumes the task with `runTask` on the
 * daemon's bridge host, as the task's own session. The resume is
 * backgrounded — this function returns the task `running` as soon as the
 * answer is recorded, so the popup's `taskAnswerAck` is not held behind
 * the whole resumed run. Questions a resumed run asks go straight to
 * `bridge.sendControl`, which is the daemon's own channel.
 *
 * The task list is pushed at both moments the daemon owns here: the
 * resume push is awaited inside the continuation — strictly before the
 * background run starts, so the popup never sees the settle first — and
 * the settle push rides the background run's promise, so a task that
 * settles after the resume push is reflected in the next push. A declined
 * answer never runs the continuation (the task fails instead), so the
 * settled `failed` state is pushed after `answerQuestion` returns.
 */
export function createTaskAnswerContinuation(bridge: TaskBridge, tasksDir?: string): TaskAnswerHandler {
  return (questionId, answer) =>
    answerQuestion(questionId, answer, {
      ...(tasksDir !== undefined ? { tasksDir } : {}),
      continueWith: async (task) => {
        await pushTaskStatus(bridge, tasksDir);
        const host = daemonToolHost(bridge, task.sessionId);
        const send: QuestionSendFn = (message) => {
          bridge.sendControl(message.type, { question: message.question });
        };
        const runOptions = taskRunOptions(host, send, tasksDir, task.id);
        // The daemon has no IPC routeCall to intercept the internal wire
        // actions, so a daemon-side resume sends them straight over the
        // control channel instead of out as unknown tool calls (which
        // the bridge would reject). The cursor first: `routeCall`
        // interception exists only for IPC clients, and a daemon-side
        // resume drives the run through `bridge.callTool` directly. The
        // lock release takes the same path for the same reason — before
        // this it went out as an unknown tool call, was rejected by the
        // extension, and was swallowed by `runTaskWithReport`'s finally,
        // so the task input shield never released at settle on the
        // popup-answer path. The MCP-side path is untouched: it still
        // goes through the wire actions and `routeCall` interception.
        runOptions.setTaskCursor = async (cursorTaskId, enabled) => {
          bridge.sendControl('taskCursor', { sessionId: task.sessionId, taskId: cursorTaskId, enabled });
        };
        runOptions.releaseTaskLock = async (settledTaskId) => {
          bridge.sendControl('taskLockRelease', { sessionId: task.sessionId, taskId: settledTaskId });
        };
        const run = resumeTaskInBackground(task.id, runOptions);
        run.then(
          () => pushTaskStatus(bridge, tasksDir),
          () => pushTaskStatus(bridge, tasksDir),
        );
        return task;
      },
    }).then(async (task) => {
      if (task.state === 'failed') await pushTaskStatus(bridge, tasksDir);
      return task;
    });
}

/**
 * The daemon's background resume for a task whose user-control takeover
 * just finished (Task 5): re-read the page on the bridge as the task's
 * session (`resumeAfterUserControl`), then continue the run in the
 * background through `taskRunOptions`, so mutation approvals apply as on
 * any run. Built here and injected into `handleUserControlEvent` by the
 * daemon composition, so `user-control.ts` imports neither this module
 * nor the runner. The task lock releases over the control channel
 * directly — the MCP wire action is only routed by the daemon, and this
 * already is the daemon.
 */
export function createUserControlTaskResume(
  bridge: TaskBridge,
  tasksDir?: string,
): (task: Task) => Promise<void> {
  return async (task) => {
    await resumeAfterUserControl(task.id, {
      tasksDir,
      // No sessionId stamp: the claim-loaded task's session stands. Passing
      // the captured session would overwrite a newer takeover's session
      // after the probe pinned that session's browser, continuing unpinned
      // on the captured one (wrong profile).
      // The tab (and browser) come from the task loaded under the claim,
      // not the captured one: a newer takeover may have replaced the
      // pause while this resume waited, and reading the captured tab
      // could mark that takeover finished without probing its tab.
      readPage: async (toRead) => {
        const host = daemonToolHost(bridge, toRead.sessionId ?? task.sessionId);
        const tabId = toRead.userControl?.tabId;
        if (toRead.userControl) {
          // Fail closed on a legacy record too: several connected browsers
          // and no recorded profile means the tab id is ambiguous — stay
          // paused for a manual resume instead of auto-reading the primary.
          await pinHostToTakeoverBrowser(host, toRead.userControl, { requireKnownBrowser: true });
          if (toRead.userControl.browserId) {
            toRead.evidence.push(
              `resume pinned session ${toRead.sessionId ?? task.sessionId ?? 'unknown'} to browser ` +
                `${toRead.userControl.browserId} (the takeover profile) before re-reading tab ${toRead.userControl.tabId}`,
            );
          }
        }
        const params: Record<string, unknown> = {};
        if (tabId !== undefined) params.tabId = tabId;
        const result = outcomeOf(await host.callTool('browser_snapshot', params));
        if (result.isError) {
          const error = new Error(resultText(result)) as Error & { result?: unknown };
          error.result = rawResultOf(result);
          throw error;
        }
        const raw = rawResultOf(result);
        if (tabId !== undefined && raw && typeof raw.tabId === 'number' && raw.tabId !== tabId) {
          throw new Error(
            `resume re-read answered for tab ${raw.tabId}, not the takeover tab ${tabId} — ` +
              'refusing to continue on a different tab',
          );
        }
        return pageSnapshotFromResult(result, `browser_snapshot${tabId !== undefined ? ` tab ${tabId}` : ''}`);
      },
      continueWith: (toContinue, claim) => {
        claim.adopt(); // before backgrounding: the resume must not release it
        const host = daemonToolHost(bridge, toContinue.sessionId ?? task.sessionId);
        const runOptions = taskRunOptions(
          host,
          (message) => {
            bridge.sendControl(message.type, { question: message.question });
          },
          tasksDir,
          toContinue.id,
          claim,
        );
        runOptions.releaseTaskLock = async (settledTaskId: string) => {
          bridge.sendControl('taskLockRelease', { sessionId: toContinue.sessionId ?? task.sessionId, taskId: settledTaskId });
        };
        // Same daemon-side routing as the answer continuation: the task
        // cursor wire action has no IPC routeCall here, so it goes over
        // the control channel directly, and the settled run re-pushes
        // the task list so the popup panels show the outcome.
        runOptions.setTaskCursor = async (cursorTaskId, enabled) => {
          bridge.sendControl('taskCursor', { sessionId: toContinue.sessionId ?? task.sessionId, taskId: cursorTaskId, enabled });
        };
        const run = resumeTaskInBackground(toContinue.id, runOptions);
        run.then(
          () => pushTaskStatus(bridge, tasksDir),
          () => pushTaskStatus(bridge, tasksDir),
        );
        return Promise.resolve(toContinue);
      },
    });
  };
}
