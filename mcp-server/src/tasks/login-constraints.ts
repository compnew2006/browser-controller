/**
 * The durable login-check constraint strings recorded on a task (Gap B),
 * split from `login-check.ts` so `questions.ts` can record an approval
 * without importing the checker: questions -> login-check -> session ->
 * mutations -> questions was a runtime cycle (`arch:cycles`). This module
 * depends on nothing but the task type; `login-check.ts` re-exports these
 * names so existing importers are unchanged.
 */
import type { Task } from './types.js';

/** The per-step login-verified constraint the runner records after a matching fill. */
export function loginVerifiedConstraint(stepIndex: number): string {
  return `login-verified:step:${stepIndex}`;
}

/** The per-step login approval constraint a `proceed` answer records. */
export function loginApprovedConstraint(stepIndex: number): string {
  return `login-approved:step:${stepIndex}`;
}

/** The per-step replace approval constraint a `yes` answer records. */
export function replaceApprovedConstraint(stepIndex: number): string {
  return `replace-approved:step:${stepIndex}`;
}

/**
 * The per-step pending-check constraint: fill step `stepIndex` completed
 * (ran, or was reconciled `ok`) but its username check has not passed or
 * been approved yet. Recorded before the check reads the page, so a
 * user-control pause at that read — or a daemon restart with the pause
 * persisted — keeps the debt on the task record; the runner re-runs the
 * check for an `ok` fill carrying it (or lacking any verification /
 * approval) before proceeding or completing, instead of skipping the
 * `ok` step. Cleared when the check matches or the user approves.
 */
export function loginCheckPendingConstraint(stepIndex: number): string {
  return `login-check-pending:step:${stepIndex}`;
}

/** Record that fill step `stepIndex` owes its username check; true when newly recorded. */
export function markLoginCheckPending(task: Task, stepIndex: number): boolean {
  const constraint = loginCheckPendingConstraint(stepIndex);
  if (task.constraints.includes(constraint)) return false;
  task.constraints.push(constraint);
  return true;
}

/** Drop the pending-check record for fill step `stepIndex`; true when one was present. */
export function clearLoginCheckPending(task: Task, stepIndex: number): boolean {
  const constraint = loginCheckPendingConstraint(stepIndex);
  const at = task.constraints.indexOf(constraint);
  if (at === -1) return false;
  task.constraints.splice(at, 1);
  return true;
}

/** Whether the task carries a passing login check for fill step `stepIndex` — verified by the runner, or approved by the user. */
export function hasLoginCheck(task: Task, stepIndex: number): boolean {
  return (
    task.constraints.includes(loginVerifiedConstraint(stepIndex)) ||
    task.constraints.includes(loginApprovedConstraint(stepIndex))
  );
}

/** Whether the user approved proceeding after the check for fill step `stepIndex`. */
export function hasLoginApproval(task: Task, stepIndex: number): boolean {
  return task.constraints.includes(loginApprovedConstraint(stepIndex));
}

/**
 * The account a `proceed` answer approved proceeding as, for fill step
 * `stepIndex` — recorded next to the `login-approved` constraint when the
 * question is answered (`questions.ts`). An empty account means the
 * approval was given while the filled account was unreadable. The
 * approval covers this account only: if the field holds a different
 * account by submit time, the approval no longer applies.
 */
export function loginApprovedAccountConstraint(stepIndex: number, filledAccount: string | undefined): string {
  return `login-approved-account:step:${stepIndex}:${filledAccount ?? ''}`;
}

/**
 * The filled account a recorded `proceed` approval covered — the latest
 * one, when the user approved more than once for the same fill step — or
 * undefined when no approval recorded the account (an approval from
 * before this record existed). An empty string means the approval was
 * given while the filled account was unreadable.
 */
export function approvedAccountOf(task: Task, stepIndex: number): string | undefined {
  const prefix = `login-approved-account:step:${stepIndex}:`;
  let found: string | undefined;
  for (const constraint of task.constraints) {
    if (constraint.startsWith(prefix)) found = constraint;
  }
  return found === undefined ? undefined : found.slice(prefix.length);
}

