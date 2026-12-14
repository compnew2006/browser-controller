/**
 * The cross-process resume claim for user-control takeover (Task 5 review I-1).
 *
 * The daemon auto-resumes a task when Done lands, and the owning agent —
 * woken by `browser_wait {until:"user-done"}` — may call
 * `browser_task_resume` in the MCP process at the same moment. The task
 * record alone cannot arbitrate that race: both resumes can load
 * `paused-user-control`/`phase:"finished"` before either claim save
 * lands, both save `running`, and both runners dispatch the same first
 * unfinished step — a double submit for an approved mutating step. The
 * per-process `runningTasks` set (`wiring.ts`) cannot see across the
 * process boundary either.
 *
 * So the resume entry (`resumeAfterUserControl`, `user-control.ts`)
 * and every task run (`runTask`, `runner.ts` — a run already in flight,
 * e.g. holding in an exempt `browser_wait {until:"user-done"}` step,
 * must arbitrate against a Done auto-resume, not race it) first take
 * this claim: an `O_EXCL` file `<tasksDir>/<taskId>.resume-claim`
 * holding `{pid, token, taskId, claimedAt}`. Creation is atomic across
 * processes, so exactly one resume holds it; the holder keeps it from
 * its authoritative re-load through the `running` save, the page
 * re-read, and the `continueWith` handoff, and releases it on every
 * settle/failure path (`finally` in the caller). A contender waits
 * (bounded) instead of racing: when the holder releases, the contender
 * re-loads and sees `running` (refuses as a duplicate), or
 * `paused-user-control`/`finished` again when the holder's re-read
 * failed — and may then claim and retry itself, so no resume is lost.
 * A contender whose wait expires is refused with the claim named; the
 * holder's resume proceeds either way.
 *
 * Stale recovery, so a holder's death cannot wedge the task forever:
 * the holder heartbeats the claim file's mtime while it works. A claim
 * whose pid is dead, or whose heartbeat stopped for `staleMs` (pid
 * reuse, a hung holder), is reclaimed through the rename-to-tombstone
 * discipline of `lock-file.ts` (`reclaimLock` verifies the file moved
 * is still the one judged stale, so two reclaimers cannot delete each
 * other's fresh claim). Release uses the same discipline keyed on the
 * token: the claim is renamed aside and only unlinked when the token
 * is ours, so a holder whose claim was reclaimed as stale never
 * deletes its successor's claim.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pidAlive, reclaimLock } from '../lock-file.js';
import { isRecord } from '../core/guards.js';
import { defaultTasksDir } from './store.js';
import { isTaskId } from './task-id.js';

/** How long a contender waits for the holder before refusing. */
export const RESUME_CLAIM_WAIT_MS = 8_000;
/** A claim with no heartbeat for this long is stale, live pid or not. */
export const RESUME_CLAIM_STALE_MS = 15_000;
/** The holder refreshes the claim mtime this often while it works. */
const HEARTBEAT_MS = 2_000;
const POLL_MS = 25;

export interface ResumeClaimOptions {
  /** Bound on waiting for a live holder; tests shrink it. */
  waitMs?: number;
  /** Heartbeat age past which a claim is stale; tests may shrink it. */
  staleMs?: number;
}

/** A held claim: `release()` on every settle/failure path, exactly once. */
export interface ResumeClaim {
  release(): void;
  /**
   * The handle handed to a resume continuation: `adopt()` (called by the
   * runner, or synchronously before backgrounding it) makes the resume's
   * own `release()` a no-op so ownership has no gap; a continuation that
   * never adopts leaves the resume to release the claim itself.
   */
  transfer(): ResumeClaim;
  adopt(): void;
}

/** The claim file for one task, beside its `<taskId>.json` record. */
export function resumeClaimPath(taskId: string, tasksDir: string = defaultTasksDir()): string {
  return path.join(tasksDir, `${taskId}.resume-claim`);
}

interface ClaimRecord {
  pid?: number;
  token?: string;
}

function readClaim(claimPath: string): ClaimRecord {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(claimPath, 'utf8'));
    if (!isRecord(raw)) return {};
    return {
      ...(Number.isSafeInteger(raw.pid) && (raw.pid as number) > 0 ? { pid: raw.pid as number } : {}),
      ...(typeof raw.token === 'string' ? { token: raw.token } : {}),
    };
  } catch {
    // A claim caught between O_EXCL creation and its write, or corrupt:
    // no pid/token evidence — staleness is judged by heartbeat age only.
    return {};
  }
}

/** Create the claim file atomically; false when another resume holds it. */
function tryCreateClaim(claimPath: string, taskId: string, token: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(claimPath, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, token, taskId, claimedAt: Date.now() })}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/**
 * Reclaim the claim at `claimPath` when it is stale — holder pid dead,
 * or heartbeat older than `staleMs`. Returns true when the way is clear
 * to retry creation (reclaimed here, or already gone).
 */
function reclaimIfStale(claimPath: string, staleMs: number): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(claimPath);
  } catch {
    return true; // Gone between the failed create and this check.
  }
  if (!stat.isFile()) return false;
  const { pid } = readClaim(claimPath);
  const holderDead = pid !== undefined && pid !== process.pid && !pidAlive(pid);
  const heartbeatStopped = Date.now() - stat.mtimeMs > staleMs;
  if (!holderDead && !heartbeatStopped) return false;
  return reclaimLock(claimPath, { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs });
}

function releaseClaim(claimPath: string, token: string): void {
  const tombstone = `${claimPath}.release.${process.pid}.${randomUUID()}`;
  try {
    fs.renameSync(claimPath, tombstone);
  } catch {
    return; // Already gone (reclaimed as stale, or never landed).
  }
  if (readClaim(tombstone).token !== token) {
    // We displaced a successor's claim (ours was reclaimed as stale):
    // put it back. If another claim landed in the gap, link fails and
    // the tombstone is kept — an orphan file an operator can see beats
    // silently deleting a live claim (the lock-file.ts rule).
    try {
      fs.linkSync(tombstone, claimPath);
      fs.unlinkSync(tombstone);
    } catch { /* keep the tombstone */ }
    return;
  }
  try {
    fs.unlinkSync(tombstone);
  } catch { /* already gone */ }
}

/**
 * Take the resume claim for `taskId`, waiting up to `waitMs` for a live
 * holder and reclaiming a stale one. Returns null when a live holder
 * still holds it at the deadline — the caller refuses rather than
 * racing the holder's handoff.
 */
export async function acquireResumeClaim(
  taskId: string,
  tasksDir: string = defaultTasksDir(),
  options: ResumeClaimOptions = {},
): Promise<ResumeClaim | null> {
  if (!isTaskId(taskId)) {
    throw new Error('a task id starts with a letter or digit and holds only letters, digits, "-" and "_"');
  }
  const claimPath = resumeClaimPath(taskId, tasksDir);
  const token = randomUUID();
  const waitMs = options.waitMs ?? RESUME_CLAIM_WAIT_MS;
  const staleMs = options.staleMs ?? RESUME_CLAIM_STALE_MS;
  fs.mkdirSync(tasksDir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (tryCreateClaim(claimPath, taskId, token)) break;
    if (reclaimIfStale(claimPath, staleMs) && tryCreateClaim(claimPath, taskId, token)) break;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
  }
  const heartbeat = setInterval(() => {
    // Touch only our own claim: if it was reclaimed as stale, the file
    // at this path is a successor's and its lease is not ours to extend.
    if (readClaim(claimPath).token !== token) return;
    const now = new Date();
    try {
      fs.utimesSync(claimPath, now, now);
    } catch { /* released or reclaimed under us */ }
  }, HEARTBEAT_MS);
  heartbeat.unref();
  let released = false;
  let adopted = false;
  const releaseFile = (): void => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    releaseClaim(claimPath, token);
  };
  const owner: ResumeClaim = {
    release: releaseFile,
    transfer: () => owner,
    adopt() {
      adopted = true;
    },
  };
  return {
    release() {
      if (!adopted) releaseFile();
    },
    transfer: () => owner,
    adopt() {
      adopted = true;
    },
  };
}
