/**
 * The task engine's core types (specs/011-professional-browsing-layer, FR-001).
 *
 * One task is a goal plus constraints plus ordered steps plus evidence. A step
 * runs one MCP tool and carries the rules that verify it; the engine advances
 * only after a step's verification succeeds or its failure is recorded with
 * evidence. A pause keeps the progress: the task resumes from the same step,
 * never from the start.
 */

import type { EvidenceReport } from './evidence.js';

/**
 * The lifecycle of a task. `paused-question` waits for the user's answer,
 * `paused-login` waits for the user to complete login by takeover, and
 * `paused-user-control` waits for the user to press Done after taking
 * input control of the task's tab; all resume from the step they stopped at.
 */
export type TaskState =
  | 'planned'
  | 'running'
  | 'paused-question'
  | 'paused-login'
  | 'paused-user-control'
  | 'done'
  | 'failed';

/**
 * The user-control takeover a task is paused for (design 2026-12-14,
 * Task 5), recorded by the daemon's event handler (`tasks/user-control.ts`)
 * or by the runner when a step call is refused `USER_IN_CONTROL`.
 * `phase: 'user'` means the user still holds the tab — the task must not
 * run and a manual resume refuses; `phase: 'finished'` means Done was
 * pressed and the shield restored, so the task may resume (re-reading the
 * page first). The record stays after the resume so status and the
 * evidence report can name the takeover; a later takeover replaces it.
 */
export interface TaskUserControl {
  takeoverId: string;
  tabId: number;
  /**
   * The browser profile that owned the tab (the extension connection's
   * browserId, attached by the daemon — never sent by the extension frame).
   * Tab ids are only unique inside one profile, so a resume must pin its
   * session to this browser before re-reading `tabId`. Absent on records
   * written before this field existed; a manual resume then refuses while
   * several browsers are connected instead of guessing.
   */
  browserId?: string;
  sessionId: string;
  phase: 'user' | 'finished';
  startedAt: number;
  finishedAt?: number;
}

/** One rule that verifies a step, applied to the page snapshot and text after the step. */
export type VerifyRule =
  | { kind: 'url-contains'; value: string }
  | { kind: 'text-present'; value: string }
  | { kind: 'element-count'; selector: string; count: number }
  | { kind: 'no-error-text'; value: string };

/**
 * The recorded outcome of one executed step. `unknown` is the outcome of a
 * step that executed but was never verified — the session expired, or the
 * call vanished with no reply — so a resume must reconcile it (re-read the
 * page and confirm whether its effect happened) before re-running it,
 * never blindly (Design §6 / Review Focus 5).
 */
export type StepStatus = 'ok' | 'failed' | 'verify-failed' | 'unknown';

export interface StepResult {
  status: StepStatus;
  /** What happened: the failure reason, or a short note on success. */
  detail?: string;
  /**
   * The mutating dispatch itself returned success, but verification never
   * ran (a user-control takeover froze the verification snapshot). Only
   * meaningful with `status: 'unknown'`: a fresh read after Done may still
   * confirm the effect, but its absence there is not proof the mutation
   * did not happen — the user may have navigated away from the
   * confirmation while holding the tab — so reconciliation must leave it
   * unverified instead of permitting a replay (`recovery.ts`).
   */
  succeededUnverified?: true;
  /**
   * The tab the interrupted dispatch targeted, persisted with an `unknown`
   * result so reconciliation re-reads that tab — not whatever tab earlier
   * completed steps bound (multi-tab tasks). Only meaningful with
   * `status: 'unknown'`.
   */
  tabId?: number;
}

/** One step of a task: an MCP tool and its arguments, its verification rules, and its recorded result. */
export interface TaskStep {
  tool: string;
  params: Record<string, unknown>;
  verify: VerifyRule[];
  result?: StepResult;
}

/**
 * A task: a goal, the constraints it runs under, its ordered steps, its state, and its evidence.
 *
 * Two optional fields, both set by the composition layer (Task 8), never by the planner:
 * - `report` is the evidence report (`evidence.ts`) for the task's latest
 *   settled state — terminal (`done` / `failed`) or paused (`paused-question`
 *   / `paused-login`). It is `{ text, json }`: the same five sections as
 *   compact Arabic text and as structured JSON, built by
 *   `buildEvidenceReport` and persisted on the record by `saveTaskWithReport`
 *   (`reporting.ts`), so the popup Evidence panel (Task 9) reads it from
 *   the record instead of rebuilding it. A task that never settled has no
 *   report; a report from an earlier state is replaced, never merged, when
 *   the task settles again. The store validates the JSON shape on load, so a
 *   hand-edited report file fails closed like any other corrupt field.
 * - `sessionId` is the MCP session that started the task (the daemon's
 *   per-client session id), recorded by `browser_task_start` from the tool
 *   host. The daemon-side answer continuation (`wiring.ts`) resumes the task
 *   as that session, so steps act on tabs the session owns instead of being
 *   refused TAB_LOCKED; a task with no session resumes with no session and
 *   can only act on unowned tabs. The store accepts it as an opaque string
 *   and never invents one.
 * - `userControl` is the takeover record above, present once a takeover
 *   has paused (or fast-finished against) this task. The store validates
 *   its shape like every other field, so a hand-edited record fails closed.
 * - `cancelled` is the cross-process cancel marker (Task 8, fix round 1):
 *   set only by `browser_task_cancel`, alongside the `failed` state and
 *   the cancellation evidence, so a run in flight in another process
 *   aborts at its next save instead of overwriting the cancellation
 *   (`tasks/cancel-guard.ts`). It is cleaned up when the run's wrapper
 *   saves the terminal record, so a settled record never keeps it. The
 *   store validates it as a boolean.
 *
 * The `EvidenceReport` import is type-only (erased at runtime): `evidence.ts`
 * defines the report shape and imports this file, so a value import here
 * would be a cycle, but a type import is not.
 */
export interface Task {
  id: string;
  goal: string;
  constraints: string[];
  steps: TaskStep[];
  state: TaskState;
  evidence: string[];
  report?: { text: string; json: EvidenceReport };
  sessionId?: string;
  cancelled?: boolean;
  userControl?: TaskUserControl;
}
