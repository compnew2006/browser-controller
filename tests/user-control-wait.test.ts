import { describe, expect, it, vi } from 'vitest';
import { waitTool } from '../mcp-server/src/tools/wait.js';
import type { ToolHost } from '../mcp-server/src/tools/types.js';

const GATE_LINE =
  'USER_IN_CONTROL: The user is controlling tab 7. Wait with browser_wait {tabId:7, until:"user-done"}; then take a fresh snapshot before acting.';

function hostReturning(raw: unknown): { host: ToolHost; calls: Array<[string, Record<string, unknown>]> } {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const host: ToolHost = {
    callTool: async (tool, params) => {
      calls.push([tool, params]);
      return raw;
    },
  };
  return { host, calls };
}

const textOf = (result: { content: Array<{ type: string; text?: string }> }): string =>
  result.content.map((item) => item.text ?? '').join('\n');

describe('browser_wait until:"user-done" schema', () => {
  it('accepts stable and user-done, caps timeout at 50,000, and rejects anything else', () => {
    expect(waitTool.inputSchema.safeParse({ tabId: 7, until: 'stable' }).success).toBe(true);
    expect(waitTool.inputSchema.safeParse({ tabId: 7, until: 'user-done', timeout: 50_000 }).success).toBe(true);
    expect(waitTool.inputSchema.safeParse({ tabId: 7, until: 'user-done', timeout: 50_001 }).success).toBe(false);
    expect(waitTool.inputSchema.safeParse({ tabId: 7, until: 'done' }).success).toBe(false);
    expect(waitTool.inputSchema.safeParse({ tabId: 7, until: 'user-done', target: 'text=Hi' }).success).toBe(false);
  });

  it('names user-done and the call-again rule in the description agents pay for', () => {
    expect(waitTool.description).toContain('user-done');
    expect(waitTool.description).toMatch(/call again/);
  });
});

describe('browser_wait until:"user-done" forwarding', () => {
  it('forwards to the extension and reports done with the fresh-snapshot instruction', async () => {
    const { host, calls } = hostReturning({
      success: true,
      text: 'ok after 12 ms\nuser control finished on tab 7; take a fresh snapshot before acting',
      elapsed: 12,
      userControl: { done: true, reason: 'finished', takeoverId: 't-1', epoch: 3, tabId: 7 },
    });
    const result = await waitTool.handler(host, { tabId: 7, until: 'user-done', timeout: 5_000 });
    expect(calls).toEqual([['browser_wait', { tabId: 7, until: 'user-done', timeout: 5_000 }]]);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('fresh snapshot');
  });

  it('still-waiting is a successful result instructing the agent to call again', async () => {
    const { host } = hostReturning({
      success: true,
      text: 'still waiting: the user is controlling tab 7; call browser_wait {tabId:7, until:"user-done"} again',
      elapsed: 5_000,
      userControl: { done: false, timedOut: true, takeoverId: 't-1', epoch: 3, tabId: 7, phase: 'user' },
    });
    const result = await waitTool.handler(host, { tabId: 7, until: 'user-done', timeout: 5_000 });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('still waiting');
    expect(textOf(result)).toMatch(/call browser_wait .* again/);
  });

  it('guarantees the instruction even when the extension text omits it', async () => {
    const still = hostReturning({
      success: true, text: 'ok', userControl: { done: false, timedOut: true, takeoverId: 't-1', epoch: 3, tabId: 7, phase: 'user' },
    });
    const stillResult = await waitTool.handler(still.host, { tabId: 7, until: 'user-done' });
    expect(stillResult.isError).toBeUndefined();
    expect(textOf(stillResult)).toContain('still waiting');
    expect(textOf(stillResult)).toContain('call browser_wait {tabId:7, until:"user-done"} again');

    const done = hostReturning({
      success: true, text: 'ok', userControl: { done: true, reason: 'finished', takeoverId: 't-1', epoch: 3, tabId: 7 },
    });
    const doneResult = await waitTool.handler(done.host, { tabId: 7, until: 'user-done' });
    expect(doneResult.isError).toBeUndefined();
    expect(textOf(doneResult)).toContain('take a fresh snapshot before acting');
  });

  it('surfaces a gated refusal (another session) as the coded failure, not a wait result', async () => {
    const host: ToolHost = {
      callTool: async () => {
        const err = new Error('TAB_LOCKED: tab 7 is locked to another session') as Error & { result?: unknown };
        err.result = { success: false, error: 'TAB_LOCKED: tab 7 is locked to another session' };
        throw err;
      },
    };
    const result = await waitTool.handler(host, { tabId: 7, until: 'user-done' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('TAB_LOCKED');
  });
});

describe('browser_wait until:"stable" during user control', () => {
  it('maps a gated fingerprint read (in-band failure) to USER_IN_CONTROL, not TIMEOUT, and stops at once', async () => {
    const { host, calls } = hostReturning({
      success: false,
      error: GATE_LINE,
      result: { success: false, error: GATE_LINE, code: 'USER_IN_CONTROL', userControl: { tabId: 7, takeoverId: 't-1' } },
    });
    const result = await waitTool.handler(host, { tabId: 7, until: 'stable', timeout: 5_000 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(GATE_LINE);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('browser_evaluate');
  });

  it('maps a gated fingerprint read (thrown with payload) to USER_IN_CONTROL, not TIMEOUT', async () => {
    const callTool = vi.fn(async () => {
      const err = new Error(GATE_LINE) as Error & { result?: unknown };
      err.result = { success: false, error: GATE_LINE, code: 'USER_IN_CONTROL', userControl: { tabId: 7, takeoverId: 't-1' } };
      throw err;
    });
    const result = await waitTool.handler({ callTool }, { tabId: 7, until: 'stable', timeout: 5_000 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(GATE_LINE);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it('still settles normally when the page can be read', async () => {
    const { host } = hostReturning({ success: true, result: '10:42', text: '10:42' });
    const result = await waitTool.handler(host, { tabId: 7, until: 'stable', timeout: 5_000 });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toMatch(/^page settled after \d+ ms$/);
  });
});
