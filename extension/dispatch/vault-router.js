/**
 * Vault action routing (extracted from dispatch/router.js): the daemon's
 * private vaultAction frames, gated and tracked like tool calls. A tab-bound
 * vault action holds that tab's mutex and shows it busy; while the user
 * controls the tab it is refused USER_IN_CONTROL before dispatch, and an
 * in-flight fill interrupted by a takeover is answered the same way with its
 * result suppressed (the zombie keeps the mutex until it settles).
 */
import { runOnTab as runOnTabLib } from '../lib/tab-concurrency.js';
import { tabLocks, tabMutex, tabControl } from '../lib/state.js';
import { sendJson, updateBadge, isWsConnected, setCurrentActivity } from '../lib/connection.js';
import { handleVaultAction } from '../lib/vault-actions.js';
import {
  finishActiveCall, gateRefusal, markCallStarted, raceInterruption, trackActiveCall,
} from '../lib/user-control-gate.js';

// 'prompt' draws the approval card under the tab's lock; 'promptClose' never waits for that lock.
const VAULT_TAB_ACTIONS = new Set(['inspect', 'fill', 'prompt']);
const vaultPermissionDenied = () => ({ success: false, code: 'VAULT_PERMISSION_DENIED' });
const activeVaultActions = new Map();

/** A malformed vault call is dropped before any work starts. */
function isVaultActionMessage(msg) {
  return typeof msg.id === 'string' && /^v\d+$/.test(msg.id) && typeof msg.action === 'string'
    && !!msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
    && typeof msg.sessionId === 'string' && !!msg.sessionId;
}

function vaultErrorCode(error) {
  const message = error instanceof Error ? error.message : '';
  return /^VAULT_[A-Z_]+/.exec(message)?.[0] || 'VAULT_PERMISSION_DENIED';
}

/** A tab-bound vault action holds that tab's lock and shows it busy, like any other call. */
function runVaultActionInTab(params, sessionId, agentName, controller, entry, action) {
  return runOnTabLib(tabLocks, tabMutex, params.tabId, sessionId, async () => {
    if (entry.interrupted) throw entry.interrupted;
    if (controller.signal.aborted) return vaultPermissionDenied();
    const refused = gateRefusal(params.tabId, 'browser_vault', params, sessionId,
      { grant: tabLocks.grantOf(params.tabId) });
    if (refused) throw refused;
    const call = tabControl.begin(params.tabId, sessionId, typeof agentName === 'string' ? agentName : 'Credential vault');
    try {
      setCurrentActivity('credential vault');
      updateBadge('active');
      markCallStarted(entry);
      return await action();
    } finally {
      setCurrentActivity(null);
      updateBadge(isWsConnected() ? 'connected' : 'disconnected');
      tabControl.end(call);
    }
  });
}

export async function handleVaultMessage(msg) {
  if (msg.type === 'vaultActionCancel') {
    if (typeof msg.id === 'string') activeVaultActions.get(msg.id)?.abort();
    return;
  }
  if (!isVaultActionMessage(msg)) return;
  const controller = new AbortController();
  activeVaultActions.set(msg.id, controller);
  const tabId = Number.isInteger(msg.params.tabId) ? msg.params.tabId : null;
  const entry = trackActiveCall({
    id: msg.id, tabId, sessionId: msg.sessionId, tool: 'browser_vault', params: msg.params, controller,
  });
  const respond = (result) => sendJson({ type: 'vaultActionResponse', id: msg.id, success: true, result });
  // Gate before the mutex/dispatch: vault fill/inspect/prompt on a
  // user-controlled tab is refused, never queued behind the user.
  const refused = tabId == null ? null
    : gateRefusal(tabId, 'browser_vault', msg.params, msg.sessionId, { grant: tabLocks.grantOf(tabId) });
  if (refused) {
    activeVaultActions.delete(msg.id);
    finishActiveCall(entry);
    respond(refused.userControl
      ? { success: false, code: refused.code, error: refused.message, userControl: refused.userControl }
      : { success: false, code: 'VAULT_PERMISSION_DENIED', error: refused.message });
    return;
  }
  const action = async () => {
    if (entry.interrupted) throw entry.interrupted;
    return controller.signal.aborted
      ? vaultPermissionDenied()
      : handleVaultAction(msg.action, msg.params, controller.signal);
  };
  const run = VAULT_TAB_ACTIONS.has(msg.action) && tabId != null
    ? runVaultActionInTab(msg.params, msg.sessionId, msg.agentName, controller, entry, action)
    : (async () => { markCallStarted(entry); return action(); })();
  const cleanup = () => { activeVaultActions.delete(msg.id); finishActiveCall(entry); };
  const outcome = await raceInterruption(entry, run, cleanup);
  if (outcome.kind !== 'interrupted') cleanup();
  if (outcome.kind === 'result') respond(outcome.value);
  else if (outcome.kind === 'interrupted') {
    respond({
      success: false, code: outcome.error.code, error: outcome.error.message,
      userControl: outcome.error.userControl,
    });
  } else if (outcome.error?.userControl) {
    respond({
      success: false, code: outcome.error.code, error: outcome.error.message,
      userControl: outcome.error.userControl,
    });
  } else {
    respond({ success: false, code: vaultErrorCode(outcome.error) });
  }
}
