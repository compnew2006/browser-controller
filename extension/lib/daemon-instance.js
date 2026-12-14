import {
  getAdoptedDaemonInstance,
  persistSessionState,
  setAdoptedDaemonInstance,
  tabControl,
  tabLocks,
} from './state.js';
import { clearAgentCursor, hideLockShield } from './overlay.js';
import { clearTaskLockShields } from './task-locks.js';
import { releaseUserControlForSession, serializeUserControlState } from './user-control.js';
import { hideUserControlUi } from './user-control-ui.js';
import { dropUserControlEvents } from './user-control-events.js';

/**
 * Locks, control entries and shields belong to the daemon instance that granted
 * them. A hello from a different instance means the daemon restarted, so release
 * its stale browser state. A hello without an instance id changes nothing.
 * Returns how many tab locks were released.
 *
 * Takeovers belong to the old daemon's sessions too: every one is cleared
 * (page UI removed first, then the record, so no dead agent regains control
 * and no tab stays frozen behind a notch whose Done would resume nobody),
 * and unacked userControl frames for the old daemon are dropped and
 * suppressed rather than delivered to the new one. Adoption is awaited by
 * the connection before the hello ack and the frame resend, so the new
 * daemon never sees a started/finished frame for a takeover it never knew
 * and its first calls never meet a not-yet-cleared record; suppression
 * covers a Done press during the clearing window itself. The gate holds
 * until each record is actually cleared.
 */
export async function adoptDaemonInstance(instanceId, reportStatus) {
  if (typeof instanceId !== 'string' || !instanceId) return 0;
  if (getAdoptedDaemonInstance() === instanceId) return 0;
  setAdoptedDaemonInstance(instanceId);
  const stale = tabLocks.snapshot();
  const controlled = [...tabControl.entries.keys()];
  const taskShieldTabs = clearTaskLockShields();
  const takeovers = serializeUserControlState().records;
  dropUserControlEvents();
  tabLocks.unlockAll();
  tabControl.clear();
  persistSessionState();
  // Parallel, each bounded: a frozen page must not strand the clearing
  // (and the gate), and several takeovers must not stack their bounds
  // against the handshake.
  await Promise.all(takeovers.map(async (record) => {
    await Promise.race([
      hideUserControlUi(record.tabId).catch(() => {}),
      new Promise((resolve) => { setTimeout(resolve, 1_500); }),
    ]);
    releaseUserControlForSession(record.sessionId);
    hideLockShield(record.tabId);
    clearAgentCursor(record.tabId);
  }));
  const takeoverTabs = new Set(takeovers.map((record) => record.tabId));
  for (const tabId of new Set([...stale.map((entry) => entry.tabId), ...controlled, ...taskShieldTabs])) {
    if (takeoverTabs.has(tabId)) continue; // cleared above, UI first
    hideLockShield(tabId);
    clearAgentCursor(tabId);
  }
  if (stale.length) reportStatus(`Released ${stale.length} tab lock(s) left by a previous daemon`);
  return stale.length;
}
