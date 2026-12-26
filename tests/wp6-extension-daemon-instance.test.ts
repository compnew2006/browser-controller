import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * WP6 item 1b: locks, control entries and shields belong to the daemon instance
 * that granted them. A hello from a different instance (the daemon restarted)
 * releases them; the same instance (a service-worker recycle) keeps them.
 */

const sessionStore = new Map<string, unknown>();
const shieldTabs = vi.hoisted(() => [] as number[]);

(globalThis as unknown as { chrome: unknown }).chrome = {
  storage: {
    session: {
      get: async (key: string) => (sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {}),
      set: async (obj: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v);
      },
    },
    local: { get: async () => ({}), set: async () => {} },
  },
  tabs: { query: async () => [] },
  scripting: {
    executeScript: async (req: { target: { tabId: number } }) => {
      shieldTabs.push(req.target.tabId);
      return [];
    },
  },
  action: { setBadgeBackgroundColor: () => {}, setBadgeText: () => {} },
  runtime: { sendMessage: async () => {}, onMessage: { addListener: () => {} } },
  alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
};

const { adoptDaemonInstance } = await import('../extension/lib/connection.js');
const { beginTakeover, markUserControl, beginResume, finishTakeover, userControlFor, forgetUserControl } =
  await import('../extension/lib/user-control.js');
const { setUserControlEventSender, queueUserControlEvent, resendUserControlEvents, pendingUserControlEvents } =
  await import('../extension/lib/user-control-events.js');
const { hasTaskLockShield, retainTaskLockShield } = await import('../extension/lib/overlay.js');
const { tabLocks, tabControl, taskLockShields, persistSessionState, loadSessionState, setAdoptedDaemonInstance } =
  await import('../extension/lib/state.js');
// The worker's boot reads storage before it writes: persisting waits for that read.
await loadSessionState();

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('daemon instance adoption (stale locks after a daemon restart)', () => {
  beforeEach(() => {
    sessionStore.clear();
    shieldTabs.length = 0;
    tabLocks.unlockAll();
    tabControl.clear();
    taskLockShields.clear();
    setAdoptedDaemonInstance(null);
    forgetUserControl(3);
  });

  it('a reconnect to the same daemon instance keeps its locks', async () => {
    await adoptDaemonInstance('inst-a');
    tabLocks.lock(1, 's-inst-a-1');
    expect(await adoptDaemonInstance('inst-a')).toBe(0);
    expect(tabLocks.owner(1)).toBe('s-inst-a-1');
    expect(shieldTabs).toEqual([]);
  });

  it('a restarted daemon (new instance id) releases the old locks, control entries and shields', async () => {
    await adoptDaemonInstance('inst-a');
    tabLocks.lock(1, 's-inst-a-1');
    tabLocks.lock(2, 's-inst-a-2');
    tabControl.begin(3, 's-inst-a-1', 'Claude');
    expect(await adoptDaemonInstance('inst-b')).toBe(2);
    expect(tabLocks.owner(1)).toBeUndefined();
    expect(tabLocks.owner(2)).toBeUndefined();
    expect(tabControl.controller(3)).toBeUndefined();
    // Both frame and cursor are cleared, including the unlocked controlled tab.
    expect(shieldTabs.sort()).toEqual([1, 1, 2, 2, 3, 3]);
  });

  it('after the restart a new session can lock a tab the dead one held', async () => {
    await adoptDaemonInstance('inst-a');
    tabLocks.lock(1, 's-inst-a-1');
    await adoptDaemonInstance('inst-b');
    expect(() => tabLocks.lock(1, 's-inst-b-1')).not.toThrow();
    expect(tabLocks.owner(1)).toBe('s-inst-b-1');
  });

  it('a daemon restart clears a task-scoped page shield lease', async () => {
    await adoptDaemonInstance('inst-a');
    const taskId = '00000000-0000-4000-8000-000000000031';
    expect(retainTaskLockShield(4, 's-inst-a-1', taskId)).toBe(true);
    expect(hasTaskLockShield(4, 's-inst-a-1', taskId)).toBe(true);

    await adoptDaemonInstance('inst-b');
    await flush();

    expect(hasTaskLockShield(4, 's-inst-a-1', taskId)).toBe(false);
    expect(shieldTabs).toContain(4);
  });

  it('restores a task-scoped page shield after the service worker recycles', async () => {
    await adoptDaemonInstance('inst-a');
    const taskId = '00000000-0000-4000-8000-000000000032';
    expect(retainTaskLockShield(5, 's-inst-a-2', taskId)).toBe(true);
    await flush();

    taskLockShields.clear(); // simulate the service worker's in-memory state being recreated
    await loadSessionState();

    expect(hasTaskLockShield(5, 's-inst-a-2', taskId)).toBe(true);
  });

  it('a hello without an instance id (daemon from before instance ids) changes nothing', async () => {
    await adoptDaemonInstance('inst-a');
    tabLocks.lock(1, 's-inst-a-1');
    expect(await adoptDaemonInstance(undefined)).toBe(0);
    expect(await adoptDaemonInstance('')).toBe(0);
    expect(tabLocks.owner(1)).toBe('s-inst-a-1');
  });

  it('the adopted instance is persisted with the locks: a worker recycle keeps a same-daemon lock', async () => {
    await adoptDaemonInstance('inst-a');
    tabLocks.lock(1, 's-inst-a-1', { agentName: 'Claude', since: 1000 });
    persistSessionState();
    await flush();

    // Recycle: memory gone, storage kept.
    tabLocks.unlockAll();
    setAdoptedDaemonInstance(null);
    await loadSessionState();
    expect(tabLocks.grantOf(1)).toEqual({ sessionId: 's-inst-a-1', agentName: 'Claude', since: 1000 });

    expect(await adoptDaemonInstance('inst-a')).toBe(0); // same daemon: lock survives
    expect(tabLocks.owner(1)).toBe('s-inst-a-1');
    expect(await adoptDaemonInstance('inst-b')).toBe(1); // a restart after the recycle: released
    expect(tabLocks.owner(1)).toBeUndefined();
  });

  it('a lock restored from storage that was written before instance ids is released by the first daemon hello', async () => {
    sessionStore.set('bcSessionState', { locks: [{ tabId: 4, sessionId: 's1' }], fallbacks: {} });
    await loadSessionState();
    expect(tabLocks.owner(4)).toBe('s1');
    expect(await adoptDaemonInstance('inst-a')).toBe(1);
    expect(tabLocks.owner(4)).toBeUndefined();
  });

  it('a new daemon instance never receives started/finished frames for the old takeover, even on Done during clearing', async () => {
    await adoptDaemonInstance('inst-a');
    tabLocks.lock(3, 's-old');
    const begun = beginTakeover(3, { sessionId: 's-old' })!;
    markUserControl(3, begun.takeoverId);
    const frames: Array<Record<string, any>> = [];
    setUserControlEventSender((frame: Record<string, any>) => { frames.push(frame); return true; });
    try {
      queueUserControlEvent('started', userControlFor(3)); // unacked frame owed to the old daemon
      expect(frames).toHaveLength(1);
      frames.length = 0;
      const adopting = adoptDaemonInstance('inst-b');
      // The connection resends on hello, and Done lands while clearing is in flight:
      // neither may announce the old daemon's takeover to the new one.
      resendUserControlEvents();
      beginResume(3, begun.takeoverId);
      const finished = finishTakeover(3, begun.takeoverId)!;
      queueUserControlEvent('finished', finished);
      resendUserControlEvents();
      expect(frames).toEqual([]);
      await adopting;
      expect(userControlFor(3)).toBeNull();
      expect(pendingUserControlEvents()).toEqual([]);
      expect(tabLocks.owner(3)).toBeUndefined();
      expect(() => tabLocks.lock(3, 's-new')).not.toThrow();
    } finally {
      setUserControlEventSender(null as any);
    }
  });
});
