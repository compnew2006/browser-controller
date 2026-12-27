import { vi, describe, it, expect, beforeAll, beforeEach } from 'vitest';

/**
 * Agent-control shield (user request): while an agent is ACTIVELY controlling
 * a tab, the page shows the blue inner frame + input blocking (the lock
 * shield) with the agent's name inside the frame. The optional movement
 * shield remains active while control lingers. A tab lock alone draws no frame.
 */

const sent = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const injections = vi.hoisted(() => [] as Array<{ target: { tabId: number; allFrames?: boolean; frameIds?: number[] }; func: string; args: unknown[]; files?: string[]; world?: string }>);
const faults = vi.hoisted(() => ({ activeBadgeThrows: false, shieldInjectionThrows: false, storageReadThrows: false }));
const cursorSetting = vi.hoisted(() => ({ enabled: false, unset: false }));
const mouseMovementLockSetting = vi.hoisted(() => ({ enabled: false }));
const profileLabel = vi.hoisted(() => ({ apply: vi.fn(async (label: unknown) => ({ success: true, browserLabel: String(label) })) }));
const listeners = vi.hoisted(() => ({
  message: [] as Array<(...args: unknown[]) => unknown>,
  updated: [] as Array<(...args: unknown[]) => unknown>,
  committed: [] as Array<(...args: unknown[]) => unknown>,
  replaced: [] as Array<(...args: unknown[]) => unknown>,
}));

vi.mock('../extension/lib/connection.js', () => ({
  sendJson: (obj: Record<string, unknown>) => { sent.push(obj); },
  updateBadge: (status: string) => {
    if (status === 'active' && faults.activeBadgeThrows) throw new Error('badge API gone');
  },
  broadcastStatus: async () => {},
  isWsConnected: () => true,
  setCurrentActivity: () => {},
  getOpenTabs: async () => [],
  buildStatusPayload: () => ({}),
  applyPort: () => ({}),
  applyToken: () => ({}),
  applyBrowserLabel: (label: unknown) => profileLabel.apply(label),
  applyEnrollment: async () => {},
}));

const tabStore = new Map<number, { id: number; windowId: number; url: string; title: string; active: boolean }>();
(globalThis as unknown as { chrome: unknown }).chrome = {
  tabs: {
    get: async (id: number) => {
      const t = tabStore.get(id);
      if (!t) throw new Error(`No tab ${id}`);
      return t;
    },
    query: async () => [...tabStore.values()],
    update: async () => ({}),
    remove: async () => ({}),
    create: async () => ({}),
    captureVisibleTab: async () => 'data:image/png;base64,QUJD',
    onRemoved: { addListener: () => {} },
    onReplaced: { addListener: (fn: (...args: unknown[]) => unknown) => { listeners.replaced.push(fn); } },
    onUpdated: { addListener: (fn: (...args: unknown[]) => unknown) => { listeners.updated.push(fn); } },
    onActivated: { addListener: () => {} },
  },
  webNavigation: {
    onCreatedNavigationTarget: { addListener: () => {} },
    onCommitted: { addListener: (fn: (...args: unknown[]) => unknown) => { listeners.committed.push(fn); } },
  },
  scripting: {
    executeScript: async (opts: { target: { tabId: number; allFrames?: boolean; frameIds?: number[] }; func?: () => void; args?: unknown[]; files?: string[]; world?: string }) => {
      injections.push({ target: opts.target, func: opts.func?.toString() ?? '', args: opts.args ?? [], files: opts.files, world: opts.world });
      if (faults.shieldInjectionThrows && opts.func?.toString().includes('__bc-lock-shield')) throw new Error('cannot inject shield');
      const frameIds = opts.target.frameIds ?? (opts.target.allFrames ? [0, 2] : [0]);
      return frameIds.map((frameId) => ({ result: true, frameId, documentId: `doc-${frameId}` }));
    },
  },
  action: { setBadgeBackgroundColor: () => {}, setBadgeText: () => {} },
  storage: {
    session: { get: async () => ({}), set: async () => {} },
    local: {
      get: async () => {
        if (faults.storageReadThrows) throw new Error('storage unavailable');
        // `unset` models a profile that never touched the switch: the key
        // is absent, which the task-mode override must tell apart from an
        // explicit `false` (the user turned the cursor off).
        return {
          ...(cursorSetting.unset ? {} : { agentCursor: cursorSetting.enabled }),
          agentMouseMovementLock: mouseMovementLockSetting.enabled,
        };
      },
      set: async () => {},
    },
  },
  runtime: {
    id: 'extension-id',
    getURL: (path: string) => `chrome-extension://extension-id/${path}`,
    sendMessage: async () => {},
    onMessage: { addListener: (fn: (...args: unknown[]) => unknown) => { listeners.message.push(fn); } },
  },
  alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
  webRequest: {
    onBeforeRequest: { addListener: () => {} },
    onSendHeaders: { addListener: () => {} },
    onCompleted: { addListener: () => {} },
    onErrorOccurred: { addListener: () => {} },
  },
  debugger: { attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}) },
};

// The screenshot path decodes and encodes with canvas APIs (service worker only; absent in Node).
(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = async () => ({ width: 800, height: 600, close() {} });
(globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = class {
  constructor(public width: number, public height: number) {}
  getContext() { return { imageSmoothingQuality: 'low', drawImage() {} }; }
  async convertToBlob(opts: { type: string }) { return new Blob([new Uint8Array(8)], { type: opts.type }); }
};

const { handleMessage } = await import('../extension/dispatch/router.js');
const { handleScreenshot } = await import('../extension/handlers/screenshot.js');
const { tabLocks, tabControl, taskLockShields, wedgedTabs } = await import('../extension/lib/state.js');
const { hasTaskLockShield, releaseTaskLockShields, retainTaskLockShield } = await import('../extension/lib/task-locks.js');
const { lockTabUi } = await import('../extension/lib/lock-ops.js');
const { registerEventListeners } = await import('../extension/events.js');
const { dispatchAgentInput, hideLockShield, refreshLockShield, restoreTaskLockShields, showLockShield } = await import('../extension/lib/overlay.js');
const { agentCursorEnabled, beginTaskCursorCall, endTaskCursorCall, isTaskCursorEnabled, setTaskCursorEnabled } = await import('../extension/lib/overlay.js');
const { userControlFor, forgetUserControl } = await import('../extension/lib/user-control.js');
const { forgetUserControlUi, userControlUiFor } = await import('../extension/lib/user-control-ui.js');

const shieldInjections = () => injections.filter((i) => i.func.includes('__bc-lock-shield'));
const overlayInjections = () => injections.filter((i) => i.func.includes('__bc-overlay'));
const lingerInjections = () => injections.filter((i) => i.args.length === 1 && i.func.includes('.expireAt(deadline)'));
const flush = (ms = 60) => new Promise((r) => setTimeout(r, ms));

describe('agent-control shield (blue frame instead of corner badge)', () => {
  beforeEach(() => {
    cursorSetting.enabled = false;
    cursorSetting.unset = false;
    mouseMovementLockSetting.enabled = false;
    faults.activeBadgeThrows = false;
    faults.shieldInjectionThrows = false;
    faults.storageReadThrows = false;
    sent.length = 0;
    injections.length = 0;
    tabStore.clear();
    tabLocks.unlockAll();
    tabControl.clear();
    taskLockShields.clear();
    wedgedTabs.delete(3);
    tabStore.set(3, { id: 3, windowId: 1, url: 'https://example.com/page', title: 'Page', active: true });
  });

  it('shows the lock-shield frame WITH the agent-name label during an agent action (no corner badge)', async () => {
    await handleMessage({ id: 'a1', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', agentName: 'Vitest' });
    await flush();

    const shields = shieldInjections();
    expect(shields.length, 'a shield injection must happen for the action').toBeGreaterThanOrEqual(1);
    // The label names the AGENT controlling the tab (user request), not the tool.
    expect(shields[0]!.args).toContain('agent Vitest controlling the tab');
    expect(shields[0]!.target).toEqual({ tabId: 3 });
    expect(overlayInjections(), 'the old corner badge must not be used anymore').toEqual([]);
    expect(sent.find((f) => f.id === 'a1')?.success).toBe(true);
  });

  it('falls back to a generic label when the message carries no agentName', async () => {
    await handleMessage({ id: 'a4', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1' });
    await flush();
    expect(shieldInjections()[0]!.args).toContain('agent controlling the tab');
  });

  it('keeps movement and hover blocked after a normal command even with the agent cursor off', async () => {
    mouseMovementLockSetting.enabled = true;
    await handleMessage({ id: 'mouse-lock', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1' });
    await flush();

    const shields = shieldInjections();
    expect(shields[0]!.args).toEqual(['agent controlling the tab', false, true]);
    expect(shields[0]!.target).toEqual({ tabId: 3, allFrames: true });
    expect(shields[0]!.func).toContain("'pointermove'");
    expect(shields[0]!.func).toContain("el.style.pointerEvents = blockMouse ? 'auto' : 'none'");
    expect(sent.find((f) => f.id === 'mouse-lock')?.success).toBe(true);
    expect(tabControl.controller(3)).toMatchObject({ sessionId: 's1', active: false });
    const before = injections.length;
    await expect(refreshLockShield(3, 2)).resolves.toBe(true);
    expect(injections.slice(before).at(-1)?.target).toEqual({ tabId: 3, frameIds: [2] });

    await handleMessage({ type: 'releaseSession', sessionId: 's1' });
    await flush();
    await expect(refreshLockShield(3, 2)).resolves.toBe(false);
  });

  it('renews the input shield on the next command and does not rearm it past the renewed deadline', async () => {
    vi.useFakeTimers();
    mouseMovementLockSetting.enabled = true;
    const call = (id: string) => handleMessage({ id, tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1' });
    const deadline = () => lingerInjections().at(-1)?.args[0];
    try {
      await call('first');
      await vi.advanceTimersByTimeAsync(5);
      const first = deadline();
      expect(first).toEqual(expect.any(Number));

      await vi.advanceTimersByTimeAsync(20_000);
      await call('second');
      await vi.advanceTimersByTimeAsync(5);
      expect(deadline()).toBeGreaterThan(Number(first));

      vi.setSystemTime(Number(first) + 1);
      await expect(refreshLockShield(3, 2)).resolves.toBe(true);
      expect(shieldInjections().at(-1)?.args.at(-1)).toBe(deadline());

      vi.setSystemTime(Number(deadline()));
      const before = injections.length;
      await expect(refreshLockShield(3, 2)).resolves.toBe(false);
      expect(injections).toHaveLength(before);
    } finally {
      await hideLockShield(3);
      vi.useRealTimers();
    }
  });

  it('does not extend the shield after a session disconnects during a command', async () => {
    mouseMovementLockSetting.enabled = true;
    await handleMessage({ id: 'disconnect-in-flight', tool: 'browser_wait', params: { tabId: 3, ms: 80 }, sessionId: 's1' });
    await vi.waitFor(() => expect(shieldInjections()).toHaveLength(1));
    await handleMessage({ type: 'releaseSession', sessionId: 's1' });
    await vi.waitFor(() => expect(sent.some((frame) => frame.id === 'disconnect-in-flight')).toBe(true));
    expect(lingerInjections()).toHaveLength(0);
    await expect(refreshLockShield(3, 2)).resolves.toBe(false);
  });

  it('keeps the movement shield installed between browser_task steps', async () => {
    mouseMovementLockSetting.enabled = true;
    const taskId = '00000000-0000-4000-8000-000000000002';
    const actionContext = {
      eventId: '00000000-0000-4000-8000-000000000001',
      taskId,
    };

    await handleMessage({ id: 'task-step-1', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', activityContext: actionContext });
    await flush();
    await handleMessage({ id: 'task-step-2', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', activityContext: { ...actionContext, eventId: '00000000-0000-4000-8000-000000000003' } });
    await flush();

    // A task keeps the page shielded through the gap between MCP tool calls.
    // Per-call cleanup has no args, so the final injection is a task release
    // only after taskLockRelease arrives.
    expect(shieldInjections().at(-1)?.args).toEqual(['agent controlling the tab', false, true]);

    await handleMessage({ type: 'taskLockRelease', sessionId: 's1', taskId });
    await flush();
    expect(shieldInjections().at(-1)?.args).toEqual([]);
  });

  it('reinstalls persisted task shields after a worker recycle before reconnecting', async () => {
    mouseMovementLockSetting.enabled = true;
    const taskId = '00000000-0000-4000-8000-000000000071';
    taskLockShields.set(3, new Map([[`s1\u0000${taskId}`, { sessionId: 's1', taskId }]]));

    await expect(restoreTaskLockShields()).resolves.toBe(true);

    expect(shieldInjections().at(-1)?.target).toEqual({ tabId: 3, allFrames: true });
    expect(shieldInjections().at(-1)?.args).toEqual(['agent controlling the tab', false, true]);
  });

  it('drops persisted task leases when the movement-lock setting was turned off', async () => {
    const taskId = '00000000-0000-4000-8000-000000000072';
    taskLockShields.set(3, new Map([[`s1\u0000${taskId}`, { sessionId: 's1', taskId }]]));

    await expect(restoreTaskLockShields()).resolves.toBe(true);

    expect(taskLockShields.has(3)).toBe(false);
    expect(shieldInjections()).toEqual([]);
  });

  it('shields the tab discovered by a task without a URL before returning the list', async () => {
    mouseMovementLockSetting.enabled = true;
    const taskId = '00000000-0000-4000-8000-000000000004';
    await handleMessage({
      id: 'task-tabs', tool: 'browser_tabs', params: { action: 'list' }, sessionId: 's1',
      activityContext: { eventId: '00000000-0000-4000-8000-000000000005', taskId },
    });
    await flush();

    expect(shieldInjections().at(-1)?.target).toEqual({ tabId: 3, allFrames: true });
    expect(shieldInjections().at(-1)?.args).toEqual(['agent controlling the tab', false, true]);
    await handleMessage({ type: 'taskLockRelease', sessionId: 's1', taskId });
    expect(shieldInjections().at(-1)?.args).toEqual([]);
  });

  it('releases task shields when the owning MCP session disconnects', async () => {
    mouseMovementLockSetting.enabled = true;
    const taskId = '00000000-0000-4000-8000-000000000006';
    await handleMessage({
      id: 'task-disconnect', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1',
      activityContext: { eventId: '00000000-0000-4000-8000-000000000007', taskId },
    });
    await flush();
    expect(shieldInjections().at(-1)?.args).toEqual(['agent controlling the tab', false, true]);

    await handleMessage({ type: 'releaseSession', sessionId: 's1' });
    await flush();

    expect(shieldInjections().at(-1)?.args).toEqual([]);
  });

  it('keeps another task session indicator when one task owner disconnects', async () => {
    mouseMovementLockSetting.enabled = true;
    const taskIdA = '00000000-0000-4000-8000-000000000008';
    const taskIdB = '00000000-0000-4000-8000-000000000009';
    await handleMessage({
      id: 'task-owner-a', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1',
      activityContext: { eventId: '00000000-0000-4000-8000-000000000010', taskId: taskIdA },
    });
    await handleMessage({
      id: 'task-owner-b', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's2',
      activityContext: { eventId: '00000000-0000-4000-8000-000000000011', taskId: taskIdB },
    });
    await flush();
    // The short-lived control indicator can expire while the task lease remains.
    tabControl.clear();
    const cursorRemovalsBefore = injections.filter((i) => i.func.includes('cursor.remove()')).length;

    try {
      await handleMessage({ type: 'releaseSession', sessionId: 's1' });
      await flush();

      expect(shieldInjections().at(-1)?.args).toEqual(['agent controlling the tab', false, true]);
      expect(injections.filter((i) => i.func.includes('cursor.remove()')).length).toBe(cursorRemovalsBefore);
    } finally {
      await handleMessage({ type: 'taskLockRelease', sessionId: 's2', taskId: taskIdB });
    }
  });

  it('opens a short all-frame permit for each agent CDP input and closes it on failure', async () => {
    mouseMovementLockSetting.enabled = true;
    await showLockShield(3, 'agent controlling the tab');
    const before = injections.length;

    await expect(dispatchAgentInput(3, async () => { throw new Error('CDP failed'); }, 'Input.dispatchMouseEvent', { type: 'mouseMoved' }))
      .rejects.toThrow('CDP failed');

    const permits = injections.slice(before);
    expect(permits).toHaveLength(2);
    expect(permits.map((item) => item.target)).toEqual([
      { tabId: 3, allFrames: true }, { tabId: 3, frameIds: [0, 2] },
    ]);
    expect(permits[0]!.func).toContain('window.__bcAgentInputUntil = until');
    expect(permits[0]!.args[0]).toMatchObject({ durationMs: 500, eventTypes: ['pointermove', 'mousemove', 'pointerover', 'pointerout', 'pointerenter', 'pointerleave', 'mouseover', 'mouseout', 'mouseenter', 'mouseleave'] });
    expect(permits[0]!.func).toContain("shield.style.pointerEvents = 'none'");
    expect(permits[1]!.func).toContain("shield.style.pointerEvents = 'auto'");
    // Fix 3: the user-control pill/notch is a child of the shield with
    // pointer-events:auto, so making only the shield click-through leaves it
    // as the native hit target over a page button. The permit must take the
    // pill out of hit-testing for a pointer dispatch (allowMouseTarget) and
    // restore it when the permit is cleared or expires (the timer path).
    expect(permits[0]!.func).toContain('setPointerPermit?.(incomingPermit.allowMouseTarget === true)');
    expect(permits[0]!.func).toContain('setPointerPermit?.(false)');
    expect(permits[1]!.func).toContain('setPointerPermit?.(false)');
    expect(permits[0]!.func).toContain('window.__bcAgentInputPermit = activePermit');
    expect(permits[1]!.func).toContain('window.__bcAgentInputPermit?.id !== id');
    await hideLockShield(3);
  });

  it('lets the agent dispatch drag events through the movement shield', async () => {
    mouseMovementLockSetting.enabled = true;
    await showLockShield(3, 'agent controlling the tab');
    const before = injections.length;
    const send = vi.fn(async () => undefined);

    await dispatchAgentInput(3, send, 'Input.dispatchDragEvent', { type: 'drop', x: 40, y: 60 });

    const permits = injections.slice(before);
    expect(send).toHaveBeenCalledWith('Input.dispatchDragEvent', { type: 'drop', x: 40, y: 60 });
    expect(permits).toHaveLength(2);
    expect(permits.map((item) => item.target)).toEqual([
      { tabId: 3, allFrames: true }, { tabId: 3, frameIds: [0, 2] },
    ]);
    expect((permits[0]!.args[0] as { allowMouseTarget: boolean }).allowMouseTarget).toBe(true);
    expect(permits[0]!.func).toContain("shield.style.pointerEvents = 'none'");
    expect(permits[0]!.func).toContain('setTimeout');
    await hideLockShield(3);
  });

  it('keeps the visual frame between calls when the agent cursor is enabled', async () => {
    cursorSetting.enabled = true;
    await handleMessage({ id: 'linger', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1' });
    await flush();
    expect(shieldInjections().at(-1)!.args).toEqual([30_000]);
  });

  it('keeps the visual frame for an owned tab until the session releases it', async () => {
    cursorSetting.enabled = true;
    tabLocks.lock(3, 's1');
    await handleMessage({ id: 'owned', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1' });
    await flush();
    expect(shieldInjections().at(-1)!.args).toEqual([-1]);
  });

  it('removes the frame when the action ends on an UNLOCKED tab', async () => {
    await handleMessage({ id: 'a2', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1' });
    await flush();

    // Last shield-related injection must be the REMOVAL (hideLockShield's
    // func removes the element), not a re-show.
    const last = shieldInjections().at(-1)!;
    expect(last.func).toMatch(/remove|__bcShieldDocListeners/);
  });

  it('removes the frame when the action ends on a LOCKED tab too (no plain frame between calls)', async () => {
    tabLocks.lock(3, 's1');
    await handleMessage({ id: 'a3', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', agentName: 'Vitest' });
    await flush();

    const shields = shieldInjections();
    expect(shields[0]!.args).toContain('agent Vitest controlling the tab'); // shown for the call
    expect(shields, 'one show, then one removal: nothing re-shown').toHaveLength(2);
    expect(shields.at(-1)!.args).toEqual([]); // the removal takes no label argument
  });

  it('screenshot on a LOCKED tab does not crash (regression: showLockShield import)', async () => {
    tabLocks.lock(3, 's1');
    // Previously rejected with ReferenceError: showLockShield is not defined
    // (the dedup edit dropped its import from handlers/tabs.js).
    await expect(handleScreenshot({ tabId: 3 }, 's1')).resolves.toMatchObject({ success: true });
    // The frame is hidden during capture and restored afterward; the router
    // decides whether to retain its visual cue after the call ends.
    expect(shieldInjections().map((i) => i.args)).toEqual([[true], [false]]);
  });
});

describe('pinning a tab draws no frame (the frame is shown only during a tool call)', () => {
  beforeAll(() => {
    registerEventListeners(); // captures the events.js message and onUpdated listeners
  });
  beforeEach(() => {
    sent.length = 0;
    injections.length = 0;
    mouseMovementLockSetting.enabled = false;
    faults.activeBadgeThrows = false;
    faults.shieldInjectionThrows = false;
    faults.storageReadThrows = false;
    tabStore.clear();
    tabLocks.unlockAll();
    tabStore.set(3, { id: 3, windowId: 1, url: 'https://example.com/page', title: 'Page', active: true });
  });

  it('reinstalls the shield when a frame commits during an active command', async () => {
    mouseMovementLockSetting.enabled = true;
    await handleMessage({ id: 'frame-nav', tool: 'browser_wait', params: { tabId: 3, ms: 80 }, sessionId: 's1' });
    await flush(10);
    listeners.committed.at(-1)!({ tabId: 3, frameId: 2, documentId: 'frame-doc', url: 'https://example.com/frame' });
    await flush(10);

    const shows = injections.filter((item) => item.args[0] === 'agent controlling the tab');
    expect(shows).toHaveLength(2);
    expect(shows[0]!.target.allFrames).toBe(true);
    expect(shows[1]!.target.frameIds).toEqual([2]);
    await flush(100);
    expect(sent.find((f) => f.id === 'frame-nav')?.success).toBe(true);
  });

  it('moves active shield ownership with a replaced tab and resolves cleanup to the new id', async () => {
    mouseMovementLockSetting.enabled = true;
    await showLockShield(3, 'agent controlling the tab');
    const taskId = '00000000-0000-4000-8000-000000000081';
    expect(retainTaskLockShield(3, 's1', taskId)).toBe(true);
    tabStore.set(4, { id: 4, windowId: 1, url: 'https://example.com/replaced', title: 'Replaced', active: true });
    const before = injections.length;
    listeners.replaced.at(-1)!(4, 3);
    await flush();
    expect(injections.slice(before).some((item) => item.target.tabId === 4 && item.func.includes('__bc-lock-shield'))).toBe(true);
    await dispatchAgentInput(3, async () => undefined, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: 20, y: 30 });

    expect(injections.slice(before).every((item) => item.target.tabId === 4)).toBe(true);
    expect(hasTaskLockShield(4, 's1', taskId)).toBe(true);
    await hideLockShield(3);
    expect(injections.at(-1)!.target.tabId).toBe(4);
    await releaseTaskLockShields(taskId, 's1', hideLockShield);
    expect(injections.at(-1)!.target.tabId).toBe(4);
  });

  it('refuses input when a replacement tab cannot receive the movement shield', async () => {
    mouseMovementLockSetting.enabled = true;
    await showLockShield(3, 'agent controlling the tab');
    tabStore.set(4, { id: 4, windowId: 1, url: 'https://example.com/replaced', title: 'Replaced', active: true });
    faults.shieldInjectionThrows = true;
    listeners.replaced.at(-1)!(4, 3);
    await flush();

    const send = vi.fn(async () => undefined);
    await expect(dispatchAgentInput(3, send, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: 20, y: 30 }))
      .rejects.toThrow('AGENT_INPUT_SHIELD_UNAVAILABLE');
    expect(send).not.toHaveBeenCalled();
  });

  it('does not execute a command when the enabled movement shield cannot be installed', async () => {
    mouseMovementLockSetting.enabled = true;
    faults.shieldInjectionThrows = true;

    await handleMessage({ id: 'no-shield', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1' });
    await flush();

    expect(sent.find((f) => f.id === 'no-shield')).toMatchObject({ success: false });
    expect(sent.find((f) => f.id === 'no-shield')?.error).toContain('MOUSE_MOVEMENT_LOCK_UNAVAILABLE');
    // The refusal names Chrome's actual injection error and the actionable
    // fixes, not a bare code (field report: profile with the lock on).
    expect(sent.find((f) => f.id === 'no-shield')?.error).toContain('cannot inject shield');
    expect(sent.find((f) => f.id === 'no-shield')?.error).toContain('chrome://extensions');
    expect(sent.find((f) => f.id === 'no-shield')?.error).toContain('turn the mouse-movement lock off');
  });

  it('does not execute a command when the movement-lock setting cannot be read', async () => {
    faults.storageReadThrows = true;

    await handleMessage({ id: 'no-setting', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1' });
    await flush();

    expect(sent.find((f) => f.id === 'no-setting')?.error).toContain('MOUSE_MOVEMENT_LOCK_UNAVAILABLE');
    expect(sent.find((f) => f.id === 'no-setting')?.success).toBe(false);
  });

  it('does not reinstall a shield after a wedged command ends', async () => {
    mouseMovementLockSetting.enabled = true;
    await showLockShield(3, 'agent controlling the tab');
    wedgedTabs.set(3, Date.now());

    await handleMessage({ id: 'wedged', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1' });
    await flush();

    expect(await refreshLockShield(3)).toBe(false);
    wedgedTabs.delete(3);
  });

  it('lockTabUi takes the lock and injects no frame', () => {
    lockTabUi(3, 's1', 'Tab 3 pinned to s1');
    expect(tabLocks.owner(3)).toBe('s1');
    expect(shieldInjections()).toEqual([]);
  });

  it('the lockTab message replies success with no shield flag, and injects no frame', async () => {
    const replies: Array<Record<string, unknown>> = [];
    listeners.message.at(-1)!({ type: 'lockTab', tabId: 3, sessionId: 's1' }, {}, (r: Record<string, unknown>) => replies.push(r));
    await flush();
    expect(replies).toEqual([{ success: true }]);
    expect(tabLocks.owner(3)).toBe('s1');
    expect(shieldInjections()).toEqual([]);
  });

  it('allows only the extension popup to rename the profile', async () => {
    profileLabel.apply.mockClear();
    const listener = listeners.message.at(-1)!;
    const popupReply: Array<Record<string, unknown>> = [];
    const popupHandled = listener(
      { type: 'setBrowserLabel', label: 'Treelancer' },
      { id: 'extension-id', url: 'chrome-extension://extension-id/popup/popup.html' },
      (result: Record<string, unknown>) => popupReply.push(result),
    );
    await flush();
    expect(popupHandled).toBe(true);
    expect(profileLabel.apply).toHaveBeenCalledWith('Treelancer');
    expect(popupReply).toEqual([{ success: true, browserLabel: 'Treelancer' }]);

    const pageHandled = listener(
      { type: 'setBrowserLabel', label: 'Attacker' },
      { id: 'extension-id', url: 'https://example.com/' },
      () => {},
    );
    expect(pageHandled).toBe(false);
    expect(profileLabel.apply).toHaveBeenCalledTimes(1);
  });

  it('a refused pin (tab held by another session) replies with the refusal and injects no frame', async () => {
    tabLocks.lock(3, 'other');
    const replies: Array<Record<string, unknown>> = [];
    listeners.message.at(-1)!({ type: 'lockTab', tabId: 3, sessionId: 's1' }, {}, (r: Record<string, unknown>) => replies.push(r));
    await flush();
    expect(replies[0]).toMatchObject({ success: false });
    expect(tabLocks.owner(3)).toBe('other');
    expect(shieldInjections()).toEqual([]);
  });

  it('a navigation that completes on a locked tab does not re-inject the frame', async () => {
    tabLocks.lock(3, 's1');
    listeners.updated.at(-1)!(3, { status: 'complete' }, {});
    await flush();
    expect(shieldInjections()).toEqual([]);
  });
});

describe('tab control tracking (popup Open Tabs must not say "free")', () => {
  beforeEach(() => {
    sent.length = 0;
    tabStore.clear();
    tabLocks.unlockAll();
    tabControl.release(3);
    tabStore.set(3, { id: 3, windowId: 1, url: 'https://example.com/page', title: 'Page', active: true });
  });

  it('records the agent driving an UNLOCKED tab (queued path)', async () => {
    await handleMessage({ id: 'c1', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', agentName: 'Vitest' });
    await flush();
    expect(tabLocks.owner(3)).toBeUndefined(); // still no lock…
    // …but the tab is reported as controlled (lingering after the call).
    expect(tabControl.controller(3)).toEqual({ sessionId: 's1', agentName: 'Vitest', active: false });
  });

  it('records calls that bypass the tab mutex too (tabs focus)', async () => {
    await handleMessage({ id: 'c2', tool: 'browser_tabs', params: { action: 'focus', tabId: 3 }, sessionId: 's1', agentName: 'Vitest' });
    expect(tabControl.controller(3)).toMatchObject({ sessionId: 's1', active: false });
  });

  it('does not record tab-agnostic calls (tabs list)', async () => {
    await handleMessage({ id: 'c3', tool: 'browser_tabs', params: { action: 'list' }, sessionId: 's1' });
    expect(tabControl.controller(3)).toBeUndefined();
  });

  it('clears control when the agent session is released (disconnect)', async () => {
    await handleMessage({ id: 'c4', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', agentName: 'Vitest' });
    await flush();
    await handleMessage({ type: 'releaseSession', sessionId: 's1' });
    expect(tabControl.controller(3)).toBeUndefined();
  });

  it('does not record a caller the lock refuses on the mutex-bypass path', async () => {
    tabLocks.lock(3, 'owner-a');
    await handleMessage({ id: 'c5', tool: 'browser_tabs', params: { action: 'focus', tabId: 3 }, sessionId: 's-b', agentName: 'Other' });
    expect(sent.find((f) => f.id === 'c5')?.success).toBe(false); // refused: locked by owner-a
    tabLocks.unlockAll();
    // After the owner lets go, the tab must not claim s-b "controlled" it.
    expect(tabControl.controller(3)).toBeUndefined();
  });

  // Replaces the lock/unlock actions (removed in 3.0): the owner closing its own tab hands it back.
  it('closing its own tab hands it back: free at once, no 30s linger', async () => {
    tabLocks.lock(3, 's1');
    await handleMessage({ id: 'c6', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', agentName: 'Vitest' });
    await flush();
    expect(tabControl.controller(3)).toMatchObject({ sessionId: 's1', active: false }); // still lingering
    await handleMessage({ id: 'c7', tool: 'browser_tabs', params: { action: 'close', tabId: 3 }, sessionId: 's1', agentName: 'Vitest' });
    await flush();
    expect(sent.find((f) => f.id === 'c7')?.success).toBe(true);
    expect(tabLocks.owner(3)).toBeUndefined();
    expect(tabControl.controller(3)).toBeUndefined();
  });

  it('ends control even when the task throws before the dispatch try (no stuck "running")', async () => {
    faults.activeBadgeThrows = true;
    try {
      await handleMessage({ id: 'c8', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', agentName: 'Vitest' });
      await flush();
    } finally {
      faults.activeBadgeThrows = false;
    }
    expect(sent.find((f) => f.id === 'c8')?.success).toBe(false);
    expect(tabControl.controller(3)?.active).toBe(false);
  });

  it('browser_tabs list counts a tab another agent drives, to OTHER agents only, without its title', async () => {
    await handleMessage({ id: 'c9', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', agentName: 'Vitest' });
    await flush();
    await handleMessage({ id: 'c10', tool: 'browser_tabs', params: { action: 'list' }, sessionId: 's2' });
    await handleMessage({ id: 'c11', tool: 'browser_tabs', params: { action: 'list' }, sessionId: 's1' });
    const textFor = (id: string) => (sent.find((f) => f.id === id)?.result as { text: string }).text;
    expect(textFor('c10')).toBe('+1 tab used by other agents');
    expect(textFor('c11')).toBe('3 [user, focused] "Page" example.com/page'); // your own activity is not news
  });
});

describe('task-mode agent cursor (Gap D: on by default during a task only)', () => {
  const taskId = '00000000-0000-4000-8000-000000000101';
  const actionContext = { eventId: '00000000-0000-4000-8000-000000000102', taskId };

  beforeEach(async () => {
    // A leftover enable from a previous test must not leak into this one.
    await setTaskCursorEnabled(taskId, false);
    cursorSetting.enabled = false;
    cursorSetting.unset = false;
    mouseMovementLockSetting.enabled = false;
    faults.storageReadThrows = false;
    sent.length = 0;
    injections.length = 0;
    tabStore.clear();
    tabLocks.unlockAll();
    tabControl.clear();
    taskLockShields.clear();
    tabStore.set(3, { id: 3, windowId: 1, url: 'https://example.com/page', title: 'Page', active: true });
  });

  it('is off outside a task when the setting was never touched', async () => {
    cursorSetting.unset = true;
    await expect(agentCursorEnabled(3)).resolves.toBe(false);
  });

  it('is on during a task call when the setting was never touched, and off again after the call', async () => {
    cursorSetting.unset = true;
    await setTaskCursorEnabled(taskId, true);
    expect(isTaskCursorEnabled(taskId)).toBe(true);

    beginTaskCursorCall(3, taskId);
    await expect(agentCursorEnabled(3)).resolves.toBe(true);
    endTaskCursorCall(3, taskId);
    await expect(agentCursorEnabled(3)).resolves.toBe(false);
  });

  it('never overrides an explicit opt-out: stored false stays off even during a task call', async () => {
    // Stored `false` is the popup switch after the user turned it off —
    // the only write path is that switch, so false means explicit.
    cursorSetting.enabled = false;
    await setTaskCursorEnabled(taskId, true);

    beginTaskCursorCall(3, taskId);
    await expect(agentCursorEnabled(3)).resolves.toBe(false);
    endTaskCursorCall(3, taskId);
  });

  it('an explicit opt-in stays on with no task at all', async () => {
    cursorSetting.enabled = true;
    await expect(agentCursorEnabled(3)).resolves.toBe(true);
  });

  it('shows the cursor on a task step when the setting was never touched, and keeps the linger (does not fight it)', async () => {
    cursorSetting.unset = true;
    await handleMessage({ type: 'taskCursor', sessionId: 's1', taskId, enabled: true });
    await handleMessage({ id: 'task-cursor-step', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', activityContext: actionContext });
    await flush();

    const shields = shieldInjections();
    expect(shields[0]!.args).toEqual(['agent controlling the tab', true, false]);
    // The frame lingers 30 s after the step exactly as the cursor-on
    // non-task path does: the linger timer still hides the cursor, and
    // the next task step re-shows it. Nothing here shortens linger.
    expect(shields.at(-1)!.args).toEqual([30_000]);
    expect(sent.find((f) => f.id === 'task-cursor-step')?.success).toBe(true);

    // The linger hide is not the end of the story: the next task step
    // re-shows the cursor — the router marks the call before the shield
    // show, so the override survives the linger, not just the first step.
    const secondStepShields = shieldInjections().length;
    await handleMessage({ id: 'task-cursor-step-2', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', activityContext: { ...actionContext, eventId: '00000000-0000-4000-8000-000000000105' } });
    await flush();
    const second = shieldInjections().slice(secondStepShields);
    expect(second[0]!.args).toEqual(['agent controlling the tab', true, false]);
    // And the linger still applies after the second step too.
    expect(second.at(-1)!.args).toEqual([30_000]);
    expect(sent.find((f) => f.id === 'task-cursor-step-2')?.success).toBe(true);
  });

  it('respects an explicit opt-out on a task step: no cursor even after the enable signal', async () => {
    cursorSetting.enabled = false;
    await handleMessage({ type: 'taskCursor', sessionId: 's1', taskId, enabled: true });
    await handleMessage({ id: 'task-cursor-optout', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', activityContext: actionContext });
    await flush();

    expect(shieldInjections()[0]!.args).toEqual(['agent controlling the tab', false, false]);
  });

  it('does not leak the override into a plain (non-task) call while a task is running', async () => {
    cursorSetting.unset = true;
    await handleMessage({ type: 'taskCursor', sessionId: 's1', taskId, enabled: true });
    await handleMessage({ id: 'plain-while-task', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's2' });
    await flush();

    expect(shieldInjections()[0]!.args).toEqual(['agent controlling the tab', false, false]);
  });

  it('keeps the cursor on across a pause (task lock release) and turns it off only on settle', async () => {
    cursorSetting.unset = true;
    await handleMessage({ type: 'taskCursor', sessionId: 's1', taskId, enabled: true });
    await handleMessage({ id: 'task-cursor-pause-1', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', activityContext: actionContext });
    await flush();
    expect(shieldInjections()[0]!.args).toEqual(['agent controlling the tab', true, false]);

    // A pause releases the task input lock — the cursor override is a
    // separate signal and must survive it: the task is still live.
    await handleMessage({ type: 'taskLockRelease', sessionId: 's1', taskId });
    await flush();
    await handleMessage({ id: 'task-cursor-pause-2', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', activityContext: { ...actionContext, eventId: '00000000-0000-4000-8000-000000000103' } });
    await flush();
    const shows = shieldInjections().filter((item) => item.args[0] === 'agent controlling the tab');
    expect(shows.at(-1)!.args).toEqual(['agent controlling the tab', true, false]);

    // Settle: the disable signal removes the cursor from the tab at once
    // instead of leaving it to the 30 s idle fade.
    const removalsBefore = injections.filter((i) => i.func.includes('cursor.remove()')).length;
    await handleMessage({ type: 'taskCursor', sessionId: 's1', taskId, enabled: false });
    await flush();
    expect(isTaskCursorEnabled(taskId)).toBe(false);
    expect(injections.filter((i) => i.func.includes('cursor.remove()')).length).toBeGreaterThan(removalsBefore);

    await handleMessage({ id: 'task-cursor-settled', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', activityContext: { ...actionContext, eventId: '00000000-0000-4000-8000-000000000104' } });
    await flush();
    const settledShows = shieldInjections().filter((item) => item.args[0] === 'agent controlling the tab');
    expect(settledShows.at(-1)!.args).toEqual(['agent controlling the tab', false, false]);
  });

  it('drops a malformed taskCursor control message instead of enabling anything', async () => {
    cursorSetting.unset = true;
    await handleMessage({ type: 'taskCursor', sessionId: 's1', taskId, enabled: 'yes' });
    await handleMessage({ type: 'taskCursor', sessionId: 's1', enabled: true });
    expect(isTaskCursorEnabled(taskId)).toBe(false);
    await expect(agentCursorEnabled(3)).resolves.toBe(false);
  });
});

describe('user-control takeover pill/notch wiring (Task 2)', () => {
  const uiConfigs = () => injections
    .filter((i) => i.func.includes('__bcUserControl'))
    .map((i) => i.args[0] as Record<string, unknown>)
    .filter(Boolean);
  const sendUiMessage = (msg: Record<string, unknown>, sender: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve) => {
    const handled = listeners.message.at(-1)!(msg, sender, (r: Record<string, unknown>) => resolve(r));
    if (!handled) resolve({ handled: false });
  });
  const uiSender = (frameId = 0, documentId = `doc-${frameId}`) => ({
    id: 'extension-id', tab: { id: 3 }, frameId, documentId, url: 'https://example.com/page',
  });

  beforeEach(async () => {
    sent.length = 0;
    injections.length = 0;
    mouseMovementLockSetting.enabled = true;
    tabStore.clear();
    tabLocks.unlockAll();
    tabControl.clear();
    taskLockShields.clear();
    forgetUserControl(3);
    forgetUserControlUi(3);
    tabStore.set(3, { id: 3, windowId: 1, url: 'https://example.com/page', title: 'Page', active: true });
    await hideLockShield(3);
    injections.length = 0;
  });

  it('a movement shield records the session context and installs the pill; a plain shield does not', async () => {
    await handleMessage({ id: 'uc1', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', agentName: 'Vitest' });
    await flush();
    const files = injections.filter((i) => i.files?.includes('control/user-control-notch.js'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ target: { tabId: 3, allFrames: true }, world: 'ISOLATED' });
    expect(uiConfigs().at(-1)).toMatchObject({ phase: 'agent', agentName: 'Vitest' });
    expect(typeof uiConfigs().at(-1)!.token).toBe('string');
    expect(userControlUiFor(3)).toMatchObject({ phase: 'agent', context: { sessionId: 's1', agentName: 'Vitest' } });

    mouseMovementLockSetting.enabled = false;
    await hideLockShield(3);
    injections.length = 0;
    await showLockShield(3, 'agent controlling the tab');
    expect(injections.some((i) => i.files)).toBe(false);
    await hideLockShield(3);
  });

  it('takeover and Done round-trip through the runtime listener; bad token/frame/document are refused', async () => {
    await handleMessage({ id: 'uc2', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', agentName: 'Vitest' });
    await flush();
    const token = uiConfigs().at(-1)!.token as string;

    for (const [msg, sender] of [
      [{ type: 'userControlTakeover', token: 'nope' }, uiSender()],
      [{ type: 'userControlTakeover', token }, uiSender(7, 'doc-7')],
      [{ type: 'userControlTakeover', token }, uiSender(0, 'doc-stale')],
      [{ type: 'userControlDone', token }, uiSender()],
    ] as const) {
      expect(await sendUiMessage({ ...msg }, { ...sender })).toMatchObject({ success: false });
      expect(userControlFor(3)).toBeNull();
    }

    expect(await sendUiMessage({ type: 'userControlTakeover', token }, uiSender()))
      .toMatchObject({ success: true, phase: 'user' });
    expect(userControlFor(3)).toMatchObject({ phase: 'user', sessionId: 's1' });
    expect(uiConfigs().map((c) => c.phase)).toContain('takeover-pending');
    expect(uiConfigs().at(-1)).toMatchObject({ phase: 'user' });

    // Navigation while the user controls the tab restores the notch, not the blocking shield.
    injections.length = 0;
    listeners.committed.at(-1)!({ tabId: 3, frameId: 0, documentId: 'doc-0', url: 'https://example.com/next' });
    await flush();
    expect(uiConfigs().at(-1)).toMatchObject({ phase: 'user' });
    expect(shieldInjections().some((i) => i.args[2] === true)).toBe(false);

    expect(await sendUiMessage({ type: 'userControlDone', token }, uiSender()))
      .toMatchObject({ success: true, phase: 'agent' });
    expect(userControlFor(3)).toBeNull();
    expect(uiConfigs().map((c) => c.phase)).toContain('resuming');
    expect(uiConfigs().at(-1)).toMatchObject({ phase: 'agent' });
    expect(uiConfigs().at(-1)!.token).not.toBe(token);
  });

  it('Done shield failure returns to user phase with retry UI, no finished frame, waiter unresolved', async () => {
    await handleMessage({ id: 'uc3', tool: 'browser_wait', params: { tabId: 3, ms: 1 }, sessionId: 's1', agentName: 'Vitest' });
    await flush();
    const token = uiConfigs().at(-1)!.token as string;
    expect(await sendUiMessage({ type: 'userControlTakeover', token }, uiSender()))
      .toMatchObject({ success: true, phase: 'user' });
    expect(sent.filter((f) => f.type === 'userControl' && f.phase === 'started')).toHaveLength(1);

    // A waiter is parked on Done; the shield reinstall then fails.
    await handleMessage({
      id: 'uc-wait', tool: 'browser_wait',
      params: { tabId: 3, until: 'user-done', timeout: 40 }, sessionId: 's1',
    });
    faults.shieldInjectionThrows = true;
    expect(await sendUiMessage({ type: 'userControlDone', token }, uiSender()))
      .toMatchObject({ success: false, code: 'USER_CONTROL_SHIELD_RESTORE_FAILED', phase: 'user' });
    faults.shieldInjectionThrows = false;
    expect(userControlFor(3)).toMatchObject({ phase: 'user' });
    expect(uiConfigs().at(-1)).toMatchObject({ phase: 'user' }); // retry notch
    expect(sent.filter((f) => f.type === 'userControl' && f.phase === 'finished')).toEqual([]);
    await flush(100);
    const waiter = sent.find((f) => f.id === 'uc-wait');
    expect(waiter?.success).toBe(true);
    expect((waiter!.result as any).userControl).toMatchObject({ done: false, timedOut: true });

    // Retry Done with a healthy shield: finishes and emits exactly one frame.
    expect(await sendUiMessage({ type: 'userControlDone', token }, uiSender()))
      .toMatchObject({ success: true, phase: 'agent' });
    expect(userControlFor(3)).toBeNull();
    expect(sent.filter((f) => f.type === 'userControl' && f.phase === 'finished')).toHaveLength(1);
  });
});
