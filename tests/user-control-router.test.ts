import { vi, describe, it, expect, beforeAll, beforeEach } from 'vitest';

/**
 * Task 3: the router/CDP gate that freezes the owning agent while the user
 * controls a tab, in-flight interruption, daemon userControl frames, and the
 * lifecycle (navigation, worker recycle, replacement, close, session release).
 */

const sent = vi.hoisted(() => [] as Array<Record<string, any>>);
const injections = vi.hoisted(() => [] as Array<Record<string, any>>);
const debuggerCalls = vi.hoisted(() => [] as Array<{ tabId: number; method: string; params: any }>);
const listeners = vi.hoisted(() => ({
  message: [] as Array<(...args: any[]) => any>,
  removed: [] as Array<(...args: any[]) => any>,
  replaced: [] as Array<(...args: any[]) => any>,
  committed: [] as Array<(...args: any[]) => any>,
  webRequest: {} as Record<string, (...args: any[]) => any>,
  createdTarget: null as null | ((...args: any[]) => any),
  debuggerEvent: null as null | ((...args: any[]) => any),
}));

vi.mock('../extension/lib/connection.js', () => ({
  sendJson: (obj: Record<string, unknown>) => { sent.push(obj); return true; },
  updateBadge: () => {},
  broadcastStatus: async () => {},
  isWsConnected: () => true,
  setCurrentActivity: () => {},
  getOpenTabs: async () => [],
  buildStatusPayload: () => ({}),
  applyPort: () => ({}),
  applyToken: () => ({}),
  applyBrowserLabel: async () => ({}),
  applyEnrollment: async () => {},
  requestVaultUi: async () => ({}),
  sendVaultUiClosed: () => {},
  sendVaultProtectionTabRemoved: () => {},
}));

const tabStore = new Map<number, { id: number; windowId: number; url: string; title: string; active: boolean }>();
let scriptingImpl: (opts: any) => Promise<any[]> = async (opts) => {
  const frameIds = opts.target.frameIds ?? (opts.target.allFrames ? [0, 2] : [0]);
  return frameIds.map((frameId: number) => ({ result: true, frameId, documentId: `doc-${frameId}` }));
};
let debuggerImpl: (target: any, method: string, params: any) => Promise<any> = async () => ({});

(globalThis as any).chrome = {
  tabs: {
    get: async (id: number) => tabStore.get(id) ?? Promise.reject(new Error(`No tab ${id}`)),
    query: async (q: any) => {
      const all = [...tabStore.values()];
      return q?.active ? all.filter((t) => t.active) : all;
    },
    update: async () => ({}),
    remove: async () => ({}),
    create: async () => ({ id: 99 }),
    onRemoved: { addListener: (fn: any) => { listeners.removed.push(fn); } },
    onReplaced: { addListener: (fn: any) => { listeners.replaced.push(fn); } },
    onUpdated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
  },
  webNavigation: {
    getFrame: async () => ({ frameId: 0, documentId: 'doc-0', url: 'https://example.com/page' }),
    getAllFrames: async () => [{ frameId: 0, documentId: 'doc-0', url: 'https://example.com/page' }],
    onCommitted: { addListener: (fn: any) => { listeners.committed.push(fn); } },
    onCreatedNavigationTarget: { addListener: (fn: any) => { listeners.createdTarget = fn; } },
  },
  scripting: {
    executeScript: async (opts: any) => {
      injections.push({ target: opts.target, func: opts.func?.toString() ?? '', funcName: opts.func?.name ?? '', args: opts.args ?? [], files: opts.files, world: opts.world });
      return scriptingImpl(opts);
    },
  },
  action: { setBadgeBackgroundColor: () => {}, setBadgeText: () => {} },
  storage: {
    session: { get: async () => ({}), set: async () => {} },
    local: { get: async () => ({ agentCursor: false, agentMouseMovementLock: true }), set: async () => {}, remove: async () => {} },
  },
  runtime: {
    id: 'extension-id',
    getURL: (path: string) => `chrome-extension://extension-id/${path}`,
    sendMessage: async () => {},
    onMessage: { addListener: (fn: any) => { listeners.message.push(fn); } },
  },
  alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
  webRequest: {
    onBeforeRequest: { addListener: (fn: any) => { listeners.webRequest.before = fn; } },
    onSendHeaders: { addListener: (fn: any) => { listeners.webRequest.send = fn; } },
    onCompleted: { addListener: (fn: any) => { listeners.webRequest.completed = fn; } },
    onErrorOccurred: { addListener: (fn: any) => { listeners.webRequest.error = fn; } },
  },
  debugger: {
    attach: async () => {},
    detach: async () => {},
    sendCommand: async (target: any, method: string, params: any) => {
      debuggerCalls.push({ tabId: target.tabId, method, params });
      return debuggerImpl(target, method, params);
    },
    onEvent: { addListener: (fn: any) => { listeners.debuggerEvent = fn; } },
    onDetach: { addListener: () => {} },
  },
};

const { handleMessage } = await import('../extension/dispatch/router.js');
const { tabLocks, tabControl, taskLockShields, wedgedTabs, networkByTab, bodyCaptureByTab, tabSettingOwner, loadSessionState } =
  await import('../extension/lib/state.js');
const {
  beginTakeover, markUserControl, beginResume, finishTakeover, userControlFor, forgetUserControl,
} = await import('../extension/lib/user-control.js');
const { handleUserControlMessage, forgetUserControlUi, userControlUiFor, registerUserControlShieldHooks } =
  await import('../extension/lib/user-control-ui.js');
const overlay = await import('../extension/lib/overlay.js');
const { registerEventListeners } = await import('../extension/events.js');
const { ensureCdp, sendAttached, getOpenDialog, takeFileChooser } = await import('../extension/lib/cdp-session.js');
const { handleNavigate } = await import('../extension/handlers/navigation.js');
const { handleTabs } = await import('../extension/handlers/tabs.js');
const { pendingUserControlEvents, resendUserControlEvents } = await import('../extension/lib/user-control-events.js');

const flush = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const frame = (id: string) => sent.find((f) => f.id === id);
const exactError = (tabId: number) =>
  `USER_IN_CONTROL: The user is controlling tab ${tabId}. Wait with browser_wait {tabId:${tabId}, until:"user-done"}; then take a fresh snapshot before acting.`;
const uiConfigs = () => injections
  .filter((i) => i.func.includes('__bcUserControl'))
  .map((i) => i.args[0] as Record<string, any>)
  .filter(Boolean);
const uiSender = (tabId = 3, frameId = 0) => ({
  id: 'extension-id', tab: { id: tabId }, frameId, documentId: `doc-${frameId}`, url: 'https://example.com/page',
});
const sendUi = (msg: Record<string, unknown>, sender: Record<string, unknown>) =>
  new Promise<Record<string, any>>((resolve) => { handleUserControlMessage(msg, sender, resolve); });

/** A live user-phase takeover on tab 3 owned by s1 (no UI involved). */
function takeControl(tabId = 3, sessionId = 's1', taskId: string | null = null) {
  const begun = beginTakeover(tabId, { sessionId, agentName: 'Vitest', taskId })!;
  return markUserControl(tabId, begun.takeoverId)!;
}
function finishControl(tabId = 3) {
  const record = userControlFor(tabId)!;
  beginResume(tabId, record.takeoverId);
  return finishTakeover(tabId, record.takeoverId)!;
}
/** Install the movement shield + pill and return the UI token. */
async function installPill(tabId = 3, sessionId = 's1', taskId: string | null = null) {
  await overlay.showLockShield(tabId, 'agent Vitest controlling the tab', false, true,
    { sessionId, agentName: 'Vitest', taskId });
  return uiConfigs().at(-1)!.token as string;
}

beforeAll(async () => {
  registerEventListeners();
  // Boot order: listeners first, then the session load capture waits for.
  await loadSessionState();
});

beforeEach(async () => {
  sent.length = 0;
  injections.length = 0;
  debuggerCalls.length = 0;
  tabStore.clear();
  tabLocks.unlockAll();
  tabControl.clear();
  taskLockShields.clear();
  wedgedTabs.clear();
  for (const tabId of [3, 4, 5, 7]) { forgetUserControl(tabId); forgetUserControlUi(tabId); }
  listeners.debuggerEvent?.({ tabId: 3 }, 'Page.javascriptDialogClosed', {});
  for (const pending of pendingUserControlEvents()) {
    await handleMessage({ type: 'userControlAck', takeoverId: pending.takeoverId, phase: pending.phase, ok: true });
  }
  sent.length = 0;
  scriptingImpl = async (opts) => {
    const frameIds = opts.target.frameIds ?? (opts.target.allFrames ? [0, 2] : [0]);
    return frameIds.map((frameId: number) => ({ result: true, frameId, documentId: `doc-${frameId}` }));
  };
  debuggerImpl = async () => ({});
  tabStore.set(3, { id: 3, windowId: 1, url: 'https://example.com/page', title: 'Secret Page', active: true });
});

describe('router gate during user control', () => {
  it('refuses every tab-targeted tool for the owning session before dispatch, with not-started evidence', async () => {
    tabLocks.lock(3, 's1');
    const record = takeControl(3, 's1', 'task-1');
    const calls: Array<[string, Record<string, unknown>]> = [
      ['browser_snapshot', { tabId: 3 }],
      ['browser_text', { tabId: 3 }],
      ['browser_screenshot', { tabId: 3 }],
      ['browser_click', { tabId: 3, target: 'e1' }],
      ['browser_type', { tabId: 3, target: 'e1', text: 'x' }],
      ['browser_fill', { tabId: 3, fields: [] }],
      ['browser_scroll', { tabId: 3, dy: 100 }],
      ['browser_evaluate', { tabId: 3, expression: 'document.title' }],
      ['browser_handle_dialog', { tabId: 3, action: 'accept' }],
      ['browser_emulate', { tabId: 3, reset: true }],
      ['browser_logs', { tabId: 3 }],
      ['browser_mock', { tabId: 3, rules: [] }],
      ['browser_inspect_element', { tabId: 3, target: 'e1' }],
      ['browser_classify_action', { tabId: 3, target: 'e1' }],
      ['browser_memory_internal_context', { tabId: 3 }],
      ['browser_navigate', { tabId: 3, url: 'https://example.com/other' }],
      ['browser_tabs', { action: 'close', tabId: 3 }],
      ['browser_tabs', { action: 'focus', tabId: 3 }],
      ['browser_wait', { tabId: 3, target: 'e1', timeout: 1 }],
      ['browser_wait', { tabId: 3, url: 'example', timeout: 1 }],
      ['browser_wait', { tabId: 3, ms: 1 }],
      ['browser_wait', { tabId: 3, until: 'stable', timeout: 1 }],
      ['browser_nope', { tabId: 3 }],
    ];
    for (const [index, [tool, params]] of calls.entries()) {
      await handleMessage({ id: `g${index}`, tool, params, sessionId: 's1', agentName: 'Vitest' });
    }
    await flush();
    for (const [index, [tool]] of calls.entries()) {
      const reply = frame(`g${index}`);
      expect(reply, tool).toMatchObject({ success: false, error: exactError(3) });
      expect(reply!.result.userControl, tool).toMatchObject({
        code: 'USER_IN_CONTROL', tabId: 3, takeoverId: record.takeoverId, epoch: record.epoch,
        sessionId: 's1', taskId: 'task-1', phase: 'user', dispatchState: 'not-started', started: false,
      });
    }
    // Nothing reached the page, the debugger, or tab mutation.
    expect(injections).toEqual([]);
    expect(debuggerCalls).toEqual([]);
    expect(tabStore.has(3)).toBe(true);
  });

  it('gates in takeover-pending and resuming too', async () => {
    const begun = beginTakeover(3, { sessionId: 's1' })!;
    await handleMessage({ id: 'p1', tool: 'browser_snapshot', params: { tabId: 3 }, sessionId: 's1' });
    expect(frame('p1')).toMatchObject({ success: false, error: exactError(3) });
    expect(frame('p1')!.result.userControl.phase).toBe('takeover-pending');
    markUserControl(3, begun.takeoverId);
    beginResume(3, begun.takeoverId);
    await handleMessage({ id: 'p2', tool: 'browser_snapshot', params: { tabId: 3 }, sessionId: 's1' });
    expect(frame('p2')).toMatchObject({ success: false, error: exactError(3) });
    expect(frame('p2')!.result.userControl.phase).toBe('resuming');
  });

  it('another session still gets TAB_LOCKED, with no takeover evidence leaked', async () => {
    tabLocks.lock(3, 's1');
    const record = takeControl(3, 's1');
    await handleMessage({ id: 'o1', tool: 'browser_snapshot', params: { tabId: 3 }, sessionId: 's2' });
    await handleMessage({ id: 'o2', tool: 'browser_tabs', params: { action: 'close', tabId: 3 }, sessionId: 's2' });
    await handleMessage({ id: 'o3', tool: 'browser_wait', params: { tabId: 3, until: 'user-done', timeout: 1 }, sessionId: 's2' });
    await flush();
    for (const id of ['o1', 'o2', 'o3']) {
      expect(frame(id)?.success, id).toBe(false);
      expect(String(frame(id)?.error), id).toMatch(/^TAB_LOCKED: tab 3 is locked by/);
      expect(JSON.stringify(frame(id)), id).not.toContain(record.takeoverId);
      expect(frame(id)?.result?.userControl, id).toBeUndefined();
    }
    // Ownership is retained for the owner throughout.
    expect(tabLocks.owner(3)).toBe('s1');
    expect(userControlFor(3)).toMatchObject({ sessionId: 's1', phase: 'user' });
  });

  it('browser_tabs list is exempt and exposes user control on the owner tab only', async () => {
    tabLocks.lock(3, 's1');
    const record = takeControl(3, 's1', 'task-9');
    tabStore.set(4, { id: 4, windowId: 1, url: 'https://example.com/other', title: 'Other', active: false });
    await handleMessage({ id: 'l1', tool: 'browser_tabs', params: { action: 'list' }, sessionId: 's1' });
    await handleMessage({ id: 'l2', tool: 'browser_tabs', params: { action: 'list' }, sessionId: 's2' });
    const own = frame('l1')!.result;
    expect(frame('l1')?.success).toBe(true);
    expect(own.text).toContain('3 [own, user controlling]');
    expect(own.tabs[0].userControl).toMatchObject({
      phase: 'user', takeoverId: record.takeoverId, epoch: record.epoch, sessionId: 's1', taskId: 'task-9',
    });
    const other = frame('l2')!.result;
    expect(other.text).not.toContain('Secret Page');
    expect(other.text).not.toContain('user controlling');
    expect(JSON.stringify(other)).not.toContain(record.takeoverId);
    expect(other.otherAgentTabs).toBe(1);
  });

  it('a task tabs-list does not try to reinstall the shield over user control', async () => {
    tabLocks.lock(3, 's1');
    takeControl(3, 's1', 'task-9');
    await handleMessage({
      id: 'l3', tool: 'browser_tabs', params: { action: 'list' }, sessionId: 's1',
      activityContext: { taskId: 'task-9' },
    });
    expect(frame('l3')?.success).toBe(true);
    expect(injections.filter((i) => i.func.includes('__bc-lock-shield') && i.args[2] === true)).toEqual([]);
  });

  it('vault actions on the tab are gated', async () => {
    takeControl(3, 's1');
    await handleMessage({
      type: 'vaultAction', id: 'v901', action: 'fill', sessionId: 's1',
      params: { tabId: 3, origin: 'https://example.com' },
    });
    const reply = sent.find((f) => f.type === 'vaultActionResponse' && f.id === 'v901');
    expect(reply?.result).toMatchObject({ success: false, code: 'USER_IN_CONTROL', error: exactError(3) });
    expect(reply?.result.userControl).toMatchObject({ dispatchState: 'not-started', started: false });
    expect(injections).toEqual([]);
  });
});

describe('browser_wait until user-done (extension side)', () => {
  it('returns immediately when the user is not in control', async () => {
    await handleMessage({ id: 'w0', tool: 'browser_wait', params: { tabId: 3, until: 'user-done', timeout: 1000 }, sessionId: 's1' });
    await flush(10);
    expect(frame('w0')?.success).toBe(true);
    expect(frame('w0')!.result.userControl).toMatchObject({ done: true, reason: 'not-controlled', tabId: 3 });
    expect(frame('w0')!.result.text).toContain('fresh snapshot');
  });

  it('waits, reports still-waiting at timeout, and resolves after Done', async () => {
    const record = takeControl(3, 's1');
    await handleMessage({ id: 'w1', tool: 'browser_wait', params: { tabId: 3, until: 'user-done', timeout: 30 }, sessionId: 's1' });
    await flush(80);
    expect(frame('w1')?.success).toBe(true);
    expect(frame('w1')!.result.text).toContain('still waiting');
    expect(frame('w1')!.result.userControl).toMatchObject({
      done: false, timedOut: true, takeoverId: record.takeoverId, phase: 'user',
    });

    const waiting = handleMessage({ id: 'w2', tool: 'browser_wait', params: { tabId: 3, until: 'user-done', timeout: 5000 }, sessionId: 's1' });
    await flush(20);
    expect(frame('w2')).toBeUndefined();
    finishControl(3);
    await waiting;
    await flush(10);
    expect(frame('w2')?.success).toBe(true);
    expect(frame('w2')!.result.userControl).toMatchObject({ done: true, reason: 'finished', takeoverId: record.takeoverId });
  });

  it('does not queue behind the tab mutex', async () => {
    // An in-flight call holds the mutex; the wait must still answer at timeout.
    const slow = handleMessage({ id: 'w3', tool: 'browser_wait', params: { tabId: 3, ms: 200 }, sessionId: 's1' });
    await flush(20);
    takeControl(3, 's1');
    await handleMessage({ id: 'w4', tool: 'browser_wait', params: { tabId: 3, until: 'user-done', timeout: 30 }, sessionId: 's1' });
    await flush(80);
    expect(frame('w4')!.result.userControl).toMatchObject({ done: false, timedOut: true });
    await slow;
    await flush(250); // let the interrupted zombie settle and free the mutex
  });
});

describe('queued and in-flight interruption', () => {
  it('aborts the in-flight call at takeover, answers USER_IN_CONTROL in-flight, and refuses the queued call at the front', async () => {
    const slow = handleMessage({ id: 'q1', tool: 'browser_wait', params: { tabId: 3, ms: 300 }, sessionId: 's1' });
    await flush(30); // q1 is dispatching, holding the mutex
    const queued = handleMessage({ id: 'q2', tool: 'browser_snapshot', params: { tabId: 3 }, sessionId: 's1' });
    await flush(10);
    takeControl(3, 's1');
    await flush(20);
    // Answered promptly, before the zombie handler settles.
    expect(frame('q1')).toMatchObject({ success: false, error: exactError(3) });
    expect(frame('q1')!.result.userControl).toMatchObject({ dispatchState: 'in-flight', started: true });
    expect(frame('q2')).toBeUndefined();
    await Promise.all([slow, queued]);
    await flush(400);
    expect(frame('q2')).toMatchObject({ success: false, error: exactError(3) });
    expect(frame('q2')!.result.userControl).toMatchObject({ dispatchState: 'not-started', started: false });
    // Exactly one answer each; the snapshot handler never ran.
    expect(sent.filter((f) => f.id === 'q1')).toHaveLength(1);
    expect(sent.filter((f) => f.id === 'q2')).toHaveLength(1);
  });

  it('a queued call interrupted by takeover stays refused even if Done lands before it reaches the front', async () => {
    const slow = handleMessage({ id: 'q3', tool: 'browser_wait', params: { tabId: 3, ms: 120 }, sessionId: 's1' });
    await flush(30);
    const queued = handleMessage({ id: 'q4', tool: 'browser_snapshot', params: { tabId: 3 }, sessionId: 's1' });
    await flush(10);
    takeControl(3, 's1');
    await flush(10);
    finishControl(3); // Done before the zombie settles and q4 reaches the front
    await Promise.all([slow, queued]);
    await flush(200);
    expect(frame('q4')).toMatchObject({ success: false, error: exactError(3) });
    expect(frame('q4')!.result.userControl).toMatchObject({ dispatchState: 'not-started', started: false });
  });

  it('suppresses an in-flight observation result that settles after takeover', async () => {
    let releaseScript!: (value: any[]) => void;
    scriptingImpl = async (opts) => {
      if (opts.func?.name === 'PAGE_FALLBACK_INSTALL' || String(opts.func).includes('__bcFallback')) {
        return await new Promise((resolve) => { releaseScript = resolve; });
      }
      const frameIds = opts.target.frameIds ?? (opts.target.allFrames ? [0, 2] : [0]);
      return frameIds.map((frameId: number) => ({ result: true, frameId, documentId: `doc-${frameId}` }));
    };
    const call = handleMessage({ id: 's9', tool: 'browser_snapshot', params: { tabId: 3 }, sessionId: 's1' });
    await flush(40);
    takeControl(3, 's1');
    await flush(20);
    expect(frame('s9')).toMatchObject({ success: false, error: exactError(3) });
    expect(frame('s9')!.result.userControl.dispatchState).toBe('in-flight');
    releaseScript([{ frameId: 0, documentId: 'doc-0', result: { success: true, text: 'SECRET-OBSERVATION' } }]);
    await call;
    await flush(80);
    expect(sent.filter((f) => f.id === 's9')).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain('SECRET-OBSERVATION');
  });

  it('interrupts an in-flight vault fill and suppresses its result', async () => {
    const vault = await import('../extension/lib/vault-actions.js');
    await vault.restoreVaultRuntimeState();
    let releaseFill!: (value: any[]) => void;
    let fillStarted!: () => void;
    const started = new Promise<void>((resolve) => { fillStarted = resolve; });
    const base = scriptingImpl;
    scriptingImpl = async (opts) => {
      if (opts.func?.name === 'inspectPasswordField') {
        return [{ frameId: 0, documentId: 'doc-0', result: {
          candidateCount: 1, suitable: true, documentOrigin: 'https://example.com',
        } }];
      }
      if (opts.func?.name === 'fillInspectedPassword') {
        fillStarted();
        return await new Promise((resolve) => { releaseFill = resolve; });
      }
      return base(opts);
    };
    const inspection = await vault.handleVaultAction('inspect', { tabId: 3 }) as any;
    const call = handleMessage({
      type: 'vaultAction', id: 'v902', action: 'fill', sessionId: 's1',
      params: {
        tabId: 3, origin: 'https://example.com', documentId: 'doc-0',
        targetDocumentId: 'doc-0', frameId: 0, nonce: inspection.nonce, password: 'fixture-only-secret',
      },
    });
    await started;
    takeControl(3, 's1');
    await flush(30);
    const replies = sent.filter((f) => f.type === 'vaultActionResponse' && f.id === 'v902');
    expect(replies).toHaveLength(1);
    expect(replies[0].result).toMatchObject({ success: false, code: 'USER_IN_CONTROL', error: exactError(3) });
    expect(replies[0].result.userControl).toMatchObject({ dispatchState: 'in-flight', started: true });
    releaseFill([{ frameId: 0, documentId: 'doc-0', result: { success: true, retained: true, filled_fields: 1 } }]);
    await call;
    await flush(30);
    expect(sent.filter((f) => f.type === 'vaultActionResponse' && f.id === 'v902')).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain('fixture-only-secret');
  });

  it('interrupts a mutex-bypass dialog call in flight', async () => {
    let releaseDialog!: () => void;
    debuggerImpl = async (_target, method) => {
      if (method === 'Page.handleJavaScriptDialog') {
        await new Promise<void>((resolve) => { releaseDialog = resolve; });
      }
      return {};
    };
    const call = handleMessage({ id: 'd9', tool: 'browser_handle_dialog', params: { tabId: 3, action: 'accept' }, sessionId: 's1' });
    await flush(40);
    takeControl(3, 's1');
    await flush(20);
    expect(frame('d9')).toMatchObject({ success: false, error: exactError(3) });
    expect(frame('d9')!.result.userControl.dispatchState).toBe('in-flight');
    releaseDialog();
    await call;
    await flush(20);
    expect(sent.filter((f) => f.id === 'd9')).toHaveLength(1);
  });
});

describe('CDP input gate', () => {
  it('blocks agent input in pending/user/resuming except releases, so Done cannot be pressed', async () => {
    const send = await ensureCdp(3);
    const begun = beginTakeover(3, { sessionId: 's1' })!;
    const blocked: Array<[string, any]> = [
      ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 400, y: 20, button: 'left', clickCount: 1 }],
      ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 400, y: 20 }],
      ['Input.dispatchMouseEvent', { type: 'mouseWheel', x: 1, y: 1, deltaY: 10 }],
      ['Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter' }],
      ['Input.dispatchKeyEvent', { type: 'char', text: 'x' }],
      ['Input.insertText', { text: 'secret' }],
      ['Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [] }],
      ['Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: {} }],
      ['Input.setInterceptDrags', { enabled: true }],
    ];
    for (const phase of ['takeover-pending', 'user', 'resuming'] as const) {
      if (phase === 'user') markUserControl(3, begun.takeoverId);
      if (phase === 'resuming') beginResume(3, begun.takeoverId);
      debuggerCalls.length = 0;
      for (const [method, params] of blocked) {
        await expect(send(method, params), `${phase} ${method} ${params.type}`).rejects.toThrow(exactError(3));
      }
      expect(debuggerCalls, phase).toEqual([]);
      const releases: Array<[string, any]> = [
        ['Input.dispatchMouseEvent', { type: 'mouseReleased', x: 1, y: 1, button: 'left' }],
        ['Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter' }],
        ['Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }],
        ['Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }],
        ['Input.dispatchDragEvent', { type: 'cancel', x: 1, y: 1, data: {} }],
        ['Input.setInterceptDrags', { enabled: false }],
      ];
      for (const [method, params] of releases) await send(method, params);
      expect(debuggerCalls.map((c) => c.method)).toEqual(releases.map(([m]) => m));
    }
    // sendAttached is gated the same way.
    await expect(sendAttached(3, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 1, y: 1 }))
      .rejects.toThrow(exactError(3));
    finishTakeover(3, begun.takeoverId);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 1, y: 1, button: 'left' });
  });

  it('refuses mutating/observing non-input CDP during user control, cleanup allowlist still passes', async () => {
    const send = await ensureCdp(3);
    takeControl(3, 's1');
    const blocked: Array<[string, any]> = [
      ['Fetch.enable', { patterns: [{ urlPattern: '*' }] }],
      ['Fetch.fulfillRequest', { requestId: 'x', responseCode: 200 }],
      ['Fetch.failRequest', { requestId: 'x', errorReason: 'BlockedByClient' }],
      ['Network.enable', {}],
      ['Network.getResponseBody', { requestId: 'x' }],
      ['Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }],
      ['Runtime.enable', {}],
      ['Runtime.evaluate', { expression: 'document.title' }],
      ['Runtime.callFunctionOn', { objectId: '1', functionDeclaration: '() => 1' }],
      ['Runtime.discardConsoleEntries', {}],
      ['Page.enable', {}],
      ['Page.handleJavaScriptDialog', { accept: true }],
      ['Page.captureScreenshot', {}],
      ['Page.getLayoutMetrics', {}],
      ['Page.startScreencast', {}],
      ['Page.setInterceptFileChooserDialog', { enabled: true, cancel: true }],
      ['Emulation.setDeviceMetricsOverride', { width: 800, height: 600, deviceScaleFactor: 1, mobile: false }],
      ['Emulation.setFocusEmulationEnabled', { enabled: true }],
      ['Emulation.setCPUThrottlingRate', { rate: 4 }],
      ['Emulation.setGeolocationOverride', { latitude: 1, longitude: 2, accuracy: 1 }],
      ['Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }],
      ['Emulation.setUserAgentOverride', { userAgent: 'Zombie' }],
      ['DOM.getDocument', {}],
      ['DOM.setFileInputFiles', { files: ['/tmp/x'], objectId: '1' }],
      ['CSS.enable', {}],
      ['Debugger.enable', {}],
      ['Debugger.setSkipAllPauses', { skip: true }],
    ];
    debuggerCalls.length = 0;
    for (const [method, params] of blocked) {
      await expect(send(method, params), method).rejects.toThrow(exactError(3));
      await expect(sendAttached(3, method, params), `attached ${method}`).rejects.toThrow(exactError(3));
    }
    expect(debuggerCalls).toEqual([]);
    const cleanup: Array<[string, any]> = [
      ['Fetch.continueRequest', { requestId: 'x' }],
      ['Fetch.disable', {}],
      ['Network.disable', {}],
      ['Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }],
      ['Runtime.disable', {}],
      ['Runtime.releaseObjectGroup', { objectGroup: 'g' }],
      ['Page.setInterceptFileChooserDialog', { enabled: false }],
      ['Page.stopScreencast', {}],
      ['Emulation.clearDeviceMetricsOverride', {}],
      ['Emulation.clearGeolocationOverride', {}],
      ['Emulation.setCPUThrottlingRate', { rate: 1 }],
      ['Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: '' }, { name: 'prefers-reduced-motion', value: '' }] }],
      ['Emulation.setUserAgentOverride', { userAgent: '' }],
      ['Emulation.setFocusEmulationEnabled', { enabled: false }],
      ['CSS.disable', {}],
      ['DOM.disable', {}],
      ['Debugger.disable', {}],
      ['Debugger.setSkipAllPauses', { skip: false }],
    ];
    for (const [method, params] of cleanup) await send(method, params);
    expect(debuggerCalls.map((c) => c.method)).toEqual(cleanup.map(([m]) => m));
    finishControl(3);
  });

  it('ensureCdp refuses a first attach (banner, Page.enable, focus/viewport setup) during user control', async () => {
    tabStore.set(7, { id: 7, windowId: 1, url: 'https://example.com/seven', title: 'Seven', active: false });
    takeControl(7, 's1');
    debuggerCalls.length = 0;
    await expect(ensureCdp(7)).rejects.toThrow(exactError(7));
    expect(debuggerCalls.filter((c) => c.tabId === 7)).toEqual([]);
    finishControl(7);
    const send = await ensureCdp(7); // attaches cleanly once the user is done
    await send('Runtime.evaluate', { expression: '1' });
    expect(debuggerCalls.some((c) => c.tabId === 7 && c.method === 'Runtime.evaluate')).toBe(true);
  });

  it('does not record dialogs or file choosers that open during user control', async () => {
    takeControl(3, 's1');
    listeners.debuggerEvent!({ tabId: 3 }, 'Page.javascriptDialogOpening',
      { type: 'alert', message: 'USER-WINDOW-DIALOG', url: 'https://example.com/page' });
    listeners.debuggerEvent!({ tabId: 3 }, 'Page.fileChooserOpened', { frameId: 'f1', mode: 'selectSingle' });
    finishControl(3);
    expect(getOpenDialog(3)).toBeNull();
    expect(takeFileChooser(3)).toBeNull();
    listeners.debuggerEvent!({ tabId: 3 }, 'Page.javascriptDialogOpening',
      { type: 'alert', message: 'after', url: 'https://example.com/page' });
    expect(getOpenDialog(3)?.message).toBe('after');
    listeners.debuggerEvent!({ tabId: 3 }, 'Page.javascriptDialogClosed', {});
  });
});

describe('observation suspension and zombie steps (Task 3 fix I1/I2)', () => {
  it('network buffer stores nothing from the user-control window, even a request completing after Done', async () => {
    // A tab no earlier test touched: finished exclusion windows persist per
    // tab, so tab 3 carries earlier tests' windows. Explicit ordered
    // timestamps for the same reason — exclusion windows are inclusive at
    // startedAt (fail closed), so a pre-window request stamped in the same
    // millisecond the takeover begins is indistinguishable from a human one
    // and is withheld at read time. Stamping every phase Date.now() left
    // that ordering to setup speed and flaked under CI timing.
    const tabId = 42;
    tabStore.set(tabId, { id: tabId, windowId: 1, url: 'https://example.com/page', title: 'Page', active: false });
    networkByTab.delete(tabId);
    tabLocks.lock(tabId, 's1');
    const t0 = Date.now();
    const drive = (requestId: string, url: string, phase: 'start' | 'finish', timeStamp: number) => {
      const base = { requestId, tabId, method: 'POST', url, type: 'xmlhttprequest', timeStamp };
      if (phase === 'start') {
        listeners.webRequest.before({ ...base, requestBody: { formData: { password: ['hunter2'] } } });
        listeners.webRequest.send({ ...base, requestHeaders: [{ name: 'Cookie', value: 'session=x' }] });
      } else {
        listeners.webRequest.completed({ ...base, statusCode: 200, responseHeaders: [] });
      }
    };
    drive('a1', 'https://example.com/before-window', 'start', t0 - 2_000);
    drive('a1', 'https://example.com/before-window', 'finish', t0 - 1_000);
    takeControl(tabId, 's1');
    drive('u1', 'https://example.com/user-window-login', 'start', t0 + 1_000);
    drive('u1', 'https://example.com/user-window-login', 'finish', t0 + 2_000);
    drive('u2', 'https://example.com/user-window-slow', 'start', t0 + 3_000);
    finishControl(tabId);
    drive('u2', 'https://example.com/user-window-slow', 'finish', t0 + 4_000);
    await handleMessage({
      id: 'net1', tool: 'browser_logs', params: { tabId, kind: 'network', all: true }, sessionId: 's1',
    });
    await flush(120);
    const reply = frame('net1')!;
    expect(reply.success).toBe(true);
    expect(reply.result.text).toContain('before-window');
    expect(reply.result.text).not.toContain('user-window');
    expect(JSON.stringify(reply.result)).not.toContain('user-window');
    networkByTab.delete(tabId);
  });

  it('a zombie navigate gated before its tabs.update step never navigates the tab after takeover', async () => {
    const chromeAny = (globalThis as any).chrome;
    const originalGet = chromeAny.tabs.get;
    const originalUpdate = chromeAny.tabs.update;
    const updates: any[] = [];
    let getCalls = 0;
    let releaseGet!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGet = resolve; });
    chromeAny.tabs.get = async (id: number) => {
      getCalls += 1;
      if (getCalls === 2) await gate; // the currentTab read just before the hash update
      return tabStore.get(id);
    };
    chromeAny.tabs.update = async (id: number, props: any) => { updates.push([id, props]); return {}; };
    try {
      const controller = new AbortController();
      const zombie = handleNavigate(
        { tabId: 3, url: 'https://example.com/page#next' }, 's1', 'Vitest', controller.signal,
      );
      const settled = zombie.then(() => 'resolved', (err: Error) => err.message);
      await flush(30);
      takeControl(3, 's1');
      controller.abort(new Error(exactError(3)));
      releaseGet();
      expect(await settled).toMatch(/^USER_IN_CONTROL: The user is controlling tab 3\./);
      expect(updates).toEqual([]);
    } finally {
      chromeAny.tabs.get = originalGet;
      chromeAny.tabs.update = originalUpdate;
      finishControl(3);
    }
  });

  it('a zombie tabs-close gated on resolveTab never removes the tab after takeover', async () => {
    const chromeAny = (globalThis as any).chrome;
    const originalGet = chromeAny.tabs.get;
    const originalRemove = chromeAny.tabs.remove;
    const removed: number[] = [];
    let releaseGet!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGet = resolve; });
    chromeAny.tabs.get = async (id: number) => { await gate; return tabStore.get(id); };
    chromeAny.tabs.remove = async (id: number) => { removed.push(id); };
    try {
      const zombie = handleTabs({ action: 'close', tabId: 3 }, 's1', 'Vitest');
      const settled = zombie.then(() => 'resolved', (err: Error) => err.message);
      await flush(20);
      takeControl(3, 's1');
      releaseGet();
      expect(await settled).toMatch(/^USER_IN_CONTROL: The user is controlling tab 3\./);
      expect(removed).toEqual([]);
    } finally {
      chromeAny.tabs.get = originalGet;
      chromeAny.tabs.remove = originalRemove;
      finishControl(3);
    }
  });

  it('a tab the user opens from the controlled tab is not locked to the agent or focus-stolen', async () => {
    tabLocks.lock(3, 's1');
    takeControl(3, 's1');
    await listeners.createdTarget!({ sourceTabId: 3, tabId: 9 });
    await flush(20);
    expect(tabLocks.owner(9)).toBeUndefined();
    finishControl(3);
  });

  it('a setting a zombie installed before the freeze is claimed, so session release clears it', async () => {
    let releaseRuntime!: () => void;
    debuggerImpl = async (_target, method) => {
      if (method === 'Runtime.enable') await new Promise<void>((resolve) => { releaseRuntime = resolve; });
      return {};
    };
    const call = handleMessage({
      id: 'z1', tool: 'browser_logs', params: { tabId: 3, bodies: true }, sessionId: 's1',
    });
    await flush(80); // body capture installed; console collect gated on Runtime.enable
    takeControl(3, 's1');
    await flush(20);
    expect(frame('z1')).toMatchObject({ success: false, error: exactError(3) });
    releaseRuntime();
    await call;
    await flush(250); // zombie settles (console settle), mutex releases
    expect(bodyCaptureByTab.get(3)?.unsubscribe).toBeTruthy();
    expect(tabSettingOwner(3, 'bodies')).toBe('s1');
    finishControl(3);
    await handleMessage({ type: 'releaseSession', sessionId: 's1' });
    await flush(20);
    expect(bodyCaptureByTab.has(3)).toBe(false);
    expect(tabSettingOwner(3, 'bodies')).toBeUndefined();
  });
});

describe('daemon userControl frames and ack/resend', () => {
  it('emits started after takeover and finished after Done, acks clear the outbox, unacked resend on reconnect', async () => {
    tabLocks.lock(3, 's1');
    const token = await installPill(3, 's1', 'task-7');
    injections.length = 0;
    expect(await sendUi({ type: 'userControlTakeover', token }, uiSender()))
      .toMatchObject({ success: true, phase: 'user' });
    const record = userControlFor(3)!;
    const started = sent.filter((f) => f.type === 'userControl');
    expect(started).toHaveLength(1);
    expect(started[0]).toEqual({
      type: 'userControl', phase: 'started', takeoverId: record.takeoverId, epoch: record.epoch,
      tabId: 3, sessionId: 's1', taskId: 'task-7', startedAt: record.startedAt, finishedAt: null,
    });
    expect(pendingUserControlEvents()).toHaveLength(1);

    // Reconnect before the ack: the same frame goes out again.
    resendUserControlEvents();
    expect(sent.filter((f) => f.type === 'userControl')).toHaveLength(2);
    // A refused ack keeps it queued; an ok ack clears it.
    await handleMessage({ type: 'userControlAck', takeoverId: record.takeoverId, phase: 'started', ok: false });
    expect(pendingUserControlEvents()).toHaveLength(1);
    await handleMessage({ type: 'userControlAck', takeoverId: record.takeoverId, phase: 'started', ok: true });
    expect(pendingUserControlEvents()).toEqual([]);
    resendUserControlEvents();
    expect(sent.filter((f) => f.type === 'userControl')).toHaveLength(2);

    expect(await sendUi({ type: 'userControlDone', token }, uiSender()))
      .toMatchObject({ success: true, phase: 'agent' });
    const finished = sent.filter((f) => f.type === 'userControl' && f.phase === 'finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({
      type: 'userControl', phase: 'finished', takeoverId: record.takeoverId, epoch: record.epoch,
      tabId: 3, sessionId: 's1', taskId: 'task-7', startedAt: record.startedAt,
    });
    expect(finished[0].finishedAt).toEqual(expect.any(Number));
    await handleMessage({ type: 'userControlAck', takeoverId: record.takeoverId, phase: 'finished', ok: true });
    expect(pendingUserControlEvents()).toEqual([]);
  });

  it('freezes the agent before human input is released (abort precedes shield suspend)', async () => {
    const token = await installPill(3, 's1');
    const slow = handleMessage({ id: 'f1', tool: 'browser_wait', params: { tabId: 3, ms: 150 }, sessionId: 's1' });
    await flush(30);
    injections.length = 0;
    const reply = sendUi({ type: 'userControlTakeover', token }, uiSender());
    await flush(20);
    // The in-flight call is already answered while the suspend injection runs.
    expect(frame('f1')).toMatchObject({ success: false, error: exactError(3) });
    expect(await reply).toMatchObject({ success: true, phase: 'user' });
    await slow;
    await flush(200); // zombie settles, mutex frees for the next test
  });
});

describe('lifecycle', () => {
  it('navigation restores the notch phase and keeps the gate', async () => {
    const token = await installPill(3, 's1');
    await sendUi({ type: 'userControlTakeover', token }, uiSender());
    injections.length = 0;
    listeners.committed.at(-1)!({ tabId: 3, frameId: 0, documentId: 'doc-0', url: 'https://example.com/next' });
    await flush();
    expect(uiConfigs().at(-1)).toMatchObject({ phase: 'user' });
    await handleMessage({ id: 'n1', tool: 'browser_snapshot', params: { tabId: 3 }, sessionId: 's1' });
    expect(frame('n1')).toMatchObject({ success: false, error: exactError(3) });
  });

  it('worker-recycle restore rebuilds the UI entry in the correct phase and keeps the gate', async () => {
    takeControl(3, 's1');
    forgetUserControlUi(3); // the recycled worker lost its registry
    expect(userControlUiFor(3)).toBeNull();
    await (overlay as any).restoreUserControlShields();
    expect(userControlUiFor(3)).toMatchObject({ phase: 'user', context: { sessionId: 's1' } });
    expect(uiConfigs().at(-1)).toMatchObject({ phase: 'user' });
    await handleMessage({ id: 'r1', tool: 'browser_snapshot', params: { tabId: 3 }, sessionId: 's1' });
    expect(frame('r1')).toMatchObject({ success: false, error: exactError(3) });
  });

  it('worker-recycle restore completes an interrupted resuming takeover and emits finished', async () => {
    const record = takeControl(3, 's1');
    beginResume(3, record.takeoverId);
    forgetUserControlUi(3);
    await (overlay as any).restoreUserControlShields();
    expect(userControlFor(3)).toBeNull();
    expect(sent.filter((f) => f.type === 'userControl' && f.phase === 'finished')).toHaveLength(1);
    await handleMessage({ id: 'r2', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1' });
    await flush();
    expect(frame('r2')?.success).toBe(true);
  });

  it('tab replacement moves the record, UI and gate', async () => {
    const token = await installPill(3, 's1');
    await sendUi({ type: 'userControlTakeover', token }, uiSender());
    tabStore.set(4, { id: 4, windowId: 1, url: 'https://example.com/page', title: 'Secret Page', active: true });
    tabStore.delete(3);
    listeners.replaced.at(-1)!(4, 3);
    await flush();
    expect(userControlFor(3)).toBeNull();
    expect(userControlFor(4)).toMatchObject({ phase: 'user', sessionId: 's1' });
    expect(userControlUiFor(4)).toMatchObject({ phase: 'user' });
    await handleMessage({ id: 't4', tool: 'browser_snapshot', params: { tabId: 4 }, sessionId: 's1' });
    expect(frame('t4')).toMatchObject({ success: false, error: exactError(4) });
  });

  it('tab close forgets the takeover, wakes waiters and notifies the daemon', async () => {
    const record = takeControl(3, 's1');
    const waiting = handleMessage({ id: 'c1', tool: 'browser_wait', params: { tabId: 3, until: 'user-done', timeout: 5000 }, sessionId: 's1' });
    await flush(20);
    tabStore.delete(3);
    await listeners.removed.at(-1)!(3);
    await waiting;
    await flush(10);
    expect(userControlFor(3)).toBeNull();
    expect(frame('c1')!.result.userControl).toMatchObject({ done: true, reason: 'forgotten' });
    const finished = sent.filter((f) => f.type === 'userControl' && f.phase === 'finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ takeoverId: record.takeoverId, tabId: 3, sessionId: 's1' });
    expect(finished[0].finishedAt).toEqual(expect.any(Number));
  });

  it('session release removes the UI before clearing the takeover; the dead agent never regains control', async () => {
    tabLocks.lock(3, 's1');
    const token = await installPill(3, 's1');
    await sendUi({ type: 'userControlTakeover', token }, uiSender());
    expect(userControlFor(3)).toMatchObject({ phase: 'user' });
    let recordDuringHide: unknown = 'unset';
    const base = scriptingImpl;
    scriptingImpl = async (opts) => {
      if (String(opts.func).includes('__bcUserControl') && String(opts.func).includes('hide')) {
        recordDuringHide = userControlFor(3);
      }
      return base(opts);
    };
    await handleMessage({ type: 'releaseSession', sessionId: 's1' });
    await flush();
    expect(recordDuringHide).toMatchObject({ phase: 'user' }); // UI first, record still live
    expect(userControlFor(3)).toBeNull();
    expect(userControlUiFor(3)).toBeNull();
    expect(tabLocks.owner(3)).toBeUndefined();
    expect(sent.filter((f) => f.type === 'userControl' && f.phase === 'finished')).toHaveLength(1);
    // The old Done token is dead and the tab is free for another session.
    expect(await sendUi({ type: 'userControlDone', token }, uiSender())).toMatchObject({ success: false });
    await handleMessage({ id: 'after', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's2' });
    await flush();
    expect(frame('after')?.success).toBe(true);
  });

  it('N1: a stale refresh snapshot must not suspend the shield after a full takeover/Done cycle', async () => {
    const suspends: number[] = [];
    registerUserControlShieldHooks({
      suspend: async (tabId: number) => { suspends.push(tabId); return true; },
      restore: async () => ({ ok: true, expiresAt: null }),
    });
    try {
      const begun = beginTakeover(3, { sessionId: 's1', agentName: 'Vitest' })!;
      const { installUserControlUi, refreshUserControlUi } = await import('../extension/lib/user-control-ui.js');
      await installUserControlUi(3, { sessionId: 's1', agentName: 'Vitest', taskId: null });
      // Gate the refresh's first push so the whole cycle completes underneath it.
      let releasePush!: () => void;
      let gated = true;
      const base = scriptingImpl;
      scriptingImpl = async (opts) => {
        if (gated && opts.files?.includes('control/user-control-notch.js')) {
          gated = false;
          await new Promise<void>((resolve) => { releasePush = resolve; });
        }
        return base(opts);
      };
      const refresh = refreshUserControlUi(3);
      await flush(20);
      markUserControl(3, begun.takeoverId);
      beginResume(3, begun.takeoverId);
      finishTakeover(3, begun.takeoverId);
      releasePush();
      await refresh;
      expect(suspends).toEqual([]);
      expect(userControlFor(3)).toBeNull();
      expect(userControlUiFor(3)).toMatchObject({ phase: 'agent' });
    } finally {
      // Restore overlay's real hooks for later tests in this file.
      const { suspendShieldPage } = await import('../extension/lib/user-control-ui.js');
      registerUserControlShieldHooks({
        suspend: (tabId: number) => suspendShieldPage(tabId),
        restore: async (tabId: number, context: any) => {
          const label = context.agentName ? `agent ${context.agentName} controlling the tab` : 'agent controlling the tab';
          if (!await overlay.showLockShield(tabId, label, false, true, context, true)) return { ok: false };
          await overlay.lingerLockShield(tabId, 30_000);
          return { ok: true, expiresAt: null };
        },
      });
    }
  });
});
