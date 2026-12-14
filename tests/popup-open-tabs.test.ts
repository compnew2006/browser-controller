import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  escapeHtml,
  agentLabelFor,
  controlBadgeParts,
  openTabsSignature,
  renderOpenTabRows,
} from '../extension/popup/open-tabs-view.js';
import { renderTaskRows, taskPanelsSignature } from '../extension/popup/task-panels-view.js';

/**
 * Popup Open Tabs rendering (pure module — the DOM side in popup.js only
 * swaps the HTML in and patches badges). Regression: a tab an agent was
 * driving rendered as "— free —".
 */

const agents = [
  { sessionId: 's-7f3a', name: 'Claude' },
  { sessionId: 's-91bc', name: 'Cursor' },
];
const tab = (over: Record<string, unknown> = {}) => ({
  id: 3, url: 'https://example.com/a', title: 'A', active: false, lockedBy: null, controlledBy: null, ...over,
});
const running = { sessionId: 's-7f3a', agentName: 'Claude', active: true };

/** The <option> values marked selected in the rendered HTML. */
const selectedValues = (html: string) => [...html.matchAll(/<option value="([^"]*)" selected>/g)].map((m) => m[1]);

describe('renderOpenTabRows', () => {
  it('a free tab shows "— free —" with nothing preselected and no badge', () => {
    const html = renderOpenTabRows([tab()], agents);
    expect(html).toContain('— free —');
    expect(html).not.toContain('ctrl-owner');
    expect(selectedValues(html)).toEqual([]);
  });

  it('a controlled tab shows the agent badge, is not "free", and preselects the controller', () => {
    const html = renderOpenTabRows([tab({ controlledBy: running })], agents);
    expect(html).not.toContain('— free —');
    expect(html).toContain('— not pinned —');
    expect(html).toMatch(/class="ctrl-owner" data-ctrl-tab="3"[^>]*>● Claude</);
    expect(selectedValues(html)).toEqual(['s-7f3a']);
  });

  it('a lingering (idle) controller renders the hollow, muted badge', () => {
    const html = renderOpenTabRows([tab({ controlledBy: { ...running, active: false } })], agents);
    expect(html).toMatch(/class="ctrl-owner idle"[^>]*>○ Claude</);
  });

  it("the user's pending Pin choice wins over the controller default (incl. an explicit none)", () => {
    const ctrlTab = tab({ controlledBy: running });
    expect(selectedValues(renderOpenTabRows([ctrlTab], agents, new Map([[3, 's-91bc']])))).toEqual(['s-91bc']);
    expect(selectedValues(renderOpenTabRows([ctrlTab], agents, new Map([[3, '']])))).toEqual([]);
  });

  it('a locked tab shows the lock owner and unpin button, not the badge or dropdown', () => {
    const html = renderOpenTabRows([tab({ lockedBy: 's-91bc', controlledBy: running })], agents);
    expect(html).toContain('🔒 Cursor · s-91bc');
    expect(html).toContain('data-action="unlockTab"');
    expect(html).not.toContain('ctrl-owner');
    expect(html).not.toContain('<select');
  });

  it('marks a tab listed from another window', () => {
    const html = renderOpenTabRows([tab({ otherWindow: true, controlledBy: running })], agents);
    expect(html).toContain('class="tab-title other"');
    expect(html).toContain('(in another window)');
  });

  it('escapes page- and agent-supplied text', () => {
    const html = renderOpenTabRows(
      [tab({ title: '<img src=x onerror=alert(1)>', controlledBy: { sessionId: 's-x', agentName: '<b>evil</b>', active: true } })],
      [],
    );
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>evil');
    expect(html).toContain('&lt;b&gt;evil&lt;/b&gt;');
  });
});

describe('openTabsSignature', () => {
  it('ignores the running/idle flip (patched in place, no rebuild)', () => {
    const a = openTabsSignature([tab({ controlledBy: running })], agents);
    const b = openTabsSignature([tab({ controlledBy: { ...running, active: false } })], agents);
    expect(a).toBe(b);
  });

  it('changes when control appears, moves to another agent, or the lock changes', () => {
    const free = openTabsSignature([tab()], agents);
    const ctrl = openTabsSignature([tab({ controlledBy: running })], agents);
    const other = openTabsSignature([tab({ controlledBy: { ...running, sessionId: 's-91bc' } })], agents);
    const locked = openTabsSignature([tab({ lockedBy: 's-7f3a' })], agents);
    expect(new Set([free, ctrl, other, locked]).size).toBe(4);
  });
});

const userControl = (over: Record<string, unknown> = {}) => ({
  tabId: 3, sessionId: 's-7f3a', agentName: 'Claude', taskId: 'task-1',
  phase: 'user', takeoverId: 'takeover-1', ...over,
});

describe('user control in the popup (Task 6 fallback)', () => {
  it('a user-controlled tab shows who is waiting and a return-control action, not pin/unpin', () => {
    const html = renderOpenTabRows([tab({ lockedBy: 's-7f3a' })], agents, new Map(), [userControl()]);
    expect(html).toContain('You control this tab');
    expect(html).toContain('Claude');
    expect(html).toContain('data-action="returnUserControl"');
    expect(html).toContain('data-tab="3"');
    expect(html).toContain('data-takeover="takeover-1"');
    expect(html).toContain('Return control');
    expect(html).not.toContain('data-action="unlockTab"');
    expect(html).not.toContain('<select');
  });

  it('names the handover phases and disables return while already resuming', () => {
    const pending = renderOpenTabRows([tab()], agents, new Map(), [userControl({ phase: 'takeover-pending' })]);
    expect(pending).toContain('Handing control to you');
    const resuming = renderOpenTabRows([tab()], agents, new Map(), [userControl({ phase: 'resuming' })]);
    expect(resuming).toContain('Returning control');
    expect(resuming).toMatch(/data-action="returnUserControl"[^>]*disabled/);
  });

  it('signature changes when user control appears, moves phase, or ends', () => {
    const free = openTabsSignature([tab()], agents, []);
    const held = openTabsSignature([tab()], agents, [userControl()]);
    const resuming = openTabsSignature([tab()], agents, [userControl({ phase: 'resuming' })]);
    const other = openTabsSignature([tab()], agents, [userControl({ takeoverId: 'takeover-2' })]);
    expect(new Set([free, held, resuming, other]).size).toBe(4);
  });

  it('a paused-user-control task is discoverable in the Tasks panel with the same return action', () => {
    const html = renderTaskRows([], [userControl()]);
    expect(html).toContain('data-state="paused-user-control"');
    expect(html).toContain('Task task-1');
    expect(html).toContain('tab 3');
    expect(html).toContain('data-action="returnUserControl"');
    expect(html).toContain('data-takeover="takeover-1"');
    // A takeover with no task is a tab row only, never an invented task.
    expect(renderTaskRows([], [userControl({ taskId: null })])).toBe('');
    expect(taskPanelsSignature([], [], [userControl()])).not.toBe(taskPanelsSignature([], [], []));
  });

  it('the shield settings hint explains the empty-area click and the Done notch', () => {
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const html = fs.readFileSync(path.join(root, 'extension/popup/popup.html'), 'utf8');
    const hint = html.match(/id="agentMouseMovementLockHint">([^<]+)</)?.[1] ?? '';
    expect(hint).toContain('empty area');
    expect(hint).toContain('Done');
    expect(hint).toContain('Return control');
  });
});

describe('labels', () => {
  it('agentLabelFor: roster name, then the call-supplied name, then the bare id', () => {
    expect(agentLabelFor(agents, 's-7f3a')).toBe('Claude · s-7f3a');
    expect(agentLabelFor([], 's-zz', 'Windsurf')).toBe('Windsurf · s-zz');
    expect(agentLabelFor([], 's-zz')).toBe('s-zz');
    expect(agentLabelFor([], null, null)).toBe('agent');
  });

  it('controlBadgeParts: short name in the row, full session in the tooltip', () => {
    const b = controlBadgeParts(running, agents);
    expect(b).toMatchObject({ idle: false, text: '● Claude' });
    expect(b.title).toContain('Claude · s-7f3a');
    expect(b.title).toContain('running a call now');
    expect(controlBadgeParts({ sessionId: null, agentName: null, active: false }, []).text).toBe('○ agent');
  });

  it('escapeHtml covers all five metacharacters', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});

// ---------------------------------------------------------------------------
// Background side of the popup fallback: the status payload's userControls,
// the return-control message running the SAME Done transition as the notch
// (beginResume -> shield restore -> finishTakeover -> finished hook), and
// pin/unpin refusing to strand a live takeover (Task 3 review M4).
// ---------------------------------------------------------------------------

type FakeTab = { id: number; windowId: number; url: string; title: string; active: boolean };
const fakeTabs: FakeTab[] = [
  { id: 3, windowId: 1, url: 'https://example.com/a', title: 'A', active: true },
  { id: 4, windowId: 1, url: 'https://example.com/b', title: 'B', active: false },
  { id: 20, windowId: 2, url: 'https://example.com/x', title: 'X', active: true },
  { id: 21, windowId: 2, url: 'https://example.com/y', title: 'Y', active: false },
];
const messageListeners: Array<(...args: never[]) => unknown> = [];
let failShieldRestore = false;
/** When set, a shield-restore inject waits on it (an in-flight resume). */
let restoreGate: Promise<void> | null = null;
let shieldRestoreCalls = 0;
let lastSessionPersist: Record<string, any> | null = null;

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
    // The shield inject carries the label string as args[0]; the notch
    // configure carries a config object. failShieldRestore breaks only the
    // former, which is how a Done shield-restore failure presents.
    executeScript: async (opts: { args?: unknown[] }) => {
      if (typeof opts.args?.[0] === 'string') {
        shieldRestoreCalls++;
        if (failShieldRestore) throw new Error('cannot script tab');
        if (restoreGate) await restoreGate;
      }
      return [{ frameId: 0, documentId: 'doc-1', result: true }];
    },
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    session: {
      get: async () => ({}),
      set: async (obj: Record<string, any>) => { lastSessionPersist = obj.bcSessionState ?? null; },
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

const { registerEventListeners } = await import('../extension/events.js');
const uc = await import('../extension/lib/user-control.js');
const ucUi = await import('../extension/lib/user-control-ui.js');
const { tabLocks, tabControl } = await import('../extension/lib/state.js');
const { buildStatusPayload, getOpenTabs } = await import('../extension/lib/connection.js');

registerEventListeners();
const onMessage = messageListeners[0] as unknown as (
  msg: Record<string, unknown>, sender: unknown, respond: (r: unknown) => void,
) => unknown;
const popupSender = { id: 'extension-id', url: 'chrome-extension://extension-id/popup/popup.html' };
const pageSender = { id: 'extension-id', url: 'https://example.com/a', tab: { id: 3 }, frameId: 0 };

function sendToBackground(msg: Record<string, unknown>, sender: unknown = popupSender) {
  return new Promise<{ response: Record<string, unknown> | undefined; returned: unknown }>((resolve) => {
    let settled = false;
    let syncResponse: Record<string, unknown> | undefined;
    const returned = onMessage(msg, sender, (response) => {
      if (settled) return;
      settled = true;
      syncResponse = response as Record<string, unknown>;
      // Async answers resolve here; a synchronous answer is resolved below,
      // once `returned` exists.
      queueMicrotask(() => resolve({ response: syncResponse, returned }));
    });
    // A branch that promises no async response (return false) never answers.
    setTimeout(() => { if (!settled) resolve({ response: undefined, returned }); }, 30);
  });
}

/**
 * A live takeover in the user phase, held by Claude's session. `pinned`
 * false is the agent-acting-on-an-existing-tab case: a takeover with no
 * tab lock under it (Task 6 review I-2).
 */
function holdTab(tabId = 3, taskId: string | null = 'task-1', pinned = true) {
  if (pinned) tabLocks.lock(tabId, 's-7f3a');
  const begun = uc.beginTakeover(tabId, { sessionId: 's-7f3a', agentName: 'Claude', taskId });
  return uc.markUserControl(tabId, begun.takeoverId);
}

describe('popup return control + unlock guards (background)', () => {
  const finished: string[] = [];
  const started: string[] = [];

  beforeEach(() => {
    failShieldRestore = false;
    restoreGate = null;
    shieldRestoreCalls = 0;
    lastSessionPersist = null;
    finished.length = 0;
    started.length = 0;
    for (const t of fakeTabs) { uc.forgetUserControl(t.id); ucUi.forgetUserControlUi(t.id); tabControl.release(t.id); }
    tabLocks.unlockAll();
    ucUi.registerUserControlEventHooks({
      started: (record: { takeoverId: string }) => { started.push(record.takeoverId); },
      finished: (record: { takeoverId: string }) => { finished.push(record.takeoverId); },
    });
  });

  it('status payload carries userControls in the plan shape, incl. other-window tabs', async () => {
    const held = holdTab(20);
    const tabs = await getOpenTabs();
    // Tab 20 is user-controlled in another window: listed even though the
    // popup opened in window 1; idle tab 21 stays hidden.
    expect(tabs.map((t: { id: number }) => t.id)).toContain(20);
    expect(tabs.map((t: { id: number }) => t.id)).not.toContain(21);
    const payload = buildStatusPayload(null, tabs);
    expect(payload.userControls).toEqual([{
      tabId: 20, sessionId: 's-7f3a', agentName: 'Claude', taskId: 'task-1',
      phase: 'user', takeoverId: held.takeoverId,
    }]);
  });

  it('return control runs the Done transition: shield restored, record finished once, lock kept', async () => {
    const held = holdTab(3);
    const waiter = uc.waitForUserDone(3, 5000, undefined);
    const { response, returned } = await sendToBackground(
      { type: 'returnUserControl', tabId: 3, takeoverId: held.takeoverId },
    );
    expect(returned).toBe(true); // async: the shield restore answers
    expect(response).toEqual({ success: true, phase: 'agent' });
    expect(uc.userControlFor(3)).toBeNull();
    expect(finished).toEqual([held.takeoverId]); // exactly one finished frame hook
    expect(tabLocks.owner(3)).toBe('s-7f3a'); // ownership was borrowed, not released
    await expect(waiter).resolves.toMatchObject({ done: true, takeoverId: held.takeoverId });
    // A stale second click is a harmless no-op, not a second finish.
    const again = await sendToBackground({ type: 'returnUserControl', tabId: 3, takeoverId: held.takeoverId });
    expect(again.response).toEqual({ success: true, phase: 'agent' });
    expect(finished).toEqual([held.takeoverId]);
  });

  it('a failed shield restore keeps the user in control and return can be retried', async () => {
    const held = holdTab(3);
    failShieldRestore = true;
    const failed = await sendToBackground({ type: 'returnUserControl', tabId: 3, takeoverId: held.takeoverId });
    expect(failed.response).toMatchObject({ success: false, phase: 'user' });
    expect(uc.userControlFor(3)).toMatchObject({ phase: 'user', takeoverId: held.takeoverId });
    expect(finished).toEqual([]);
    failShieldRestore = false;
    const retried = await sendToBackground({ type: 'returnUserControl', tabId: 3, takeoverId: held.takeoverId });
    expect(retried.response).toEqual({ success: true, phase: 'agent' });
    expect(finished).toEqual([held.takeoverId]);
  });

  it('only the popup may return control, and only for the live takeover', async () => {
    const held = holdTab(3);
    const fromPage = await sendToBackground(
      { type: 'returnUserControl', tabId: 3, takeoverId: held.takeoverId }, pageSender,
    );
    expect(fromPage.response).toBeUndefined();
    const stale = await sendToBackground({ type: 'returnUserControl', tabId: 3, takeoverId: 'takeover-old' });
    expect(stale.response).toMatchObject({ success: false });
    expect(uc.userControlFor(3)).toMatchObject({ phase: 'user', takeoverId: held.takeoverId });
    expect(finished).toEqual([]);
  });

  it('unlock/lock mid-takeover refuse instead of stranding the record and gate', async () => {
    const held = holdTab(3);
    tabLocks.lock(4, 's-91bc');
    const unpin = await sendToBackground({ type: 'unlockTab', tabId: 3 });
    expect(unpin.response).toMatchObject({ success: false, error: expect.stringMatching(/return control/i) });
    const repin = await sendToBackground({ type: 'lockTab', tabId: 3, sessionId: 's-91bc' });
    expect(repin.response).toMatchObject({ success: false, error: expect.stringMatching(/return control/i) });
    // Unlock-all frees the other tab and reports the one it skipped.
    const all = await sendToBackground({ type: 'unlockAll' });
    expect(all.response).toMatchObject({ success: true, skippedUserControl: [3] });
    expect(tabLocks.owner(4)).toBeUndefined();
    // Nothing stranded: lock, record and gate all still belong to the takeover.
    expect(tabLocks.owner(3)).toBe('s-7f3a');
    expect(uc.userControlFor(3)).toMatchObject({ phase: 'user', takeoverId: held.takeoverId });
    // Return control first, then unpin works as before.
    await sendToBackground({ type: 'returnUserControl', tabId: 3, takeoverId: held.takeoverId });
    const after = await sendToBackground({ type: 'unlockTab', tabId: 3 });
    expect(after.response).toMatchObject({ success: true, previousSession: 's-7f3a' });
    expect(tabLocks.owner(3)).toBeUndefined();
  });

  it('unlock-all skips and reports a held-but-unpinned tab, and keeps its record and gate', async () => {
    // No lock under the takeover: deriving skipped tabs from the lock
    // snapshot (the old code) reports [] and runs the full stale
    // unlockAll() semantics under a live takeover (Task 6 review I-2).
    const held = holdTab(3, 'task-1', false);
    tabLocks.lock(4, 's-91bc');
    const all = await sendToBackground({ type: 'unlockAll' });
    expect(all.response).toMatchObject({ success: true, skippedUserControl: [3] });
    expect(tabLocks.owner(4)).toBeUndefined();
    expect(uc.userControlFor(3)).toMatchObject({ phase: 'user', takeoverId: held.takeoverId });
    expect(uc.userControlGate(3, 'browser_click', {})).toMatchObject({ blocked: true, code: 'USER_IN_CONTROL' });
    // The persisted state still carries the record: no stale clearing.
    expect(lastSessionPersist?.userControl?.records?.map((r: any) => r.takeoverId)).toContain(held.takeoverId);
    // Pin/unpin on the unpinned held tab refuse the same way.
    const unpin = await sendToBackground({ type: 'unlockTab', tabId: 3 });
    expect(unpin.response).toMatchObject({ success: false, error: expect.stringMatching(/return control/i) });
    const repin = await sendToBackground({ type: 'lockTab', tabId: 3, sessionId: 's-91bc' });
    expect(repin.response).toMatchObject({ success: false, error: expect.stringMatching(/return control/i) });
    expect(uc.userControlFor(3)).toMatchObject({ phase: 'user', takeoverId: held.takeoverId });
  });

  it('pending rescue: a takeover whose suspend never completed returns, finished once, no started', async () => {
    tabLocks.lock(3, 's-7f3a');
    const begun = uc.beginTakeover(3, { sessionId: 's-7f3a', agentName: 'Claude', taskId: 'task-1' });
    expect(uc.userControlFor(3)).toMatchObject({ phase: 'takeover-pending' });
    const waiter = uc.waitForUserDone(3, 5000, undefined);
    const { response } = await sendToBackground(
      { type: 'returnUserControl', tabId: 3, takeoverId: begun.takeoverId },
    );
    expect(response).toEqual({ success: true, phase: 'agent' });
    expect(uc.userControlFor(3)).toBeNull();
    expect(started).toEqual([]); // the suspend never landed, so no started hook
    expect(finished).toEqual([begun.takeoverId]); // exactly one finished
    expect(shieldRestoreCalls).toBeGreaterThan(0); // the shield was restored
    await expect(waiter).resolves.toMatchObject({ done: true, takeoverId: begun.takeoverId });
  });

  it('return during an in-flight resume joins it instead of double-finishing', async () => {
    const held = holdTab(3);
    let releaseRestore!: () => void;
    restoreGate = new Promise<void>((resolve) => { releaseRestore = resolve; });
    const first = sendToBackground({ type: 'returnUserControl', tabId: 3, takeoverId: held.takeoverId });
    // Let the first return reach the (gated) shield restore.
    for (let i = 0; i < 50 && shieldRestoreCalls === 0; i++) await new Promise((r) => setTimeout(r, 1));
    expect(shieldRestoreCalls).toBeGreaterThan(0);
    expect(uc.userControlFor(3)).toMatchObject({ phase: 'resuming' });
    const restoresInFlight = shieldRestoreCalls;
    const second = sendToBackground({ type: 'returnUserControl', tabId: 3, takeoverId: held.takeoverId });
    await new Promise((r) => setTimeout(r, 10));
    expect(finished).toEqual([]); // still joined, not finished early
    releaseRestore();
    const [a, b] = await Promise.all([first, second]);
    expect(a.response).toEqual({ success: true, phase: 'agent' });
    expect(b.response).toEqual({ success: true, phase: 'agent' });
    expect(finished).toEqual([held.takeoverId]); // one finish for both callers
    expect(shieldRestoreCalls).toBe(restoresInFlight); // one restore, joined
    expect(uc.userControlFor(3)).toBeNull();
  });

  it('return with no UI registry entry (worker recycle) rebuilds it and still finishes', async () => {
    const held = holdTab(3);
    await ucUi.installUserControlUi(3, { sessionId: 's-7f3a', agentName: 'Claude', taskId: 'task-1' });
    expect(ucUi.userControlUiFor(3)).not.toBeNull();
    ucUi.forgetUserControlUi(3); // the recycle lost the registry, not the record
    expect(ucUi.userControlUiFor(3)).toBeNull();
    const { response } = await sendToBackground(
      { type: 'returnUserControl', tabId: 3, takeoverId: held.takeoverId },
    );
    expect(response).toEqual({ success: true, phase: 'agent' });
    expect(finished).toEqual([held.takeoverId]);
    expect(uc.userControlFor(3)).toBeNull();
    expect(ucUi.userControlUiFor(3)).toMatchObject({ phase: 'agent' }); // rebuilt from the record
  });

  it('return of a resuming record with no completion in flight (recycle) restores and finishes', async () => {
    const held = holdTab(3);
    uc.beginResume(3, held.takeoverId); // Done began, then the worker died
    expect(uc.userControlFor(3)).toMatchObject({ phase: 'resuming' });
    const { response } = await sendToBackground(
      { type: 'returnUserControl', tabId: 3, takeoverId: held.takeoverId },
    );
    expect(response).toEqual({ success: true, phase: 'agent' });
    expect(finished).toEqual([held.takeoverId]);
    expect(uc.userControlFor(3)).toBeNull();
  });
});
