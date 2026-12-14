/**
 * The task store: one atomically replaced JSON file per task under
 * `<stateDir>/tasks/<id>.json`, where `<stateDir>` is the project's current
 * state path (`BC_STATE_DIR`, or `~/.browser-controller` — the same
 * `STATE_DIR` `mcp-server/src/daemon-config.ts` defines).
 *
 * The mechanics come from `core/json-store.ts`: the file is written to a temp
 * file (0o600) in the same directory, fsynced, and renamed over the target,
 * and reads refuse symbolic links and files other users may reach. A task
 * file that fails validation fails closed: `loadTask` throws, `listTasks`
 * quarantines it (`<id>.json.corrupt-<ms>`) and skips it. A file that cannot
 * be read, or is too large, throws from both — `listTasks` never silently
 * drops a task the process cannot read. Only the store's own directory is
 * created (0o700); the caller passes an explicit directory in tests so
 * nothing touches the real state.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assertOwnerOnly,
  atomicWriteFile,
  errorCode,
  isGoneAfterError,
  quarantineName,
  readSafeFile,
  type OwnerModePolicy,
  type SafeReadPolicy,
} from '../core/json-store.js';
import { isRecord } from '../core/guards.js';
import { isTaskId, TASK_ID_PATTERN } from './task-id.js';
import type { StepResult, Task, TaskState, TaskStep, TaskUserControl, VerifyRule } from './types.js';
import type { CheckedStep, EvidenceReport, FoundValue, UnresolvedItem } from './evidence.js';

/**
 * The task store's own error: an invalid id, a corrupt file, or an unreadable
 * directory. The kind is what `listTasks` decides on: only `corrupt` files are
 * skipped (and quarantined); `unavailable` and `invalid-argument` are rethrown,
 * so a listing never silently drops a task the process cannot read.
 */
export type TaskStoreErrorKind = 'corrupt' | 'unavailable' | 'invalid-argument';

export class TaskStoreError extends Error {
  readonly kind: TaskStoreErrorKind;
  constructor(message: string, kind: TaskStoreErrorKind = 'unavailable') {
    super(message);
    this.name = 'TaskStoreError';
    this.kind = kind;
  }
}

/** A file whose contents are not a task. */
function corrupt(message: string): TaskStoreError {
  return new TaskStoreError(message, 'corrupt');
}

/** A task file is small — a goal, constraints, steps and evidence — so a file past this is corrupt, not a task. */
export const MAX_TASK_BYTES = 256 * 1024;

const TASK_FILE = new RegExp(`^${TASK_ID_PATTERN}\\.json$`, 'u');

const TASK_STATES: ReadonlySet<string> = new Set(['planned', 'running', 'paused-question', 'paused-login', 'paused-user-control', 'done', 'failed']);
const STEP_STATUSES: ReadonlySet<string> = new Set(['ok', 'failed', 'verify-failed', 'unknown']);
const VERIFY_KINDS: ReadonlySet<string> = new Set(['url-contains', 'text-present', 'element-count', 'no-error-text']);

/** The project's current state path for tasks. The caller may pass an explicit directory instead. */
export function defaultTasksDir(): string {
  const stateDir = process.env.BC_STATE_DIR || path.join(os.homedir(), '.browser-controller');
  return path.join(stateDir, 'tasks');
}

function taskFileName(id: string): string {
  return `${id}.json`;
}

function requireTaskId(id: unknown): string {
  if (!isTaskId(id)) throw new TaskStoreError('a task id starts with a letter or digit and holds only letters, digits, "-" and "_"', 'invalid-argument');
  return id;
}

/** The task store's rule: a plain file of this user, with no access for others. */
function ownerPolicy(platform: NodeJS.Platform): OwnerModePolicy {
  return {
    fail: (message) => new TaskStoreError(message),
    notRegular: (kind) => `task ${kind} is not a regular ${kind}`,
    foreignOwner: (kind) => `task ${kind} is owned by another user`,
    openPermissions: (kind) => `task ${kind} permissions allow other users`,
    // win32 has no comparable mode bits, so the rule cannot be checked there.
    checkOwner: platform !== 'win32',
  };
}

function readPolicy(platform: NodeJS.Platform): SafeReadPolicy {
  const policy = ownerPolicy(platform);
  return {
    fail: (message) => new TaskStoreError(message),
    isOwnError: (error) => error instanceof TaskStoreError,
    check: (stat, kind) => assertOwnerOnly(stat, kind, policy),
    unavailable: 'task file is not available',
    tooLarge: 'task file is too large',
    unreadable: 'task file could not be read',
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function hasOnlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(record).every((key) => (keys as readonly string[]).includes(key));
}

function validateVerifyRule(raw: unknown): VerifyRule {
  if (!isRecord(raw) || typeof raw.kind !== 'string' || !VERIFY_KINDS.has(raw.kind)) throw corrupt('a verify rule needs a known kind');
  switch (raw.kind) {
    case 'url-contains':
    case 'text-present':
    case 'no-error-text':
      if (!hasOnlyKeys(raw, ['kind', 'value']) || typeof raw.value !== 'string' || raw.value === '') {
        throw corrupt('a verify rule needs a non-empty string value');
      }
      return { kind: raw.kind, value: raw.value };
    case 'element-count':
      if (!hasOnlyKeys(raw, ['kind', 'selector', 'count']) || typeof raw.selector !== 'string' || typeof raw.count !== 'number' || !Number.isSafeInteger(raw.count) || raw.count < 0) {
        throw corrupt('an element-count rule needs a selector and a non-negative count');
      }
      return { kind: 'element-count', selector: raw.selector, count: raw.count };
    default:
      throw corrupt('a verify rule needs a known kind');
  }
}

function validateStepResult(raw: unknown): StepResult {
  if (!isRecord(raw) || typeof raw.status !== 'string' || !STEP_STATUSES.has(raw.status) || !hasOnlyKeys(raw, ['status', 'detail', 'succeededUnverified', 'tabId'])) {
    throw corrupt('a step result needs a known status');
  }
  if (raw.detail !== undefined && typeof raw.detail !== 'string') throw corrupt('a step result detail must be a string');
  // The marker only ever means "dispatch succeeded, never verified" on an
  // unknown step; anything else is a corrupt record, not a weaker claim.
  if (raw.succeededUnverified !== undefined && (raw.succeededUnverified !== true || raw.status !== 'unknown')) {
    throw corrupt('a step result succeededUnverified marker needs an unknown status');
  }
  if (raw.tabId !== undefined && (raw.status !== 'unknown' || !Number.isSafeInteger(raw.tabId) || (raw.tabId as number) < 0)) {
    throw corrupt('a step result tabId needs an unknown status and a tab id');
  }
  const result: StepResult = { status: raw.status as StepResult['status'] };
  if (raw.detail !== undefined) result.detail = raw.detail;
  if (raw.succeededUnverified === true) result.succeededUnverified = true;
  if (raw.tabId !== undefined) result.tabId = raw.tabId as number;
  return result;
}

function validateStep(raw: unknown): TaskStep {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['tool', 'params', 'verify', 'result'])) throw corrupt('a task step needs tool, params and verify');
  if (typeof raw.tool !== 'string' || raw.tool.length === 0) throw corrupt('a task step needs a tool name');
  if (!isRecord(raw.params)) throw corrupt('task step params must be an object');
  if (!Array.isArray(raw.verify)) throw corrupt('task step verify must be a list of rules');
  const step: TaskStep = { tool: raw.tool, params: raw.params, verify: raw.verify.map(validateVerifyRule) };
  if (raw.result !== undefined) step.result = validateStepResult(raw.result);
  return step;
}

function validateCheckedStep(raw: unknown): CheckedStep {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['step', 'tool', 'verify', 'status', 'detail'])) throw corrupt('an evidence report checked step needs step, tool, verify and status');
  if (typeof raw.step !== 'number' || !Number.isSafeInteger(raw.step) || raw.step < 1) throw corrupt('an evidence report checked step needs a step number');
  if (typeof raw.tool !== 'string') throw corrupt('an evidence report checked step needs a tool name');
  if (!isStringArray(raw.verify)) throw corrupt('an evidence report checked step needs a list of verify rules');
  if (typeof raw.status !== 'string' || !['ok', 'failed', 'verify-failed', 'unknown', 'not-run'].includes(raw.status)) {
    throw corrupt('an evidence report checked step needs a known status');
  }
  if (raw.detail !== undefined && typeof raw.detail !== 'string') throw corrupt('an evidence report checked step detail must be a string');
  const step: CheckedStep = { step: raw.step, tool: raw.tool, verify: [...raw.verify], status: raw.status as CheckedStep['status'] };
  if (raw.detail !== undefined) step.detail = raw.detail;
  return step;
}

function validateFoundValue(raw: unknown): FoundValue {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['step', 'tool', 'value', 'source'])) throw corrupt('an evidence report value needs step, tool and value');
  if (typeof raw.step !== 'number' || !Number.isSafeInteger(raw.step) || raw.step < 1) throw corrupt('an evidence report value needs a step number');
  if (typeof raw.tool !== 'string' || typeof raw.value !== 'string') throw corrupt('an evidence report value needs a tool name and a value');
  const found: FoundValue = { step: raw.step, tool: raw.tool, value: raw.value };
  if (raw.source !== undefined) {
    if (typeof raw.source !== 'string') throw corrupt('an evidence report value source must be a string');
    found.source = raw.source;
  }
  return found;
}

function validateUnresolvedItem(raw: unknown): UnresolvedItem {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['step', 'tool', 'reason'])) throw corrupt('an evidence report unresolved item needs a reason');
  if (typeof raw.reason !== 'string') throw corrupt('an evidence report unresolved item needs a reason');
  const item: UnresolvedItem = { reason: raw.reason };
  if (raw.step !== undefined) {
    if (typeof raw.step !== 'number' || !Number.isSafeInteger(raw.step) || raw.step < 1) throw corrupt('an evidence report unresolved item step must be a step number');
    item.step = raw.step;
  }
  if (raw.tool !== undefined) {
    if (typeof raw.tool !== 'string') throw corrupt('an evidence report unresolved item tool must be a string');
    item.tool = raw.tool;
  }
  return item;
}

/**
 * The evidence report stored on a task (`types.ts`): the same five sections
 * `buildEvidenceReport` emits, validated the way steps are — known keys
 * only, known states only — so a hand-edited report fails closed instead
 * of loading as a task with a report nobody built.
 */
function validateEvidenceReport(raw: unknown): EvidenceReport {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['taskId', 'goal', 'state', 'checked', 'values', 'sources', 'unconfirmed', 'notVerified'])) {
    throw corrupt('an evidence report needs taskId, goal, state, checked, values, sources, unconfirmed and notVerified');
  }
  if (typeof raw.taskId !== 'string' || typeof raw.goal !== 'string') throw corrupt('an evidence report needs a task id and a goal');
  if (typeof raw.state !== 'string' || !TASK_STATES.has(raw.state)) throw corrupt('an evidence report needs a known state');
  if (!Array.isArray(raw.checked) || !Array.isArray(raw.values) || !Array.isArray(raw.unconfirmed) || !Array.isArray(raw.notVerified)) {
    throw corrupt('an evidence report needs lists of checked steps, values and unresolved items');
  }
  if (!isStringArray(raw.sources)) throw corrupt('an evidence report sources must be a list of strings');
  return {
    taskId: raw.taskId,
    goal: raw.goal,
    state: raw.state as TaskState,
    checked: raw.checked.map(validateCheckedStep),
    values: raw.values.map(validateFoundValue),
    sources: [...raw.sources],
    unconfirmed: raw.unconfirmed.map(validateUnresolvedItem),
    notVerified: raw.notVerified.map(validateUnresolvedItem),
  };
}

/**
 * The takeover record (`types.ts`): known keys only, a known phase, and
 * timestamps that agree with the phase — `user` carries no `finishedAt`,
 * `finished` must carry one — so a hand-edited record cannot claim Done
 * was pressed while the user still holds the tab, or the reverse.
 */
function validateUserControl(raw: unknown): TaskUserControl {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['takeoverId', 'tabId', 'browserId', 'sessionId', 'phase', 'startedAt', 'finishedAt'])) {
    throw corrupt('a task user-control record needs takeoverId, tabId, sessionId, phase and startedAt');
  }
  const isId = (value: unknown): value is string =>
    typeof value === 'string' && value !== '' && value.length <= 256 &&
    // Ids flow into evidence text and logs: no control characters.
    ![...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
  const isTimestamp = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
  if (!isId(raw.takeoverId) || !isId(raw.sessionId)) {
    throw corrupt('a task user-control record needs takeover and session ids');
  }
  if (raw.browserId !== undefined && !isId(raw.browserId)) {
    throw corrupt('a task user-control record browser id must be an id');
  }
  if (!Number.isSafeInteger(raw.tabId) || (raw.tabId as number) < 0) {
    throw corrupt('a task user-control record needs a tab id');
  }
  if (raw.phase !== 'user' && raw.phase !== 'finished') {
    throw corrupt('a task user-control record needs a known phase');
  }
  if (!isTimestamp(raw.startedAt)) throw corrupt('a task user-control record needs a start time');
  if (raw.phase === 'user' && raw.finishedAt !== undefined) {
    throw corrupt('a user-control record still in user phase carries no finish time');
  }
  if (raw.phase === 'finished' && !isTimestamp(raw.finishedAt)) {
    throw corrupt('a finished user-control record needs a finish time');
  }
  if (raw.phase === 'finished' && (raw.finishedAt as number) < raw.startedAt) {
    throw corrupt('a finished user-control record cannot finish before it started');
  }
  const record: TaskUserControl = {
    takeoverId: raw.takeoverId,
    tabId: raw.tabId as number,
    sessionId: raw.sessionId,
    phase: raw.phase,
    startedAt: raw.startedAt,
  };
  if (raw.browserId !== undefined) record.browserId = raw.browserId as string;
  if (raw.finishedAt !== undefined) record.finishedAt = raw.finishedAt as number;
  return record;
}

/** A parsed task, or an error when the record is not a task. Unknown fields are rejected, so a file written by a newer shape never loads as an old one. */
export function validateTask(raw: unknown): Task {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['id', 'goal', 'constraints', 'steps', 'state', 'evidence', 'report', 'sessionId', 'cancelled', 'userControl'])) throw corrupt('a task needs id, goal, constraints, steps, state and evidence (report, sessionId, cancelled and userControl are optional)');
  // A stored id that fails validation is file-content corruption, not a
  // caller error: `requireTaskId` throws 'invalid-argument' for a
  // caller-supplied id, so only this call site translates it to 'corrupt'.
  // `loadTask` still calls `requireTaskId` directly on the id the caller
  // passes, and that failure stays 'invalid-argument'; `saveTask`
  // validates solely through this function.
  let id: string;
  try {
    id = requireTaskId(raw.id);
  } catch (error) {
    if (error instanceof TaskStoreError) throw corrupt(error.message);
    throw error;
  }
  if (typeof raw.goal !== 'string' || raw.goal.length === 0) throw corrupt('a task needs a goal');
  if (!isStringArray(raw.constraints)) throw corrupt('task constraints must be a list of strings');
  if (!Array.isArray(raw.steps)) throw corrupt('task steps must be a list');
  if (typeof raw.state !== 'string' || !TASK_STATES.has(raw.state)) throw corrupt('a task needs a known state');
  if (!isStringArray(raw.evidence)) throw corrupt('task evidence must be a list of strings');
  if (raw.sessionId !== undefined && typeof raw.sessionId !== 'string') throw corrupt('a task session id must be a string');
  if (raw.cancelled !== undefined && typeof raw.cancelled !== 'boolean') throw corrupt('a task cancel marker must be a boolean');
  let report: Task['report'];
  if (raw.report !== undefined) {
    if (!isRecord(raw.report) || !hasOnlyKeys(raw.report, ['text', 'json'])) throw corrupt('a task report needs text and json');
    if (typeof raw.report.text !== 'string') throw corrupt('a task report text must be a string');
    report = { text: raw.report.text, json: validateEvidenceReport(raw.report.json) };
  }
  const task: Task = {
    id,
    goal: raw.goal,
    constraints: [...raw.constraints],
    steps: raw.steps.map(validateStep),
    state: raw.state as TaskState,
    evidence: [...raw.evidence],
  };
  if (report !== undefined) task.report = report;
  if (raw.sessionId !== undefined) task.sessionId = raw.sessionId as string;
  if (raw.cancelled !== undefined) task.cancelled = raw.cancelled as boolean;
  if (raw.userControl !== undefined) task.userControl = validateUserControl(raw.userControl);
  return task;
}

/** Save a task, replacing its file atomically. Saving the same id again replaces the previous record. */
export async function saveTask(task: Task, tasksDir: string = defaultTasksDir()): Promise<void> {
  const valid = validateTask(task);
  const data = `${JSON.stringify(valid)}\n`;
  if (Buffer.byteLength(data) > MAX_TASK_BYTES) throw new TaskStoreError('a task file is limited to 256 KiB');
  await atomicWriteFile(tasksDir, taskFileName(valid.id), data);
}

/** Load one task by id, or null when it was never saved. A corrupt file throws instead of returning a partial task. */
export async function loadTask(id: string, tasksDir: string = defaultTasksDir()): Promise<Task | null> {
  const validId = requireTaskId(id);
  const file = path.join(tasksDir, taskFileName(validId));
  let st;
  try {
    st = await fsp.lstat(file);
  } catch (error) {
    if (await isGoneAfterError(error, file)) return null;
    throw new TaskStoreError('task file could not be read');
  }
  if (st.size > MAX_TASK_BYTES) throw new TaskStoreError('task file is too large');
  const text = (await readSafeFile(file, MAX_TASK_BYTES, readPolicy(process.platform))).toString('utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw corrupt('task file is not valid JSON');
  }
  const task = validateTask(raw);
  if (task.id !== validId) throw corrupt('task id does not match the file name');
  return task;
}

/** Every saved task, by id. Corrupt files are quarantined and skipped; a file that cannot be read, or is too large, throws — the same convention as the map store's `listMaps`, which skips only `MEMORY_CORRUPT`. A directory that cannot be read throws. */
export async function listTasks(tasksDir: string = defaultTasksDir()): Promise<Task[]> {
  let names: string[];
  try {
    names = await fsp.readdir(tasksDir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw new TaskStoreError('task directory could not be read');
  }
  const tasks: Task[] = [];
  for (const name of names.filter((entry) => TASK_FILE.test(entry)).sort()) {
    try {
      const task = await loadTask(name.slice(0, -'.json'.length), tasksDir);
      if (task) tasks.push(task);
    } catch (error) {
      if (error instanceof TaskStoreError && error.kind === 'corrupt') {
        await quarantineTaskFile(tasksDir, name);
        continue;
      }
      throw error;
    }
  }
  return tasks;
}

/** Move a corrupt task file aside as `<name>.corrupt-<ms>`, so it is kept for inspection and never listed again. */
async function quarantineTaskFile(tasksDir: string, name: string): Promise<void> {
  try {
    await fsp.rename(path.join(tasksDir, name), path.join(tasksDir, quarantineName(name, Date.now())));
  } catch {
    // The listing still skips the file; the corrupt file stays where it is.
  }
}
