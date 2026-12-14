import { z } from 'zod';
import type { ToolDefinition, ToolHost, ToolResult } from './types.js';
import { tabIdParam, targetParam, forwardHandler, failureResult, rawResultOf, textResult, withSameRaw } from './types.js';
import { STABLE_WAIT_DEFAULT_MS, waitUntilStable } from './page-stability.js';
import { ERROR_CODES, formatError } from '../core/error-codes.js';

const forwardWait = forwardHandler('browser_wait');

/**
 * browser_wait {until:'user-done'}: wait for the user to hand the tab back.
 *
 * The extension owns the wait (it resolves from control state, no page read,
 * so the gate exempts it) and answers done / still-waiting as a success —
 * still-waiting at the timeout is not a failure, the agent calls again. The
 * instruction line is guaranteed here rather than trusted to the reply text,
 * so the agent always reads what to do next.
 */
const waitUserDone = async (host: ToolHost, params: Record<string, unknown>): Promise<ToolResult> => {
  const result = await forwardWait(host, params);
  if (result.isError) return result;
  const raw = rawResultOf(result);
  const control = raw?.userControl;
  if (!control || typeof control !== 'object') return result;
  const tabId = params.tabId as number;
  const done = (control as Record<string, unknown>).done === true;
  const instruction = done
    ? 'take a fresh snapshot before acting'
    : `still waiting: the user is controlling tab ${tabId}; call browser_wait {tabId:${tabId}, until:"user-done"} again`;
  const text = result.content.find((item) => item.type === 'text');
  if (text && text.type === 'text' && text.text.includes(done ? 'fresh snapshot' : 'still waiting')) return result;
  const content = result.content.map((item) =>
    item.type === 'text' ? { ...item, text: `${item.text}\n${instruction}` } : item);
  return withSameRaw(result, { ...result, content });
};

/**
 * browser_wait {until:'stable'}: wait until the page stops changing. Its
 * rendered text is fingerprinted every 100 ms, and two identical readings
 * mean the page settled — what an agent needs after an action that redraws
 * the page in place, before reading the new state.
 */
const handler = async (host: ToolHost, params: Record<string, unknown>): Promise<ToolResult> => {
  if (params.until === 'user-done') return waitUserDone(host, params);
  if (params.until !== 'stable') return forwardWait(host, params);
  const tabId = params.tabId as number;
  const timeout = typeof params.timeout === 'number' ? params.timeout : STABLE_WAIT_DEFAULT_MS;
  const outcome = await waitUntilStable(host, tabId, timeout);
  if (outcome.settled) return textResult(`page settled after ${outcome.waitedMs} ms`);
  if (outcome.reason === 'user-control') {
    // The fingerprint reads are gated while the user controls the tab: that
    // is USER_IN_CONTROL with its wait flow, never a settle TIMEOUT.
    return failureResult(outcome.error ?? formatError(ERROR_CODES.USER_IN_CONTROL,
      `The user is controlling tab ${tabId}. Wait with browser_wait {tabId:${tabId}, until:"user-done"}; then take a fresh snapshot before acting.`));
  }
  if (outcome.reason === 'unreadable') {
    return failureResult(formatError(ERROR_CODES.TIMEOUT, `the page could not be read after ${outcome.waitedMs} ms; it never settled within ${timeout} ms.`));
  }
  return failureResult(formatError(ERROR_CODES.TIMEOUT, `the page was still changing after ${outcome.waitedMs} ms; it never settled within ${timeout} ms.`));
};
(handler as { toolName?: string }).toolName = 'browser_wait';

export const waitTool: ToolDefinition = {
  name: 'browser_wait',
  summary: 'Wait for an element, a URL, a delay, the page to settle, or the user to finish',
  description: 'Wait for target (gone:true = hidden), URL (substring/glob), ms, until stable/user-done (still waiting = call again). Fails TIMEOUT.',
  inputSchema: z.object({
    tabId: tabIdParam,
    target: targetParam.optional(),
    gone: z.boolean().optional(),
    url: z.string().optional(),
    ms: z.number().int().min(0).max(50_000).optional(),
    until: z.enum(['stable', 'user-done']).optional().describe('Page settles / user returns control'),
    timeout: z.number().int().min(1).max(50_000).optional(),
  }).strict().superRefine((params, ctx) => {
    const given = [params.target, params.url, params.ms, params.until].filter((v) => v !== undefined).length;
    if (given !== 1) {
      ctx.addIssue({ code: 'custom', path: ['target'], message: 'Give exactly one of target, url, ms or until' });
    }
  }),
  // Playwright's browser_wait_for names (text, textGone, time in seconds) and a bare selector.
  normalize: (params) => {
    const out = { ...params };
    const notes: string[] = [];
    if (out.target === undefined) {
      const [key] = ['text', 'textGone', 'selector'].filter((name) => typeof out[name] === 'string');
      if (key) {
        out.target = key === 'selector' ? out[key] : `text=${String(out[key])}`;
        delete out[key];
        if (key === 'textGone') out.gone = true;
        notes.push(`note: ${key} is read as target "${String(out.target)}"${key === 'textGone' ? ' with gone: true' : ''}`);
      }
    }
    if (out.ms === undefined && typeof out.time === 'number') {
      out.ms = Math.round(out.time * 1000);
      delete out.time;
      // A delay must fit the timeout (10 s by default): a longer one asks for that much.
      if (out.timeout === undefined && (out.ms as number) > 10_000) out.timeout = out.ms;
      notes.push(`note: time is read as ms: ${String(out.ms)} (seconds to ms)`);
    }
    return { params: out, notes };
  },
  // Waits can run up to the 50 s cap, so the transport must outlive it.
  timeoutMs: 55_000,
  handler,
};
