/**
 * The sequential task runner (specs/011-professional-browsing-layer, FR-002/FR-003/FR-020).
 * `runTask` runs steps in order, stops at the first failure with evidence
 * recorded, and saves progress after every step (resume = first unfinished).
 * Verification is `verify.ts` against a fresh snapshot — a tool result alone
 * is never evidence; no snapshot tool/host fails `verify-failed`. Tools
 * default to the registry `toolMap` (lazy: registry -> task tools -> runner
 * would cycle); params are schema-validated before the P4 gate; the bound
 * tab is injected into later tabId steps and recorded for resume rebind.
 * Session check (§2) on the verification snapshot: a login landing the task
 * did not mean is an expiry (`paused-login`, step `unknown`); a security
 * warning fails; a meant login page is judged by verification. Paused
 * states resume only through their re-checking entries (`resumeAfterLogin`,
 * `answerQuestion`, `resumeAfterUserControl`), never directly.
 * Recovery (§6): retries stay inside the policy budget under the first
 * approval; an unknown outcome reconciles before any retry.
 * Read-only default (P4, `mutations.ts`): a mutating step is refused unless
 * approved (`allow-mutations`, or a mutation-approval question pausing
 * `paused-question`); the question path never weakens the gate.
 * Cross-process: a run holds the resume claim (`resume-claim.ts`) for its
 * whole execution — transferred from `resumeAfterUserControl`, or taken
 * here — so a Done auto-resume arbitrates against a run in flight (e.g.
 * holding in an exempt `browser_wait {until:"user-done"}` step) instead of
 * dispatching the same step twice; an unclaimable contender refuses, and a
 * claim won after a wait re-loads and returns a settled/paused record
 * without executing. Every save re-reads the stored record
 * (`user-control.ts` guard): a cancel marker aborts, a stored
 * `paused-user-control` pause wins over a stale save (progress merges).
 * A `USER_IN_CONTROL` refusal — step, verification, or Gap B gate read
 * (`login-gates.ts` throws the same signal) — pauses step not-run
 * (`not-started`) or `unknown` (in flight); a fast Done recorded before
 * the refusal settles reconciles/re-reads and continues once.
 * Post-fill username check (Gap B): `login-check.ts` / `login-gates.ts`;
 * an `ok` fill still owing it (pending, or no verification/approval on
 * record) is checked before the run proceeds past it or completes.
 * Prepare-element-before-click (Gap A): `prepare.ts` — one scroll
 * (+hover when hidden) and one retry, as sub-evidence, never a new step.
 * Task-scoped agent cursor (Gap D): `task-cursor.ts` — enabled at run
 * start, disabled only at settle; a pause (incl. user-control) keeps it.
 */
import type { ToolDefinition, ToolHost } from '../tools/types.js';
import { NO_DEFAULT_TAB, TAB_OR_ORIGIN } from '../tools/batch-limits.js';
import { prepareToolParams } from '../tools/params.js';
import { loadTask } from './store.js';
import { boundTabFromCompletedSteps, tabIdFromResult } from './step-tab.js';
import { acquireResumeClaim } from './resume-claim.js';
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
import type { SessionPage, SessionState } from './session.js';
import { detectSession, lastKnownUrl, originOf, pauseForLogin } from './session.js';
import { mutationApprovalQuestionText, redactParamsForQuestion } from './questions.js';
import { executeStepWithRecovery, reconcileUnknownStep } from './recovery.js';
import { ERROR_CODES, formatError } from '../core/error-codes.js';
import { isVaultFillStep } from './login-check.js';
import { checkFillAndMaybePause, checkFillGate, runPreStepGates } from './login-gates.js';
import { failStep } from './fail.js';
import { disableTaskCursorIfSettled, enableTaskCursor, settleCursorOnAbort } from './task-cursor.js';
import { withElementPrepare } from './prepare.js';

import type { RunTaskOptions, VerifyStepFn } from './runner-options.js';
export type { AskQuestionFn, RunTaskOptions, VerifyStepFn } from './runner-options.js';

import { ALLOW_MUTATIONS, NAVIGATE_HISTORY_ACTIONS, isMutatingTool, taskAllowsMutations } from './mutations.js';
// Re-exported so existing importers (`tests/tasks/runner.test.ts`) keep
// importing the classification from the runner, where it used to live.
export { ALLOW_MUTATIONS, isMutatingTool, taskAllowsMutations };

/** Run a saved task from its first unfinished step; throws for a missing or directly-unresumable paused task. */
export async function runTask(id: string, options: RunTaskOptions = {}): Promise<Task> {
  // Adopt a transferred claim synchronously, before any await, so the
  // resume that handed it over does not release it under this run.
  options.resumeClaim?.adopt();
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

  // Run ownership (whole-branch I-3): hold the claim for the whole run,
  // so a Done auto-resume (or duplicate run) in another process waits
  // and then refuses/re-loads instead of dispatching the same step.
  const claim =
    options.resumeClaim ??
    (await acquireResumeClaim(id, options.tasksDir, { waitMs: options.claimWaitMs }));
  if (!claim) {
    throw new Error(
      `cannot run task ${id}: another process is already resuming or running it — check the task status instead of running it again`,
    );
  }
  try {
    // Re-load under the claim: a contender that waited may find the task
    // settled, cancelled, or paused by the winner — return that record
    // without executing anything. A settled record also settles the
    // task cursor (Gap D); a paused one keeps it.
    const current = await loadTask(id, options.tasksDir);
    if (!current) throw new Error(`task not found: ${id}`);
    if (
      current.cancelled === true ||
      current.state === 'done' ||
      current.state === 'failed' ||
      current.state === 'paused-login' ||
      current.state === 'paused-question' ||
      current.state === 'paused-user-control'
    ) {
      await disableTaskCursorIfSettled(options.setTaskCursor, current);
      return current;
    }
    // A zero-step task cannot complete with no evidence: fail it visibly.
    if (current.steps.length === 0) {
      current.state = 'failed';
      current.evidence.push('failed: the task has no steps — a zero-step task cannot run and completes with no evidence');
      await saveTaskUnlessCancelled(current, options.tasksDir);
      await disableTaskCursorIfSettled(options.setTaskCursor, current);
      return current;
    }
    const settled = await runTaskSteps(current, id, tools, verify, hostRequired, options);
    await disableTaskCursorIfSettled(options.setTaskCursor, settled);
    return settled;
  } catch (error) {
    if (error instanceof TaskPausedForUserControl) {
      // Another process paused the task for user control while this run
      // was in flight: the stored paused record (progress merged) is the
      // run's outcome, and no further step executed on the user's tab.
      // A pause keeps the task cursor (Gap D), like the other pauses.
      return error.stored;
    }
    // A throw after the cursor enable must still disable it; an external
    // cancel returns the stored cancelled record as the run's outcome
    // (`settleCursorOnAbort`, task-cursor.ts).
    return settleCursorOnAbort(options.setTaskCursor, id, error);
  } finally {
    claim.release();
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
  // Task-mode cursor (Gap D): on from the first step. It is disabled only
  // when the run settles — `runTask` above disables on done/failed — so a
  // pause keeps it visible while the user watches the live task.
  await enableTaskCursor(options.setTaskCursor, id);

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
  // the tab the interrupted step targeted — its explicit/interrupted tab,
  // never merely the tab earlier completed steps bound (a multi-tab task
  // reconciled on the bound tab can confirm an effect that never happened
  // on the interrupted one). The caller's injected reader ignores the tab.
  let ucReadEvidence: UserControlEvidence | undefined;
  const reconcileReadPage = async (tabId?: number): Promise<PageSnapshot> => {
    try {
      if (options.recovery?.readPage) return await options.recovery.readPage();
      return await readFreshSnapshot(tools, options.host, tabId ?? boundTabId, 'to reconcile the step');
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
      reread: (tabId) => reconcileReadPage(tabId),
      forcePause: count > 1,
    });
  };
  // Gap B gate UC refusal (`login-gates.ts` throws): pause step not-run,
  // or — fast Done recorded — retry (pre-step gate via `index -= 1`; the
  // fill check in place, its step already ok, pending check persisted).
  const runGate = async (step: TaskStep, index: number, gate: () => Promise<Task | null>): Promise<{ held: Task | null } | { retry: true }> => {
    try {
      return { held: await gate() };
    } catch (error) {
      if (!(error instanceof UserControlInterruption)) throw error;
      const settled = await settle(step, index, error.evidence);
      return settled.kind === 'paused' ? { held: settled.task } : { retry: true };
    }
  };

  for (let index = 0; index < task.steps.length; index++) {
    const step = task.steps[index];
    // A pause recorded by another process stops the run between steps,
    // before anything else executes on the tab the user holds.
    await assertNotPausedForUserControl(task, options.tasksDir);
    // Resume: an ok step never re-runs — but an ok fill still owing its
    // username check is checked first, never skipped (Gap B pending).
    if (step.result?.status === 'ok') {
      const held = await checkFillGate(task, step, index, typeof step.params.tabId === 'number' ? step.params.tabId : boundTabId, options, tools, (gate) => runGate(step, index, gate));
      if (held) return held;
      continue;
    }

    // Resume after a pause left this step's outcome unknown: reconcile
    // it (`recovery.ts`) before running it again — never blindly
    // re-execute a step that may already have run (Design §6).
    if (step.result?.status === 'unknown') {
      ucReadEvidence = undefined;
      const unknownTabId = step.result?.tabId ??
        (typeof step.params.tabId === 'number' ? step.params.tabId : undefined);
      let resumed;
      try {
        resumed = await reconcileUnknownStep(task, step, {
          readPage: () => reconcileReadPage(unknownTabId),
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
      if (resumed.outcome === 'confirmed') {
        if (unknownTabId !== undefined) boundTabId = unknownTabId;
        // A reconciled fill was never username-checked: check it now.
        const held = await checkFillGate(task, step, index, typeof step.params.tabId === 'number' ? step.params.tabId : boundTabId, options, tools, (gate) => runGate(step, index, gate));
        if (held) return held;
        continue;
      }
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
    // A fill step's declared account is read by the login check, never sent to the strict vault schema.
    if (isVaultFillStep(step)) delete effectiveParams.expectedAccount;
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

    // The pre-step gates (Gap B): submit gate + replace-login warning.
    const gateBeforeStep = await runGate(step, index, () =>
      runPreStepGates(task, step, index, validated, boundTabId, lastUrl, options, tools));
    if ('retry' in gateBeforeStep) {
      index -= 1;
      continue;
    }
    if (gateBeforeStep.held) return gateBeforeStep.held;

    // The tool call runs under the recovery policy (`recovery.ts`):
    // attempts share the one validation and the one approval above, so a
    // retry runs under the same approval the first attempt had — it
    // neither re-asks for approval nor executes without it — and a
    // TIMEOUT on a mutating step is reconciled before any retry. The
    // invoke is wrapped with the Gap A prepare policy (`prepare.ts`):
    // a click/type that fails covered, hidden, offscreen or missed gets
    // one scroll (+hover when hidden) and one retry, as sub-evidence.
    // A USER_IN_CONTROL refusal is not prepare-eligible, so it passes
    // through unchanged; the evidence is captured on every handler call
    // (first attempt and prepare retry alike) before prepare can
    // augment the failure text.
    let ucEvidence: UserControlEvidence | undefined;
    ucReadEvidence = undefined;
    let attempt;
    try {
      attempt = await executeStepWithRecovery(
        task,
        step,
        // Registry tools need the host (checked above); injected tools ignore it.
        withElementPrepare(task, step, validated, async () => {
          try {
            const result = await def.handler(options.host as ToolHost, validated);
            if (result.isError) ucEvidence ??= userControlEvidenceOf(result);
            return result;
          } catch (error) {
            ucEvidence ??= userControlEvidenceOf(error);
            throw error;
          }
        }, {
          tools,
          host: options.host,
          tabId: typeof validated.tabId === 'number' ? validated.tabId : boundTabId,
        }),
        {
          policy: options.recovery?.policy,
          mutating: isMutatingTool(def, validated),
          sleep: options.recovery?.sleep,
          readPage: () => reconcileReadPage(
            typeof validated.tabId === 'number' ? validated.tabId : undefined,
          ),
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
      // read, inside the reconciliation — so the step is done. A
      // reconciled fill was never username-checked: check it now.
      const held = await checkFillGate(task, step, index, typeof validated.tabId === 'number' ? validated.tabId : boundTabId, options, tools, (gate) => runGate(step, index, gate));
      if (held) return held;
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
        // Verification read frozen: outcome unknown, reconciled after
        // Done — never verified on the tool result alone. A mutating
        // dispatch that returned success is `succeededUnverified`: if the
        // user navigates away from its confirmation, the missing
        // confirmation must not read as "did not happen" and replay it.
        // Read-only steps keep the plain unknown path (nothing doubles).
        const succeededUnverified = isMutatingTool(def, validated) ? true as const : undefined;
        const settled = await settle(step, index, { ...evidence, dispatchState: 'in-flight', succeededUnverified });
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
        ...(verifyTabId !== undefined ? { tabId: verifyTabId } : {}),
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
    // The tab this step acted on is the task's current tab: later implicit
    // steps bind to it, matching boundTabFromCompletedSteps on a resume
    // (which takes the last completed step's explicit tab).
    if (verifyTabId !== undefined) boundTabId = verifyTabId;
    task.evidence.push(`step ${index + 1} (${step.tool}): ok — ${detail}`);
    await saveTaskUnlessCancelled(task, options.tasksDir);

    // The post-fill username check (Gap B): the fill ran and verified — check it before the next step can submit.
    if (isVaultFillStep(step)) {
      const held = await checkFillAndMaybePause(task, step, index, snapshot, index + 1 < task.steps.length ? index + 1 : index, options);
      if (held) return held;
    }
  }

  task.state = 'done';
  await saveTaskUnlessCancelled(task, options.tasksDir);
  return task;
}
