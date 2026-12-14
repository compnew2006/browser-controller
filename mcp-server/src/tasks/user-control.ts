/**
 * Task pause/resume for user-control takeover (design 2026-12-14, Task 5).
 * - The daemon's composed handler (`daemon-bridge.ts`, one ack path) calls
 *   `handleUserControlEvent`: started pauses a planned/running task in
 *   `paused-user-control`, finished resumes it once in the background. A
 *   throw leaves the frame unacked for resend, so every branch is
 *   idempotent; duplicates, wrong session/task, settled tasks absorb.
 * - The runner meets the freeze as a `USER_IN_CONTROL` refusal carrying
 *   `dispatchState` (Task 3): `not-started` pauses step not-run, `in-flight`
 *   (or a verification-snapshot refusal) pauses step `unknown`, reconciled
 *   after Done by the existing unknown machinery — never blindly replayed.
 * - Fast Done before the runner settles: the finished takeover is recorded
 *   on the running task with no second resume; the run in flight
 *   reconciles/re-reads and continues exactly once.
 * - Cross-process: every runner save re-reads the stored record
 *   (`saveTaskUnlessPausedOrCancelled`); a stored pause wins over a stale
 *   save, verified progress merges into the paused record, the run stops.
 * - `resumeAfterUserControl` is the single resume entry: refuses while the
 *   user controls, re-reads before continuing through the ordinary runner
 *   (approvals never bypassed); a failed re-read stays paused-finished for
 *   manual retry. Automatic + manual resume can race at Done, so the entry
 *   first takes the cross-process claim (`resume-claim.ts`, atomic `O_EXCL`
 *   file held through the handoff, stale-reclaimed): exactly one resume
 *   dispatches steps, the other waits, re-loads, refuses as a duplicate.
 * - The default background resume is built in `wiring.ts` and injected, so
 *   this module imports neither wiring nor the runner — no import cycle.
 */
import type { UserControlEvent } from '../bridge-user-control.js';
import { ERROR_CODES, formatError } from '../core/error-codes.js';
import { isRecord } from '../core/guards.js';
import { createLogger } from '../core/logger.js';
import { rawResultOf, type ToolResult } from '../tools/types.js';
import { TaskCancelledExternally } from './cancel-guard.js';
import { saveTaskWithReport } from './reporting.js';
import { acquireResumeClaim } from './resume-claim.js';
import { loadTask, saveTask } from './store.js';
import type { Task, TaskStep, TaskUserControl } from './types.js';
import { resultText, type PageSnapshot } from './verify.js';

const log = createLogger('TaskUserControl');

/** The daemon bridge surface the default resume needs: run tools as a session, send questions. */
export interface UserControlBridge {
  callTool(tool: string, params: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  sendControl(type: string, payload?: Record<string, unknown>): void;
}

/** The extension's refusal evidence (Task 3). No `dispatchState` (coded line only) reads as in-flight. */
export interface UserControlEvidence {
  takeoverId?: string;
  tabId: number;
  sessionId?: string;
  taskId?: string;
  dispatchState?: 'not-started' | 'in-flight';
}

function evidenceFromRecord(raw: unknown): UserControlEvidence | undefined {
  if (!isRecord(raw)) return undefined;
  if (!Number.isSafeInteger(raw.tabId) || (raw.tabId as number) < 0) return undefined;
  const evidence: UserControlEvidence = { tabId: raw.tabId as number };
  if (typeof raw.takeoverId === 'string' && raw.takeoverId !== '') evidence.takeoverId = raw.takeoverId;
  if (typeof raw.sessionId === 'string' && raw.sessionId !== '') evidence.sessionId = raw.sessionId;
  if (typeof raw.taskId === 'string' && raw.taskId !== '') evidence.taskId = raw.taskId;
  if (raw.dispatchState === 'not-started' || raw.dispatchState === 'in-flight') {
    evidence.dispatchState = raw.dispatchState;
  }
  return evidence;
}

const UC_LINE = /USER_IN_CONTROL: The user is controlling tab (\d+)/u;

function evidenceFromText(text: string): UserControlEvidence | undefined {
  const match = UC_LINE.exec(text);
  return match ? { tabId: Number(match[1]) } : undefined;
}

/** Evidence from any failure shape: `err.result`, an isError result's raw payload, attached, or the coded line. */
export function userControlEvidenceOf(value: unknown): UserControlEvidence | undefined {
  if (value instanceof Error) {
    const attached = evidenceFromRecord((value as Error & { userControl?: unknown }).userControl);
    if (attached) return attached;
    const payload = (value as Error & { result?: unknown }).result;
    const fromPayload = userControlEvidenceOf(payload);
    if (fromPayload) return fromPayload;
    return evidenceFromText(value.message);
  }
  if (isRecord(value)) {
    const direct = evidenceFromRecord(value.userControl);
    if (direct) return direct;
    if (isRecord(value.result)) {
      const nested = evidenceFromRecord(value.result.userControl);
      if (nested) return nested;
    }
    if (Array.isArray(value.content)) {
      const raw = rawResultOf(value as ToolResult);
      const fromRaw = raw ? evidenceFromRecord(raw.userControl) : undefined;
      if (fromRaw) return fromRaw;
      return evidenceFromText(resultText(value as ToolResult));
    }
    if (typeof value.error === 'string') return evidenceFromText(value.error);
  }
  return undefined;
}

/** A stored pause from another process, carrying the merged paused record the run returns. */
export class TaskPausedForUserControl extends Error {
  readonly stored: Task;
  constructor(stored: Task) {
    super(`task ${stored.id} is paused-user-control: the user is controlling tab ${stored.userControl?.tabId}`);
    this.name = 'TaskPausedForUserControl';
    this.stored = stored;
  }
}

/** Runner-internal signal unwinding recovery to the settle point, carrying the refusal evidence. */
export class UserControlInterruption extends Error {
  readonly evidence: UserControlEvidence;
  constructor(evidence: UserControlEvidence) {
    super(
      formatError(
        ERROR_CODES.USER_IN_CONTROL,
        `The user is controlling tab ${evidence.tabId}. Wait with browser_wait {tabId:${evidence.tabId}, until:"user-done"}; then take a fresh snapshot before acting.`,
      ),
    );
    this.name = 'UserControlInterruption';
    this.evidence = evidence;
  }
}

/** Merge a runner's verified progress into the stored paused record, so pausing never loses it. */
function mergeProgress(stored: Task, task: Task): Task {
  task.steps.forEach((step, index) => {
    const storedStep = stored.steps[index];
    if (!storedStep || !step.result) return;
    if (step.result.status !== 'ok' && step.result.status !== 'unknown') return;
    if (storedStep.result?.status === 'ok') return;
    storedStep.result = step.result;
    if (typeof step.params.tabId === 'number') {
      storedStep.params = { ...storedStep.params, tabId: step.params.tabId };
    }
  });
  for (const line of task.evidence) {
    if (!stored.evidence.includes(line)) stored.evidence.push(line);
  }
  for (const constraint of task.constraints) {
    if (!stored.constraints.includes(constraint)) stored.constraints.push(constraint);
  }
  if (stored.sessionId === undefined && task.sessionId !== undefined) stored.sessionId = task.sessionId;
  return stored;
}

async function loadStored(id: string, tasksDir?: string): Promise<Task | null> {
  try {
    return await loadTask(id, tasksDir);
  } catch {
    // A stored record that cannot be read is no pause/cancel evidence:
    // the save goes ahead as before (the cancel guard's rule).
    return null;
  }
}

/** Save unless cancelled/paused elsewhere. Own-pause and resumed-past saves go ahead; a finished record is adopted, never erased. */
export async function saveTaskUnlessPausedOrCancelled(task: Task, tasksDir?: string): Promise<void> {
  const stored = await loadStored(task.id, tasksDir);
  if (stored?.cancelled === true) throw new TaskCancelledExternally(stored);
  const storedControl = stored?.userControl;
  if (stored && stored.state === 'paused-user-control' && storedControl?.phase === 'user') {
    const sameTakeover = task.userControl?.takeoverId === storedControl.takeoverId;
    const ownPause = task.state === 'paused-user-control' && sameTakeover;
    const resumedPast = task.userControl?.phase === 'finished' && sameTakeover;
    if (!ownPause && !resumedPast) {
      const merged = mergeProgress(stored, task);
      delete merged.report;
      await saveTask(merged, tasksDir);
      throw new TaskPausedForUserControl(merged);
    }
  }
  if (storedControl && task.userControl?.takeoverId !== storedControl.takeoverId) {
    // Adopt the newer takeover record instead of erasing it with a stale
    // in-memory copy (fast Done recorded between steps).
    if (!task.userControl || storedControl.phase === 'finished') task.userControl = storedControl;
  } else if (storedControl?.phase === 'finished' && task.userControl?.phase === 'user') {
    task.userControl = storedControl;
  }
  await saveTask(task, tasksDir);
}

/** Between-steps check: a stored pause stops the run before the next step; a finished record is adopted. */
export async function assertNotPausedForUserControl(task: Task, tasksDir?: string): Promise<void> {
  const stored = await loadStored(task.id, tasksDir);
  if (!stored) return;
  if (stored.cancelled === true) throw new TaskCancelledExternally(stored);
  const storedControl = stored.userControl;
  if (stored.state === 'paused-user-control' && storedControl?.phase === 'user') {
    const resumedPast =
      task.userControl?.phase === 'finished' &&
      task.userControl.takeoverId === storedControl.takeoverId;
    if (!resumedPast) {
      const merged = mergeProgress(stored, task);
      delete merged.report;
      await saveTask(merged, tasksDir);
      throw new TaskPausedForUserControl(merged);
    }
    return;
  }
  if (storedControl && task.userControl?.takeoverId !== storedControl.takeoverId) {
    if (!task.userControl || storedControl.phase === 'finished') task.userControl = storedControl;
  } else if (storedControl?.phase === 'finished' && task.userControl?.phase === 'user') {
    task.userControl = storedControl;
  }
}

function recordOf(evidence: UserControlEvidence, task: Task, stored: Task | null): TaskUserControl {
  const storedControl = stored?.userControl;
  const sameStored =
    storedControl && evidence.takeoverId !== undefined && storedControl.takeoverId === evidence.takeoverId;
  return {
    takeoverId: evidence.takeoverId ?? `unknown-${evidence.tabId}-${Date.now()}`,
    tabId: evidence.tabId,
    sessionId: evidence.sessionId ?? task.sessionId ?? stored?.sessionId ?? 'unknown-session',
    phase: 'user',
    startedAt: sameStored ? storedControl.startedAt : Date.now(),
  };
}

export interface SettleUserControlOptions {
  tasksDir?: string;
  /** Re-read the page after a fast Done, before a not-started step retries. */
  reread?: () => Promise<unknown>;
  /** Pause even though a finished record exists (the tab still refuses: stale Done). */
  forcePause?: boolean;
}

/** Settle one interruption: fast Done continues (reconcile/re-read+retry); otherwise pause, step unknown or not-run. */
export async function settleUserControlInterruption(
  task: Task,
  step: TaskStep,
  index: number,
  evidence: UserControlEvidence,
  options: SettleUserControlOptions = {},
): Promise<{ kind: 'paused' | 'retry'; task: Task }> {
  const stored = await loadStored(task.id, options.tasksDir);
  if (stored?.cancelled === true) throw new TaskCancelledExternally(stored);
  const storedControl = stored?.userControl;
  const finished =
    storedControl?.phase === 'finished' &&
    (evidence.takeoverId !== undefined
      ? storedControl.takeoverId === evidence.takeoverId
      : storedControl.tabId === evidence.tabId);
  if (!options.forcePause && finished && storedControl) {
    task.userControl = storedControl;
    if (task.sessionId === undefined) task.sessionId = storedControl.sessionId;
    if (evidence.dispatchState !== 'not-started') {
      if (step.result?.status !== 'ok') {
        step.result = {
          status: 'unknown',
          detail:
            `interrupted in flight by user control (takeover ${storedControl.takeoverId} on tab ${evidence.tabId}); ` +
            'the user pressed Done before the pause was recorded — reconciling before any re-run',
        };
      }
      task.evidence.push(
        `step ${index + 1} (${step.tool}): unknown — user control finished before the pause was recorded; reconciling the interrupted step`,
      );
      await saveTaskUnlessPausedOrCancelled(task, options.tasksDir);
      return { kind: 'retry', task };
    }
    if (options.reread) {
      try {
        await options.reread();
      } catch (error) {
        const again = userControlEvidenceOf(error);
        if (again) {
          return settleUserControlInterruption(task, step, index, again, { ...options, forcePause: true });
        }
        if (!again) {
          const detail = error instanceof Error ? error.message : String(error);
          task.state = 'paused-user-control';
          task.evidence.push(
            `user control finished (takeover ${storedControl.takeoverId}) but the resume re-read failed: ${detail} — staying paused-user-control for a manual resume`,
          );
          const now = await loadStored(task.id, options.tasksDir);
          if (now?.state === 'paused-user-control' && now.userControl?.phase === 'user') {
            return { kind: 'paused', task: now };
          }
          await saveTaskWithReport(task, options.tasksDir);
          return { kind: 'paused', task };
        }
      }
    }
    task.evidence.push(
      `user control finished (takeover ${storedControl.takeoverId} on tab ${evidence.tabId}) before the pause was recorded — page re-read, resuming at step ${index + 1}`,
    );
    await saveTaskUnlessPausedOrCancelled(task, options.tasksDir);
    return { kind: 'retry', task };
  }

  if (evidence.dispatchState !== 'not-started' && step.result?.status !== 'ok') {
    step.result = {
      status: 'unknown',
      detail:
        `interrupted in flight by user control on tab ${evidence.tabId} — the outcome is unknown ` +
        'until the resume reconciles it after Done; it will not be replayed blind',
    };
    task.evidence.push(`step ${index + 1} (${step.tool}): unknown — ${step.result.detail}`);
  }
  task.state = 'paused-user-control';
  task.userControl = recordOf(evidence, task, stored);
  if (task.sessionId === undefined && task.userControl.sessionId !== 'unknown-session') {
    task.sessionId = task.userControl.sessionId;
  }
  delete task.report;
  task.evidence.push(
    `paused-user-control at step ${index + 1} of ${task.steps.length} — the user is controlling tab ${evidence.tabId} ` +
      `(takeover ${task.userControl.takeoverId}); waiting for Done, then the page is re-read and the task resumes from the same step`,
  );
  try {
    await saveTaskUnlessPausedOrCancelled(task, options.tasksDir);
  } catch (error) {
    if (error instanceof TaskPausedForUserControl) {
      if (error.stored.userControl?.phase === 'finished') {
        // Done landed between the check above and this save: settle again
        // against the finished record instead of stranding the pause.
        return settleUserControlInterruption(task, step, index, evidence, options);
      }
      return { kind: 'paused', task: error.stored };
    }
    throw error;
  }
  return { kind: 'paused', task };
}

function firstUnfinishedStep(task: Task): number {
  const index = task.steps.findIndex((step) => step.result?.status !== 'ok');
  return index === -1 ? Math.max(0, task.steps.length - 1) : index;
}

/** How `resumeAfterUserControl` re-reads the page and continues the task. */
export interface ResumeAfterUserControlOptions {
  tasksDir?: string;
  /** Read the current page (a fresh snapshot) before continuing. Required. */
  readPage: (task: Task) => Promise<PageSnapshot>;
  /** Continue executing the task once the re-read passes — normally the background runner. */
  continueWith?: (task: Task) => Promise<Task>;
  /** Bound on waiting for another process's resume claim; tests shrink it. */
  claimWaitMs?: number;
}

/** The stored record must be a finished user-control pause to resume. */
function requireFinishedPause(task: Task | null, taskId: string): Task & { userControl: TaskUserControl } {
  if (!task) throw new Error(`task not found: ${taskId}`);
  if (task.state !== 'paused-user-control' || !task.userControl) {
    throw new Error(
      `cannot resume task ${taskId} after user control: task is ${task.state}, not paused-user-control`,
    );
  }
  if (task.userControl.phase !== 'finished') {
    throw new Error(
      formatError(
        ERROR_CODES.USER_IN_CONTROL,
        `cannot resume task ${taskId}: the user still controls tab ${task.userControl.tabId} ` +
          `(takeover ${task.userControl.takeoverId}) — wait for Done, then resume`,
      ),
    );
  }
  return task as Task & { userControl: TaskUserControl };
}

/**
 * Single resume entry: refuse while user controls, claim running, re-read,
 * then continue. Re-read failure stays paused. The claim
 * (`resume-claim.ts`) is taken before the authoritative re-load and held
 * through the `continueWith` handoff, released on every settle/failure
 * path: the daemon's automatic resume and a manual resume racing at Done
 * cannot both dispatch the first unfinished step — the loser waits for
 * the claim, re-loads `running`, and refuses as a duplicate (or claims
 * and retries itself when the winner's re-read failed back to paused).
 */
export async function resumeAfterUserControl(
  taskId: string,
  options: ResumeAfterUserControlOptions,
): Promise<Task> {
  // Pre-check before contending: a task that cannot resume at all (still
  // user-controlled, already running, settled) refuses without a claim.
  requireFinishedPause(await loadTask(taskId, options.tasksDir), taskId);
  if (typeof options.readPage !== 'function') {
    throw new Error(`cannot resume task ${taskId} after user control: no page reader supplied to re-read the page`);
  }
  const claim = await acquireResumeClaim(taskId, options.tasksDir, { waitMs: options.claimWaitMs });
  if (!claim) {
    throw new Error(
      `cannot resume task ${taskId} after user control: another process is already resuming it — ` +
        'check the task status instead of resuming again',
    );
  }
  try {
    return await resumeClaimedAfterUserControl(taskId, options);
  } finally {
    claim.release();
  }
}

/** The resume itself, under the claim: re-load, claim `running`, re-read, hand off. */
async function resumeClaimedAfterUserControl(
  taskId: string,
  options: ResumeAfterUserControlOptions,
): Promise<Task> {
  const task = requireFinishedPause(await loadTask(taskId, options.tasksDir), taskId);
  const index = firstUnfinishedStep(task);
  task.state = 'running';
  delete task.report;
  task.evidence.push(
    `user control finished (takeover ${task.userControl.takeoverId} on tab ${task.userControl.tabId}) — ` +
      `re-reading the page before resuming at step ${index + 1} of ${task.steps.length}`,
  );
  try {
    await saveTaskUnlessPausedOrCancelled(task, options.tasksDir);
  } catch (error) {
    if (error instanceof TaskPausedForUserControl) return error.stored;
    if (error instanceof TaskCancelledExternally) return error.stored;
    throw error;
  }
  try {
    await options.readPage(task);
  } catch (error) {
    const again = userControlEvidenceOf(error);
    const detail = error instanceof Error ? error.message : String(error);
    task.state = 'paused-user-control';
    if (again) {
      task.userControl = recordOf(again, task, null);
      task.evidence.push(
        `resume re-read refused: the user is controlling tab ${again.tabId} again ` +
          `(takeover ${task.userControl.takeoverId}) — staying paused-user-control until Done`,
      );
    } else {
      task.evidence.push(
        `resume re-read failed at step ${index + 1} of ${task.steps.length}: ${detail} — ` +
          'staying paused-user-control (takeover finished) for a manual resume; nothing was continued unread',
      );
    }
    const storedNow = await loadStored(task.id, options.tasksDir);
    if (
      storedNow?.state === 'paused-user-control' &&
      storedNow.userControl?.phase === 'user' &&
      storedNow.userControl.takeoverId !== task.userControl?.takeoverId
    ) {
      // A new takeover paused the task while the re-read was in flight.
      return storedNow;
    }
    return saveTaskWithReport(task, options.tasksDir);
  }
  task.evidence.push(
    `user control re-read passed at step ${index + 1} of ${task.steps.length} — resuming from the same step`,
  );
  try {
    await saveTaskUnlessPausedOrCancelled(task, options.tasksDir);
  } catch (error) {
    if (error instanceof TaskPausedForUserControl) return error.stored;
    if (error instanceof TaskCancelledExternally) return error.stored;
    throw error;
  }
  if (options.continueWith) return options.continueWith(task);
  return task;
}

/** How `handleUserControlEvent` records transitions and resumes. */
export interface HandleUserControlOptions {
  tasksDir?: string;
  /** Resume a just-finished task in the background, once. Injectable for tests. */
  resume?: (task: Task) => void | Promise<unknown>;
}

function isUnknownRecord(record: TaskUserControl): boolean {
  return record.takeoverId.startsWith('unknown-') || record.sessionId === 'unknown-session';
}

/** Record one transition against its task; idempotent across resends, never resurrects a settled task. */
export async function handleUserControlEvent(
  event: UserControlEvent,
  bridge?: UserControlBridge,
  options: HandleUserControlOptions = {},
): Promise<void> {
  if (!event.taskId) return;
  const task = await loadTask(event.taskId, options.tasksDir);
  if (!task) return;
  if (task.cancelled === true) return;
  if (
    task.state === 'done' ||
    task.state === 'failed' ||
    task.state === 'paused-question' ||
    task.state === 'paused-login'
  ) {
    return;
  }
  if (task.sessionId !== undefined && task.sessionId !== event.sessionId) return;
  if (task.sessionId === undefined) task.sessionId = event.sessionId;

  if (event.phase === 'started') {
    const current = task.userControl;
    // A started resend after its finished never resurrects the pause.
    if (current?.takeoverId === event.takeoverId && current.phase === 'finished') return;
    if (task.state === 'paused-user-control' && current) {
      if (current.takeoverId === event.takeoverId) {
        // Duplicate started (or a started after its finished): absorbed.
        return;
      }
      if (isUnknownRecord(current) && current.tabId === event.tabId) {
        // The runner paused on the coded line alone; adopt the real ids.
        task.userControl = {
          takeoverId: event.takeoverId,
          tabId: event.tabId,
          sessionId: event.sessionId,
          phase: 'user',
          startedAt: event.startedAt,
        };
        await saveTaskWithReport(task, options.tasksDir);
        return;
      }
      // A new takeover while paused for the previous one: the pause now
      // waits on this takeover's Done.
    }
    const index = firstUnfinishedStep(task);
    task.state = 'paused-user-control';
    task.userControl = {
      takeoverId: event.takeoverId,
      tabId: event.tabId,
      sessionId: event.sessionId,
      phase: 'user',
      startedAt: event.startedAt,
    };
    task.evidence.push(
      `paused-user-control at step ${index + 1} of ${task.steps.length} — the user is controlling tab ${event.tabId} ` +
        `(takeover ${event.takeoverId}); waiting for Done, then the page is re-read and the task resumes from the same step`,
    );
    await saveTaskWithReport(task, options.tasksDir);
    return;
  }

  // finished
  const current = task.userControl;
  if (task.state === 'paused-user-control' && current) {
    const matches =
      current.takeoverId === event.takeoverId ||
      (isUnknownRecord(current) && current.tabId === event.tabId);
    if (!matches) return;
    if (current.phase === 'finished') return;
    task.userControl = {
      takeoverId: event.takeoverId,
      tabId: event.tabId,
      sessionId: event.sessionId,
      phase: 'finished',
      startedAt: current.startedAt,
      // The stored start may carry this process's clock (a coded-line
      // pause) while finishedAt carries the extension's: never record a
      // finish before the start (the store rejects it).
      finishedAt: Math.max(event.finishedAt ?? Date.now(), current.startedAt),
    };
    task.evidence.push(
      `user control finished (takeover ${event.takeoverId} on tab ${event.tabId}) — resuming in the background after a page re-read`,
    );
    await saveTaskWithReport(task, options.tasksDir);
    if (options.resume) {
      void Promise.resolve()
        .then(() => options.resume!(task))
        .catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          log.warn(`resume of task ${task.id} after user control failed: ${detail}`);
        });
    } else if (bridge) {
      // No resume injected: the composition (daemon-bridge) normally
      // supplies one built on the bridge; without it the task stays
      // paused-finished for a safe manual resume.
      log.warn(`task ${task.id} user control finished with no resume wired — manual resume required`);
    }
    return;
  }

  // Fast Done: finished before the pause was recorded (or without a
  // started frame). Record it on the planned/running task so the runner
  // settles its refusal against it; the run already in flight continues
  // exactly once, so no second resume starts here.
  if (current?.takeoverId === event.takeoverId && current.phase === 'finished') return;
  if (current && current.phase === 'user' && current.takeoverId !== event.takeoverId) return;
  task.userControl = {
    takeoverId: event.takeoverId,
    tabId: event.tabId,
    sessionId: event.sessionId,
    phase: 'finished',
    startedAt: current?.startedAt ?? event.startedAt,
    finishedAt: Math.max(event.finishedAt ?? Date.now(), current?.startedAt ?? event.startedAt),
  };
  task.evidence.push(
    `user control finished (takeover ${event.takeoverId} on tab ${event.tabId}) before the pause was recorded — the run in flight reconciles and continues`,
  );
  await saveTask(task, options.tasksDir);
}
