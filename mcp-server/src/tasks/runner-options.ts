/**
 * The runner's option seams, moved out of `runner.ts` (600-line boundary;
 * the merge of user-control takeover with Gaps A/B/D pushed it over).
 * `runner.ts` re-exports these types, so existing importers are unchanged,
 * and `login-gates.ts` can name `RunTaskOptions` without a type cycle
 * back into the runner that calls it.
 */
import type { ToolDefinition, ToolHost } from '../tools/types.js';
import type { ListSavedLoginsFn } from './login-check.js';
import type { Question, QuestionContext, QuestionKind } from './questions.js';
import type { RetryPolicy } from './recovery.js';
import type { ResumeClaim } from './resume-claim.js';
import type { DetectSessionFn } from './session.js';
import type { SetTaskCursorFn } from './task-cursor.js';
import type { TaskStep } from './types.js';
import type { PageSnapshot, VerifyOutcome } from './verify.js';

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
  /**
   * Task-mode agent cursor (Gap D): enabled when the run starts, disabled
   * only when the task settles — a pause keeps it on. Cosmetic and
   * best-effort; wired by `taskRunOptions` to the `taskCursor` control
   * message, so a failed signal never fails the run.
   */
  setTaskCursor?: SetTaskCursorFn;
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
  /** Claim transferred from `resumeAfterUserControl`; this run owns and releases it. */
  resumeClaim?: ResumeClaim;
  /** Bound on waiting for another run/resume claim; tests shrink it. */
  claimWaitMs?: number;
  /** Recovery policy (Design §6); `policy` overrides are tests-only. */
  recovery?: {
    policy?: RetryPolicy;
    readPage?: () => Promise<PageSnapshot>;
    sleep?: (ms: number) => Promise<void>;
  };
  /** The vault lister for the replace-login warning: the logins saved for one origin (default: `browser_vault {list}`; tests inject a fake). */
  vault?: {
    listAccounts?: ListSavedLoginsFn;
  };
}
