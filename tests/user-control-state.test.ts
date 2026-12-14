import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * User-control takeover state machine (design 2026-12-14): the extension is
 * authoritative per tab. agent -> takeover-pending -> user -> resuming -> agent.
 * While a record exists the owning agent must not act on or observe the tab,
 * except status/list metadata and browser_wait {until:"user-done"}.
 */

const sessionStore = new Map<string, unknown>();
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
  tabs: { get: async () => ({}), query: async () => [] },
  scripting: { executeScript: async () => [] },
  action: { setBadgeBackgroundColor: () => {}, setBadgeText: () => {} },
  runtime: { sendMessage: async () => {}, onMessage: { addListener: () => {} } },
  alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
};

const uc = await import('../extension/lib/user-control.js');
const state = await import('../extension/lib/state.js');
await state.loadSessionState();

let nextTab = 100;
const tab = () => nextTab++;
const ctx = { sessionId: 'sess-1', agentName: 'agent-a', taskId: 'task-1' };

/** Drive a fresh tab to `user` phase and return its record. */
function inUserControl(tabId: number, context = ctx) {
  const begun = uc.beginTakeover(tabId, context);
  expect(begun?.phase).toBe('takeover-pending');
  const marked = uc.markUserControl(tabId, begun.takeoverId);
  expect(marked?.phase).toBe('user');
  return marked;
}

describe('user-control transitions', () => {
  it('walks agent -> takeover-pending -> user -> resuming -> agent', () => {
    const t = tab();
    const begun = uc.beginTakeover(t, ctx);
    expect(begun).toMatchObject({
      tabId: t, sessionId: 'sess-1', agentName: 'agent-a', taskId: 'task-1',
      phase: 'takeover-pending', finishedAt: null,
    });
    expect(typeof begun.takeoverId).toBe('string');
    expect(begun.takeoverId.length).toBeGreaterThan(0);
    expect(Number.isInteger(begun.epoch)).toBe(true);
    expect(typeof begun.startedAt).toBe('number');
    expect(uc.isUserControlled(t)).toBe(true);
    expect(uc.userControlFor(t)).toEqual(begun);

    expect(uc.markUserControl(t, begun.takeoverId)?.phase).toBe('user');
    expect(uc.beginResume(t, begun.takeoverId)?.phase).toBe('resuming');
    const finished = uc.finishTakeover(t, begun.takeoverId);
    expect(finished?.takeoverId).toBe(begun.takeoverId);
    expect(typeof finished?.finishedAt).toBe('number');
    expect(uc.userControlFor(t)).toBeNull();
    expect(uc.isUserControlled(t)).toBe(false);
  });

  it('defaults optional agentName/taskId to null and rejects a missing session', () => {
    const t = tab();
    expect(uc.beginTakeover(t, { sessionId: 'sess-x' })).toMatchObject({ agentName: null, taskId: null });
    uc.forgetUserControl(t);
    expect(uc.beginTakeover(tab(), {})).toBeNull();
    expect(uc.beginTakeover(tab(), { sessionId: '' })).toBeNull();
    expect(uc.beginTakeover('nope', ctx)).toBeNull();
  });

  it('beginTakeover is idempotent for the owning session only (no new epoch, no token leak)', () => {
    const t = tab();
    const first = uc.beginTakeover(t, ctx);
    const again = uc.beginTakeover(t, ctx);
    expect(again?.takeoverId).toBe(first.takeoverId);
    expect(again?.epoch).toBe(first.epoch);
    // A different session must not receive the record: the takeoverId is the
    // bearer token for mark/resume/finish, so handing it out would let a
    // non-owner spoof Done. It gets null and the takeover is untouched.
    expect(uc.beginTakeover(t, { sessionId: 'other' })).toBeNull();
    expect(uc.userControlFor(t)?.takeoverId).toBe(first.takeoverId);
    expect(uc.userControlFor(t)?.phase).toBe('takeover-pending');
    uc.forgetUserControl(t);
  });

  it('rejects illegal transitions and stale takeoverIds without changing state', () => {
    const t = tab();
    const begun = uc.beginTakeover(t, ctx);
    // Cannot resume or finish before the user actually has control.
    expect(uc.beginResume(t, begun.takeoverId)).toBeNull();
    expect(uc.finishTakeover(t, begun.takeoverId)).toBeNull();
    expect(uc.markUserControl(t, 'stale-id')).toBeNull();
    expect(uc.userControlFor(t)?.phase).toBe('takeover-pending');

    uc.markUserControl(t, begun.takeoverId);
    // Already in user control: marking again is not a transition.
    expect(uc.markUserControl(t, begun.takeoverId)).toBeNull();
    // Done must go through resuming (shield reinstall) before finish.
    expect(uc.finishTakeover(t, begun.takeoverId)).toBeNull();
    expect(uc.beginResume(t, 'stale-id')).toBeNull();
    expect(uc.userControlFor(t)?.phase).toBe('user');

    uc.beginResume(t, begun.takeoverId);
    expect(uc.beginResume(t, begun.takeoverId)).toBeNull();
    expect(uc.finishTakeover(t, 'stale-id')).toBeNull();
    expect(uc.userControlFor(t)?.phase).toBe('resuming');
    uc.finishTakeover(t, begun.takeoverId);
  });

  it('markUserControl from resuming returns control to the user (shield reinstall failed)', () => {
    const t = tab();
    const rec = inUserControl(t);
    uc.beginResume(t, rec.takeoverId);
    expect(uc.markUserControl(t, rec.takeoverId)?.phase).toBe('user');
    // And Done can be retried from there.
    uc.beginResume(t, rec.takeoverId);
    expect(uc.finishTakeover(t, rec.takeoverId)?.finishedAt).toEqual(expect.any(Number));
  });

  it('finish is idempotent; finishing an unknown takeover is a no-op', () => {
    const t = tab();
    const rec = inUserControl(t);
    uc.beginResume(t, rec.takeoverId);
    const first = uc.finishTakeover(t, rec.takeoverId);
    const second = uc.finishTakeover(t, rec.takeoverId);
    expect(second).toEqual(first);
    expect(uc.finishTakeover(t, 'never-existed')).toBeNull();
    expect(uc.finishTakeover(tab(), rec.takeoverId)).toBeNull();
  });

  it('returned records are copies: mutating one does not corrupt state', () => {
    const t = tab();
    const rec = inUserControl(t);
    rec.phase = 'resuming';
    rec.sessionId = 'hacked';
    expect(uc.userControlFor(t)).toMatchObject({ phase: 'user', sessionId: 'sess-1' });
    uc.forgetUserControl(t);
  });

  it('epoch increases monotonically across takeovers, even after finish/forget', () => {
    const epochs: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t = tab();
      const rec = uc.beginTakeover(t, ctx);
      epochs.push(rec.epoch);
      if (i === 0) uc.forgetUserControl(t);
      else if (i === 1) { uc.markUserControl(t, rec.takeoverId); uc.beginResume(t, rec.takeoverId); uc.finishTakeover(t, rec.takeoverId); }
      else uc.forgetUserControl(t);
    }
    expect(epochs[1]).toBeGreaterThan(epochs[0]);
    expect(epochs[2]).toBeGreaterThan(epochs[1]);
  });
});

describe('userControlGate', () => {
  it('allows everything when the user is not in control', () => {
    const t = tab();
    expect(uc.userControlGate(t, 'browser_snapshot', { tabId: t })).toEqual({ blocked: false });
    expect(uc.userControlGate(null, 'browser_snapshot', {})).toEqual({ blocked: false });
  });

  it('blocks acting on or observing the tab in every takeover phase', () => {
    const t = tab();
    const begun = uc.beginTakeover(t, ctx);
    const tools = [
      'browser_navigate', 'browser_snapshot', 'browser_text', 'browser_screenshot',
      'browser_click', 'browser_type', 'browser_fill', 'browser_scroll',
      'browser_evaluate', 'browser_handle_dialog', 'browser_emulate',
      'browser_logs', 'browser_mock', 'browser_inspect_element',
      'browser_classify_action', 'browser_memory_internal_context',
    ];
    for (const phase of ['takeover-pending', 'user', 'resuming']) {
      expect(uc.userControlFor(t)?.phase).toBe(phase);
      for (const tool of tools) {
        const gate = uc.userControlGate(t, tool, { tabId: t });
        expect(gate.blocked, `${tool} in ${phase}`).toBe(true);
        expect(gate.code).toBe('USER_IN_CONTROL');
        expect(gate.takeoverId).toBe(begun.takeoverId);
        expect(gate.phase).toBe(phase);
      }
      if (phase === 'takeover-pending') uc.markUserControl(t, begun.takeoverId);
      else if (phase === 'user') uc.beginResume(t, begun.takeoverId);
    }
    uc.finishTakeover(t, begun.takeoverId);
  });

  it('exempts only tab list metadata and browser_wait until user-done', () => {
    const t = tab();
    inUserControl(t);
    expect(uc.userControlGate(t, 'browser_tabs', { action: 'list' })).toEqual({ blocked: false });
    expect(uc.userControlGate(t, 'browser_tabs', {})).toEqual({ blocked: false });
    expect(uc.userControlGate(t, 'browser_wait', { tabId: t, until: 'user-done' })).toEqual({ blocked: false });
    // close/focus act on the tab; other waits observe it.
    expect(uc.userControlGate(t, 'browser_tabs', { action: 'close', tabId: t }).blocked).toBe(true);
    expect(uc.userControlGate(t, 'browser_tabs', { action: 'focus', tabId: t }).blocked).toBe(true);
    expect(uc.userControlGate(t, 'browser_wait', { tabId: t, target: 'e1' }).blocked).toBe(true);
    expect(uc.userControlGate(t, 'browser_wait', { tabId: t, ms: 10 }).blocked).toBe(true);
    expect(uc.userControlGate(t, 'browser_wait', { tabId: t }).blocked).toBe(true);
    uc.forgetUserControl(t);
  });
});

describe('waitForUserDone', () => {
  it('resolves immediately when the user is not in control', async () => {
    await expect(uc.waitForUserDone(tab(), 10)).resolves.toMatchObject({ done: true, reason: 'not-controlled' });
  });

  it('resolves when the takeover finishes, not at beginResume', async () => {
    const t = tab();
    const rec = inUserControl(t);
    let settled = false;
    const waiting = uc.waitForUserDone(t, 5_000).then((r: unknown) => { settled = true; return r; });
    uc.beginResume(t, rec.takeoverId);
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    uc.finishTakeover(t, rec.takeoverId);
    await expect(waiting).resolves.toMatchObject({ done: true, reason: 'finished', takeoverId: rec.takeoverId });
  });

  it('reports still-waiting at timeout and can be called again', async () => {
    const t = tab();
    const rec = inUserControl(t);
    await expect(uc.waitForUserDone(t, 15)).resolves.toMatchObject({
      done: false, timedOut: true, takeoverId: rec.takeoverId, phase: 'user',
    });
    uc.beginResume(t, rec.takeoverId);
    uc.finishTakeover(t, rec.takeoverId);
    await expect(uc.waitForUserDone(t, 15)).resolves.toMatchObject({ done: true });
  });

  it('resolves as aborted when the signal aborts; the takeover is untouched', async () => {
    const t = tab();
    inUserControl(t);
    const controller = new AbortController();
    const waiting = uc.waitForUserDone(t, 5_000, controller.signal);
    controller.abort();
    await expect(waiting).resolves.toMatchObject({ done: false, aborted: true });
    expect(uc.isUserControlled(t)).toBe(true);
    uc.forgetUserControl(t);
  });

  it('resolves when the tab is forgotten or the session is released', async () => {
    const t1 = tab();
    inUserControl(t1);
    const w1 = uc.waitForUserDone(t1, 5_000);
    uc.forgetUserControl(t1);
    await expect(w1).resolves.toMatchObject({ done: true, reason: 'forgotten' });

    const t2 = tab();
    inUserControl(t2, { sessionId: 'sess-release' });
    const w2 = uc.waitForUserDone(t2, 5_000);
    uc.releaseUserControlForSession('sess-release');
    await expect(w2).resolves.toMatchObject({ done: true, reason: 'released' });
  });

  it('a waiter follows the record when the tab is replaced', async () => {
    const from = tab();
    const to = tab();
    const rec = inUserControl(from);
    const waiting = uc.waitForUserDone(from, 5_000);
    uc.moveUserControl(from, to);
    uc.beginResume(to, rec.takeoverId);
    uc.finishTakeover(to, rec.takeoverId);
    await expect(waiting).resolves.toMatchObject({ done: true, reason: 'finished', tabId: to });
  });
});

describe('move / forget / session release', () => {
  it('moveUserControl moves the record and keeps identity', () => {
    const from = tab();
    const to = tab();
    const rec = inUserControl(from);
    const moved = uc.moveUserControl(from, to);
    expect(moved).toMatchObject({ takeoverId: rec.takeoverId, epoch: rec.epoch, tabId: to, phase: 'user' });
    expect(uc.userControlFor(from)).toBeNull();
    expect(uc.userControlFor(to)?.takeoverId).toBe(rec.takeoverId);
    uc.forgetUserControl(to);
  });

  it('move refuses to overwrite another takeover and no-ops without one', () => {
    const a = tab();
    const b = tab();
    const recA = inUserControl(a);
    const recB = inUserControl(b, { sessionId: 'sess-2' });
    expect(uc.moveUserControl(a, b)).toBeNull();
    expect(uc.userControlFor(a)?.takeoverId).toBe(recA.takeoverId);
    expect(uc.userControlFor(b)?.takeoverId).toBe(recB.takeoverId);
    expect(uc.moveUserControl(tab(), tab())).toBeNull();
    expect(uc.moveUserControl(a, a)?.takeoverId).toBe(recA.takeoverId);
    uc.forgetUserControl(a);
    uc.forgetUserControl(b);
  });

  it('forgetUserControl drops the record once', () => {
    const t = tab();
    const rec = inUserControl(t);
    expect(uc.forgetUserControl(t)?.takeoverId).toBe(rec.takeoverId);
    expect(uc.forgetUserControl(t)).toBeNull();
    expect(uc.isUserControlled(t)).toBe(false);
  });

  it('releaseUserControlForSession clears only that session, on every tab', () => {
    const a = tab();
    const b = tab();
    const c = tab();
    inUserControl(a, { sessionId: 'sess-gone' });
    inUserControl(b, { sessionId: 'sess-gone' });
    const kept = inUserControl(c, { sessionId: 'sess-live' });
    const released = uc.releaseUserControlForSession('sess-gone');
    expect(released.map((r: { tabId: number }) => r.tabId).sort()).toEqual([a, b].sort());
    expect(released.every((r: { finishedAt: unknown }) => typeof r.finishedAt === 'number')).toBe(true);
    expect(uc.userControlFor(a)).toBeNull();
    expect(uc.userControlFor(c)?.takeoverId).toBe(kept.takeoverId);
    expect(uc.releaseUserControlForSession('sess-gone')).toEqual([]);
    uc.forgetUserControl(c);
  });
});

describe('persistence', () => {
  beforeEach(() => sessionStore.clear());

  it('serialize/restore round-trips records and keeps epoch monotonic', () => {
    const t = tab();
    const rec = inUserControl(t);
    const blob = uc.serializeUserControlState();
    uc.forgetUserControl(t);
    expect(uc.userControlFor(t)).toBeNull();

    const restored = uc.restoreUserControlState(JSON.parse(JSON.stringify(blob)));
    expect(restored).toHaveLength(1);
    expect(uc.userControlFor(t)).toEqual(rec);

    uc.forgetUserControl(t);
    const next = uc.beginTakeover(tab(), ctx);
    expect(next.epoch).toBeGreaterThan(rec.epoch);
    uc.forgetUserControl(next.tabId);
  });

  it('restore tolerates corrupt input and skips invalid records', () => {
    for (const raw of [null, undefined, 42, 'x', {}, { records: 'no' }, { records: [null, 7, {}] }]) {
      expect(() => uc.restoreUserControlState(raw)).not.toThrow();
      expect(uc.restoreUserControlState(raw)).toEqual([]);
    }
    const t = tab();
    const good = {
      takeoverId: 'uc-good', epoch: 9_999, tabId: t, sessionId: 'sess-1',
      agentName: null, taskId: null, phase: 'user', startedAt: 123, finishedAt: null,
    };
    const restored = uc.restoreUserControlState({
      version: 1,
      epoch: 9_999,
      records: [
        good,
        { ...good, takeoverId: 'uc-bad-phase', tabId: tab(), phase: 'agent' },
        { ...good, takeoverId: 'uc-finished', tabId: tab(), finishedAt: 456 },
        { ...good, takeoverId: '', tabId: tab() },
        { ...good, takeoverId: 'uc-no-session', tabId: tab(), sessionId: '' },
      ],
    });
    expect(restored.map((r: { takeoverId: string }) => r.takeoverId)).toEqual(['uc-good']);
    expect(uc.userControlFor(t)?.phase).toBe('user');
    uc.forgetUserControl(t);
    // The restored epoch floor is honoured by the next takeover.
    const next = uc.beginTakeover(tab(), ctx);
    expect(next.epoch).toBeGreaterThan(9_999);
    uc.forgetUserControl(next.tabId);
  });

  it('restore never overwrites a live record for the same tab', () => {
    const t = tab();
    const live = inUserControl(t);
    const restored = uc.restoreUserControlState({
      version: 1,
      epoch: live.epoch + 10,
      records: [{ ...live, takeoverId: 'uc-stale', phase: 'takeover-pending' }],
    });
    expect(restored).toEqual([]);
    expect(uc.userControlFor(t)?.takeoverId).toBe(live.takeoverId);
    uc.forgetUserControl(t);
  });

  it('persists through chrome.storage.session and restores after a recycle', async () => {
    const t = tab();
    const rec = inUserControl(t);
    await new Promise((r) => setTimeout(r, 0));
    const stored = sessionStore.get('bcSessionState') as { userControl?: unknown };
    expect(stored?.userControl).toBeTruthy();
    const savedBlob = JSON.parse(JSON.stringify(stored));

    // Simulate the recycle: in-memory state wiped, storage kept as saved.
    uc.forgetUserControl(t);
    expect(uc.userControlFor(t)).toBeNull();
    sessionStore.set('bcSessionState', savedBlob);
    await state.loadSessionState();
    expect(uc.userControlFor(t)).toEqual(rec);
    uc.forgetUserControl(t);
  });

  it('restore follows a tab replacement that happened before the load', () => {
    const from = tab();
    const to = tab();
    const restored = uc.restoreUserControlState(
      {
        version: 1,
        epoch: 5,
        records: [{
          takeoverId: 'uc-moved', epoch: 5, tabId: from, sessionId: 'sess-1',
          agentName: null, taskId: null, phase: 'user', startedAt: 1, finishedAt: null,
        }],
      },
      { replacedTabs: new Map([[from, to]]) },
    );
    expect(restored).toHaveLength(1);
    expect(uc.userControlFor(from)).toBeNull();
    expect(uc.userControlFor(to)?.takeoverId).toBe('uc-moved');
    uc.forgetUserControl(to);
  });

  it('an unclaimed section blob does not survive a later load that lacks it', async () => {
    sessionStore.set('bcSessionState', { futureSection: { x: 1 } });
    await state.loadSessionState();
    state.persistSessionState();
    await new Promise((r) => setTimeout(r, 0));
    expect((sessionStore.get('bcSessionState') as { futureSection?: unknown }).futureSection).toEqual({ x: 1 });

    sessionStore.set('bcSessionState', {});
    await state.loadSessionState();
    state.persistSessionState();
    await new Promise((r) => setTimeout(r, 0));
    expect((sessionStore.get('bcSessionState') as { futureSection?: unknown }).futureSection).toBeUndefined();
  });

  it('a load that filters stored records writes the cleaned state back', async () => {
    sessionStore.set('bcSessionState', {
      userControl: {
        version: 1,
        epoch: 3,
        records: [{
          takeoverId: 'uc-corrupt', epoch: 3, tabId: tab(), sessionId: 'sess-1',
          agentName: null, taskId: null, phase: 'agent', startedAt: 1, finishedAt: null,
        }],
      },
    });
    await state.loadSessionState();
    await new Promise((r) => setTimeout(r, 0));
    const stored = sessionStore.get('bcSessionState') as { userControl: { records: unknown[] } };
    expect(stored.userControl.records).toEqual([]);
  });

  it('restore skips a tab whose lock was released before the restore', () => {
    const t = tab();
    const restored = uc.restoreUserControlState(
      {
        version: 1,
        epoch: 5,
        records: [{
          takeoverId: 'uc-unlocked', epoch: 5, tabId: t, sessionId: 'sess-1',
          agentName: null, taskId: null, phase: 'user', startedAt: 1, finishedAt: null,
        }],
      },
      { unlockedTabIds: new Set([t]) },
    );
    expect(restored).toEqual([]);
    expect(uc.userControlFor(t)).toBeNull();
  });

  it('late registration restores with post-load close/replace/unlock/release applied', async () => {
    const closedTab = tab();
    const replacedFrom = tab();
    const replacedTo = tab();
    const unlockedTab = tab();
    sessionStore.set('bcSessionState', { lateSection: { marker: true } });
    await state.loadSessionState();

    // Lifecycle events after the load, before the section's owner registers:
    // the pending restore context must keep up, or the late restore would
    // resurrect state for a closed tab, land on a replaced tab, or revive a
    // session that no longer owns its lock.
    state.dropTabState(closedTab);
    state.followReplacedTab(replacedFrom, replacedTo);
    state.tabLocks.lock(unlockedTab, 'sess-1');
    state.tabLocks.unlock(unlockedTab);
    state.tabLocks.releaseByOwner('sess-gone');

    let captured: any = null;
    state.registerPersistedSection('lateSection', {
      serialize: () => ({}),
      restore: (raw: unknown, context: unknown) => { captured = { raw, context }; },
    });
    expect(captured?.raw).toEqual({ marker: true });
    expect(captured?.context.closedTabIds.has(closedTab)).toBe(true);
    expect(captured?.context.replacedTabs.get(replacedFrom)).toBe(replacedTo);
    expect(captured?.context.unlockedTabIds.has(unlockedTab)).toBe(true);
    expect(captured?.context.releasedSessionIds.has('sess-gone')).toBe(true);
    state.tabLocks.unlockAll();
  });

  it('dropTabState forgets the takeover; followReplacedTab moves it', () => {
    const t = tab();
    inUserControl(t);
    state.dropTabState(t);
    expect(uc.userControlFor(t)).toBeNull();

    const from = tab();
    const to = tab();
    const rec = inUserControl(from);
    state.followReplacedTab(from, to);
    expect(uc.userControlFor(from)).toBeNull();
    expect(uc.userControlFor(to)?.takeoverId).toBe(rec.takeoverId);
    uc.forgetUserControl(to);
  });
});

describe('observation exclusion persistence (Fix 2)', () => {
  it('finished windows serialize and restore, so console replay stays excluded after a recycle', () => {
    const t = tab();
    const rec = inUserControl(t);
    uc.beginResume(t, rec.takeoverId);
    const finished = uc.finishTakeover(t, rec.takeoverId);
    const blob = JSON.parse(JSON.stringify(uc.serializeUserControlState()));
    const entry = blob.exclusions?.find((e: any) => e.tabId === t);
    expect(entry?.windows).toEqual([[rec.startedAt, finished.finishedAt]]);

    // A recycled worker has empty memory: restoring the blob onto a fresh
    // tab id stands in for that (the live module still holds t's window).
    const fresh = tab();
    blob.records = [];
    blob.exclusions = blob.exclusions.map((e: any) => (e.tabId === t ? { ...e, tabId: fresh } : e));
    uc.restoreUserControlState(blob);
    expect(uc.wasUserControlledAt(fresh, rec.startedAt - 1)).toBe(false);
    expect(uc.wasUserControlledAt(fresh, rec.startedAt)).toBe(true);
    expect(uc.wasUserControlledAt(fresh, finished.finishedAt)).toBe(true);
    expect(uc.wasUserControlledAt(fresh, finished.finishedAt + 1)).toBe(false);
    expect(uc.hasObservationExclusion(fresh)).toBe(true);
    expect(uc.hasObservationExclusion(tab())).toBe(false);
  });

  it('exclusions restore even when records are stale/unlocked/released, but not for a closed tab; replacement is followed', () => {
    const staleTab = tab();
    const closedTab = tab();
    const fromTab = tab();
    const toTab = tab();
    const blob = {
      version: 1, epoch: 1, records: [],
      exclusions: [
        { tabId: staleTab, floor: null, windows: [[1_000, 2_000]] },
        { tabId: closedTab, floor: null, windows: [[1_000, 2_000]] },
        { tabId: fromTab, floor: null, windows: [[3_000, 4_000]] },
      ],
    };
    uc.restoreUserControlState(blob, {
      stale: true,
      unlockedTabIds: new Set([staleTab]),
      releasedSessionIds: new Set(['sess-1']),
      closedTabIds: new Set([closedTab]),
      replacedTabs: new Map([[fromTab, toTab]]),
    });
    expect(uc.wasUserControlledAt(staleTab, 1_500)).toBe(true);
    expect(uc.wasUserControlledAt(closedTab, 1_500)).toBe(false);
    expect(uc.wasUserControlledAt(fromTab, 3_500)).toBe(false);
    expect(uc.wasUserControlledAt(toTab, 3_500)).toBe(true);
  });

  it('past the per-tab window cap the oldest windows collapse into a floor instead of leaking', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const base = 1_800_000_000_000;
      const t = tab();
      for (let i = 0; i < 25; i++) {
        vi.setSystemTime(base + i * 10_000);
        const rec = inUserControl(t);
        uc.beginResume(t, rec.takeoverId);
        vi.setSystemTime(base + i * 10_000 + 1_000);
        uc.finishTakeover(t, rec.takeoverId);
      }
      // The first human window is still excluded after 24 later takeovers,
      // storage stays bounded, and a recent agent-era gap stays readable.
      expect(uc.wasUserControlledAt(t, base + 500)).toBe(true);
      expect(uc.wasUserControlledAt(t, base + 235_000)).toBe(false);
      const entry = uc.serializeUserControlState().exclusions.find((e: any) => e.tabId === t);
      expect(entry.windows.length).toBeLessThanOrEqual(20);
      expect(entry.floor).toBeGreaterThanOrEqual(base + 1_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('exclusion follows a replaced tab with no live record and is pruned when the tab closes', () => {
    const from = tab();
    const to = tab();
    const rec = inUserControl(from);
    uc.beginResume(from, rec.takeoverId);
    const finished = uc.finishTakeover(from, rec.takeoverId);
    state.followReplacedTab(from, to);
    expect(uc.wasUserControlledAt(from, rec.startedAt)).toBe(false);
    expect(uc.wasUserControlledAt(to, rec.startedAt)).toBe(true);
    expect(finished.finishedAt).toBeGreaterThanOrEqual(rec.startedAt);
    state.dropTabState(to);
    expect(uc.wasUserControlledAt(to, rec.startedAt)).toBe(false);
    expect(uc.serializeUserControlState().exclusions.some((e: any) => e.tabId === to)).toBe(false);
  });
});

describe('discarded live-at-recycle records become exclusions (Fix 2 round 1)', () => {
  const storedLive = (tabId: number, startedAt: number, takeoverId = `uc-${tabId}`) => ({
    version: 1, epoch: 1, exclusions: [],
    records: [{
      takeoverId, epoch: 1, tabId, sessionId: 'sess-old', agentName: null, taskId: null,
      phase: 'user', startedAt, finishedAt: null,
    }],
  });

  it.each([
    ['stale daemon', () => ({ stale: true })],
    ['unlocked tab', (t: number) => ({ unlockedTabIds: new Set([t]) })],
    ['released session', () => ({ releasedSessionIds: new Set(['sess-old']) })],
  ])('a live record discarded as %s still excludes [startedAt, now]', (_name, contextOf) => {
    const t = tab();
    const startedAt = Date.now() - 60_000;
    const restored = uc.restoreUserControlState(storedLive(t, startedAt), (contextOf as any)(t));
    expect(restored).toEqual([]);
    expect(uc.userControlFor(t)).toBeNull();
    expect(uc.wasUserControlledAt(t, startedAt - 1)).toBe(false);
    expect(uc.wasUserControlledAt(t, startedAt + 1)).toBe(true);
    expect(uc.wasUserControlledAt(t, Date.now() + 60_000)).toBe(false);
    expect(uc.hasObservationExclusion(t)).toBe(true);
    // And it persists from here on.
    expect(uc.serializeUserControlState().exclusions.some((e: any) => e.tabId === t)).toBe(true);
  });

  it('a stored record superseded by a newer live takeover still excludes its window', () => {
    const t = tab();
    const live = inUserControl(t);
    const startedAt = live.startedAt - 120_000;
    const restored = uc.restoreUserControlState(storedLive(t, startedAt, 'uc-superseded'));
    expect(restored).toEqual([]);
    expect(uc.userControlFor(t)?.takeoverId).toBe(live.takeoverId);
    expect(uc.wasUserControlledAt(t, startedAt + 1)).toBe(true);
    uc.forgetUserControl(t);
  });

  it('a closed tab gets no exclusion, and re-restoring the same live takeover adds none', () => {
    const closed = tab();
    const startedAt = Date.now() - 60_000;
    uc.restoreUserControlState(storedLive(closed, startedAt), { closedTabIds: new Set([closed]) });
    expect(uc.wasUserControlledAt(closed, startedAt + 1)).toBe(false);
    expect(uc.hasObservationExclusion(closed)).toBe(false);

    const t = tab();
    const live = inUserControl(t);
    const restored = uc.restoreUserControlState(storedLive(t, live.startedAt, live.takeoverId));
    expect(restored).toEqual([]);
    expect(uc.serializeUserControlState().exclusions.some((e: any) => e.tabId === t)).toBe(false);
    uc.forgetUserControl(t);
  });
});
