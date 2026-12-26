/**
 * Daemon-restart sweep for stranded user-control pauses (whole-branch I-1).
 *
 * If the daemon restarts before Done, the extension adopts the new daemon
 * instance before its helloAck: it clears the old takeover (UI first) and
 * drops/suppresses that takeover's unacked `userControl` frames
 * (`extension/lib/daemon-instance.js`), so no `finished` frame ever
 * reaches the new daemon and the task record would stay
 * `paused-user-control`/`phase:"user"` forever — manual resume refusing
 * for a tab nobody controls.
 *
 * The daemon therefore sweeps once, on the first extension-ready of its
 * process (the helloAck proves adoption completed for that browser):
 * pauses whose takeover started before this daemon and whose session is
 * not live in it are marked `finished`, making them safely retryable via
 * `browser_task_resume` (which re-reads the page first and refuses if a
 * takeover is in fact still live). The sweep never auto-resumes: the
 * owning session died with the old daemon, and resuming as a dead
 * session would be a wrong-session resume — a live agent resumes and is
 * stamped as the task's session. Cancelled/settled tasks are never
 * touched, a takeover started after this daemon (or under a live
 * session) is never finished here, and each task is swept under the
 * resume claim with a re-load/re-check, so a racing manual resume or
 * run is never overwritten. A stranded pause in a browser that connects
 * later is still healed by the manual-resume probe
 * (`user-control-resume.ts`).
 */
import { createLogger } from '../core/logger.js';
import { saveTaskWithReport } from './reporting.js';
import { acquireResumeClaim } from './resume-claim.js';
import { listTasks, loadTask } from './store.js';
import type { Task } from './types.js';

const log = createLogger('TaskUserControlSweep');

export interface SweepStrandedUserControlOptions {
  tasksDir?: string;
  /** Only takeovers started before this instant (the new daemon's start) can be stranded. */
  startedBefore: number;
  /** Sessions live in this daemon; a pause under one is a live takeover, never swept. */
  liveSessionIds?: readonly string[];
  /** Bound on waiting for a task's resume claim; a held claim skips that task. */
  claimWaitMs?: number;
}

function isStranded(task: Task, options: SweepStrandedUserControlOptions): boolean {
  const control = task.userControl;
  if (task.cancelled === true || task.state !== 'paused-user-control' || !control) return false;
  if (control.phase !== 'user' || control.startedAt >= options.startedBefore) return false;
  const live = options.liveSessionIds ?? [];
  return !live.includes(task.sessionId ?? '') && !live.includes(control.sessionId);
}

/**
 * Mark every stranded pre-restart pause `finished`; returns the swept
 * task ids. Idempotent: a swept (or live, settled, cancelled) task is
 * skipped on every later call.
 */
export async function sweepStrandedUserControlTasks(
  options: SweepStrandedUserControlOptions,
): Promise<string[]> {
  const swept: string[] = [];
  for (const candidate of await listTasks(options.tasksDir)) {
    if (!isStranded(candidate, options)) continue;
    const claim = await acquireResumeClaim(candidate.id, options.tasksDir, {
      waitMs: options.claimWaitMs ?? 250,
    });
    if (!claim) continue; // A resume/run holds it; that path settles the task.
    try {
      const task = await loadTask(candidate.id, options.tasksDir);
      if (!task || !isStranded(task, options)) continue;
      const control = task.userControl!;
      task.userControl = {
        ...control,
        phase: 'finished',
        finishedAt: Math.max(Date.now(), control.startedAt),
      };
      task.evidence.push(
        `daemon restarted before Done: takeover ${control.takeoverId} on tab ${control.tabId} was cleared by ` +
          'extension adoption and its frames suppressed, so no finished frame arrived — the pause is marked ' +
          'finished for a safe browser_task_resume, which re-reads the page before continuing',
      );
      await saveTaskWithReport(task, options.tasksDir);
      swept.push(task.id);
    } finally {
      claim.release();
    }
  }
  return swept;
}

/**
 * The daemon's first-extension-ready handler: sweep once per process.
 * `startedBefore` defaults to the factory's creation (daemon bridge
 * construction), so only takeovers from before this daemon qualify.
 */
export function createStrandedUserControlSweep(options: {
  tasksDir?: string;
  startedBefore?: number;
  liveSessionIds?: () => readonly string[];
}): () => Promise<void> {
  const startedBefore = options.startedBefore ?? Date.now();
  let swept = false;
  return async () => {
    if (swept) return;
    swept = true;
    try {
      const ids = await sweepStrandedUserControlTasks({
        tasksDir: options.tasksDir,
        startedBefore,
        liveSessionIds: options.liveSessionIds?.() ?? [],
      });
      if (ids.length > 0) {
        log.warn(
          `daemon restart stranded ${ids.length} user-control task(s) (${ids.join(', ')}): marked finished ` +
            'for browser_task_resume; not auto-resumed as a dead session',
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log.warn(`stranded user-control sweep failed: ${detail} — manual resume probe still applies`);
    }
  };
}
