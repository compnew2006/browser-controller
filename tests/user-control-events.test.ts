import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Extension -> daemon userControl outbox (design 2026-12-14, Task 3):
 * started/finished frames stay queued until the daemon acks ok:true, a
 * reconnect resends them in order, a previous daemon instance's frames are
 * dropped and suppressed, and corrupt stored frames never restore. The
 * router tests cover the wiring; this file covers the outbox itself.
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

type Events = typeof import('../extension/lib/user-control-events.js');
type UserControl = typeof import('../extension/lib/user-control.js');

let events: Events;
let uc: UserControl;

const record = (overrides: Record<string, unknown> = {}) => ({
  takeoverId: 'take-1',
  epoch: 3,
  tabId: 7,
  sessionId: 'sess-1',
  agentName: 'agent-a',
  taskId: 'task-1',
  phase: 'user',
  startedAt: 1_000,
  finishedAt: null,
  ...overrides,
});

beforeEach(async () => {
  vi.resetModules();
  sessionStore.clear();
  events = await import('../extension/lib/user-control-events.js');
  uc = await import('../extension/lib/user-control.js');
  const state = await import('../extension/lib/state.js');
  await state.loadSessionState();
});

describe('userControlFrame', () => {
  it('builds the exact wire frame, nulling absent task/finish', () => {
    expect(events.userControlFrame('started', record())).toEqual({
      type: 'userControl', phase: 'started', takeoverId: 'take-1', epoch: 3,
      tabId: 7, sessionId: 'sess-1', taskId: 'task-1', startedAt: 1_000, finishedAt: null,
    });
    expect(events.userControlFrame('finished', record({ taskId: undefined, finishedAt: 2_000 })))
      .toMatchObject({ phase: 'finished', taskId: null, finishedAt: 2_000 });
  });
});

describe('queueUserControlEvent', () => {
  it('queues, sends at once, and dedupes by takeoverId+phase', () => {
    const sent: unknown[] = [];
    events.setUserControlEventSender((frame: unknown) => { sent.push(frame); return true; });
    const first = events.queueUserControlEvent('started', record());
    const again = events.queueUserControlEvent('started', record({ epoch: 99 }));
    expect(first).toMatchObject({ takeoverId: 'take-1', epoch: 3 });
    expect(again).toEqual(first); // the first frame is the record of the transition
    expect(sent).toHaveLength(1);
    expect(events.pendingUserControlEvents()).toEqual([first]);
    // Pending frames are copies: mutating one cannot corrupt the outbox.
    events.pendingUserControlEvents()[0].epoch = 42;
    expect(events.pendingUserControlEvents()[0].epoch).toBe(3);
  });

  it('refuses a missing record, an empty takeoverId, and an unknown phase', () => {
    expect(events.queueUserControlEvent('started', null)).toBeNull();
    expect(events.queueUserControlEvent('started', record({ takeoverId: '' }))).toBeNull();
    expect(events.queueUserControlEvent('started', record({ takeoverId: 7 }))).toBeNull();
    expect(events.queueUserControlEvent('paused', record())).toBeNull();
    expect(events.pendingUserControlEvents()).toEqual([]);
  });

  it('keeps the frame queued with no sender, a refusing sender, or a throwing sender', () => {
    expect(events.queueUserControlEvent('started', record())).not.toBeNull();
    events.setUserControlEventSender(() => false);
    events.queueUserControlEvent('finished', record({ finishedAt: 2_000 }));
    events.setUserControlEventSender(() => { throw new Error('socket gone'); });
    events.queueUserControlEvent('started', record({ takeoverId: 'take-2' }));
    expect(events.pendingUserControlEvents().map((f) => `${f.takeoverId}:${f.phase}`))
      .toEqual(['take-1:started', 'take-1:finished', 'take-2:started']);
    // A non-function sender clears the injected one.
    events.setUserControlEventSender(null);
    events.resendUserControlEvents();
    expect(events.pendingUserControlEvents()).toHaveLength(3);
  });

  it('bounds the outbox, dropping the oldest frame with a trace', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 201; i++) {
      events.queueUserControlEvent('started', record({ takeoverId: `take-${i}` }));
    }
    const pending = events.pendingUserControlEvents();
    expect(pending).toHaveLength(200);
    expect(pending[0].takeoverId).toBe('take-1');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('outbox full'), 'take-0:started');
    warn.mockRestore();
  });
});

describe('handleUserControlAck', () => {
  it('only ok:true clears the frame, and an acked frame never requeues', () => {
    events.queueUserControlEvent('started', record());
    expect(events.handleUserControlAck(null)).toBe(false);
    expect(events.handleUserControlAck({ type: 'other' })).toBe(false);
    expect(events.handleUserControlAck(
      { type: 'userControlAck', takeoverId: 7, phase: 'started', ok: true })).toBe(false);
    expect(events.handleUserControlAck(
      { type: 'userControlAck', takeoverId: 'take-1', phase: 'paused', ok: true })).toBe(false);
    expect(events.handleUserControlAck(
      { type: 'userControlAck', takeoverId: 'unknown', phase: 'started', ok: true })).toBe(false);
    // ok:false is an ack for a queued frame, but the frame stays queued.
    expect(events.handleUserControlAck(
      { type: 'userControlAck', takeoverId: 'take-1', phase: 'started', ok: false })).toBe(true);
    expect(events.pendingUserControlEvents()).toHaveLength(1);
    expect(events.handleUserControlAck(
      { type: 'userControlAck', takeoverId: 'take-1', phase: 'started', ok: true })).toBe(true);
    expect(events.pendingUserControlEvents()).toEqual([]);
    // Reconnect reconcile / a duplicate queue must not resend it.
    const sent: unknown[] = [];
    events.setUserControlEventSender((frame: unknown) => { sent.push(frame); return true; });
    expect(events.queueUserControlEvent('started', record())).toMatchObject({ takeoverId: 'take-1' });
    events.resendUserControlEvents();
    expect(sent).toEqual([]);
    expect(events.pendingUserControlEvents()).toEqual([]);
  });
});

describe('resendUserControlEvents', () => {
  it('resends unacked frames in order and stops at the first refusal', () => {
    events.queueUserControlEvent('started', record());
    events.queueUserControlEvent('finished', record({ finishedAt: 2_000 }));
    events.queueUserControlEvent('started', record({ takeoverId: 'take-2' }));
    const sent: string[] = [];
    events.setUserControlEventSender((frame: { takeoverId: string; phase: string }) => {
      sent.push(`${frame.takeoverId}:${frame.phase}`);
      return sent.length < 2; // the socket refuses the second frame
    });
    events.resendUserControlEvents();
    expect(sent).toEqual(['take-1:started', 'take-1:finished']);
  });

  it('reconciles a live user-phase takeover whose started frame was never queued', () => {
    const begun = uc.beginTakeover(11, { sessionId: 'sess-9', agentName: 'a', taskId: null });
    // Pending: human input not released yet, no started frame is due.
    const sent: unknown[] = [];
    events.setUserControlEventSender((frame: unknown) => { sent.push(frame); return true; });
    events.resendUserControlEvents();
    expect(sent).toEqual([]);
    uc.markUserControl(11, begun.takeoverId);
    events.resendUserControlEvents();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: 'userControl', phase: 'started', takeoverId: begun.takeoverId, tabId: 11,
    });
    expect(events.pendingUserControlEvents()).toHaveLength(1);
  });
});

describe('dropUserControlEvents', () => {
  it('drops queued frames and suppresses live and queued takeovers', () => {
    const begun = uc.beginTakeover(12, { sessionId: 'sess-9', agentName: 'a', taskId: null });
    uc.markUserControl(12, begun.takeoverId);
    events.queueUserControlEvent('started', record());
    events.dropUserControlEvents();
    expect(events.pendingUserControlEvents()).toEqual([]);
    // Neither a Done during the clearing window nor a reconnect resend can
    // announce the previous daemon's takeovers to the new one.
    expect(events.queueUserControlEvent('finished', record({ finishedAt: 2_000 }))).toBeNull();
    const sent: unknown[] = [];
    events.setUserControlEventSender((frame: unknown) => { sent.push(frame); return true; });
    events.resendUserControlEvents();
    expect(sent).toEqual([]);
    // A fresh takeover for the new daemon still queues.
    expect(events.queueUserControlEvent('started', record({ takeoverId: 'take-new' }))).not.toBeNull();
    expect(sent).toHaveLength(1);
  });

  it('is a no-op on an empty outbox', () => {
    expect(() => events.dropUserControlEvents()).not.toThrow();
    expect(events.pendingUserControlEvents()).toEqual([]);
  });
});

describe('persisted restore', () => {
  it('restores valid frames and filters every corrupt shape', async () => {
    const valid = {
      type: 'userControl', phase: 'finished', takeoverId: 'take-9', epoch: 5,
      tabId: 3, sessionId: 'sess-2', taskId: 'task-9', startedAt: 10, finishedAt: 20,
    };
    const corrupt = [
      null, 'frame', { ...valid, type: 'other' }, { ...valid, phase: 'paused' },
      { ...valid, takeoverId: '' }, { ...valid, takeoverId: 9 },
      { ...valid, epoch: 0 }, { ...valid, epoch: 1.5 },
      { ...valid, tabId: -1 }, { ...valid, tabId: '3' },
      { ...valid, sessionId: '' }, { ...valid, sessionId: null },
      valid, // duplicate of the restored frame: kept once
    ];
    vi.resetModules();
    sessionStore.clear();
    sessionStore.set('bcSessionState', {
      locks: [], taskShields: [], fallbacks: {}, refHighWater: {},
      userControlEvents: { version: 1, frames: [valid, ...corrupt] },
    });
    const freshEvents = await import('../extension/lib/user-control-events.js');
    const state = await import('../extension/lib/state.js');
    await state.loadSessionState();
    expect(freshEvents.pendingUserControlEvents()).toEqual([valid]);
  });

  it('normalizes optional fields on restore and ignores a malformed blob', async () => {
    vi.resetModules();
    sessionStore.clear();
    sessionStore.set('bcSessionState', {
      locks: [], taskShields: [], fallbacks: {}, refHighWater: {},
      userControlEvents: {
        version: 1,
        frames: [{
          type: 'userControl', phase: 'started', takeoverId: 'take-10', epoch: 1,
          tabId: 0, sessionId: 'sess-3', taskId: 42, startedAt: 'soon', finishedAt: 'later',
        }],
      },
    });
    const freshEvents = await import('../extension/lib/user-control-events.js');
    const state = await import('../extension/lib/state.js');
    await state.loadSessionState();
    expect(freshEvents.pendingUserControlEvents()).toEqual([{
      type: 'userControl', phase: 'started', takeoverId: 'take-10', epoch: 1,
      tabId: 0, sessionId: 'sess-3', taskId: null, startedAt: 0, finishedAt: null,
    }]);
  });
});
