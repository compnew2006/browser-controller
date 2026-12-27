import { describe, it, expect, beforeEach } from 'vitest';

// Minimal chrome mock: executeScript answers with the next queued page result,
// debugger records every CDP command.
const cdp: Array<{ method: string; params: Record<string, unknown> }> = [];
const pageResults: unknown[] = [];
/** Arguments of every page function call, in order. */
const pageArgs: unknown[][] = [];
const agentPermitScripts: Array<{ target: { tabId: number; allFrames?: boolean; frameIds?: number[] }; func: string; args: unknown[] }> = [];
/** The popup's "Show agent cursor" switch (chrome.storage.local agentCursor). */
let cursorOn = false;
let mouseMovementLockOn = false;
let attachError: Error | null = null;
let attachCount = 0;

(globalThis as unknown as { chrome: unknown }).chrome = {
  tabs: {
    get: async (id: number) => ({ id, url: 'https://example.test', windowId: 1 }),
    onRemoved: { addListener: () => {} },
  },
  scripting: {
    executeScript: async (opts: { target: { tabId: number; allFrames?: boolean; frameIds?: number[] }; func?: () => void; args?: unknown[] }) => {
      const script = opts;
      if (script.func?.toString().includes('__bcAgentPermitTimer')) {
        agentPermitScripts.push({ target: script.target, func: script.func.toString(), args: script.args ?? [] });
      } else pageArgs.push(opts.args ?? []);
      const frameId = Number.isInteger(opts.target.frameIds?.[0]) ? opts.target.frameIds[0] : 0;
      return [{ result: pageResults.length ? pageResults.shift() : {}, frameId }];
    },
  },
  storage: {
    session: { get: async () => ({}), set: async () => {} },
    local: { get: async () => ({ agentCursor: cursorOn, agentMouseMovementLock: mouseMovementLockOn }), set: async () => {} },
  },
  debugger: {
    attach: async () => { attachCount++; if (attachError) throw attachError; },
    detach: async () => {},
    sendCommand: async (_t: unknown, method: string, params: Record<string, unknown> = {}) => {
      cdp.push({ method, params });
      return {};
    },
    onDetach: { addListener: () => {} },
  },
};

const ti = await import('../extension/lib/trusted-input.js');
const session = await import('../extension/lib/cdp-session.js');
const { fallbackByTab } = await import('../extension/lib/state.js');
const { handleClick, handleType, parseKeyCombo } = await import('../extension/handlers/interaction.js');
const { hideLockShield, showLockShield } = await import('../extension/lib/overlay.js');
const { PRINT_FLAG_ATTR } = await import('../extension/lib/print-guard.js');

const inputs = () => cdp.filter((c) => c.method.startsWith('Input.'));

describe('trusted input (CDP)', () => {
  beforeEach(async () => {
    cdp.length = 0;
    pageResults.length = 0;
    pageArgs.length = 0;
    cursorOn = false;
    mouseMovementLockOn = false;
    agentPermitScripts.length = 0;
    attachError = null;
    attachCount = 0;
    await session.detachCdp(5);
  });

  it('maps key names to CDP key definitions', () => {
    expect(ti.keyDefinition('Enter')).toMatchObject({ key: 'Enter', vk: 13, text: '\r' });
    expect(ti.keyDefinition('Esc')).toMatchObject({ key: 'Escape', vk: 27 });
    expect(ti.keyDefinition('a')).toMatchObject({ code: 'KeyA', vk: 65, text: 'a' });
    expect(ti.keyDefinition('7')).toMatchObject({ code: 'Digit7', vk: 55 });
    expect(ti.keyDefinition('ب')).toMatchObject({ key: 'ب', text: 'ب' });
    expect(ti.keyDefinition('F5')).toMatchObject({ vk: 116 });
    expect(ti.keyDefinition('.')).toMatchObject({ code: 'Period', vk: 190, text: '.' });
    expect(ti.keyDefinition('-')).toMatchObject({ code: 'Minus', vk: 189 });
    expect(() => ti.keyDefinition('NoSuchKey')).toThrow(/Unknown key/);
  });

  it('parses "ctrl+a" style combos', () => {
    expect(parseKeyCombo('ctrl+a')).toEqual({ key: 'a', mods: ['ctrl'] });
    expect(parseKeyCombo('Control+Shift+Tab')).toEqual({ key: 'Tab', mods: ['ctrl', 'shift'] });
    expect(parseKeyCombo('Enter', ['alt'])).toEqual({ key: 'Enter', mods: ['alt'] });
    expect(parseKeyCombo('+')).toEqual({ key: '+', mods: [] });
  });

  it('a modified key press produces no text (shortcut, not typing)', async () => {
    const send = async (method: string, params: Record<string, unknown>) => { cdp.push({ method, params }); };
    await ti.cdpKeyPress(send, 'a', ['ctrl']);
    expect(cdp[0]).toMatchObject({ params: { type: 'rawKeyDown', modifiers: 2 } });
    expect(cdp[0].params.text).toBeUndefined();
  });

  it('Control+a and Meta+a carry the selectAll editing command (select-all in the field, on every OS)', async () => {
    const send = async (method: string, params: Record<string, unknown>) => { cdp.push({ method, params }); };
    const keyA = () => cdp.find((c) => c.params.key === 'a' || c.params.key === 'A')!.params;
    await ti.cdpKeyPress(send, 'a', ['ctrl']);
    expect(keyA()).toMatchObject({ type: 'rawKeyDown', key: 'a', modifiers: 2, commands: ['selectAll'] });
    cdp.length = 0;
    await ti.cdpKeyPress(send, 'a', ['meta']);
    expect(keyA()).toMatchObject({ type: 'rawKeyDown', key: 'a', modifiers: 4, commands: ['selectAll'] });
    cdp.length = 0;
    // Other combos stay native: Control+Shift+a and a plain letter carry no editing command.
    await ti.cdpKeyPress(send, 'a', ['ctrl', 'shift']);
    expect(keyA().commands).toBeUndefined();
    cdp.length = 0;
    await ti.cdpKeyPress(send, 'a', []);
    expect(keyA().commands).toBeUndefined();
  });

  it('a modifier fires its own keydown before the key and its keyup after it (Shift+a types "A")', async () => {
    const send = async (method: string, params: Record<string, unknown>) => { cdp.push({ method, params }); };
    await ti.cdpKeyPress(send, 'a', ['ctrl', 'shift']);
    expect(cdp.map((c) => [c.params.type, c.params.key, c.params.modifiers])).toEqual([
      ['rawKeyDown', 'Control', 2], ['rawKeyDown', 'Shift', 10], ['rawKeyDown', 'A', 10], ['keyUp', 'A', 10],
      ['keyUp', 'Shift', 2], ['keyUp', 'Control', 0],
    ]);
    cdp.length = 0;
    await ti.cdpKeyPress(send, 'a', ['shift']);
    expect(cdp.map((c) => [c.params.type, c.params.key, c.params.text])).toEqual([
      ['rawKeyDown', 'Shift', undefined], ['keyDown', 'A', 'A'], ['keyUp', 'A', undefined], ['keyUp', 'Shift', undefined],
    ]);
    cdp.length = 0;
    // "Control+Shift" presses Shift itself with Control held: Shift is not also held around it.
    await ti.cdpKeyPress(send, 'Shift', ['ctrl', 'shift']);
    expect(cdp.map((c) => c.params.key)).toEqual(['Control', 'Shift', 'Shift', 'Control']);
  });

  it('enables focus emulation once and reuses the session', async () => {
    await session.ensureCdp(5);
    await session.ensureCdp(5);
    expect(attachCount).toBe(1);
    expect(cdp.filter((c) => c.method === 'Emulation.setFocusEmulationEnabled')).toHaveLength(1);
  });

  it('click: real mouse events at the located centre', async () => {
    pageResults.push({ success: true, x: 100, y: 40, visible: true, focused: false });
    const res = await handleClick({ tabId: 5, target: '#go' });
    expect(res).toMatchObject({ success: true, input: 'cdp' });
    expect(inputs().map((c) => c.params.type)).toEqual(['mouseMoved', 'mouseMoved', 'mouseMoved', 'mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(inputs()[4].params).toMatchObject({ x: 100, y: 40, button: 'left', clickCount: 1 });
  });

  it('scopes the mouse-lock bypass to each CDP dispatch, including mouse movement', async () => {
    mouseMovementLockOn = true;
    await showLockShield(5, 'agent controlling the tab');
    agentPermitScripts.length = 0;
    pageResults.push({ success: true, x: 100, y: 40, visible: true, focused: false });

    const result = await handleClick({ tabId: 5, target: '#go' });
    expect(result).toMatchObject({ success: true, input: 'cdp' });
    expect(inputs().map((c) => c.params.type)).toEqual(['mouseMoved', 'mouseMoved', 'mouseMoved', 'mouseMoved', 'mousePressed', 'mouseReleased']);
    const openedPermits = agentPermitScripts.filter((script) => script.func.includes('window.__bcAgentInputPermit = activePermit'));
    const closedPermits = agentPermitScripts.filter((script) => typeof script.args[0] === 'string');
    expect(openedPermits).toHaveLength(6);
    expect(closedPermits).toHaveLength(6);
    const movePermit = { allowMouseTarget: true, eventTypes: expect.arrayContaining(['mousemove']) };
    expect(openedPermits.map((script) => script.args[0])).toMatchObject([
      movePermit, movePermit, movePermit, movePermit,
      { allowMouseTarget: true, eventTypes: ['pointerdown', 'mousedown'] },
      { allowMouseTarget: true, eventTypes: ['pointerup', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'] },
    ]);
    expect(closedPermits.map((script) => script.target)).toEqual(
      Array.from({ length: 6 }, () => ({ tabId: 5, frameIds: [0] })));
    await hideLockShield(5);
  });

  it('returns numeric-only opt-in click phase timing and distinguishes cold from reused sessions', async () => {
    pageResults.push({ success: true, x: 100, y: 40, visible: true });
    const cold = await handleClick({ tabId: 5, target: '#go', timings: true });
    expect(cold.timings).toMatchObject({ connection_state: 0 });
    expect(Object.keys(cold.timings).sort()).toEqual(['connection_ms', 'connection_state', 'cursor_glide_ms', 'input_dispatch_ms', 'settle_ms', 'tab_lookup_ms', 'target_resolution_ms', 'target_stability_ms']);
    for (const value of Object.values(cold.timings)) expect(value).toEqual(expect.any(Number));
    pageResults.push({ success: true, x: 100, y: 40, visible: true });
    const warm = await handleClick({ tabId: 5, target: '#go', timings: true });
    expect(warm.timings).toMatchObject({ connection_state: 2 });
    expect(attachCount).toBe(1);
    expect(JSON.stringify(warm.timings)).not.toContain('#go');
  });

  it('keeps the default click result unchanged without opt-in timings', async () => {
    pageResults.push({ success: true, x: 100, y: 40, visible: true });
    const result = await handleClick({ tabId: 5, target: '#go' });
    expect(result).not.toHaveProperty('timings');
  });

  it('reports only measured phases when target resolution refuses input', async () => {
    pageResults.push({ success: false, error: 'ELEMENT_HIDDEN' });
    const result = await handleClick({ tabId: 5, target: '#go', timings: true });
    expect(result.success).toBe(false);
    expect(result.timings).toMatchObject({ connection_state: 0 });
    expect(result.timings).toHaveProperty('target_resolution_ms');
    expect(result.timings).not.toHaveProperty('input_dispatch_ms');
    expect(inputs()).toHaveLength(0);
  });

  it('click reports the point it clicked', async () => {
    pageResults.push({ success: true, x: 100, y: 40, visible: true });
    expect(await handleClick({ tabId: 5, target: '#go' })).toMatchObject({ at: { x: 100, y: 40 } });
  });

  it('click: count 2 sends clickCount 1 then 2', async () => {
    pageResults.push({ success: true, x: 1, y: 2, visible: true });
    await handleClick({ tabId: 5, target: '#go', count: 2 });
    expect(inputs().filter((c) => c.params.type === 'mousePressed').map((c) => c.params.clickCount)).toEqual([1, 2]);
  });

  // A canvas app (Google Remote Desktop) reads event.buttons, not the click:
  // CDP defaults the buttons bitmask to 0, so a press sent without it reaches
  // the page as pointerdown with buttons: 0 — nothing held — and is ignored.
  it('click: the press carries the buttons bitmask a real mouse reports, the move and release carry none', async () => {
    for (const [button, mask] of [['left', 1], ['right', 2], ['middle', 4]] as const) {
      cdp.length = 0;
      pageResults.push({ success: true, x: 100, y: 40, visible: true, focused: false });
      await handleClick({ tabId: 5, target: '#go', button });
      const seq = inputs().map((c) => [c.params.type, c.params.buttons]);
      expect(seq.at(-2)).toEqual(['mousePressed', mask]);
      expect(seq.at(-1)).toEqual(['mouseReleased', 0]);
      expect(seq.slice(0, -2).every(([t, b]) => t === 'mouseMoved' && b === 0)).toBe(true);
    }
  });

  it('click: the button stays down for a human-scale hold before it is released', async () => {
    const sent: Array<{ type: string; at: number }> = [];
    const send = async (_method: string, params: Record<string, unknown>) => { sent.push({ type: String(params.type), at: Date.now() }); };
    await ti.cdpClickAt(send, 10, 10);
    const press = sent.find((s) => s.type === 'mousePressed')!;
    const release = sent.find((s) => s.type === 'mouseReleased')!;
    expect(release.at - press.at).toBeGreaterThanOrEqual(60);
    // A canvas remote-desktop client tracks the pointer by its move stream:
    // one teleporting move then an instant press is not a human gesture.
    const moves = sent.filter((s) => s.type === 'mouseMoved');
    expect(moves.length).toBeGreaterThanOrEqual(4);
    expect(press.at - moves[0].at).toBeGreaterThanOrEqual(40);
  });

  it('reports only acknowledged click presses to the activity recorder', async () => {
    pageResults.push({ success: true, x: 1, y: 2, visible: true });
    const observed: Array<{ method: string; params: Record<string, unknown>; status: string }> = [];
    const recorder = { observe: (method: string, params: Record<string, unknown>, status: string) => observed.push({ method, params, status }) };
    await handleClick({ tabId: 5, target: '#go', count: 2 }, null, null, undefined, recorder);
    expect(observed.filter((item) => item.params.type === 'mousePressed')).toEqual([
      { method: 'Input.dispatchMouseEvent', params: expect.objectContaining({ type: 'mousePressed', clickCount: 1 }), status: 'sent' },
      { method: 'Input.dispatchMouseEvent', params: expect.objectContaining({ type: 'mousePressed', clickCount: 2 }), status: 'sent' },
    ]);
    expect(JSON.stringify(observed)).not.toContain('#go');
  });

  it('click at a point: no element lookup check, real click at the point, triple click with Control', async () => {
    pageResults.push({ success: true, x: 30, y: 40, visible: true, via: 'point' });
    const res = await handleClick({ tabId: 5, target: '30,40', count: 3, modifiers: ['Control'] });
    expect(res).toMatchObject({ success: true, input: 'cdp', at: { x: 30, y: 40 } });
    const presses = inputs().filter((c) => c.params.type === 'mousePressed');
    expect(presses.map((c) => c.params.clickCount)).toEqual([1, 2, 3]);
    expect(presses[0].params).toMatchObject({ x: 30, y: 40, modifiers: 2 });
  });

  it('type with key: a combo goes through CDP as one key with its modifiers', async () => {
    pageResults.push({ success: true, x: 0, y: 0, visible: true, focused: true });
    const res = await handleType({ tabId: 5, key: 'shift+Tab' });
    expect(res).toMatchObject({ success: true, input: 'cdp' });
    // Shift goes down first, Tab is pressed with it held, Shift comes up last.
    expect(inputs().map((c) => [c.params.type, c.params.key, c.params.modifiers])).toEqual([
      ['rawKeyDown', 'Shift', 8], ['rawKeyDown', 'Tab', 8], ['keyUp', 'Tab', 8], ['keyUp', 'Shift', 0],
    ]);
  });

  it('the agent cursor is off by default: no cursor work, no wait, one measurement', async () => {
    pageResults.push({ success: true, x: 100, y: 40, visible: true });
    await handleClick({ tabId: 5, target: '#go' });
    expect(pageArgs[0][2]).toBeNull();
    // locate, the print guard (specs/012 A2), the release of the input window, then the two
    // print reads: one right after the dispatch, one after the settle (a click that prints and
    // then navigates keeps its report).
    expect(pageArgs).toHaveLength(5);
    expect(pageArgs[1]).toEqual([PRINT_FLAG_ATTR]);
  });

  it('click: the agent cursor glides first, then the target is measured again and clicked there', async () => {
    cursorOn = true;
    // The page reports a 30 ms glide; a layout shift moves the button meanwhile.
    pageResults.push({ success: true, x: 100, y: 40, visible: true, cursorMs: 30 });
    pageResults.push({ success: true, x: 100, y: 90, visible: true });
    // The moved target is measured once more: it holds still there, so that is
    // the place the press goes to (spec 012, US4 AS2).
    pageResults.push({ success: true, x: 100, y: 90, visible: true });
    const t0 = Date.now();
    const res = await handleClick({ tabId: 5, target: '#go', count: 2 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    expect(res).toMatchObject({ success: true, input: 'cdp' });
    expect(pageArgs[0][2]).toEqual({ effect: 'click', count: 2 });
    expect(pageArgs[1][2]).toEqual({ effect: 'track' });
    expect(inputs().find((c) => c.params.type === 'mousePressed')?.params).toMatchObject({ x: 100, y: 90 });
  });

  it('click: a target that disappears during the glide is not clicked', async () => {
    cursorOn = true;
    pageResults.push({ success: true, x: 100, y: 40, visible: true, cursorMs: 5 });
    pageResults.push({ success: false, error: 'NOT_FOUND: #go matches nothing', url: 'https://example.test' });
    const res = await handleClick({ tabId: 5, target: '#go' });
    expect(res).toMatchObject({ success: false, error: expect.stringMatching(/^NOT_FOUND: #go/) });
    expect(inputs()).toHaveLength(0);
  });

  it('click: a target-changed throw on the track measurement releases the input shield, then rethrows', async () => {
    cursorOn = true;
    pageResults.push({ success: true, x: 100, y: 40, visible: true, cursorMs: 5 });
    pageResults.push({ success: false, error: 'SAFETY_TARGET_CHANGED' });
    // The track measurement is the one after the glide (spec 012, B2: the glide
    // is cosmetic, so the target is measured again when it ends).
    const aim = { target: '#go', expect: 'e1:button:' };
    const loc = await ti.locatePointer(5, aim, 'click');
    await expect(ti.glideTo(5, aim, 'click', loc)).rejects.toThrow(/^SAFETY_TARGET_CHANGED/);
    // locate, track (threw), then the release that closes __bcAgentInputUntil and the press watch.
    expect(pageArgs).toHaveLength(3);
    expect(pageArgs[2]).toEqual([null]);
    expect(inputs()).toHaveLength(0);
  });

  it('click at a point: the press waits until the agent cursor has arrived', async () => {
    cursorOn = true;
    pageResults.push({ success: true, x: 30, y: 40, visible: true, cursorMs: 30 });
    pageResults.push({ success: true, x: 30, y: 40, visible: true });
    const t0 = Date.now();
    await handleClick({ tabId: 5, target: '30,40' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    expect(pageArgs[0][2]).toEqual({ effect: 'click', count: 1 });
    expect(inputs().map((c) => c.params.type)).toEqual(['mouseMoved', 'mouseMoved', 'mouseMoved', 'mouseMoved', 'mousePressed', 'mouseReleased']);
  });

  it('without a debugger, click fails with DEBUGGER_UNAVAILABLE and sends nothing (no synthetic fallback)', async () => {
    attachError = new Error('Another debugger is attached');
    pageResults.push({ success: true, x: 100, y: 40, visible: true });
    await expect(handleClick({ tabId: 5, target: '#go' })).rejects.toThrow(/^DEBUGGER_UNAVAILABLE: could not attach the debugger to tab 5/);
    expect(inputs()).toHaveLength(0);
    expect(attachCount).toBe(1);
  });
});

describe('ref misses on the target path: one wording, decided by the page\'s `issued`', () => {
  beforeEach(async () => {
    cdp.length = 0;
    pageResults.length = 0;
    attachError = null;
    fallbackByTab.clear();
    await session.detachCdp(5);
  });

  it('issued true: the ref was issued in this document and its element is gone: REF_GONE', async () => {
    pageResults.push({ success: false, error: 'REF_GONE', ref: 'e12', issued: true, url: 'https://example.test' });
    expect(await handleClick({ tabId: 5, target: 'e12' })).toMatchObject({ success: false, error: expect.stringMatching(/^REF_GONE: ref e12 /) });
    expect(inputs()).toHaveLength(0);
  });

  it('issued false: the ref was never issued in this document: REF_NOT_FOUND, even with a known name', async () => {
    fallbackByTab.set(5, new Map([['e12', { text: 'Save', role: 'button' }]]));
    pageResults.push({ success: false, error: 'REF_GONE', ref: 'e12', issued: false, url: 'https://example.test' });
    expect(await handleClick({ tabId: 5, target: 'e12' })).toMatchObject({ success: false, error: expect.stringMatching(/^REF_NOT_FOUND: ref e12 /) });
  });

  it('issued absent: the extension record decides: a known ref is REF_GONE', async () => {
    fallbackByTab.set(5, new Map([['e12', { text: 'Save', role: 'button' }]]));
    pageResults.push({ success: false, error: 'REF_GONE', ref: 'e12', url: 'https://example.test' });
    expect(await handleClick({ tabId: 5, target: 'e12' })).toMatchObject({ success: false, error: expect.stringMatching(/^REF_GONE: ref e12 /) });
  });

  it('issued absent and no record: REF_NOT_FOUND', async () => {
    pageResults.push({ success: false, error: 'REF_GONE', ref: 'e12', url: 'https://example.test' });
    expect(await handleClick({ tabId: 5, target: 'e12' })).toMatchObject({ success: false, error: expect.stringMatching(/^REF_NOT_FOUND: ref e12 /) });
  });
});
