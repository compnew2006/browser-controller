/**
 * The sequential task runner (specs/011-professional-browsing-layer, FR-002/FR-003/FR-020).
 *
 * `runTask` loads a task, runs its steps in order through the registry
 * tools, and stops at the first failure (tool error, failed verification,
 * unknown tool, refused mutating step, invalid params) with the evidence
 * recorded. Progress saves after every step, so a paused task resumes
 * from its first unfinished step, never from the start.
 *
 * Seams: verification is `verify.ts` against a fresh `browser_snapshot`
 * read after the step (a snapshot step's own result is its snapshot);
 * with no snapshot tool/host the step fails `verify-failed` — a tool
 * result alone is never evidence. Tool resolution defaults to the
 * registry `toolMap` (loaded lazily: registry -> task tools -> runner
 * would cycle); tests inject fakes. Params are schema-validated
 * (`prepareToolParams`) before the P4 gate reads them. Tab binding: the
 * current tab (opened by a step, or first of a `browser_tabs list`) is
 * injected into later tabId steps and recorded on the step, so a resume
 * rebinds to it.
 *
 * Session check (Design §2): on the verification snapshot, a landing on
 * a login URL the task did not mean to be on is an expiry — pause
 * `paused-login`, step `unknown` for resume reconciliation; a security
 * warning fails `verify-failed`; a login page without redirect proof
 * (the page the task meant to be on, seeded from completed steps) is
 * judged by verification. `runTask` refuses `paused-login` directly:
 * `resumeAfterLogin` re-checks the page first, the single entry point.
 * Likewise `paused-question` resumes only through `answerQuestion`, and
 * `paused-user-control` only through `resumeAfterUserControl`.
 *
 * Recovery (Design §6, `recovery.ts`): retryable failures retry inside
 * the policy budget under the first attempt's approval; an unknown
 * outcome (incl. a coded TIMEOUT on a mutating step) reconciles before
 * any retry, so a resumed mutating step never executes twice blind.
 *
 * Read-only default (FR-020, ruling P4; classification in
 * `mutations.ts`, not the retry-safety `idempotent` flag): a mutating
 * step is refused
 * unless approved — the `allow-mutations` constraint, or, when
 * `options.questions.ask` is wired, a mutation-approval question that
 * pauses `paused-question` (`yes` records a per-step approval, `no`
 * fails with the refusal as evidence). The question path adds a route;
 * it never weakens the gate.
 *
 * Cross-process (cancel Task 8; user control design 2026-12-14 Task 5):
 * every save re-reads the stored record (`user-control.ts` guard). A
 * stored cancel marker aborts the run at that save; a stored
 * `paused-user-control` pause wins over a stale save (verified progress
 * merges, the run stops). A step refused `USER_IN_CONTROL` before
 * dispatch pauses with the step not-run; interrupted in flight or
 * during its verification snapshot it pauses with the step `unknown`.
 * A fast Done recorded before the refusal settles reconciles/re-reads
 * and continues this run exactly once instead of stranding a pause.
 */
import type { ToolDefinition, ToolHost, ToolResult } from '../tools/types.js';
import { rawResultOf } from '../tools/types.js';
import { NO_DEFAULT_TAB, TAB_OR_ORIGIN } from '../tools/batch-limits.js';
import { prepareToolParams } from '../tools/params.js';
import { loadTask } from './store.js';
import { TaskCancelledExternally } from './cancel-guard.js';
import {
  TaskPausedForUserControl,
  UserControlInterruption,
  assertNotPausedForUserControl,
  saveTaskUnlessPausedOrCancelled as saveTaskUnlessCancelled,
  settleUserControlInterruption,
  userControlEvidenceOf,
  type UserControlEvidence,
} from './user-control.js';
import type { Task, TaskStep } from './types.js';
import type { PageSnapshot, VerifyOutcome } from './verify.js';
import { readFreshSnapshot, readSnapshotAfterStep, verifyStep } from './verify.js';
import type { DetectSessionFn, SessionPage, SessionState } from './session.js';
import { detectSession, lastKnownUrl, originOf, pauseForLogin } from './session.js';
import { mutationApprovalQuestionText, redactParamsForQuestion, type Question, type QuestionContext, type QuestionKind } from './questions.js';
import type { RetryPolicy } from './recovery.js';
import { executeStepWithRecovery, reconcileUnknownStep } from './recovery.js';
import { ERROR_CODES, formatError } from '../core/error-codes.js';

/** Verify one step against the page snapshot taken after it. */
export type VerifyStepFn = (step: TaskStep, snapshot: PageSnapshot) => VerifyOutcome | Promise<VerifyOutcome>;

/** Ask the user a question, pausing the task in `paused-question` — the question protocol (`questions.ts`). */
export type AskQuestionFn = (input: {
  taskId: string;
  text: string;
  options?: string[];
  kind: QuestionKind;
  context?: QuestionContext;
}) => Promise<Question>;

export interface RunTaskOptions {
  tasksDir?: string;
  host?: ToolHost;
  /** Release the extension's task-scoped input lock after this run settles. */
  releaseTaskLock?: (taskId: string) => Promise<unknown>;
  /** Tool definitions to resolve steps against; defaults to the registry's `toolMap`. */
  tools?: ReadonlyMap<string, ToolDefinition>;
  /** Verifier to apply after each step; defaults to `verifyStep`. */
  verify?: VerifyStepFn;
  /** Question protocol (Design §5): ask instead of refusing a mutating step outright; never weakens the gate. */
  questions?: {
    ask?: AskQuestionFn;
  };
  /** Session checking (Design §2); `detectSession` injectable for tests. */
  session?: {
    profile?: string;
    knownLoginUrls?: readonly string[];
    detectSession?: DetectSessionFn;
  };
  /** Recovery policy (Design §6); `policy` overrides are tests-only. */
  recovery?: {
    policy?: RetryPolicy;
    readPage?: () => Promise<PageSnapshot>;
    sleep?: (ms: number) => Promise<void>;
  };
}

import { ALLOW_MUTATIONS, NAVIGATE_HISTORY_ACTIONS, isMutatingTool, taskAllowsMutations } from './mutations.js';
// Re-exported so existing importers (`tests/tasks/runner.test.ts`) keep
// importing the classification from the runner, where it used to live.
export { ALLOW_MUTATIONS, isMutatingTool, taskAllowsMutations };

/** The tab a step's result names: its `tabId`, or the first tab of a `browser_tabs list` result. */
function tabIdFromResult(result: ToolResult): number | undefined {
  const raw = rawResultOf(result);
  if (!raw) return undefined;
  if (typeof raw.tabId === 'number') return raw.tabId;
  const tabs = raw.tabs;
  if (Array.isArray(tabs)) {
    for (const entry of tabs) {
      if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).tabId === 'number') {
        return (entry as Record<string, unknown>).tabId as number;
      }
    }
  }
  return undefined;
}

/** The tab the completed steps already bound, if any — the resume rebind. A step recorded `unknown` executed too, so its tab counts: it is the tab the resume must reconcile — and re-run — on. */
function boundTabFromCompletedSteps(task: Task): number | undefined {
  let bound: number | undefined;
  for (const step of task.steps) {
    if (step.result?.status !== 'ok' && step.result?.status !== 'unknown') continue;
    if (typeof step.params.tabId === 'number') bound = step.params.tabId;
  }
  return bound;
}

async function failStep(
  task: Task,
  step: TaskStep,
  index: number,
  status: 'failed' | 'verify-failed',
  detail: string,
  tasksDir?: string,
): Promise<void> {
  step.result = { status, detail };
  task.evidence.push(`step ${index + 1} (${step.tool}): ${status} — ${detail}`);
  task.state = 'failed';
  await saveTaskUnlessCancelled(task, tasksDir);
}

/** Run a saved task from its first unfinished step; throws for a missing or directly-unresumable paused task. */
export async function runTask(id: string, options: RunTaskOptions = {}): Promise<Task> {
  // Registry loaded lazily: a static import would cycle registry -> task tools -> runner.
  const tools = options.tools ?? (await import('../tools/registry.js')).toolMap;
  const verify = options.verify ?? verifyStep;
  const hostRequired = options.tools === undefined;

  const task = await loadTask(id, options.tasksDir);
  if (!task) throw new Error(`task not found: ${id}`);

  // Paused states resume only through their re-checking entry points, never blind.
  if (task.state === 'paused-login') {
    throw new Error(
      `cannot run task ${id} directly: task is paused-login — resume it with resumeAfterLogin, which re-checks the page first`,
    );
  }
  if (task.state === 'paused-question') {
    throw new Error(
      `cannot run task ${id} directly: task is paused-question — answer it with answerQuestion, which resumes the task from the same step`,
    );
  }
  if (task.state === 'paused-user-control') {
    throw new Error(
      `cannot run task ${id} directly: task is paused-user-control — resume it with resumeAfterUserControl, which re-reads the page first`,
    );
  }

  // A zero-step task cannot complete with no evidence: fail it visibly.
  if (task.steps.length === 0) {
    task.state = 'failed';
    task.evidence.push('failed: the task has no steps — a zero-step task cannot run and completes with no evidence');
    await saveTaskUnlessCancelled(task, options.tasksDir);
    return task;
  }

  try {
    return await runTaskSteps(task, id, tools, verify, hostRequired, options);
  } catch (error) {
    if (error instanceof TaskPausedForUserControl) {
      // Another process paused the task for user control while this run
      // was in flight: the stored paused record (progress merged) is the
      // run's outcome, and no further step executed on the user's tab.
      return error.stored;
    }
    if (error instanceof TaskCancelledExternally) {
      // Another process cancelled the task while this run was in
      // flight: the run stopped at its next save instead of
      // overwriting the cancellation, so the stored cancelled
      // record is the run's outcome — return it, not the run's own
      // in-memory task.
      return error.stored;
    }
    throw error;
  }
}

/** The run itself; guarded saves throw on external cancel/pause, unwinding to the wrapper. */
async function runTaskSteps(
  task: Task,
  id: string,
  tools: ReadonlyMap<string, ToolDefinition>,
  verify: VerifyStepFn,
  hostRequired: boolean,
  options: RunTaskOptions,
): Promise<Task> {
  task.state = 'running';
  // The report describes the state the task settled in; this run leaves
  // that state, so the record carries no report until the run settles
  // again — a reader polling mid-run must never see a report that claims
  // the task is still paused (or done) when it is running.
  delete task.report;
  await saveTaskUnlessCancelled(task, options.tasksDir);

  // The tab the completed steps already bound (a resumed run rebinds to it).
  let boundTabId = boundTabFromCompletedSteps(task);

  // The session agent (Design §2): what page the task is on, and where it
  // meant to be. The default is the real detector; tests inject a fake.
  const sessionDetect = options.session?.detectSession ?? detectSession;
  const sessionProfile = options.session?.profile ?? 'default';
  const knownLoginUrls = options.session?.knownLoginUrls ?? [];
  // The page the task was on before the current step — the redirect proof:
  // a landing on a login URL only counts as an expiry when the task meant
  // to be somewhere else. A navigate step's target is that proof instead.
  // Seeded from the completed steps, so a resumed run whose first
  // unfinished step is not a navigate still has a proof to check against.
  let lastUrl: string | undefined = lastKnownUrl(task);

  // The page re-read reconciliation runs against: a fresh snapshot on
  // the tab the task is bound to (or the caller's injected reader).
  let ucReadEvidence: UserControlEvidence | undefined;
  const baseReadPage =
    options.recovery?.readPage ??
    (() => readFreshSnapshot(tools, options.host, boundTabId, 'to reconcile the step'));
  const reconcileReadPage = async (): Promise<PageSnapshot> => {
    try {
      return await baseReadPage();
    } catch (error) {
      ucReadEvidence ??= userControlEvidenceOf(error);
      throw error;
    }
  };
  // A fast-Done retry that meets the same takeover refusing again is a
  // stale Done, not a loop: the second settle pauses instead.
  const ucSettles = new Map<string, number>();
  const settle = async (step: TaskStep, index: number, evidence: UserControlEvidence) => {
    const key = `${index}:${evidence.takeoverId ?? evidence.tabId}`;
    const count = (ucSettles.get(key) ?? 0) + 1;
    ucSettles.set(key, count);
    return settleUserControlInterruption(task, step, index, evidence, {
      tasksDir: options.tasksDir,
      reread: reconcileReadPage,
      forcePause: count > 1,
    });
  };

  for (let index = 0; index < task.steps.length; index++) {
    const step = task.steps[index];
    // A pause recorded by another process stops the run between steps,
    // before anything else executes on the tab the user holds.
    await assertNotPausedForUserControl(task, options.tasksDir);
    // Resume: a step that already verified keeps its result and never re-runs.
    if (step.result?.status === 'ok') continue;

    // Resume after a pause left this step's outcome unknown: reconcile
    // it (`recovery.ts`) before running it again — never blindly
    // re-execute a step that may already have run (Design §6).
    if (step.result?.status === 'unknown') {
      ucReadEvidence = undefined;
      let resumed;
      try {
        resumed = await reconcileUnknownStep(task, step, {
          readPage: reconcileReadPage,
          verify,
          save: () => saveTaskUnlessCancelled(task, options.tasksDir),
          fail: (detail) => {
            const evidence = ucReadEvidence ?? userControlEvidenceOf(new Error(detail));
            if (evidence) throw new UserControlInterruption(evidence);
            return failStep(task, step, index, 'failed', detail, options.tasksDir);
          },
        });
      } catch (error) {
        if (!(error instanceof UserControlInterruption)) throw error;
        const settled = await settle(step, index, error.evidence);
        if (settled.kind === 'paused') return settled.task;
        index -= 1;
        continue;
      }
      if (resumed.url !== undefined) lastUrl = resumed.url;
      if (resumed.outcome === 'confirmed') continue;
      if (resumed.outcome === 'unknown') return task;
      // `not-happened`: fall through to execute the step.
    }

    const def = tools.get(step.tool);
    if (!def) {
      await failStep(task, step, index, 'failed', `unknown tool: ${step.tool}`, options.tasksDir);
      return task;
    }

    // Bind the current tab into a step that takes tabId and names none.
    // Mirrors the default-tab logic in tools/batch.ts.
    const effectiveParams: Record<string, unknown> = { ...step.params };
    const namesOrigin = TAB_OR_ORIGIN.has(def.name) && effectiveParams.origin !== undefined;
    if (
      boundTabId !== undefined &&
      effectiveParams.tabId === undefined &&
      !NO_DEFAULT_TAB.has(def.name) &&
      !namesOrigin &&
      'tabId' in def.inputSchema.shape
    ) {
      effectiveParams.tabId = boundTabId;
    }

    // Validate against the tool's own schema before anything executes.
    let validated: Record<string, unknown>;
    let notes: string[];
    try {
      const prepared = prepareToolParams(def, effectiveParams);
      validated = prepared.params;
      notes = prepared.notes;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await failStep(task, step, index, 'failed', detail, options.tasksDir);
      return task;
    }

    if (isMutatingTool(def, validated) && !taskAllowsMutations(task, index)) {
      if (options.questions?.ask) {
        // Second approval path (Design §5): instead of failing outright,
        // ask the user whether to allow this mutation. The question carries
        // the tool and its params so the user can judge; a `yes` records a
        // per-step approval on the task (see `answerQuestion`) and the
        // resume continues from this same step, a `no` fails it with the
        // refusal as evidence. The ask pauses the task — return it paused.
        try {
          await options.questions.ask({
            taskId: id,
            // The question text never carries param values: a mutating
            // step's params can hold typed or filled text, including
            // credentials, and this text is persisted in task evidence
            // and the question file, rendered in the popup card, and
            // returned to the agent via `browser_task_status` — so it
            // names the tool and the param key names only, and the
            // persisted context carries those key names, never values.
            text: mutationApprovalQuestionText(index, step.tool, validated),
            options: ['yes', 'no'],
            kind: 'confirm',
            context: { stepIndex: index, tool: step.tool, params: redactParamsForQuestion(validated) },
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          await failStep(task, step, index, 'failed', detail, options.tasksDir);
          return task;
        }
        const paused = await loadTask(id, options.tasksDir);
        return paused ?? task;
      }
      await failStep(
        task,
        step,
        index,
        'failed',
        `refused: mutating tool ${step.tool} needs explicit approval (add '${ALLOW_MUTATIONS}' to the task constraints)`,
        options.tasksDir,
      );
      return task;
    }
    if (hostRequired && !options.host) {
      await failStep(task, step, index, 'failed', `no tool host available to run ${step.tool}`, options.tasksDir);
      return task;
    }

    // The tool call runs under the recovery policy (`recovery.ts`):
    // attempts share the one validation and the one approval above, so a
    // retry runs under the same approval the first attempt had — it
    // neither re-asks for approval nor executes without it — and a
    // TIMEOUT on a mutating step is reconciled before any retry.
    let ucEvidence: UserControlEvidence | undefined;
    ucReadEvidence = undefined;
    let attempt;
    try {
      attempt = await executeStepWithRecovery(
        task,
        step,
        // Registry tools need the host (checked above); injected tools ignore it.
        async () => {
          try {
            const result = await def.handler(options.host as ToolHost, validated);
            if (result.isError) ucEvidence ??= userControlEvidenceOf(result);
            return result;
          } catch (error) {
            ucEvidence ??= userControlEvidenceOf(error);
            throw error;
          }
        },
        {
          policy: options.recovery?.policy,
          mutating: isMutatingTool(def, validated),
          sleep: options.recovery?.sleep,
          readPage: reconcileReadPage,
          verify,
          fail: (detail) => {
            const evidence = ucEvidence ?? ucReadEvidence ?? userControlEvidenceOf(new Error(detail));
            if (evidence) throw new UserControlInterruption(evidence);
            return failStep(task, step, index, 'failed', detail, options.tasksDir);
          },
        },
      );
    } catch (error) {
      if (!(error instanceof UserControlInterruption)) throw error;
      const settled = await settle(step, index, error.evidence);
      if (settled.kind === 'paused') return settled.task;
      index -= 1;
      continue;
    }
    if (attempt.reconciledUrl !== undefined) lastUrl = attempt.reconciledUrl;
    if (attempt.kind === 'failed') return task;
    if (attempt.kind === 'reconciled') {
      // Reconciliation confirmed the step after an uncoded failure: its
      // result is already ok — verification already ran, against the fresh
      // read, inside the reconciliation — so the step is done.
      await saveTaskUnlessCancelled(task, options.tasksDir);
      continue;
    }
    const result = attempt.result;

    // The tab this step acted on, so the verification snapshot reads the
    // same tab — and the binding is recorded on the step if it opened one.
    let openedTabId: number | undefined;
    if (step.params.tabId === undefined) {
      openedTabId = tabIdFromResult(result);
      if (openedTabId !== undefined) boundTabId = openedTabId;
    }

    // The tab to verify against: the tab the step's result names (a tab it
    // opened), else the tab the step ran on — its explicit tabId, or the
    // bound tab injected into it — else the bound tab. The explicit tabId
    // must win over the bound tab.
    const verifyTabId =
      openedTabId ?? (typeof validated.tabId === 'number' ? validated.tabId : boundTabId);

    let outcome: VerifyOutcome;
    let snapshot: PageSnapshot;
    try {
      snapshot = await readSnapshotAfterStep(step, result, tools, options.host, verifyTabId);
    } catch (error) {
      const evidence = userControlEvidenceOf(error);
      if (evidence) {
        // The step executed but its verification read was frozen: the
        // outcome is unknown, reconciled after Done like any in-flight
        // interruption — never verified on the tool result alone.
        const settled = await settle(step, index, { ...evidence, dispatchState: 'in-flight' });
        if (settled.kind === 'paused') return settled.task;
        index -= 1;
        continue;
      }
      const detail = error instanceof Error ? error.message : String(error);
      await failStep(task, step, index, 'verify-failed', detail, options.tasksDir);
      return task;
    }

    // Session check, on the same fresh snapshot verification uses — no
    // extra read. Where the task meant to be is the navigate target for a
    // navigate step, else the page it was on before this step.
    const navigateTarget =
      step.tool === 'browser_navigate' &&
      typeof validated.url === 'string' &&
      !NAVIGATE_HISTORY_ACTIONS.has(validated.url)
        ? validated.url
        : undefined;
    const expectedUrl = navigateTarget ?? lastUrl;
    const sessionPage: SessionPage = { ...snapshot, expectedUrl };
    const sessionState: SessionState = sessionDetect(
      sessionProfile,
      originOf(expectedUrl ?? snapshot.url),
      sessionPage,
      knownLoginUrls,
    );
    if (sessionState === 'expired') {
      // The session ended mid-task: the step executed — its tool call
      // returned — but it was never verified, so its outcome is unknown.
      // Record it as unknown, not blank, so the resume reconciles it
      // before re-running it, instead of executing it a second time
      // blind. The tab the step acted on is recorded with it, so the
      // resume reconciles — and re-runs — on that tab. Then pause in
      // `paused-login` and hand the login to the user (takeover).
      if (openedTabId !== undefined && 'tabId' in def.inputSchema.shape) {
        step.params = { ...step.params, tabId: openedTabId };
      }
      step.result = {
        status: 'unknown',
        detail: formatError(
          ERROR_CODES.OUTCOME_UNKNOWN,
          `the step executed but the session expired before verification — the outcome is unknown until the resume reconciles it; url=${snapshot.url}`,
        ),
      };
      task.evidence.push(`step ${index + 1} (${step.tool}): unknown — ${step.result.detail}`);
      await saveTaskUnlessCancelled(task, options.tasksDir);
      try {
        return await pauseForLogin(id, index, options.tasksDir);
      } catch (error) {
        // A cancel can land between the save above and `pauseForLogin`'s
        // own load: it refuses a failed record, so the run returns the
        // stored (cancelled) record instead of throwing — the cancel
        // stands either way, but the run reports it instead of failing on
        // it. A user-control pause landing there throws
        // `TaskPausedForUserControl` instead, rethrown to `runTask`, which
        // returns the stored paused record; Done then auto-resumes.
        const stored = await loadTask(id, options.tasksDir).catch(() => null);
        if (stored && stored.state === 'failed') return stored;
        throw error;
      }
    }
    if (sessionState === 'warning-page') {
      // A security warning is never a login page and never a successful
      // target page: the step fails with the warning as its evidence, and
      // the warning has to be dismissed explicitly before anything continues.
      await failStep(
        task,
        step,
        index,
        'verify-failed',
        `page is a security warning page (warning-page), not the target page — dismiss the warning explicitly before continuing; url=${snapshot.url}`,
        options.tasksDir,
      );
      return task;
    }
    // `login-page` without redirect proof is not an expiry: the step may
    // have meant to be there, so verification judges it. `logged-in` and
    // `unknown` proceed the same way.
    if (snapshot.url !== '') lastUrl = snapshot.url;

    try {
      outcome = await verify(step, snapshot);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await failStep(task, step, index, 'verify-failed', detail, options.tasksDir);
      return task;
    }
    if (!outcome.ok) {
      await failStep(task, step, index, 'verify-failed', outcome.evidence, options.tasksDir);
      return task;
    }

    if (openedTabId !== undefined && 'tabId' in def.inputSchema.shape) {
      step.params = { ...step.params, tabId: openedTabId };
    }
    const detail = notes.length > 0 ? `${outcome.evidence} (${notes.join('; ')})` : outcome.evidence;
    step.result = { status: 'ok', detail };
    task.evidence.push(`step ${index + 1} (${step.tool}): ok — ${detail}`);
    await saveTaskUnlessCancelled(task, options.tasksDir);
  }

  task.state = 'done';
  await saveTaskUnlessCancelled(task, options.tasksDir);
  return task;
}
