import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Task 6 review I-1: the popup return/lock/unlock/unlock-all handlers must
 * not decide on the empty in-memory state of a freshly recycled worker
 * before loadSessionState() has read chrome.storage.session. Deciding then
 * dropped the stored takeover record and gate (unlock-all/unpin marked the
 * stored state stale/unlocked) or answered a false "returned to the agent".
 *
 * Each test is a fresh worker: modules reset, storage seeded with a
 * user-phase takeover on pinned tab 3 (plus another agent's lock on tab 4),
 * and the storage read gated so the popup message provably lands first.
 */

type FakeTab = { id: number; windowId: number; url: string; title: string; active: boolean };
const fakeTabs: FakeTab[] = [
  { id: 3, windowId: 1, url: 'https://example.com/a', title: 'A', active: true },
  { id: 4, windowId: 1, url: 'https://example.com/b', title: 'B', active: false },
];

const TAKEOVER_ID = 'takeover-recycle';
let sessionStore: Record<string, any>;
let releaseStorageRead: () => void;
let storageGetCalls: number;
let messageListeners: Array<(...args: never[]) => unknown>;

function seedStorage() {
  sessionStore = {
    bcSessionState: {
      locks: [
        { tabId: 3, sessionId: 's-7f3a', agentName: 'Claude', since: 1 },
        { tabId: 4, sessionId: 's-91bc', agentName: 'Cursor', since: 2 },
      ],
      taskShields: [],
      daemonInstance: null,
      fallbacks: {},
      refHighWater: {},
      userControl: {
        version: 1,
        epoch: 1,
        records: [{
          takeoverId: TAKEOVER_ID, epoch: 1, tabId: 3, sessionId: 's-7f3a',
          agentName: 'Claude', taskId: 'task-1', phase: 'user',
          startedAt: 1_700_000_000_000, finishedAt: null,
        }],
      },
    },
  };
}

function installChromeMock() {
  let gate!: Promise<void>;
  gate = new Promise<void>((resolve) => { releaseStorageRead = resolve; });
  storageGetCalls = 0;
  messageListeners = [];
  (globalThis as unknown as { chrome: unknown }).chrome = {
    tabs: {
      query: async (q: { currentWindow?: boolean; active?: boolean }) => (q.currentWindow
        ? fakeTabs.filter((t) => t.windowId === 1)
        : q.active ? fakeTabs.filter((t) => t.active) : fakeTabs),
      get: async (id: number) => fakeTabs.find((t) => t.id === id),
      update: async () => ({}),
      onRemoved: { addListener: () => {} },
      onReplaced: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      onActivated: { addListener: () => {} },
    },
    webNavigation: {
      onCommitted: { addListener: () => {} },
      onCreatedNavigationTarget: { addListener: () => {} },
    },
    webRequest: {
      onBeforeRequest: { addListener: () => {} },
      onSendHeaders: { addListener: () => {} },
      onCompleted: { addListener: () => {} },
      onErrorOccurred: { addListener: () => {} },
    },
    scripting: {
      executeScript: async () => [{ frameId: 0, documentId: 'doc-1', result: true }],
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: {
        // The recycle window: the read does not land until the test lets it.
        get: async (key: string) => {
          if (key === 'bcSessionState') storageGetCalls++;
          await gate;
          return key in sessionStore ? { [key]: sessionStore[key] } : {};
        },
        set: async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) sessionStore[k] = v;
        },
      },
    },
    runtime: {
      id: 'extension-id',
      getURL: (p: string) => `chrome-extension://extension-id/${p}`,
      sendMessage: async () => {},
      onMessage: { addListener: (fn: (...args: never[]) => unknown) => { messageListeners.push(fn); } },
    },
    action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    i18n: { getUILanguage: () => 'en' },
  };
}

const popupSender = { id: 'extension-id', url: 'chrome-extension://extension-id/popup/popup.html' };

/** A fresh worker with its event listeners registered; nothing loaded yet. */
async function freshWorker() {
  vi.resetModules();
  seedStorage();
  installChromeMock();
  const events = await import('../extension/events.js');
  const uc = await import('../extension/lib/user-control.js');
  const ucUi = await import('../extension/lib/user-control-ui.js');
  const state = await import('../extension/lib/state.js');
  events.registerEventListeners();
  const onMessage = messageListeners[0] as unknown as (
    msg: Record<string, unknown>, sender: unknown, respond: (r: unknown) => void,
  ) => unknown;
  const finished: string[] = [];
  ucUi.registerUserControlEventHooks({
    started: () => {},
    finished: (record: { takeoverId: string }) => { finished.push(record.takeoverId); },
  });
  const send = (msg: Record<string, unknown>) => {
    let settled = false;
    const promise = new Promise<Record<string, any> | undefined>((resolve) => {
      onMessage(msg, popupSender, (response) => {
        settled = true;
        resolve(response as Record<string, any>);
      });
      setTimeout(() => { if (!settled) resolve(undefined); }, 2000);
    });
    return { promise, isSettled: () => settled };
  };
  return { uc, state, finished, send };
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const storedRecordIds = () => (sessionStore.bcSessionState?.userControl?.records ?? [])
  .map((r: any) => r.takeoverId);

describe('popup control actions across a worker recycle (Task 6 review I-1)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('unlock-all before the load lands waits, then skips the held tab; record and gate survive', async () => {
    const { uc, state, send } = await freshWorker();
    const loading = state.loadSessionState(); // the boot read, gated
    const all = send({ type: 'unlockAll' });
    await tick();
    expect(all.isSettled()).toBe(false); // no decision on empty state
    releaseStorageRead();
    await loading;
    await expect(all.promise).resolves.toMatchObject({ success: true, skippedUserControl: [3] });
    expect(storageGetCalls).toBe(1); // the handler joined the boot load
    expect(state.tabLocks.owner(3)).toBe('s-7f3a');
    expect(state.tabLocks.owner(4)).toBeUndefined();
    expect(uc.userControlFor(3)).toMatchObject({ phase: 'user', takeoverId: TAKEOVER_ID });
    expect(uc.userControlGate(3, 'browser_click', {})).toMatchObject({ blocked: true, code: 'USER_IN_CONTROL' });
    expect(storedRecordIds()).toContain(TAKEOVER_ID);
  });

  it('unlock-all as the very first message starts the load instead of deciding blind', async () => {
    const { uc, state, send } = await freshWorker();
    const all = send({ type: 'unlockAll' }); // no boot load started yet
    await tick();
    expect(all.isSettled()).toBe(false);
    expect(storageGetCalls).toBe(1); // the handler started the read
    releaseStorageRead();
    await expect(all.promise).resolves.toMatchObject({ success: true, skippedUserControl: [3] });
    expect(state.tabLocks.owner(3)).toBe('s-7f3a');
    expect(uc.userControlFor(3)).toMatchObject({ phase: 'user', takeoverId: TAKEOVER_ID });
    expect(storedRecordIds()).toContain(TAKEOVER_ID);
  });

  it('unpin and re-pin before the load lands refuse once the record is read', async () => {
    const { uc, state, send } = await freshWorker();
    const loading = state.loadSessionState();
    const unpin = send({ type: 'unlockTab', tabId: 3 });
    const repin = send({ type: 'lockTab', tabId: 3, sessionId: 's-91bc' });
    await tick();
    expect(unpin.isSettled()).toBe(false);
    expect(repin.isSettled()).toBe(false);
    releaseStorageRead();
    await loading;
    await expect(unpin.promise).resolves.toMatchObject({
      success: false, error: expect.stringMatching(/return control/i),
    });
    await expect(repin.promise).resolves.toMatchObject({
      success: false, error: expect.stringMatching(/return control/i),
    });
    expect(state.tabLocks.owner(3)).toBe('s-7f3a');
    expect(uc.userControlFor(3)).toMatchObject({ phase: 'user', takeoverId: TAKEOVER_ID });
    expect(uc.userControlGate(3, 'browser_snapshot', {})).toMatchObject({ blocked: true });
    expect(storedRecordIds()).toContain(TAKEOVER_ID);
  });

  it('return control before the load lands does not false-succeed; it returns for real after', async () => {
    const { uc, state, finished, send } = await freshWorker();
    const loading = state.loadSessionState();
    const ret = send({ type: 'returnUserControl', tabId: 3, takeoverId: TAKEOVER_ID });
    await tick();
    // The old code answered {success:true, phase:'agent'} here while the
    // record then restored and the user still held the tab.
    expect(ret.isSettled()).toBe(false);
    releaseStorageRead();
    await loading;
    await expect(ret.promise).resolves.toEqual({ success: true, phase: 'agent' });
    expect(uc.userControlFor(3)).toBeNull(); // actually returned, not just reported
    expect(finished).toEqual([TAKEOVER_ID]);
    expect(state.tabLocks.owner(3)).toBe('s-7f3a'); // ownership kept
    await tick();
    expect(storedRecordIds()).not.toContain(TAKEOVER_ID);
  });
});
