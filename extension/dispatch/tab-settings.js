/**
 * Session-owned tab settings (extracted from dispatch/router.js): recording
 * which session owns a mock/emulation/body-capture setting after a call, and
 * clearing one when its owner session is released (state.js claimTabSetting).
 */
import { claimTabSetting, releaseBodyCapture } from '../lib/state.js';
import { clearEmulation } from '../handlers/emulate.js';
import { releaseMock } from '../handlers/mock.js';

/**
 * Clear one tab setting whose owner session was released. Each kind goes
 * through the module that owns it. A tab already gone has nothing to clear.
 */
export function clearTabSetting(tabId, kind) {
  try {
    if (kind === 'mock') releaseMock(tabId);
    else if (kind === 'bodies') releaseBodyCapture(tabId);
    else if (kind === 'emulation') clearEmulation(tabId).catch(() => {}); // a failed clear: the tab is already gone or lost its session
  } catch { /* the tab is already gone */ }
}

/**
 * Record which session owns a tab setting after a call changed it. A call
 * that only reads (no override or rule given) keeps the current owner. A
 * call that clears the setting drops the claim.
 */
export function noteTabSetting(tool, params, sessionId, result) {
  if (!result || result.success === false || params.tabId == null) return;
  const { tabId } = params;
  if (tool === 'browser_mock' && params.rules !== undefined) {
    const cleared = Array.isArray(params.rules) && params.rules.length === 0;
    claimTabSetting(tabId, 'mock', cleared ? null : sessionId);
  } else if (tool === 'browser_emulate') {
    const changed = Object.keys(params).some((key) => key !== 'tabId' && params[key] !== undefined);
    const cleared = params.reset === true || !Object.keys(result.active ?? {}).length;
    if (changed) claimTabSetting(tabId, 'emulation', cleared ? null : sessionId);
  } else if (tool === 'browser_logs' && params.bodies !== undefined) {
    claimTabSetting(tabId, 'bodies', params.bodies === true && result.bodyCapture?.active ? sessionId : null);
  }
}
