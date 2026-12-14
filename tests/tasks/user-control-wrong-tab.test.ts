import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { dispatchUserControl, type UserControlEvent } from '../../mcp-server/src/bridge-user-control.js';
import { loadTask, saveTask } from '../../mcp-server/src/tasks/store.js';
import { runTask } from '../../mcp-server/src/tasks/runner.js';
import { handleUserControlEvent, userControlEvidenceOf } from '../../mcp-server/src/tasks/user-control.js';
import { configureTaskRunner, createUserControlTaskResume } from '../../mcp-server/src/tasks/wiring.js';
import { taskResumeTool } from '../../mcp-server/src/tasks/tools.js';
import type { Task } from '../../mcp-server/src/tasks/types.js';
import type { ToolDefinition, ToolHost, ToolResult } from '../../mcp-server/src/tools/types.js';
import { outcomeOf, textResult } from '../../mcp-server/src/tools/types.js';

let dir: string;
let stateDir: string;
let previousStateDir: string | undefined;
beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-uc-wrong-tab-'));
  previousStateDir = process.env.BC_STATE_DIR;
  process.env.BC_STATE_DIR = stateDir;
  dir = path.join(stateDir, 'tasks');
});
afterEach(() => {
  configureTaskRunner();
  if (previousStateDir === undefined) delete process.env.BC_STATE_DIR;
  else process.env.BC_STATE_DIR = previousStateDir;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function event(over: Partial<UserControlEvent> = {}): UserControlEvent {
  return {
    phase: 'started', takeoverId: 'take-1', epoch: 1, tabId: 7,
    sessionId: 'sess-1', taskId: 'task-1', startedAt: 1_000, finishedAt: null,
    ...over,
  };
}

const tabSchema = z.object({ tabId: z.number().optional() }).strict();
function tool(name: string, handler: ToolDefinition['handler']): ToolDefinition {
  return {
    name, summary: name, description: name, inputSchema: tabSchema,
    idempotent: true, handler,
  };
}
const dummyHost: ToolHost = {
  sessionId: 'sess-1',
  callTool: async () => { throw new Error('no extension in test'); },
};

function ucResult(tabId: number): ToolResult {
  const line = `USER_IN_CONTROL: The user is controlling tab ${tabId}. Wait with browser_wait {tabId:${tabId}, until:"user-done"}; then take a fresh snapshot before acting.`;
  return outcomeOf({
    success: false, error: line, code: 'USER_IN_CONTROL',
    userControl: {
      code: 'USER_IN_CONTROL', tabId, takeoverId: 'take-1', epoch: 1,
      sessionId: 'sess-1', taskId: 'task-1', phase: 'user',
      dispatchState: 'not-started', started: false,
    },
  });
}

/** Manual-resume host: profile B owns tab 7, the bound tab is 8. */
function manualHost(calls: string[], opts: { browserConnected?: boolean; legacyProfiles?: number; explicitSelection?: boolean; duplicateDefault?: boolean } = {}): ToolHost {
  return {
    sessionId: 'sess-new',
    callTool: async (name, params) => {
      calls.push(`${name}:${JSON.stringify(params)}`);
      if (name === 'browser_tabs') {
        if (params.action === 'profiles') {
          const n = opts.legacyProfiles ?? 1;
          return {
            success: true, text: 'profiles',
            browsers: Array.from({ length: n }, (_, i) => ({ browserId: `browser-${i}`, label: `b${i}` })),
            selectedBrowserId: 'browser-0', pinnedAuto: opts.explicitSelection !== true,
          };
        }
        if (opts.duplicateDefault) {
          throw new Error('INVALID_ARGUMENT: Connected browsers share the same browserId "default"; reconnect the profiles with distinct identities.');
        }
        if (opts.browserConnected === false) {
          throw new Error('NOT_CONNECTED: No connected browser "browser-B". browser_tabs lists the connected ones.');
        }
        return { success: true, text: 'tabs', browsers: [{ browserId: 'browser-B' }], selectedBrowserId: 'browser-B' };
      }
      if (name === 'browser_snapshot') {
        return { success: true, tabId: params.tabId, text: 'page text', url: 'https://example.com' };
      }
      if (name.includes('lock_release')) return { success: true };
      throw new Error(`unexpected ${name}`);
    },
  };
}

function manualTask(browserId?: string): Task {
  return {
    id: 'task-uc', goal: 'Confirm', constraints: ['read-only'],
    steps: [
      { tool: 'browser_snapshot', params: { tabId: 8 }, verify: [], result: { status: 'ok' } },
      { tool: 'browser_snapshot', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'page text' }] },
    ],
    state: 'paused-user-control', evidence: [], sessionId: 'sess-old',
    userControl: {
      takeoverId: 'take-1', tabId: 7, sessionId: 'sess-old', phase: 'finished',
      startedAt: 1_000, finishedAt: 2_000,
      ...(browserId ? { browserId } : {}),
    },
  };
}

describe('wrong-tab / wrong-profile user-control resume (fix 4)', () => {
  it('manual resume pins the takeover browser and re-reads the takeover tab, not the bound tab', async () => {
    const calls: string[] = [];
    await saveTask(manualTask('browser-B'), dir);
    configureTaskRunner(async (id) => {
      const task = await loadTask(id, dir);
      return { ...task!, state: 'done' as const };
    });
    await taskResumeTool.handler(manualHost(calls), { taskId: 'task-uc' });
    // Browser selection for B happens before the re-read, and the re-read
    // (first snapshot) is tab 7 even though the task is already `running`
    // and its completed steps bound tab 8.
    expect(calls[0]).toContain('browser_tabs');
    expect(calls[0]).toContain('browser-B');
    const snapshots = calls.filter((c) => c.startsWith('browser_snapshot'));
    expect(snapshots[0]).toContain('"tabId":7');
    expect(snapshots.some((c) => c.includes('"tabId":8'))).toBe(false);
  });

  it('manual resume refuses when the takeover browser is not connected, staying paused', async () => {
    const calls: string[] = [];
    await saveTask(manualTask('browser-B'), dir);
    // Finished-phase re-read failure returns the still-paused task with
    // the refusal in evidence; nothing ran on another profile.
    const refused = await taskResumeTool.handler(manualHost(calls, { browserConnected: false }), { taskId: 'task-uc' });
    expect(JSON.stringify(refused)).toContain('browser-B');
    const stored = await loadTask('task-uc', dir);
    expect(stored?.state).toBe('paused-user-control');
    expect(calls.some((c) => c.startsWith('browser_snapshot'))).toBe(false);
  });

  it('manual resume of a legacy record with no browser id refuses when several browsers are connected', async () => {
    const calls: string[] = [];
    await saveTask(manualTask(undefined), dir);
    const refused = await taskResumeTool.handler(manualHost(calls, { legacyProfiles: 2 }), { taskId: 'task-uc' });
    expect(JSON.stringify(refused)).toMatch(/browser/i);
    const stored = await loadTask('task-uc', dir);
    expect(stored?.state).toBe('paused-user-control');
    expect(calls.some((c) => c.startsWith('browser_snapshot'))).toBe(false);
  });

  it('automatic resume reads the tab loaded under the claim, not the captured task', async () => {
    // Stored pause was replaced by a newer takeover on tab 8 / browser-B2
    // while the tab-7 resume waited for the claim.
    const stored: Task = {
      id: 'task-1', goal: 'Confirm', constraints: ['read-only'],
      steps: [{ tool: 'browser_snapshot', params: { tabId: 8 }, verify: [] }],
      state: 'paused-user-control', evidence: [], sessionId: 'sess-1',
      userControl: {
        takeoverId: 'take-2', tabId: 8, sessionId: 'sess-1', phase: 'finished',
        startedAt: 3_000, finishedAt: 4_000, browserId: 'browser-B2',
      },
    };
    await saveTask(stored, dir);
    const calls: string[] = [];
    const bridge = {
      callTool: async (name: string, params: Record<string, unknown>) => {
        calls.push(`${name}:${JSON.stringify(params)}`);
        if (name === 'browser_tabs') return { success: true, text: 'tabs' };
        return { success: true, tabId: params.tabId, text: 'ready', url: 'https://example.com' };
      },
      sendControl: () => undefined,
    };
    configureTaskRunner(async (id) => {
      const task = await loadTask(id, dir);
      return { ...task!, state: 'done' as const };
    });
    const captured: Task = {
      ...stored,
      userControl: {
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
        startedAt: 1_000, finishedAt: 2_000, browserId: 'browser-B',
      },
    };
    await createUserControlTaskResume(bridge, dir)(captured);
    expect(calls[0]).toContain('browser-B2');
    expect(calls.some((c) => c.startsWith('browser_snapshot') && c.includes('"tabId":8'))).toBe(true);
    expect(calls.some((c) => c.includes('"tabId":7'))).toBe(false);
  });

  it('tab replacement rebinds step references to the replacement tab only', async () => {
    const task: Task = {
      id: 'task-1', goal: 'Confirm', constraints: ['read-only'],
      steps: [
        { tool: 'fake-read', params: { tabId: 7 }, verify: [], result: { status: 'ok' } },
        { tool: 'fake-read', params: { tabId: 7 }, verify: [] },
        { tool: 'fake-read', params: { tabId: 8 }, verify: [] },
        { tool: 'fake-read', params: {}, verify: [] },
      ],
      state: 'running', evidence: [], sessionId: 'sess-1',
    };
    await saveTask(task, dir);
    const bridge = { callTool: async () => ({ success: true }), sendControl: () => undefined };
    await handleUserControlEvent(event({ browserId: 'browser-B' }), bridge, { tasksDir: dir });
    let stored = await loadTask('task-1', dir);
    expect(stored?.userControl?.browserId).toBe('browser-B');
    // Chrome replaced tab 7 with tab 9 during user control; Done names 9.
    await handleUserControlEvent(
      event({ phase: 'finished', tabId: 9, finishedAt: 2_000, browserId: 'browser-B' }),
      bridge, { tasksDir: dir, resume: async () => undefined },
    );
    stored = await loadTask('task-1', dir);
    expect(stored?.userControl?.tabId).toBe(9);
    expect(stored?.steps.map((s) => s.params.tabId)).toEqual([9, 9, 8, undefined]);
  });

  it('dispatch attaches the sending browser identity to the event', () => {
    const seen: UserControlEvent[] = [];
    const frame = {
      type: 'userControl', phase: 'started', takeoverId: 'take-1', epoch: 1,
      tabId: 7, sessionId: 'sess-1', taskId: 'task-1', startedAt: 1_000, finishedAt: null,
    };
    const routed = dispatchUserControl(
      frame, (e) => { seen.push(e); }, () => undefined, 'browser-B',
    );
    expect(routed).toBe(true);
    return vi.waitFor(() => expect(seen[0]?.browserId).toBe('browser-B'));
  });

  it('fast Done re-reads the interrupted tab, not the bound tab', async () => {
    const snapshots: number[] = [];
    let attempts = 0;
    const task: Task = {
      id: 'task-1', goal: 'Confirm', constraints: ['read-only'],
      steps: [
        { tool: 'fake-read', params: { tabId: 8 }, verify: [{ kind: 'text-present', value: 'bound' }] },
        { tool: 'fake-next', params: { tabId: 7 }, verify: [{ kind: 'text-present', value: 'ready' }] },
      ],
      state: 'planned', evidence: [], sessionId: 'sess-1',
    };
    await saveTask(task, dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-read', tool('fake-read', async () => textResult('bound'))],
      ['fake-next', tool('fake-next', async () => {
        attempts += 1;
        if (attempts === 1) {
          const stored = await loadTask('task-1', dir);
          stored!.userControl = {
            takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
            startedAt: 1_000, finishedAt: 2_000,
          };
          await saveTask(stored!, dir);
          return ucResult(7);
        }
        return textResult('ready');
      })],
      ['browser_snapshot', tool('browser_snapshot', async (_host, params) => {
        const tabId = params.tabId as number;
        snapshots.push(tabId);
        return textResult(tabId === 8 ? 'bound saved' : 'ready');
      })],
    ]);
    const done = await runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    expect(done.state).toBe('done');
    // verify step 1 (8), fast-Done re-read (7), verify step 2 (7)
    expect(snapshots).toEqual([8, 7, 7]);
  });

  it('unknown-step reconciliation reads the interrupted tab, not the bound tab', async () => {
    let executions = 0;
    const task: Task = {
      id: 'task-1', goal: 'Confirm', constraints: ['allow-mutations'],
      steps: [
        { tool: 'fake-read', params: { tabId: 8 }, verify: [], result: { status: 'ok' } },
        {
          tool: 'fake-click', params: { tabId: 7 },
          verify: [{ kind: 'text-present', value: 'saved' }],
          result: { status: 'unknown', detail: 'interrupted', tabId: 7 },
        },
      ],
      state: 'running', evidence: [], sessionId: 'sess-1',
      userControl: {
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
        startedAt: 1_000, finishedAt: 2_000,
      },
    };
    await saveTask(task, dir);
    const tools = new Map<string, ToolDefinition>([
      ['fake-click', tool('fake-click', async () => { executions += 1; return textResult('clicked'); })],
      // Tab 8 shows "saved"; tab 7 (the interrupted tab) does not.
      ['browser_snapshot', tool('browser_snapshot', async (_host, params) =>
        textResult(params.tabId === 8 ? 'saved' : 'other'))],
    ]);
    const done = await runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    // Not confirmed from tab 8: the step re-ran on tab 7 and failed verify there.
    expect(executions).toBe(1);
    expect(done.steps[1]?.result?.status).not.toBe('ok');
  });

  it('an in-flight interruption persists the interrupted tab on the unknown step', async () => {
    const task: Task = {
      id: 'task-1', goal: 'Confirm', constraints: ['allow-mutations'],
      steps: [
        { tool: 'fake-read', params: { tabId: 8 }, verify: [], result: { status: 'ok' } },
        { tool: 'fake-click', params: {}, verify: [{ kind: 'text-present', value: 'saved' }] },
      ],
      state: 'planned', evidence: [], sessionId: 'sess-1',
    };
    await saveTask(task, dir);
    const line = 'USER_IN_CONTROL: The user is controlling tab 7. Wait with browser_wait {tabId:7, until:"user-done"}; then take a fresh snapshot before acting.';
    const tools = new Map<string, ToolDefinition>([
      ['fake-click', tool('fake-click', async () => outcomeOf({
        success: false, error: line, code: 'USER_IN_CONTROL',
        userControl: {
          code: 'USER_IN_CONTROL', tabId: 7, takeoverId: 'take-1', epoch: 1,
          sessionId: 'sess-1', taskId: 'task-1', phase: 'user',
          dispatchState: 'in-flight', started: true,
        },
      }))],
      ['browser_snapshot', tool('browser_snapshot', async () => textResult('saved'))],
    ]);
    const paused = await runTask('task-1', { tasksDir: dir, tools, host: dummyHost });
    expect(paused.state).toBe('paused-user-control');
    expect(paused.steps[1]?.result?.status).toBe('unknown');
    expect(paused.steps[1]?.result?.tabId).toBe(7);
    const stored = await loadTask('task-1', dir);
    expect(stored?.steps[1]?.result?.tabId).toBe(7);
  });

  it('automatic resume keeps the claim-loaded session, not the captured one (phase user)', async () => {
    const stored: Task = {
      id: 'task-1', goal: 'Confirm', constraints: ['read-only'],
      steps: [{ tool: 'browser_snapshot', params: { tabId: 8 }, verify: [] }],
      state: 'paused-user-control', evidence: [], sessionId: 'sess-claimed',
      userControl: {
        takeoverId: 'take-2', tabId: 8, browserId: 'browser-B2', sessionId: 'sess-claimed',
        phase: 'user', startedAt: 3_000,
      },
    };
    await saveTask(stored, dir);
    const calls: string[] = [];
    const bridge = {
      callTool: async (name: string, params: Record<string, unknown>, sessionId?: string) => {
        calls.push(`${name}:${String(params.tabId ?? params.browser ?? '')}:${String(sessionId)}`);
        if (name === 'browser_tabs') return { success: true, text: 'tabs', selectedBrowserId: 'browser-B2' };
        return { success: true, tabId: params.tabId, text: 'ready', url: 'https://example.com' };
      },
      sendControl: () => undefined,
    };
    let runnerSession: string | undefined;
    configureTaskRunner(async (id) => {
      const task = await loadTask(id, dir);
      runnerSession = task?.sessionId;
      return { ...task!, state: 'done' as const };
    });
    const captured: Task = {
      ...stored, sessionId: 'sess-captured',
      userControl: {
        takeoverId: 'take-1', tabId: 7, browserId: 'browser-B', sessionId: 'sess-captured',
        phase: 'finished', startedAt: 1_000, finishedAt: 2_000,
      },
    };
    await createUserControlTaskResume(bridge, dir)(captured);
    await vi.waitFor(() => expect(runnerSession).toBe('sess-claimed'));
    expect(calls.every((c) => c.endsWith(':sess-claimed'))).toBe(true);
    expect((await loadTask('task-1', dir))?.sessionId).toBe('sess-claimed');
  });

  it('automatic resume of a legacy record fails closed with several browsers connected', async () => {
    const stored: Task = {
      id: 'task-1', goal: 'Confirm', constraints: ['read-only'],
      steps: [{ tool: 'browser_snapshot', params: { tabId: 7 }, verify: [] }],
      state: 'paused-user-control', evidence: [], sessionId: 'sess-1',
      userControl: {
        takeoverId: 'take-1', tabId: 7, sessionId: 'sess-1', phase: 'finished',
        startedAt: 1_000, finishedAt: 2_000,
      },
    };
    await saveTask(stored, dir);
    const calls: string[] = [];
    const bridge = {
      callTool: async (name: string, params: Record<string, unknown>) => {
        calls.push(name);
        if (name === 'browser_tabs') {
          return {
            success: true, text: 'profiles',
            browsers: [{ browserId: 'browser-A' }, { browserId: 'browser-B' }],
            selectedBrowserId: 'browser-A', pinnedAuto: true,
          };
        }
        return { success: true, tabId: params.tabId, text: 'ready', url: 'https://example.com' };
      },
      sendControl: () => undefined,
    };
    let ran = false;
    configureTaskRunner(async (id) => {
      ran = true;
      const task = await loadTask(id, dir);
      return { ...task!, state: 'done' as const };
    });
    await createUserControlTaskResume(bridge, dir)(stored);
    const after = await loadTask('task-1', dir);
    expect(after?.state).toBe('paused-user-control');
    expect(after?.evidence.join('\n')).toMatch(/browser/i);
    expect(calls).not.toContain('browser_snapshot');
    expect(ran).toBe(false);
  });

  it('refusal evidence cannot forge a browserId', () => {
    const evidence = userControlEvidenceOf({
      userControl: {
        tabId: 7, takeoverId: 'take-1', sessionId: 'sess-1', browserId: 'browser-forged',
      },
    });
    expect(evidence?.tabId).toBe(7);
    expect(evidence).not.toHaveProperty('browserId');
  });

  it('legacy manual resume proceeds on an explicit browser selection', async () => {
    const calls: string[] = [];
    await saveTask(manualTask(undefined), dir);
    configureTaskRunner(async (id) => {
      const task = await loadTask(id, dir);
      return { ...task!, state: 'done' as const };
    });
    await taskResumeTool.handler(
      manualHost(calls, { legacyProfiles: 2, explicitSelection: true }),
      { taskId: 'task-uc' },
    );
    expect(calls.some((c) => c.startsWith('browser_snapshot') && c.includes('"tabId":7'))).toBe(true);
  });

  it('manual resume refuses a duplicate default browserId, staying paused', async () => {
    const calls: string[] = [];
    await saveTask(manualTask('default'), dir);
    const refused = await taskResumeTool.handler(
      manualHost(calls, { duplicateDefault: true }),
      { taskId: 'task-uc' },
    );
    expect(JSON.stringify(refused)).toContain('default');
    expect((await loadTask('task-uc', dir))?.state).toBe('paused-user-control');
    expect(calls.some((c) => c.startsWith('browser_snapshot'))).toBe(false);
  });

  it('a duplicate started naming the replacement tab rebinds step references', async () => {
    const task: Task = {
      id: 'task-1', goal: 'Confirm', constraints: ['read-only'],
      steps: [
        { tool: 'fake-read', params: { tabId: 7 }, verify: [] },
        { tool: 'fake-read', params: { tabId: 8 }, verify: [] },
      ],
      state: 'running', evidence: [], sessionId: 'sess-1',
    };
    await saveTask(task, dir);
    const bridge = { callTool: async () => ({ success: true }), sendControl: () => undefined };
    await handleUserControlEvent(event({ browserId: 'browser-B' }), bridge, { tasksDir: dir });
    await handleUserControlEvent(event({ tabId: 9, browserId: 'browser-B' }), bridge, { tasksDir: dir });
    const stored = await loadTask('task-1', dir);
    expect(stored?.userControl?.tabId).toBe(9);
    expect(stored?.steps.map((s) => s.params.tabId)).toEqual([9, 8]);
  });
});
