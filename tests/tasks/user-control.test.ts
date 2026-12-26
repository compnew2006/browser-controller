import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { loadTask, saveTask, validateTask } from '../../mcp-server/src/tasks/store.js';
import { buildEvidenceReport } from '../../mcp-server/src/tasks/evidence.js';
import { runTask } from '../../mcp-server/src/tasks/runner.js';
import { handleUserControlEvent } from '../../mcp-server/src/tasks/user-control.js';
import { resumeAfterUserControl } from '../../mcp-server/src/tasks/user-control-resume.js';
import { askQuestion, pendingQuestions } from '../../mcp-server/src/tasks/questions.js';
import { pauseForLogin } from '../../mcp-server/src/tasks/session.js';
import { configureTaskRunner, runTaskWithReport } from '../../mcp-server/src/tasks/wiring.js';
import { composeUserControlHandler } from '../../mcp-server/src/daemon-bridge.js';
import type { UserControlEvent } from '../../mcp-server/src/bridge-user-control.js';
import type { Task } from '../../mcp-server/src/tasks/types.js';
import type { ToolDefinition, ToolHost, ToolResult } from '../../mcp-server/src/tools/types.js';
import { outcomeOf, textResult } from '../../mcp-server/src/tools/types.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-tasks-user-control-'));
});
afterEach(() => {
  configureTaskRunner();
  fs.rmSync(dir, { recursive: true, force: true });
});

const UC_LINE =
  'USER_IN_CONTROL: The user is controlling tab 7. Wait with browser_wait {tabId:7, until:"user-done"}; then take a fresh snapshot before acting.';

function event(over: Partial<UserControlEvent> = {}): UserControlEvent {
  return {
    phase: 'started',
    takeoverId: 'take-1',
    epoch: 1,
    tabId: 7,
    sessionId: 'sess-1',
    taskId: 'task-1',
    startedAt: 1_000,
    finishedAt: null,
    ...over,
  };
}

function baseTask(over: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    goal: 'Confirm the page',
    constraints: ['read-only'],
    steps: [
      { tool: 'fake-read', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'ready' }] },
    ],
    state: 'running',
    evidence: [],
    sessionId: 'sess-1',
    ...over,
  };
}

const tabSchema = z.object({ tabId: z.number().optional() }).strict();
const dummyHost: ToolHost = {
  sessionId: 'sess-1',
  callTool: async () => {
    throw new Error('no extension in test');
  },
};

function tool(
  name: string,
  handler: ToolDefinition['handler'],
  idempotent = true,
): ToolDefinition {
  return {
    name,
    summary: `Fake ${name} for user-control tests`,
    description: `Test-only stand-in for ${name}.`,
    inputSchema: tabSchema,
    ...(idempotent ? { idempotent: true as const } : {}),
    handler,
  };
}

function ucResult(dispatchState: 'not-started' | 'in-flight'): ToolResult {
  return outcomeOf({
    success: false,
    error: UC_LINE,
    code: 'USER_IN_CONTROL',
    userControl: {
      code: 'USER_IN_CONTROL',
      tabId: 7,
      takeoverId: 'take-1',
      epoch: 1,
      sessionId: 'sess-1',
      taskId: 'task-1',
      phase: 'user',
      dispatchState,
      started: dispatchState === 'in-flight',
    },
  });
}

function ucError(dispatchState: 'not-started' | 'in-flight'): Error {
  const err = new Error(UC_LINE) as Error & { result?: unknown };
  err.result = {
    success: false,
    error: UC_LINE,
    code: 'USER_IN_CONTROL',
    userControl: {
      code: 'USER_IN_CONTROL',
      tabId: 7,
      takeoverId: 'take-1',
      epoch: 1,
      sessionId: 'sess-1',
      taskId: 'task-1',
      phase: 'user',
      dispatchState,
      started: dispatchState === 'in-flight',
    },
  };
  return err;
}

const fakeBridge = {
  callTool: async () => ({ success: true, tabId: 7, text: 'ready', url: 'https://example.com' }),
  sendControl: () => undefined,
};

describe('task store user-control state', () => {
  it('round-trips paused-user-control with its takeover record', async () => {
    const task = baseTask({
      state: 'paused-user-control',
      userControl: {
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'user', startedAt: 1_000,
      },
    });
    await saveTask(task, dir);
    expect(await loadTask('task-1', dir)).toEqual(task);
  });

  it('rejects corrupt user-control records', () => {
    const good = baseTask({
      state: 'paused-user-control',
      userControl: {
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
        startedAt: 1_000, finishedAt: 2_000,
      },
    });
    expect(validateTask(good).userControl?.phase).toBe('finished');
    const corrupt: unknown[] = [
      { ...good, state: 'paused-user' },
      { ...good, userControl: { ...good.userControl, phase: 'pending' } },
      { ...good, userControl: { ...good.userControl, tabId: -1 } },
      { ...good, userControl: { ...good.userControl, tabId: 1.5 } },
      { ...good, userControl: { ...good.userControl, takeoverId: '' } },
      { ...good, userControl: { ...good.userControl, sessionId: 42 } },
      { ...good, userControl: { ...good.userControl, startedAt: Number.NaN } },
      { ...good, userControl: { ...good.userControl, finishedAt: undefined } },
      {
        ...good,
        userControl: {
          takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'user',
          startedAt: 1_000, finishedAt: 2_000,
        },
      },
      { ...good, userControl: { ...good.userControl, surprise: true } },
      // M-3: a finish before the start, and ids carrying control characters.
      { ...good, userControl: { ...good.userControl, finishedAt: 500 } },
      { ...good, userControl: { ...good.userControl, takeoverId: 'take-\u0007-1' } },
      { ...good, userControl: { ...good.userControl, sessionId: 'sess\n-1' } },
    ];
    for (const raw of corrupt) expect(() => validateTask(raw)).toThrowError();
  });

  it('report text names the paused state and takeover', () => {
    const task = baseTask({
      state: 'paused-user-control',
      userControl: {
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'user', startedAt: 1_000,
      },
    });
    const report = buildEvidenceReport(task);
    expect(report.json.state).toBe('paused-user-control');
    expect(report.text).toContain('paused-user-control');
    expect(report.text).toContain('take-1');
    expect(report.text).toContain('tabId=7');
    expect(report.json.unconfirmed.some((item) => item.reason.includes('take-1'))).toBe(true);
  });
});

describe('handleUserControlEvent', () => {
  it('pauses a planned or running task on started, idempotently', async () => {
    for (const state of ['planned', 'running'] as const) {
      await saveTask(baseTask({ state }), dir);
      await handleUserControlEvent(event(), fakeBridge, { tasksDir: dir });
      await handleUserControlEvent(event(), fakeBridge, { tasksDir: dir });
      const stored = await loadTask('task-1', dir);
      expect(stored?.state).toBe('paused-user-control');
      expect(stored?.userControl).toEqual({
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'user', startedAt: 1_000,
      });
      expect(stored?.evidence.filter((line) => line.includes('paused-user-control'))).toHaveLength(1);
      expect(stored?.report?.json.state).toBe('paused-user-control');
      expect(stored?.report?.text).toContain('take-1');
    }
  });

  it('ignores no-task, wrong-session, unknown-task and settled tasks without failing', async () => {
    await saveTask(baseTask(), dir);
    await handleUserControlEvent(event({ taskId: null }), fakeBridge, { tasksDir: dir });
    await handleUserControlEvent(event({ sessionId: 'sess-other' }), fakeBridge, { tasksDir: dir });
    await handleUserControlEvent(event({ taskId: 'task-missing' }), fakeBridge, { tasksDir: dir });
    expect((await loadTask('task-1', dir))?.state).toBe('running');

    for (const over of [
      { state: 'done' as const },
      { state: 'failed' as const },
      { state: 'failed' as const, cancelled: true },
      { state: 'paused-question' as const },
      { state: 'paused-login' as const },
    ]) {
      await saveTask(baseTask(over), dir);
      await handleUserControlEvent(event(), fakeBridge, { tasksDir: dir });
      const stored = await loadTask('task-1', dir);
      expect(stored?.state).toBe(over.state);
      expect(stored?.userControl).toBeUndefined();
      // A finished event must not resurrect any of them either.
      const resumed: string[] = [];
      await handleUserControlEvent(event({ phase: 'finished', finishedAt: 2_000 }), fakeBridge, {
        tasksDir: dir,
        resume: (task) => { resumed.push(task.id); },
      });
      expect(resumed).toEqual([]);
      expect((await loadTask('task-1', dir))?.state).toBe(over.state);
    }
  });

  it('resumes a paused task once on finished; duplicates and stale takeovers do not re-resume', async () => {
    await saveTask(baseTask(), dir);
    await handleUserControlEvent(event(), fakeBridge, { tasksDir: dir });
    const resumed: string[] = [];
    const resume = (task: Task) => { resumed.push(task.id); };
    // A finished frame for a different takeover must not resume this pause.
    await handleUserControlEvent(
      event({ phase: 'finished', takeoverId: 'take-old', finishedAt: 1_500 }),
      fakeBridge,
      { tasksDir: dir, resume },
    );
    expect(resumed).toEqual([]);
    expect((await loadTask('task-1', dir))?.userControl?.phase).toBe('user');

    await handleUserControlEvent(event({ phase: 'finished', finishedAt: 2_000 }), fakeBridge, {
      tasksDir: dir, resume,
    });
    await handleUserControlEvent(event({ phase: 'finished', finishedAt: 2_000 }), fakeBridge, {
      tasksDir: dir, resume,
    });
    await vi.waitFor(() => expect(resumed).toEqual(['task-1']));
    const stored = await loadTask('task-1', dir);
    expect(stored?.state).toBe('paused-user-control');
    expect(stored?.userControl?.phase).toBe('finished');
    expect(stored?.userControl?.finishedAt).toBe(2_000);
  });

  it('finished before the pause is recorded on a running task without a second resume', async () => {
    await saveTask(baseTask(), dir);
    const resumed: string[] = [];
    await handleUserControlEvent(event({ phase: 'finished', finishedAt: 2_000 }), fakeBridge, {
      tasksDir: dir,
      resume: (task) => { resumed.push(task.id); },
    });
    const stored = await loadTask('task-1', dir);
    expect(stored?.state).toBe('running');
    expect(stored?.userControl?.phase).toBe('finished');
    expect(resumed).toEqual([]);
  });

  it('a started resend after finished never resurrects the pause', async () => {
    await saveTask(baseTask(), dir);
    await handleUserControlEvent(event({ phase: 'finished', finishedAt: 2_000 }), fakeBridge, { tasksDir: dir });
    await handleUserControlEvent(event(), fakeBridge, { tasksDir: dir });
    const stored = await loadTask('task-1', dir);
    expect(stored?.state).toBe('running');
    expect(stored?.userControl?.phase).toBe('finished');
  });

  it('a duplicate background run in this process does not execute the task twice', async () => {
    await saveTask(baseTask({ state: 'planned' }), dir);
    let runs = 0;
    let release!: (task: Task) => void;
    const held = new Promise<Task>((resolve) => { release = resolve; });
    configureTaskRunner(async (id) => {
      runs += 1;
      const task = await loadTask(id, dir);
      await held;
      return { ...task!, state: 'done' as const };
    });
    const first = runTaskWithReport('task-1', { tasksDir: dir });
    const second = await runTaskWithReport('task-1', { tasksDir: dir });
    expect(second.state).toBe('planned');
    release(second);
    expect((await first).state).toBe('done');
    expect(runs).toBe(1);
  });

  it('the composed daemon handler pauses the task beside the IPC forward, once', async () => {
    await saveTask(baseTask(), dir);
    const forwarded: string[] = [];
    const handler = composeUserControlHandler(
      (e) => { forwarded.push(e.phase); },
      fakeBridge,
      { tasksDir: dir },
    );
    await handler(event());
    await handler(event());
    expect(forwarded).toEqual(['started']);
    expect((await loadTask('task-1', dir))?.state).toBe('paused-user-control');
  });

  it('default finished resume re-reads the page on the bridge before running the task', async () => {
    await saveTask(baseTask(), dir);
    await handleUserControlEvent(event(), fakeBridge, { tasksDir: dir });
    const order: string[] = [];
    const bridge = {
      callTool: async (name: string, params: Record<string, unknown>, sessionId?: string) => {
        order.push(`${name}:${String(params.tabId)}:${String(sessionId)}`);
        // Legacy record (no browserId): the resume verifies a single
        // connected profile before reading, instead of guessing.
        if (name === 'browser_tabs') {
          return { success: true, text: 'profiles', browsers: [{ browserId: 'browser-1' }], selectedBrowserId: 'browser-1' };
        }
        return { success: true, tabId: 7, text: 'ready', url: 'https://example.com' };
      },
      sendControl: (type: string, payload?: Record<string, unknown>) => {
        order.push(`${type}:${String(payload?.taskId)}:${String(payload?.sessionId)}`);
      },
    };
    configureTaskRunner(async (id) => {
      order.push(`run:${id}`);
      const task = await loadTask(id, dir);
      return { ...task!, state: 'done' as const };
    });
    // Through the production composition: it injects the bridge resume.
    const handler = composeUserControlHandler(() => undefined, bridge, { tasksDir: dir });
    await handler(event({ phase: 'finished', finishedAt: 2_000 }));
    // The settled resume also re-pushes the task list (Gap C), so the
    // popup Tasks/Evidence panels show the outcome without a reconnect.
    await vi.waitFor(() => expect(order).toEqual(['browser_tabs:undefined:sess-1', 'browser_snapshot:7:sess-1', 'run:task-1', 'taskLockRelease:task-1:sess-1', 'taskStatus:undefined:undefined']));
  });
});

describe('runner user-control pauses', () => {
  it('a not-started refusal pauses between steps and leaves the step not-run', async () => {
    const calls: string[] = [];
    const task = baseTask({
      state: 'planned',
      steps: [
        { tool: 'fake-read', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'ready' }] },
        { tool: 'fake-next', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'ready' }] },
      ],
    });
    await saveTask(task, dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-read', tool('fake-read', async () => { calls.push('fake-read'); return textResult('ready'); })],
      ['fake-next', tool('fake-next', async () => { calls.push('fake-next'); return ucResult('not-started'); })],
      ['browser_snapshot', tool('browser_snapshot', async () => textResult('ready'))],
    ]);
    const paused = await runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    expect(paused.state).toBe('paused-user-control');
    expect(paused.steps[0]?.result?.status).toBe('ok');
    expect(paused.steps[1]?.result).toBeUndefined();
    expect(paused.userControl?.takeoverId).toBe('take-1');
    expect((await loadTask('task-1', dir))?.state).toBe('paused-user-control');
  });

  it('an in-flight mutating refusal pauses with the step unknown, then resume reconciles it', async () => {
    let clicks = 0;
    let page = 'before';
    const task = baseTask({
      state: 'planned',
      constraints: ['allow-mutations'],
      steps: [
        { tool: 'fake-click', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'saved' }] },
      ],
    });
    await saveTask(task, dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-click', tool('fake-click', async () => {
        clicks += 1;
        page = 'saved';
        throw ucError('in-flight');
      }, false)],
      ['browser_snapshot', tool('browser_snapshot', async () => textResult(page))],
    ]);
    const paused = await runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    expect(paused.state).toBe('paused-user-control');
    expect(paused.steps[0]?.result?.status).toBe('unknown');
    expect(clicks).toBe(1);

    // Done: the resume re-reads, reconciliation confirms the click landed,
    // and the mutating step is never executed a second time.
    await handleUserControlEvent(event({ phase: 'finished', finishedAt: 2_000 }), fakeBridge, {
      tasksDir: dir,
      resume: async (toResume) => {
        await resumeAfterUserControl(toResume.id, {
          tasksDir: dir,
          readPage: async () => ({ url: 'https://example.com', text: page, ref: 'browser_snapshot tab 7' }),
          continueWith: (_task, claim) => runTask(toResume.id, { tasksDir: dir, tools, host: dummyHost, resumeClaim: claim }),
        });
      },
    });
    await vi.waitFor(async () => {
      expect((await loadTask('task-1', dir))?.state).toBe('done');
    });
    expect(clicks).toBe(1);
    expect((await loadTask('task-1', dir))?.steps[0]?.result?.status).toBe('ok');
  });

  it('resume re-runs an unknown mutating step only when reconciliation says it did not happen', async () => {
    let clicks = 0;
    const task = baseTask({
      state: 'paused-user-control',
      constraints: ['allow-mutations'],
      steps: [
        {
          tool: 'fake-click', params: { tabId: 7 },
          verify: [{ kind: 'text-present', value: 'saved' }],
          result: { status: 'unknown', detail: 'interrupted in flight' },
        },
      ],
      userControl: {
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
        startedAt: 1_000, finishedAt: 2_000,
      },
    });
    await saveTask(task, dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-click', tool('fake-click', async () => { clicks += 1; return textResult('clicked'); }, false)],
      ['browser_snapshot', tool('browser_snapshot', async () => textResult(clicks > 0 ? 'saved' : 'before'))],
    ]);
    const done = await resumeAfterUserControl('task-1', {
      tasksDir: dir,
      readPage: async () => ({ url: 'https://example.com', text: 'before', ref: 'browser_snapshot tab 7' }),
      continueWith: (_task, claim) => runTask('task-1', { tasksDir: dir, tools, host: dummyHost, resumeClaim: claim }),
    });
    expect(done.state).toBe('done');
    expect(clicks).toBe(1);
  });

  it('resume never bypasses mutation approval for a reconciled step', async () => {
    let clicks = 0;
    const task = baseTask({
      state: 'paused-user-control',
      constraints: [],
      steps: [
        {
          tool: 'fake-click', params: { tabId: 7 },
          verify: [{ kind: 'text-present', value: 'saved' }],
          result: { status: 'unknown', detail: 'interrupted in flight' },
        },
      ],
      userControl: {
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
        startedAt: 1_000, finishedAt: 2_000,
      },
    });
    await saveTask(task, dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-click', tool('fake-click', async () => { clicks += 1; return textResult('clicked'); }, false)],
      ['browser_snapshot', tool('browser_snapshot', async () => textResult('before'))],
    ]);
    const asked: string[] = [];
    const result = await resumeAfterUserControl('task-1', {
      tasksDir: dir,
      readPage: async () => ({ url: 'https://example.com', text: 'before', ref: 'browser_snapshot tab 7' }),
      continueWith: (_task, claim) => runTask('task-1', {
        tasksDir: dir,
        tools,
        host: dummyHost,
        resumeClaim: claim,
        questions: {
          ask: async (input) => {
            asked.push(input.text);
            const stored = await loadTask('task-1', dir);
            stored!.state = 'paused-question';
            await saveTask(stored!, dir);
            return { id: 'q-1', taskId: 'task-1', text: input.text, kind: 'confirm' as const, options: ['yes', 'no'] };
          },
        },
      }),
    });
    expect(clicks).toBe(0);
    expect(asked).toHaveLength(1);
    expect(result.state).toBe('paused-question');
  });

  it('a takeover during the verification snapshot pauses with the step unknown', async () => {
    const task = baseTask({ state: 'planned' });
    await saveTask(task, dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-read', tool('fake-read', async () => textResult('ready'))],
      ['browser_snapshot', tool('browser_snapshot', async () => ucResult('in-flight'))],
    ]);
    const paused = await runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    expect(paused.state).toBe('paused-user-control');
    expect(paused.steps[0]?.result?.status).toBe('unknown');
    expect(paused.userControl?.tabId).toBe(7);
  });

  // A mutating dispatch that returned success, with only its verification
  // snapshot frozen by the takeover. `page` is what a fresh read sees.
  async function successfulSubmitBlockedAtSnapshot(): Promise<{
    tools: Map<string, ToolDefinition>;
    submits: () => number;
    setPage: (text: string) => void;
    page: () => string;
  }> {
    let submits = 0;
    let snapshots = 0;
    let page = 'checkout';
    await saveTask(baseTask({
      state: 'planned',
      constraints: ['allow-mutations'],
      steps: [
        { tool: 'fake-submit', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'order confirmed' }] },
      ],
    }), dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-submit', tool('fake-submit', async () => {
        submits += 1;
        page = 'order confirmed';
        return textResult('submitted');
      }, false)],
      ['browser_snapshot', tool('browser_snapshot', async () => {
        snapshots += 1;
        // Only the verification snapshot is frozen; later reads see `page`.
        return snapshots === 1 ? ucResult('in-flight') : textResult(page);
      })],
    ]);
    const paused = await runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    expect(paused.state).toBe('paused-user-control');
    expect(paused.steps[0]?.result?.status).toBe('unknown');
    expect(submits).toBe(1);
    return { tools, submits: () => submits, setPage: (text) => { page = text; }, page: () => page };
  }

  async function doneAndResume(
    tools: Map<string, ToolDefinition>,
    page: () => string,
  ): Promise<Task> {
    let resumed: Task | undefined;
    await handleUserControlEvent(event({ phase: 'finished', finishedAt: 2_000 }), fakeBridge, {
      tasksDir: dir,
      resume: async (toResume) => {
        resumed = await resumeAfterUserControl(toResume.id, {
          tasksDir: dir,
          readPage: async () => ({ url: 'https://example.com', text: page(), ref: 'browser_snapshot tab 7' }),
          continueWith: (_task, claim) => runTask(toResume.id, { tasksDir: dir, tools, host: dummyHost, resumeClaim: claim }),
        });
      },
    });
    await vi.waitFor(() => expect(resumed).toBeDefined());
    return resumed!;
  }

  it('a successful submit is not replayed when the user navigates away from its confirmation', async () => {
    const { tools, submits, setPage, page } = await successfulSubmitBlockedAtSnapshot();
    // While holding the tab, the user leaves the confirmation page.
    setPage('home page');
    const result = await doneAndResume(tools, page);
    // Missing confirmation after a known-successful dispatch is not proof
    // the submit did not happen: it stays unverified, never replayed.
    expect(submits()).toBe(1);
    expect(result.state).toBe('failed');
    expect(result.steps[0]?.result?.detail).toContain('OUTCOME_UNKNOWN');
    expect(result.evidence.join('\n')).toMatch(/unverified/);
  });

  it('a successful submit blocked at verification is confirmed by the fresh read after Done', async () => {
    const { tools, submits, page } = await successfulSubmitBlockedAtSnapshot();
    const result = await doneAndResume(tools, page);
    expect(submits()).toBe(1);
    expect(result.state).toBe('done');
    expect(result.steps[0]?.result?.status).toBe('ok');
  });

  it('fast Done after a successful submit still does not replay it off a missing confirmation', async () => {
    let submits = 0;
    let snapshots = 0;
    let page = 'checkout';
    await saveTask(baseTask({
      state: 'planned',
      constraints: ['allow-mutations'],
      steps: [
        { tool: 'fake-submit', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'order confirmed' }] },
      ],
    }), dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-submit', tool('fake-submit', async () => {
        submits += 1;
        page = 'order confirmed';
        return textResult('submitted');
      }, false)],
      ['browser_snapshot', tool('browser_snapshot', async () => {
        snapshots += 1;
        if (snapshots > 1) return textResult(page);
        // The user navigated away and pressed Done before the runner
        // settles the frozen verification snapshot.
        page = 'home page';
        const stored = await loadTask('task-1', dir);
        stored!.userControl = {
          takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
          startedAt: 1_000, finishedAt: 2_000,
        };
        await saveTask(stored!, dir);
        return ucResult('in-flight');
      })],
    ]);
    const result = await runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    expect(submits).toBe(1);
    expect(result.state).toBe('failed');
    expect(result.evidence.join('\n')).toMatch(/unverified/);
  });

  it('a re-freeze during reconciliation does not lose the succeeded-unverified marker', async () => {
    let submits = 0;
    let snapshots = 0;
    let page = 'checkout';
    await saveTask(baseTask({
      state: 'planned',
      constraints: ['allow-mutations'],
      steps: [
        { tool: 'fake-submit', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'order confirmed' }] },
      ],
    }), dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-submit', tool('fake-submit', async () => {
        submits += 1;
        page = 'order confirmed';
        return textResult('submitted');
      }, false)],
      ['browser_snapshot', tool('browser_snapshot', async () => {
        snapshots += 1;
        if (snapshots === 1) {
          // Fast Done before the frozen verification snapshot settles.
          const stored = await loadTask('task-1', dir);
          stored!.userControl = {
            takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
            startedAt: 1_000, finishedAt: 2_000,
          };
          await saveTask(stored!, dir);
          return ucResult('in-flight');
        }
        // The reconcile re-read is frozen again (stale Done): the run
        // pauses a second time instead of reconciling.
        if (snapshots === 2) return ucResult('in-flight');
        return textResult(page);
      })],
    ]);
    const paused = await runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    expect(paused.state).toBe('paused-user-control');
    expect(submits).toBe(1);
    // The user navigates away from the confirmation; a manual resume
    // re-reads the page and reconciles the step.
    page = 'home page';
    const result = await resumeAfterUserControl('task-1', {
      tasksDir: dir,
      readPage: async () => ({ url: 'https://example.com', text: page, ref: 'browser_snapshot tab 7' }),
      continueWith: (_task, claim) => runTask('task-1', { tasksDir: dir, tools, host: dummyHost, resumeClaim: claim }),
    });
    expect(submits).toBe(1);
    expect(result.state).toBe('failed');
    expect(result.evidence.join('\n')).toMatch(/unverified/);
  });

  it('fast Done before the runner pauses: an in-flight step reconciles and the run finishes once', async () => {
    let clicks = 0;
    const task = baseTask({
      state: 'planned',
      constraints: ['allow-mutations'],
      steps: [
        { tool: 'fake-click', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'saved' }] },
      ],
    });
    await saveTask(task, dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-click', tool('fake-click', async () => {
        clicks += 1;
        // Done lands (and is recorded) before the runner sees the refusal.
        const stored = await loadTask('task-1', dir);
        stored!.userControl = {
          takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
          startedAt: 1_000, finishedAt: 2_000,
        };
        await saveTask(stored!, dir);
        throw ucError('in-flight');
      }, false)],
      ['browser_snapshot', tool('browser_snapshot', async () => textResult('saved'))],
    ]);
    const done = await runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    expect(done.state).toBe('done');
    expect(clicks).toBe(1);
    expect(done.steps[0]?.result?.status).toBe('ok');
  });

  it('fast Done before the runner pauses: a not-started step re-reads the page, then runs once', async () => {
    const order: string[] = [];
    let attempts = 0;
    const task = baseTask({ state: 'planned' });
    await saveTask(task, dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-read', tool('fake-read', async () => {
        attempts += 1;
        order.push(`read-${attempts}`);
        if (attempts === 1) {
          const stored = await loadTask('task-1', dir);
          stored!.userControl = {
            takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
            startedAt: 1_000, finishedAt: 2_000,
          };
          await saveTask(stored!, dir);
          return ucResult('not-started');
        }
        return textResult('ready');
      })],
      ['browser_snapshot', tool('browser_snapshot', async () => {
        order.push('snapshot');
        return textResult('ready');
      })],
    ]);
    const done = await runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    expect(done.state).toBe('done');
    expect(attempts).toBe(2);
    // The page is re-read after Done before the step runs again.
    expect(order).toEqual(['read-1', 'snapshot', 'read-2', 'snapshot']);
  });

  it('a stored pause from another process wins over the runner save and keeps verified progress', async () => {
    const calls: string[] = [];
    const task = baseTask({
      state: 'planned',
      steps: [
        { tool: 'fake-read', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'ready' }] },
        { tool: 'fake-next', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'ready' }] },
      ],
    });
    await saveTask(task, dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-read', tool('fake-read', async () => {
        calls.push('fake-read');
        // The daemon records the pause while this run is mid-step.
        const stored = await loadTask('task-1', dir);
        stored!.state = 'paused-user-control';
        stored!.userControl = {
          takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'user', startedAt: 1_000,
        };
        await saveTask(stored!, dir);
        return textResult('ready');
      })],
      ['fake-next', tool('fake-next', async () => { calls.push('fake-next'); return textResult('ready'); })],
      ['browser_snapshot', tool('browser_snapshot', async () => textResult('ready'))],
    ]);
    const paused = await runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    expect(paused.state).toBe('paused-user-control');
    expect(paused.steps[0]?.result?.status).toBe('ok');
    expect(paused.steps[1]?.result).toBeUndefined();
    expect(calls).toEqual(['fake-read']);
    const stored = await loadTask('task-1', dir);
    expect(stored?.state).toBe('paused-user-control');
    expect(stored?.steps[0]?.result?.status).toBe('ok');
  });

  it('runTask refuses a paused-user-control task directly', async () => {
    await saveTask(baseTask({
      state: 'paused-user-control',
      userControl: {
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
        startedAt: 1_000, finishedAt: 2_000,
      },
    }), dir);
    await expect(runTask('task-1', { tasksDir: dir, tools: new Map(), host: dummyHost }))
      .rejects.toThrowError(/paused-user-control/);
  });

  it('resumeAfterUserControl refuses while the user still controls and stays paused when the re-read fails', async () => {
    await saveTask(baseTask({
      state: 'paused-user-control',
      userControl: {
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'user', startedAt: 1_000,
      },
    }), dir);
    await expect(resumeAfterUserControl('task-1', {
      tasksDir: dir,
      // The production re-read is a snapshot on the takeover tab: while
      // the user holds it, the extension refuses USER_IN_CONTROL.
      readPage: async () => { throw ucError('not-started'); },
    })).rejects.toThrowError(/USER_IN_CONTROL|still controls/);
    expect((await loadTask('task-1', dir))?.state).toBe('paused-user-control');

    const stored = await loadTask('task-1', dir);
    stored!.userControl = { ...stored!.userControl!, phase: 'finished', finishedAt: 2_000 };
    await saveTask(stored!, dir);
    let continued = false;
    const stayed = await resumeAfterUserControl('task-1', {
      tasksDir: dir,
      readPage: async () => { throw new Error('TAB_NOT_FOUND: tab 7 is gone'); },
      continueWith: async (task) => { continued = true; return task; },
    });
    expect(continued).toBe(false);
    expect(stayed.state).toBe('paused-user-control');
    expect(stayed.userControl?.phase).toBe('finished');
    expect(stayed.evidence.join('\n')).toContain('re-read');
  });
});

describe('resume claim and pause-save guards (Task 5 review I-1/I-2)', () => {
  const claimPath = () => path.join(dir, 'task-1.resume-claim');

  function pausedTask(phase: 'user' | 'finished'): Task {
    return baseTask({
      state: 'paused-user-control',
      constraints: ['allow-mutations'],
      steps: [
        { tool: 'fake-click', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'saved' }] },
      ],
      userControl: {
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase,
        startedAt: 1_000, ...(phase === 'finished' ? { finishedAt: 2_000 } : {}),
      },
    });
  }

  it('I-1: interleaved daemon + manual resumes execute the mutating step exactly once', async () => {
    await saveTask(pausedTask('finished'), dir);
    let clicks = 0;
    let readPages = 0;
    const tools = new Map<string, ToolDefinition>([
      ['fake-click', tool('fake-click', async () => { clicks += 1; return textResult('clicked'); }, false)],
      ['browser_snapshot', tool('browser_snapshot', async () => textResult('saved'))],
    ]);
    // Both processes load paused-finished before either claim lands; the
    // re-read holds the window open long enough for the second resume to
    // reach its claim attempt while the first is mid-handoff.
    const resume = () => resumeAfterUserControl('task-1', {
      tasksDir: dir,
      readPage: async () => {
        readPages += 1;
        await new Promise((resolve) => { setTimeout(resolve, 250); });
        return { url: 'https://example.com', text: 'before', ref: 'browser_snapshot tab 7' };
      },
      continueWith: (_task, claim) => runTask('task-1', { tasksDir: dir, tools, host: dummyHost, resumeClaim: claim }),
    });
    const results = await Promise.allSettled([resume(), resume()]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(clicks).toBe(1);
    expect(readPages).toBe(1);
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/cannot resume task task-1/);
    expect((await loadTask('task-1', dir))?.state).toBe('done');
    // The claim is released once the handoff settles.
    expect(fs.existsSync(claimPath())).toBe(false);
  });

  it('I-1: a live claim blocks a second resume without touching the task', async () => {
    await saveTask(pausedTask('finished'), dir);
    fs.writeFileSync(claimPath(), `${JSON.stringify({
      pid: process.pid, token: 'other-process', taskId: 'task-1', claimedAt: Date.now(),
    })}\n`, { mode: 0o600 });
    let continued = false;
    await expect(resumeAfterUserControl('task-1', {
      tasksDir: dir,
      claimWaitMs: 200,
      readPage: async () => ({ url: 'https://example.com', text: 'before' }),
      continueWith: async (task) => { continued = true; return task; },
    })).rejects.toThrowError(/already resuming/);
    expect(continued).toBe(false);
    expect((await loadTask('task-1', dir))?.state).toBe('paused-user-control');
    // The other process's claim is not ours to remove.
    expect(fs.existsSync(claimPath())).toBe(true);
  });

  it('I-1: a stale claim (dead holder, or heartbeat long stopped) is reclaimed', async () => {
    await saveTask(pausedTask('finished'), dir);
    // Heartbeat stopped long ago: the holder died (or its pid was reused).
    fs.writeFileSync(claimPath(), `${JSON.stringify({
      pid: process.pid, token: 'dead-daemon', taskId: 'task-1', claimedAt: Date.now() - 600_000,
    })}\n`, { mode: 0o600 });
    const old = new Date(Date.now() - 600_000);
    fs.utimesSync(claimPath(), old, old);
    let continued = false;
    const resumed = await resumeAfterUserControl('task-1', {
      tasksDir: dir,
      claimWaitMs: 200,
      readPage: async () => ({ url: 'https://example.com', text: 'before' }),
      continueWith: async (task) => { continued = true; return task; },
    });
    expect(continued).toBe(true);
    expect(resumed.state).toBe('running');
    expect(fs.existsSync(claimPath())).toBe(false);

    // A fresh claim whose holder pid is dead (daemon died mid-handoff)
    // is reclaimed at once, without waiting out the heartbeat age.
    await saveTask(pausedTask('finished'), dir);
    const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
    fs.writeFileSync(claimPath(), `${JSON.stringify({
      pid: deadPid, token: 'dead-daemon', taskId: 'task-1', claimedAt: Date.now(),
    })}\n`, { mode: 0o600 });
    continued = false;
    await resumeAfterUserControl('task-1', {
      tasksDir: dir,
      claimWaitMs: 200,
      readPage: async () => ({ url: 'https://example.com', text: 'before' }),
      continueWith: async (task) => { continued = true; return task; },
    });
    expect(continued).toBe(true);
    expect(fs.existsSync(claimPath())).toBe(false);
  });

  it('I-1: a failed re-read releases the claim so a manual retry can resume', async () => {
    await saveTask(pausedTask('finished'), dir);
    const stayed = await resumeAfterUserControl('task-1', {
      tasksDir: dir,
      readPage: async () => { throw new Error('TAB_NOT_FOUND: tab 7 is gone'); },
    });
    expect(stayed.state).toBe('paused-user-control');
    expect(fs.existsSync(claimPath())).toBe(false);
    let continued = false;
    await resumeAfterUserControl('task-1', {
      tasksDir: dir,
      readPage: async () => ({ url: 'https://example.com', text: 'before' }),
      continueWith: async (task) => { continued = true; return task; },
    });
    expect(continued).toBe(true);
    expect(fs.existsSync(claimPath())).toBe(false);
  });

  it('I-2: askQuestion cannot overwrite a stored user-control pause; Done still auto-resumes', async () => {
    await saveTask(pausedTask('user'), dir);
    let sent = false;
    await expect(askQuestion('task-1', 'Allow this change?', ['yes', 'no'], {
      tasksDir: dir,
      kind: 'confirm',
      context: { stepIndex: 0, tool: 'fake-click', params: ['tabId'] },
      send: () => { sent = true; },
    })).rejects.toThrowError(/paused-user-control/);
    expect(sent).toBe(false);
    expect(pendingQuestions().filter((question) => question.taskId === 'task-1')).toEqual([]);
    const stored = await loadTask('task-1', dir);
    expect(stored?.state).toBe('paused-user-control');
    expect(stored?.userControl?.phase).toBe('user');
    expect(stored?.userControl?.takeoverId).toBe('take-1');

    const resumed: string[] = [];
    await handleUserControlEvent(event({ phase: 'finished', finishedAt: 2_000 }), fakeBridge, {
      tasksDir: dir,
      resume: (task) => { resumed.push(task.id); },
    });
    await vi.waitFor(() => expect(resumed).toEqual(['task-1']));
    expect((await loadTask('task-1', dir))?.userControl?.phase).toBe('finished');
  });

  it('I-2: a takeover landing during question delivery is not overwritten by the send-failure save', async () => {
    await saveTask(baseTask({ state: 'running' }), dir);
    await expect(askQuestion('task-1', 'Allow this change?', ['yes', 'no'], {
      tasksDir: dir,
      kind: 'confirm',
      send: async () => {
        // The daemon records the takeover pause while delivery is in flight.
        await saveTask(pausedTask('user'), dir);
        throw new Error('extension unreachable');
      },
    })).rejects.toThrowError(/paused-user-control/);
    expect(pendingQuestions().filter((question) => question.taskId === 'task-1')).toEqual([]);
    const stored = await loadTask('task-1', dir);
    expect(stored?.state).toBe('paused-user-control');
    expect(stored?.userControl?.phase).toBe('user');
  });

  it('I-2: pauseForLogin cannot overwrite a stored user-control pause; Done still auto-resumes', async () => {
    await saveTask(pausedTask('user'), dir);
    await expect(pauseForLogin('task-1', 0, dir)).rejects.toThrowError(/paused-user-control/);
    const stored = await loadTask('task-1', dir);
    expect(stored?.state).toBe('paused-user-control');
    expect(stored?.userControl?.phase).toBe('user');
    expect(stored?.userControl?.takeoverId).toBe('take-1');

    const resumed: string[] = [];
    await handleUserControlEvent(event({ phase: 'finished', finishedAt: 2_000 }), fakeBridge, {
      tasksDir: dir,
      resume: (task) => { resumed.push(task.id); },
    });
    await vi.waitFor(() => expect(resumed).toEqual(['task-1']));
    expect((await loadTask('task-1', dir))?.userControl?.phase).toBe('finished');
  });
});

describe('whole-branch I-1/I-2/I-3: restart, cross-session, wait-step arbitration', () => {
  it('I-1: daemon restart before Done (adoption suppresses frames) — sweep marks pre-restart pause finished, manual resume reconciles', async () => {
    const { sweepStrandedUserControlTasks, createStrandedUserControlSweep } =
      await import('../../mcp-server/src/tasks/user-control-sweep.js');
    // Paused phase "user" with an unknown mutating step; the daemon then
    // restarted and extension adoption dropped/suppressed the takeover's
    // frames, so no finished frame will ever arrive.
    await saveTask(baseTask({
      state: 'paused-user-control',
      constraints: ['allow-mutations'],
      steps: [{
        tool: 'fake-click', params: { tabId: 7 },
        verify: [{ kind: 'text-present', value: 'saved' }],
        result: { status: 'unknown', detail: 'interrupted in flight by user control' },
      }],
      userControl: { takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'user', startedAt: 1_000 },
    }), dir);
    // Never resurrect settled/cancelled tasks, never finish a live
    // post-restart takeover (started after the new daemon, session live).
    await saveTask(baseTask({
      id: 'task-done', state: 'done',
      userControl: { takeoverId: 'take-d', tabId: 7, sessionId: 'sess-1', phase: 'user', startedAt: 1_000 },
    }), dir);
    await saveTask(baseTask({
      id: 'task-cancelled', state: 'failed', cancelled: true,
      userControl: { takeoverId: 'take-c', tabId: 7, sessionId: 'sess-1', phase: 'user', startedAt: 1_000 },
    }), dir);
    await saveTask(baseTask({
      id: 'task-live', state: 'paused-user-control', sessionId: 'sess-live',
      userControl: { takeoverId: 'take-live', tabId: 7, sessionId: 'sess-live', phase: 'user', startedAt: 6_000 },
    }), dir);

    const swept = await sweepStrandedUserControlTasks({
      tasksDir: dir, startedBefore: 5_000, liveSessionIds: ['sess-live'],
    });
    expect(swept).toEqual(['task-1']);
    const stranded = await loadTask('task-1', dir);
    expect(stranded?.state).toBe('paused-user-control');
    expect(stranded?.userControl?.phase).toBe('finished');
    expect(stranded?.evidence.join('\n')).toMatch(/daemon restarted/);
    expect((await loadTask('task-done', dir))?.userControl?.phase).toBe('user');
    expect((await loadTask('task-cancelled', dir))?.state).toBe('failed');
    expect((await loadTask('task-live', dir))?.userControl?.phase).toBe('user');

    // The first-ready sweep runs once per daemon process: a second ready
    // (another browser / reconnect) must not finish a live takeover.
    const ready = createStrandedUserControlSweep({
      tasksDir: dir, startedBefore: 5_000, liveSessionIds: () => ['sess-live'],
    });
    await saveTask(baseTask({
      id: 'task-late', state: 'paused-user-control',
      userControl: { takeoverId: 'take-late', tabId: 7, sessionId: 'sess-1', phase: 'user', startedAt: 1_000 },
    }), dir);
    await ready();
    await vi.waitFor(async () => {
      expect((await loadTask('task-late', dir))?.userControl?.phase).toBe('finished');
    });
    await saveTask(baseTask({
      id: 'task-late-2', state: 'paused-user-control',
      userControl: { takeoverId: 'take-late-2', tabId: 7, sessionId: 'sess-1', phase: 'user', startedAt: 1_000 },
    }), dir);
    await ready();
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect((await loadTask('task-late-2', dir))?.userControl?.phase).toBe('user');

    // Manual resume by a live session re-reads and reconciles the unknown
    // step (page shows it landed) instead of replaying the click.
    let clicks = 0;
    const tools = new Map<string, ToolDefinition>([
      ['fake-click', tool('fake-click', async () => { clicks += 1; return textResult('clicked'); }, false)],
      ['browser_snapshot', tool('browser_snapshot', async () => textResult('saved'))],
    ]);
    const done = await resumeAfterUserControl('task-1', {
      tasksDir: dir,
      sessionId: 'sess-2',
      readPage: async () => ({ url: 'https://example.com', text: 'saved', ref: 'browser_snapshot tab 7' }),
      continueWith: (task, claim) => runTask(task.id, { tasksDir: dir, tools, host: dummyHost, resumeClaim: claim }),
    });
    expect(done.state).toBe('done');
    expect(done.sessionId).toBe('sess-2');
    expect(clicks).toBe(0);
  });

  it('I-1: manual resume probes a phase-user pause — success resumes, a live takeover still refuses', async () => {
    await saveTask(baseTask({
      state: 'paused-user-control',
      userControl: { takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'user', startedAt: 1_000 },
    }), dir);
    // Still live: the re-read snapshot is refused USER_IN_CONTROL.
    let continued = false;
    await expect(resumeAfterUserControl('task-1', {
      tasksDir: dir,
      sessionId: 'sess-2',
      readPage: async () => { throw ucError('not-started'); },
      continueWith: async (task) => { continued = true; return task; },
    })).rejects.toThrowError(/USER_IN_CONTROL/);
    expect(continued).toBe(false);
    expect((await loadTask('task-1', dir))?.userControl?.phase).toBe('user');
    expect((await loadTask('task-1', dir))?.sessionId).toBe('sess-1');

    // Takeover no longer live (adoption cleared it, frames suppressed):
    // the snapshot succeeds, so the pause is finished and resumes once.
    const resumed = await resumeAfterUserControl('task-1', {
      tasksDir: dir,
      sessionId: 'sess-2',
      readPage: async () => ({ url: 'https://example.com', text: 'ready', ref: 'browser_snapshot tab 7' }),
      continueWith: async (task) => { continued = true; return task; },
    });
    expect(continued).toBe(true);
    expect(resumed.state).toBe('running');
    expect(resumed.sessionId).toBe('sess-2');
    expect(resumed.userControl?.phase).toBe('finished');
    expect(resumed.evidence.join('\n')).toMatch(/no longer live/);
  });

  it('I-2: cross-session manual resume stamps the session; a second takeover by that session auto-resumes', async () => {
    await saveTask(baseTask({
      state: 'paused-user-control',
      userControl: {
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
        startedAt: 1_000, finishedAt: 2_000,
      },
    }), dir);
    const resumed = await resumeAfterUserControl('task-1', {
      tasksDir: dir,
      sessionId: 'sess-2',
      readPage: async () => ({ url: 'https://example.com', text: 'ready' }),
      continueWith: async (task) => task,
    });
    expect(resumed.sessionId).toBe('sess-2');
    expect((await loadTask('task-1', dir))?.sessionId).toBe('sess-2');

    // Second takeover during session B's run: started pauses, finished
    // is recorded (not acked-and-dropped) and auto-resumes.
    await handleUserControlEvent(
      event({ takeoverId: 'take-2', sessionId: 'sess-2', startedAt: 3_000 }),
      fakeBridge, { tasksDir: dir },
    );
    expect((await loadTask('task-1', dir))?.state).toBe('paused-user-control');
    expect((await loadTask('task-1', dir))?.userControl?.takeoverId).toBe('take-2');
    const autoResumed: string[] = [];
    await handleUserControlEvent(
      event({ phase: 'finished', takeoverId: 'take-2', sessionId: 'sess-2', startedAt: 3_000, finishedAt: 4_000 }),
      fakeBridge,
      { tasksDir: dir, resume: (task) => { autoResumed.push(task.id); } },
    );
    await vi.waitFor(() => expect(autoResumed).toEqual(['task-1']));
    expect((await loadTask('task-1', dir))?.userControl?.phase).toBe('finished');
  });

  it('I-2: a finished frame matching the stored takeover is recorded even if the session moved', async () => {
    await saveTask(baseTask({
      state: 'paused-user-control', sessionId: 'sess-2',
      userControl: { takeoverId: 'take-2', tabId: 7, sessionId: 'sess-2', phase: 'user', startedAt: 3_000 },
    }), dir);
    const autoResumed: string[] = [];
    await handleUserControlEvent(
      event({ phase: 'finished', takeoverId: 'take-2', sessionId: 'sess-3', startedAt: 3_000, finishedAt: 4_000 }),
      fakeBridge,
      { tasksDir: dir, resume: (task) => { autoResumed.push(task.id); } },
    );
    await vi.waitFor(() => expect(autoResumed).toEqual(['task-1']));
    const stored = await loadTask('task-1', dir);
    expect(stored?.userControl?.phase).toBe('finished');
    expect(stored?.sessionId).toBe('sess-3');
  });

  it('I-3: a browser_wait user-done step plus Done does not double-execute the next step', async () => {
    await saveTask(baseTask({
      state: 'planned',
      constraints: ['allow-mutations'],
      steps: [
        {
          tool: 'browser_wait', params: { tabId: 7, until: 'user-done' },
          verify: [{ kind: 'text-present', value: 'ready' }],
        },
        { tool: 'fake-click', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'saved' }] },
      ],
    }), dir);
    let waitCalls = 0;
    let clicks = 0;
    let releaseWait!: () => void;
    let waitEntered!: () => void;
    const entered = new Promise<void>((resolve) => { waitEntered = resolve; });
    const held = new Promise<void>((resolve) => { releaseWait = resolve; });
    const waitTool: ToolDefinition = {
      name: 'browser_wait',
      summary: 'Fake browser_wait',
      description: 'Test-only stand-in for browser_wait.',
      inputSchema: z.object({ tabId: z.number().optional(), until: z.string().optional() }).strict(),
      idempotent: true,
      handler: async () => {
        waitCalls += 1;
        if (waitCalls === 1) {
          waitEntered();
          await held;
        }
        return textResult('ready');
      },
    };
    const tools = new Map<string, ToolDefinition>([
      ['browser_wait', waitTool],
      ['fake-click', tool('fake-click', async () => { clicks += 1; return textResult('clicked'); }, false)],
      ['browser_snapshot', tool('browser_snapshot', async () => textResult('ready saved'))],
    ]);
    const original = runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    await entered;
    // Takeover during the exempt wait step, then Done: the daemon
    // auto-resume must arbitrate against the original runner, not race it.
    await handleUserControlEvent(event(), fakeBridge, { tasksDir: dir });
    let autoOutcome = 'not-run';
    await handleUserControlEvent(event({ phase: 'finished', finishedAt: 2_000 }), fakeBridge, {
      tasksDir: dir,
      resume: async (task) => {
        try {
          await resumeAfterUserControl(task.id, {
            tasksDir: dir,
            claimWaitMs: 300,
            readPage: async () => ({ url: 'https://example.com', text: 'ready saved' }),
            continueWith: (toContinue, claim) =>
              runTask(toContinue.id, { tasksDir: dir, tools, host: dummyHost, resumeClaim: claim, claimWaitMs: 300 }),
          });
          autoOutcome = 'resumed';
        } catch (error) {
          autoOutcome = error instanceof Error ? error.message : String(error);
        }
      },
    });
    await vi.waitFor(() => expect(autoOutcome).not.toBe('not-run'));
    releaseWait();
    const done = await original;
    expect(done.state).toBe('done');
    expect(waitCalls).toBe(1);
    expect(clicks).toBe(1);
    expect(autoOutcome).toMatch(/already (running|resuming)/);
    expect((await loadTask('task-1', dir))?.state).toBe('done');
  });
});
