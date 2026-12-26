/**
 * The single resume entry for a user-control pause (whole-branch I-1/I-2/I-3).
 * Split from `user-control.ts` (pause recording / runner settle) so each
 * module stays under the 600-line gate; the invariants are documented
 * there and on `resumeAfterUserControl` below.
 */
import { ERROR_CODES, formatError } from '../core/error-codes.js';
import { TaskCancelledExternally } from './cancel-guard.js';
import { saveTaskWithReport } from './reporting.js';
import { acquireResumeClaim, type ResumeClaim } from './resume-claim.js';
import { loadTask } from './store.js';
import type { Task, TaskUserControl } from './types.js';
import {
  TaskPausedForUserControl,
  firstUnfinishedStep,
  loadStored,
  recordOf,
  saveTaskUnlessPausedOrCancelled,
  userControlEvidenceOf,
} from './user-control.js';
import type { PageSnapshot } from './verify.js';

/** How `resumeAfterUserControl` re-reads the page and continues the task. */
export interface ResumeAfterUserControlOptions {
  tasksDir?: string;
  /**
   * Read the takeover tab (a fresh snapshot) before continuing. Required.
   * For a phase-`user` pause this read is also the liveness probe: it is
   * refused while the user still holds the tab.
   */
  readPage: (task: Task) => Promise<PageSnapshot>;
  /** The live session resuming; stamped on the task so its next takeover is recorded. */
  sessionId?: string;
  /**
   * Continue once the re-read passes — normally the background runner.
   * The claim is transferred with the call: pass it to the runner
   * (`RunTaskOptions.resumeClaim`, which adopts it), adopting it first
   * when backgrounding, so ownership has no gap; a continuation that
   * never adopts leaves it to be released here.
   */
  continueWith?: (task: Task, claim: ResumeClaim) => Promise<Task>;
  /** Bound on waiting for another process's resume claim; tests shrink it. */
  claimWaitMs?: number;
}

/** The stored record must be a user-control pause (either phase) to resume. */
function requirePause(task: Task | null, taskId: string): Task & { userControl: TaskUserControl } {
  if (!task) throw new Error(`task not found: ${taskId}`);
  if (task.cancelled === true || task.state !== 'paused-user-control' || !task.userControl) {
    throw new Error(
      `cannot resume task ${taskId} after user control: task is ${task.state}, not paused-user-control`,
    );
  }
  return task as Task & { userControl: TaskUserControl };
}

/**
 * Single resume entry: claim, re-read (probing a phase-`user` pause for a
 * takeover that is no longer live), stamp the resuming session, then
 * continue. The claim is taken before the authoritative re-load and
 * transferred to the continuation's runner: the daemon's automatic
 * resume, a manual resume, and a run already in flight (holding in an
 * exempt user-done wait) cannot dispatch the same step twice — the loser
 * waits for the claim, re-loads, and refuses as a duplicate (or claims
 * and retries itself when the winner's re-read failed back to paused).
 */
export async function resumeAfterUserControl(
  taskId: string,
  options: ResumeAfterUserControlOptions,
): Promise<Task> {
  // Pre-check before contending: a task that cannot resume at all
  // (already running, settled, cancelled) refuses without a claim.
  requirePause(await loadTask(taskId, options.tasksDir), taskId);
  if (typeof options.readPage !== 'function') {
    throw new Error(`cannot resume task ${taskId} after user control: no page reader supplied to re-read the page`);
  }
  const claim = await acquireResumeClaim(taskId, options.tasksDir, { waitMs: options.claimWaitMs });
  if (!claim) {
    throw new Error(
      `cannot resume task ${taskId} after user control: another process is already resuming or running it — ` +
        'check the task status instead of resuming again',
    );
  }
  try {
    return await resumeClaimedAfterUserControl(taskId, options, claim);
  } finally {
    // No-op once transferred to the runner; releases on every other path.
    claim.release();
  }
}

/** The resume itself, under the claim: re-load, probe/re-read, claim `running`, hand off. */
async function resumeClaimedAfterUserControl(
  taskId: string,
  options: ResumeAfterUserControlOptions,
  claim: ResumeClaim,
): Promise<Task> {
  const task = requirePause(await loadTask(taskId, options.tasksDir), taskId);
  const index = firstUnfinishedStep(task);
  let probed = false;
  if (task.userControl.phase === 'user') {
    // No finished frame was recorded. Either the user still holds the
    // tab (the snapshot is refused — stay paused, stamp nothing) or the
    // takeover is no longer live in the extension (daemon restarted
    // before Done and adoption suppressed its frames; the snapshot
    // reads clean — mark finished and resume from this same re-read).
    try {
      await options.readPage(task);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        formatError(
          ERROR_CODES.USER_IN_CONTROL,
          `cannot resume task ${taskId}: the user still controls tab ${task.userControl.tabId} ` +
            `(takeover ${task.userControl.takeoverId}) or it cannot be re-read yet (${detail}) — wait for Done, then resume`,
        ),
        { cause: error },
      );
    }
    probed = true;
    task.userControl = {
      ...task.userControl,
      phase: 'finished',
      finishedAt: Math.max(Date.now(), task.userControl.startedAt),
    };
    task.evidence.push(
      `user control takeover ${task.userControl.takeoverId} on tab ${task.userControl.tabId} is no longer live ` +
        'in the extension (no finished frame was recorded — the daemon restarted before Done, or the frame was ' +
        'lost) — the page re-read passed, so the pause is finished and the task resumes from the same step',
    );
  }
  if (options.sessionId) task.sessionId = options.sessionId;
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
  if (!probed) {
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
  if (options.continueWith) return options.continueWith(task, claim.transfer());
  return task;
}

