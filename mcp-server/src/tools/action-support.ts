import { z } from 'zod';
import { failureResult, rawResultOf } from './types.js';
import type { ToolHost, ToolResult } from './types.js';
import { waitForPageToSettle } from './page-stability.js';
import { ERROR_CODES, formatError } from '../core/error-codes.js';

export type SafetyAction = 'allow' | 'ask' | 'block';

export interface SafetySettings {
  enabled: boolean;
  defaultAction: SafetyAction;
  siteRules: Array<{ site: string; action: SafetyAction }>;
}

interface SafetyController {
  /** `message`, when set, is the whole prompt text; the safety gate leaves it unset and the controller words the prompt itself. */
  confirm(details: { categories: string[]; site: string; tool: string; target?: string; message?: string }): Promise<'approved' | 'declined' | 'unavailable'>;
}

/** Results refused by the safety gate: nothing was dispatched, so the action wrapper gives them a not_dispatched receipt. */
const gateRefusals = new WeakSet<ToolResult>();

function refuse(message: string): ToolResult {
  const result = failureResult(message);
  gateRefusals.add(result);
  return result;
}

const settingsByHost = new WeakMap<ToolHost, SafetySettings>();
const controllerByHost = new WeakMap<ToolHost, SafetyController>();

export function attachSafetyController(host: ToolHost, controller: SafetyController): void {
  controllerByHost.set(host, controller);
  settingsByHost.set(host, { enabled: false, defaultAction: 'ask', siteRules: [] });
}

/**
 * Ask the owner, through the client's form elicitation, with a prompt the caller built from fixed words
 * and values it verified. Any failure to ask counts as `unavailable`, so nothing proceeds on a guess.
 */
/**
 * 'unavailable' only when this client cannot ask at all. A prompt that was shown but failed or timed out is
 * 'unanswered', so callers count it like a decline.
 */
export async function requestOwnerConfirmation(
  host: ToolHost,
  tool: string,
  message: string,
): Promise<'approved' | 'declined' | 'unanswered' | 'unavailable'> {
  const controller = controllerByHost.get(host);
  if (!controller) return 'unavailable';
  try {
    return await controller.confirm({ categories: [], site: '', tool, message });
  } catch {
    return 'unanswered';
  }
}

export function setSafetySettings(host: ToolHost, settings: SafetySettings): void {
  settingsByHost.set(host, {
    ...settings,
    siteRules: settings.siteRules.map((rule) => ({ ...rule, site: rule.site.toLowerCase() })),
  });
}

export function getSafetySettings(host: ToolHost): SafetySettings {
  const settings = settingsByHost.get(host);
  return settings ? { ...settings, siteRules: settings.siteRules.map((rule) => ({ ...rule })) }
    : { enabled: false, defaultAction: 'ask', siteRules: [] };
}

function classificationParams(tool: string, params: Record<string, unknown>): Record<string, unknown> {
  const common: Record<string, unknown> = { tabId: params.tabId, action: tool };
  if (params.target !== undefined) common.target = params.target;
  if (tool === 'browser_click' && params.dragTo !== undefined) common.dragTo = params.dragTo;
  if (tool === 'browser_click' && params.hover === true) common.hover = true;
  if (tool === 'browser_type') {
    if (params.submit === true) common.submit = true;
    if (typeof params.key === 'string') common.key = params.key;
  }
  if (tool === 'browser_fill' && Array.isArray(params.fields)) {
    common.fields = params.fields.map((field) => ({ target: (field as { target?: unknown })?.target }));
  }
  return common;
}

function targetSummary(value: unknown): string | undefined {
  if (typeof value === 'string') return value.slice(0, 160);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const target = value as { role?: unknown; name?: unknown; nth?: unknown };
  if (typeof target.role !== 'string' || typeof target.name !== 'string') return undefined;
  const nth = Number.isSafeInteger(target.nth) && (target.nth as number) >= 0 ? ` nth=${target.nth}` : '';
  return `role=${target.role} name=${JSON.stringify(target.name)}${nth}`.slice(0, 160);
}

interface Classification {
  site: string;
  categories: string[];
  fingerprints: string[];
}

async function classify(host: ToolHost, tool: string, params: Record<string, unknown>): Promise<Classification> {
  // Page JS cannot be classified. Ask the classifier for the tab's host only (the extension probes no
  // element for browser_evaluate), and treat every evaluate as one category: the site's effective action.
  const evaluating = tool === 'browser_evaluate';
  const raw = await host.callTool('browser_classify_action', evaluating ? { tabId: params.tabId, action: 'browser_evaluate' } : classificationParams(tool, params)) as Record<string, unknown>;
  if (raw?.success !== true || typeof raw.site !== 'string' || !Array.isArray(raw.categories)) {
    throw new Error(typeof raw?.error === 'string' ? raw.error : 'classifier returned an invalid result');
  }
  const fingerprints = evaluating ? [] : Array.isArray(raw.fingerprints) ? raw.fingerprints.filter((value): value is string => typeof value === 'string') : [];
  return {
    site: raw.site.toLowerCase(),
    categories: evaluating ? ['evaluate'] : raw.categories.filter((value): value is string => typeof value === 'string'),
    fingerprints,
  };
}

/** The outcome of a safety run: a refusal, or the fingerprints of the final classification (absent when none ran). */
export interface SafetyOutcome {
  refusal: ToolResult | null;
  expectFingerprints?: string[];
}

/**
 * Run before dispatch. The classifier receives targets and action kinds only, never field values.
 * `expectFingerprints` (internal wire field, never in a tool schema) is set only when a classification
 * ran for a tool that acts on page elements; the extension compares it again when input is about to be sent.
 */
export async function runActionSafety(
  host: ToolHost,
  tool: string,
  params: Record<string, unknown>,
): Promise<SafetyOutcome> {
  const settings = getSafetySettings(host);
  if (!settings.enabled || (tool === 'browser_click' && params.hover === true)) return { refusal: null };

  let classification: Classification;
  try {
    classification = await classify(host, tool, params);
  } catch (error) {
    return { refusal: refuse(formatError(ERROR_CODES.SAFETY_CHECK_FAILED, `${error instanceof Error ? error.message : String(error)}; no action was dispatched.`)) };
  }
  // Page JS has no element to compare: evaluate is gated by the site rule alone.
  const wire = (fingerprints: string[]): SafetyOutcome => ({ refusal: null, ...(tool === 'browser_evaluate' ? {} : { expectFingerprints: fingerprints }) });
  if (classification.categories.length === 0) return wire(classification.fingerprints);

  const rule = settings.siteRules.find((item) => item.site === classification.site);
  const decision = rule?.action ?? settings.defaultAction;
  if (decision === 'allow') return wire(classification.fingerprints);
  if (decision === 'block') {
    return { refusal: refuse(formatError(ERROR_CODES.ACTION_BLOCKED, `safety policy blocks ${classification.categories.join(', ')} on ${classification.site}; no action was dispatched.`)) };
  }

  const controller = controllerByHost.get(host);
  if (!controller) return { refusal: refuse(formatError(ERROR_CODES.CLIENT_CONFIRMATION_UNAVAILABLE, 'no confirmation channel is available; no action was dispatched.')) };
  let confirmation: 'approved' | 'declined' | 'unavailable';
  try {
    const fillTargets = tool === 'browser_fill' && Array.isArray(params.fields)
      ? params.fields.map((field) => targetSummary((field as { target?: unknown })?.target)).filter((value): value is string => value !== undefined).join(', ')
      : undefined;
    const requestedTarget = targetSummary(params.target);
    confirmation = await controller.confirm({
      categories: classification.categories,
      site: classification.site,
      tool,
      ...(requestedTarget ? { target: requestedTarget }
        : fillTargets ? { target: fillTargets.slice(0, 160) } : {}),
    });
  } catch {
    confirmation = 'unavailable';
  }
  if (confirmation === 'unavailable') {
    return { refusal: refuse(formatError(ERROR_CODES.CLIENT_CONFIRMATION_UNAVAILABLE, 'this MCP client cannot ask for confirmation; no action was dispatched.')) };
  }
  if (confirmation !== 'approved') {
    return { refusal: refuse(formatError(ERROR_CODES.ACTION_NOT_CONFIRMED, `${classification.categories.join(', ')} on ${classification.site} was declined or dismissed; no action was dispatched.`)) };
  }

  // A page can change while the confirmation UI is open. Recheck the category and
  // host immediately before dispatch, and refuse if the requested action changed.
  try {
    const current = await classify(host, tool, params);
    const before = [...classification.categories].sort().join(',');
    const after = [...current.categories].sort().join(',');
    if (current.site !== classification.site || after !== before || current.fingerprints.length !== classification.fingerprints.length || current.fingerprints.some((value, i) => value !== classification.fingerprints[i])) {
      return { refusal: refuse(formatError(ERROR_CODES.SAFETY_TARGET_CHANGED, 'the page action changed while confirmation was open; no action was dispatched. Review the page and try again.')) };
    }
    return wire(current.fingerprints);
  } catch (error) {
    return { refusal: refuse(formatError(ERROR_CODES.SAFETY_CHECK_FAILED, `${error instanceof Error ? error.message : String(error)}; no action was dispatched.`)) };
  }
}

/** Run before dispatch; a refusal, or null to go on. Callers that dispatch use runActionSafety to also get the fingerprints. */
export async function enforceActionSafety(
  host: ToolHost,
  tool: string,
  params: Record<string, unknown>,
): Promise<ToolResult | null> {
  return (await runActionSafety(host, tool, params)).refusal;
}

/** Params for dispatch: an agent-supplied expectFingerprints is dropped, then the gate's own value (if any) is set. */
export function withExpectedFingerprints(params: Record<string, unknown>, outcome: SafetyOutcome): Record<string, unknown> {
  const { expectFingerprints: _supplied, ...rest } = params;
  return outcome.expectFingerprints ? { ...rest, expectFingerprints: outcome.expectFingerprints } : rest;
}

export const actionOptionsShape = {
  observe: z.enum(['diff']).optional(),
  // Short on purpose: this shape is published in three tools of tools/list,
  // and the budget there is a hard contract (see docs/audit/09, F8-8:
  // trim, not raise).
  settle: z.enum(['fast', 'full', 'none']).optional().describe('Settle: fast/full/none'),
  // The gesture result, shortened to its first line. Optional: without it the
  // answer keeps every line it has today. The extension may still add a safety
  // line after it (an open dialog, an intercepted file chooser).
  brief: z.boolean().optional().describe('Brief: first line only'),
  expect: z.object({
    urlIncludes: z.string().optional(),
    textIncludes: z.string().optional(),
  }).strict().optional(),
};

interface Snapshot {
  text: string;
  url?: string;
  truncated: boolean;
}

async function snapshot(host: ToolHost, tabId: number): Promise<Snapshot> {
  const raw = await host.callTool('browser_snapshot', { tabId, maxChars: 50_000 }) as Record<string, unknown>;
  if (raw?.success !== true || typeof raw.text !== 'string') {
    throw new Error(typeof raw?.error === 'string' ? raw.error : 'browser_snapshot did not return page text');
  }
  return {
    text: raw.text,
    ...(typeof raw.url === 'string' ? { url: raw.url } : {}),
    truncated: raw.truncated === true,
  };
}

/** One snapshot, or undefined when the page cannot be read. */
async function takeSnapshot(host: ToolHost, tabId: number): Promise<Snapshot | undefined> {
  try {
    return await snapshot(host, tabId);
  } catch {
    return undefined;
  }
}

/**
 * How long an expectation is polled before it is reported as unmet, and how
 * often it is re-read. A page that changes a moment after the action (a late
 * navigation, an SPA re-render) must not fail an action that did work.
 */
const EXPECT_POLL_MS = 1_500;
const EXPECT_POLL_STEP_MS = 100;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The expectation's checks against one snapshot; empty when there is no expectation. */
function expectChecks(after: Snapshot | undefined, wanted: { urlIncludes?: string; textIncludes?: string } | undefined): Record<string, boolean> {
  const checks: Record<string, boolean> = {};
  if (after && wanted?.urlIncludes !== undefined) checks.urlIncludes = !!after.url?.includes(wanted.urlIncludes);
  if (after && wanted?.textIncludes !== undefined) checks.textIncludes = after.text.includes(wanted.textIncludes);
  return checks;
}

/** Whether one snapshot already satisfies the expectation. */
function expectChecksPass(after: Snapshot, wanted: { urlIncludes?: string; textIncludes?: string }): boolean {
  return Object.values(expectChecks(after, wanted)).every(Boolean);
}

/** The first CODE: of a result's text, or undefined. */
function codeOf(result: ToolResult): string | undefined {
  const item = result.content.find((part) => part.type === 'text');
  if (item?.type !== 'text') return undefined;
  return /^([A-Z][A-Z0-9_]+):/.exec(item.text.split('\n', 1)[0])?.[1];
}

/** Add a way out to a refusal, so it reads as a direction and not as a wall. */
function withHint(result: ToolResult, code: string, hint: string): ToolResult {
  if (codeOf(result) !== code) return result;
  return {
    ...result,
    content: result.content.map((part) => (part.type === 'text' ? { ...part, text: `${part.text}\n${hint}` } : part)),
  };
}

function diff(before: Snapshot, after: Snapshot): Record<string, unknown> {
  const oldLines = before.text.split('\n').filter(Boolean);
  const newLines = after.text.split('\n').filter(Boolean);
  const oldSet = new Set(oldLines);
  const newSet = new Set(newLines);
  const added = newLines.filter((line) => !oldSet.has(line));
  const removed = oldLines.filter((line) => !newSet.has(line));
  return {
    added: added.slice(0, 20).map((line) => line.slice(0, 300)),
    removed: removed.slice(0, 20).map((line) => line.slice(0, 300)),
    truncated: before.truncated || after.truncated || added.length > 20 || removed.length > 20,
  };
}

export function summaryOf(result: ToolResult): string {
  const item = result.content.find((part) => part.type === 'text');
  if (!result.isError) return 'completed';
  const firstLine = item?.type === 'text' ? item.text.split('\n', 1)[0] : '';
  const code = /^([A-Z][A-Z0-9_]+):/.exec(firstLine)?.[1];
  return code ? `failed (${code})` : 'failed';
}

export function withReceipt(result: ToolResult, tool: string, receipt: Record<string, unknown>, success: boolean): ToolResult {
  return {
    ...result,
    structuredContent: { success, receipt: { tool, ...receipt } },
  };
}

/** Observe only whether a caller-specified element is visible; never return its content. */
async function rejectionVisibility(host: ToolHost, tabId: number, target: unknown): Promise<'absent' | 'visible' | 'unknown'> {
  const wait = async (gone: boolean): Promise<boolean> => {
    try {
      const result = await host.callTool('browser_wait', { tabId, target, gone, timeout: 250 });
      return !!result && typeof result === 'object' && (result as Record<string, unknown>).success === true;
    } catch { return false; }
  };
  if (await wait(true)) return 'absent';
  if (await wait(false)) return 'visible';
  return 'unknown';
}

/** Preserve the legacy text content while adding a safe, machine-readable action receipt. */
export function actionHandler(
  tool: string,
  handler: (host: ToolHost, params: Record<string, unknown>) => Promise<ToolResult>,
  options: { safety?: boolean } = {},
) {
  const wrapped = async (host: ToolHost, params: Record<string, unknown>): Promise<ToolResult> => {
    const { expect, observe, rejectTarget, ...actionParams } = params;
    const tabId = actionParams.tabId as number;
    const wantsObservation = observe === 'diff';
    const wanted = expect as { urlIncludes?: string; textIncludes?: string } | undefined;
    let before: Snapshot | undefined;

    const expectedValues = wanted ? [wanted.urlIncludes, wanted.textIncludes].filter((value): value is string => value !== undefined) : [];
    if (wanted && (expectedValues.length === 0 || expectedValues.some((value) => value.length === 0))) {
      const failed = failureResult(formatError(ERROR_CODES.INVALID_ARGUMENT, 'expect needs a non-empty urlIncludes or textIncludes value'));
      return withReceipt(failed, tool, { status: 'not_dispatched', reason: 'invalid_expectation' }, false);
    }

    if (wantsObservation) {
      try {
        before = await snapshot(host, tabId);
      } catch (error) {
        const failed = failureResult(formatError(ERROR_CODES.OBSERVATION_FAILED, `${error instanceof Error ? error.message : String(error)}; no action was dispatched.`));
        return withReceipt(failed, tool, { status: 'not_dispatched', reason: 'before_snapshot_failed' }, false);
      }
    }

    // safety:false means the handler runs the gate itself (browser_fill); it still must not see a supplied fingerprint list.
    const gate: SafetyOutcome = options.safety === false ? { refusal: null } : await runActionSafety(host, tool, actionParams);
    const blocked = gate.refusal;
    if (blocked) {
      return withReceipt(blocked, tool, { status: 'not_dispatched', summary: summaryOf(blocked) }, false);
    }
    const dispatchParams = withExpectedFingerprints(actionParams, gate);
    // This optional observation happens only after the safety gate. A target
    // already present is never attributed to the upcoming click.
    const rejectionBefore = tool === 'browser_click' && rejectTarget !== undefined
      ? await rejectionVisibility(host, tabId, rejectTarget) : undefined;

    // A dispatch error keeps its upstream coding (INTERNAL_ERROR for a message with no CODE:)
    // and stays a throw, so browser_batch can resend a rate-limited step. A failed result
    // (isError) still gets its receipt below.
    const result = await handler(host, dispatchParams);
    // The handler ran its own gate check (browser_fill checks files first) and refused.
    if (gateRefusals.has(result)) {
      return withReceipt(result, tool, { status: 'not_dispatched', summary: summaryOf(result) }, false);
    }
    // A page that changes in place draws its new state after the action returns.
    // Waiting for the page to settle means the read that follows sees what the
    // action produced, not the state before it.
    if (!result.isError) await waitForPageToSettle(host, tabId);
    const raw = rawResultOf(result) ?? {};
    const rejectionAfter = rejectionBefore !== undefined && !result.isError
      ? await rejectionVisibility(host, tabId, rejectTarget) : undefined;
    const rejectionStatus = rejectionBefore === undefined ? undefined
      : rejectionBefore === 'unknown' || rejectionAfter === undefined || rejectionAfter === 'unknown' ? 'unavailable'
        : rejectionBefore === 'visible' ? 'preexisting'
          : rejectionAfter === 'visible' ? 'observed' : 'not_observed';
    let after: Snapshot | undefined;
    if (wantsObservation || wanted) {
      try {
        after = await snapshot(host, tabId);
      } catch {
        // The browser action already ran. Report the missing observation without converting
        // a successful action into a retry-looking error unless an expectation needs it.
      }
    }

    // An expectation is polled, not read once: a page that changes a moment after
    // the action must not fail an action that did work.
    let waitedMs = 0;
    if (wanted && after && !expectChecksPass(after, wanted)) {
      const deadline = Date.now() + EXPECT_POLL_MS;
      while (Date.now() < deadline) {
        await sleep(EXPECT_POLL_STEP_MS);
        waitedMs += EXPECT_POLL_STEP_MS;
        const next = await takeSnapshot(host, tabId);
        if (!next) break;
        after = next;
        if (expectChecksPass(after, wanted)) break;
      }
    }

    const checks = expectChecks(after, wanted);
    const expectPassed = Object.values(checks).every(Boolean);
    const expectFailed = !!wanted && !!after && !expectPassed;
    const expectUnavailable = !!wanted && !after;
    let output = result;
    if ((expectFailed || expectUnavailable) && !result.isError) {
      const code = expectUnavailable ? ERROR_CODES.EXPECTATION_UNAVAILABLE : ERROR_CODES.EXPECTATION_FAILED;
      const message = expectUnavailable
        ? 'the action completed, but the postcondition could not be checked; do not repeat it without checking the page.'
        : `the action completed, but the requested postcondition did not match${waitedMs ? ` after waiting ${waitedMs} ms` : ''}; do not repeat it without checking the page.`;
      output = {
        ...result,
        isError: true,
        content: result.content.map((part) => part.type === 'text'
          ? { ...part, text: `${code.toUpperCase()}: ${message}\n${part.text}` }
          : part),
      };
    }
    if (rejectionStatus === 'observed' && !result.isError) {
      const message = 'the specified application rejection indicator became visible after the action; the action was dispatched, so check the page before retrying.';
      output = {
        ...output,
        isError: true,
        content: output.content.map((part) => part.type === 'text'
          ? { ...part, text: `${ERROR_CODES.APPLICATION_REJECTED}: ${message}\n${part.text}` }
          : part),
      };
    }
    // A hidden element is a refusal, not a dead end: the hint says how to go on.
    output = withHint(
      output,
      ERROR_CODES.ELEMENT_HIDDEN,
      'the element exists but is not visible (a control drawn by a sibling label is often like this); use browser_evaluate to act on it, or hover it first.',
    );

    const observation = wantsObservation
      ? (before && after ? { kind: 'diff', ...diff(before, after) } : { kind: 'diff', status: 'unavailable' })
      : undefined;
    const receipt: Record<string, unknown> = {
      status: rejectionStatus === 'observed' && !result.isError ? 'application_rejected' : output.isError ? (expectUnavailable ? 'expectation_unavailable' : expectFailed ? 'expectation_failed' : 'error') : 'completed',
      summary: summaryOf(result),
      ...(typeof raw.url === 'string' ? { urlChanged: before ? before.url !== raw.url : undefined } : {}),
      ...(wanted ? { expect: { passed: !!after && expectPassed, checks, ...(waitedMs ? { waitedMs } : {}), ...(expectUnavailable ? { status: 'observation_unavailable' } : {}) } } : {}),
      ...(observation ? { observation } : {}),
      ...(rejectionStatus ? { applicationRejection: { status: rejectionStatus } } : {}),
    };
    if (tool === 'browser_click' && params.timings === true && raw.timings && typeof raw.timings === 'object') {
      const source = raw.timings as Record<string, unknown>;
      const allowed = ['tab_lookup_ms', 'connection_ms', 'connection_state', 'target_resolution_ms', 'cursor_glide_ms', 'target_stability_ms', 'input_dispatch_ms', 'settle_ms', 'interaction_ms'];
      const timings = Object.fromEntries(allowed.flatMap((key) => {
        const value = source[key];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return [];
        if (key === 'connection_state' && ![0, 1, 2].includes(value)) return [];
        return [[key, value]];
      }));
      if (Object.keys(timings).length) receipt.timings = timings;
    }
    return withReceipt(output, tool, receipt, !output.isError);
  };
  (wrapped as typeof wrapped & { toolName?: string }).toolName = tool;
  return wrapped;
}
