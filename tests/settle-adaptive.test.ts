import { beforeEach, describe, expect, it } from 'vitest';
import { installFakePage, type FakeDocument, type FakeElement } from './helpers/fake-dom.js';

/**
 * The settle after an input (spec 012, B1 / US3) and the navigation it must not lose.
 *
 * A click that neither navigates nor opens a dialog used to wait the whole
 * 300 ms window: the settle polled for a navigation that was never coming, so
 * every such click paid the ceiling. The fast settle returns as soon as the
 * page looks idle.
 *
 * The fast settle gives a navigation a short grace window to start. A
 * navigation that starts inside that window is waited for; one that starts
 * later is not reported, and 'full' is the way to wait for it. Every path that
 * settles (click, type, drag, fill) has to report that navigation, and the
 * 'none' mode has to wait for nothing at all.
 *
 * The fake page and the mocked chrome are the same ones the input tests use
 * (see tests/v3-input.test.ts): the page functions run in this process against
 * the fake page, and the debugger is a recorder.
 */

const cdp: Array<{ method: string; params: Record<string, any> }> = [];
let urlNow = 'https://example.test/page';
/** The URL the tab shows once the input navigated. */
let navUrl: string | null = null;
/** What starts the navigation: a mouse press, a mouse release, or the Enter key. */
let navTrigger: 'mousePressed' | 'mouseReleased' | 'enterKey' = 'mousePressed';
/** How long the request takes to start after the gesture (ms). */
let navStartDelayMs = 0;
/** How long the navigation takes to show in the tab URL (ms). */
let navDelayMs = 0;
/** The pending timers, so no test leaves one behind. */
let navTimers: Array<ReturnType<typeof setTimeout>> = [];
/**
 * The webRequest listeners the extension registered. Chrome delivers these
 * events after the dispatch that caused them, and the contract of the watcher
 * is that it removes them again: a listener left behind is a leak.
 */
const webRequestListeners: Record<string, Array<(d: any) => void>> = { start: [], headers: [], error: [] };
const listenerCount = () =>
  webRequestListeners.start.length + webRequestListeners.headers.length + webRequestListeners.error.length;

/**
 * The navigation starts: the main frame sends its request, and the tab shows the new URL
 * later. The gap between the two is what the settle has to survive — a settle that only
 * watches the URL loses the navigation there.
 */
function startNav(tabId: number) {
  navTimers.push(setTimeout(() => {
    for (const listener of [...webRequestListeners.start]) listener({ tabId });
    if (navDelayMs <= 0) { urlNow = navUrl as string; return; }
    navTimers.push(setTimeout(() => { urlNow = navUrl as string; }, navDelayMs));
  }, navStartDelayMs));
}

(globalThis as any).chrome = {
  tabs: {
    get: async (id: number) => ({ id, url: urlNow, windowId: 1 }),
    query: async () => [],
    onRemoved: { addListener: () => {} },
  },
  scripting: {
    executeScript: async (o: { func: (...a: any[]) => unknown; args?: unknown[] }) => [{ result: await o.func(...(o.args ?? [])) }],
  },
  storage: {
    session: { get: async () => ({}), set: async () => {} },
    local: { get: async () => ({ agentCursor: false }), set: async () => {} },
  },
  webRequest: {
    onBeforeRequest: {
      addListener: (fn: (d: { tabId: number }) => void) => { webRequestListeners.start.push(fn); },
      removeListener: (fn: (d: { tabId: number }) => void) => { webRequestListeners.start = webRequestListeners.start.filter((f) => f !== fn); },
    },
    onHeadersReceived: {
      addListener: (fn: (d: { tabId: number }) => void) => { webRequestListeners.headers.push(fn); },
      removeListener: (fn: (d: { tabId: number }) => void) => { webRequestListeners.headers = webRequestListeners.headers.filter((f) => f !== fn); },
    },
    onErrorOccurred: {
      addListener: (fn: (d: { tabId: number }) => void) => { webRequestListeners.error.push(fn); },
      removeListener: (fn: (d: { tabId: number }) => void) => { webRequestListeners.error = webRequestListeners.error.filter((f) => f !== fn); },
    },
  },
  debugger: {
    attach: async () => {},
    detach: async () => {},
    sendCommand: async (_t: unknown, method: string, params: Record<string, any> = {}) => {
      cdp.push({ method, params });
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        // A press focuses the element under the point, as Chrome does.
        const hit = ((doc as any).elementsFromPoint?.(params.x, params.y) ?? [])[0];
        if (hit && typeof hit.focus === 'function') hit.focus();
        // The page navigates on the press: the main frame starts a request, the
        // way a link does, and the tab shows the new URL a moment later.
        if (navTrigger === 'mousePressed' && navUrl !== null) startNav(params.tabId ?? 1);
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        // A drag can navigate when the drop lands, after the gesture is over.
        if (navTrigger === 'mouseReleased' && navUrl !== null) startNav(params.tabId ?? 1);
      }
      if (method === 'Input.dispatchKeyEvent' && params.type !== 'keyUp' && params.key === 'Enter') {
        // The Enter key submits: the main frame starts a request.
        if (navTrigger === 'enterKey' && navUrl !== null) startNav(params.tabId ?? 1);
      }
      if (method === 'Input.insertText') {
        const el = doc.activeElement as FakeElement | null;
        if (el) el.value = `${el.value ?? ''}${params.text}`;
      }
      return {};
    },
    onEvent: { addListener: () => {} },
    onDetach: { addListener: () => {} },
  },
};

const { PAGE_DOM_INSTALL, PAGE_DOM_VERSION } = await import('../extension/lib/page-dom.js');
const { handleClick, handleType } = await import('../extension/handlers/interaction.js');
const { handleFill } = await import('../extension/handlers/interaction-advanced.js');
const { handleClassifyAction } = await import('../extension/handlers/action-safety.js');
const { detachCdp, clearOpenDialog } = await import('../extension/lib/cdp-session.js');
const { fallbackByTab } = await import('../extension/lib/state.js');

let doc: FakeDocument;

/**
 * The browser's own value rules for the picker types, as the fake stands in for them: an
 * invalid date or time reads back empty, a colour is lower-case #rrggbb (else black).
 */
const VALID_PICKER: Record<string, RegExp> = {
  date: /^\d{4}-\d{2}-\d{2}$/,
  time: /^\d{2}:\d{2}(:\d{2})?$/,
  'datetime-local': /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/,
  month: /^\d{4}-\d{2}$/,
  week: /^\d{4}-W\d{2}$/,
};
function sanitize(type: string, v: string): string {
  if (VALID_PICKER[type]) return VALID_PICKER[type].test(v) ? v : '';
  if (type === 'color') return /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : '#000000';
  return v;
}
/**
 * HTMLInputElement.prototype.value, as the page's picker code reaches it. The fake's element is
 * not an HTMLInputElement, so the setter stores the sanitized value on the element itself.
 */
function installNativeValueSetter() {
  Object.defineProperty((globalThis as any).HTMLInputElement.prototype, 'value', {
    configurable: true,
    set(this: any, v: unknown) { this.value = sanitize(String(this.type), String(v)); },
  });
}

/** The fingerprint the safety classifier reports for the given fields. */
async function classified(action: string, params: Record<string, unknown>): Promise<string[]> {
  const res = await handleClassifyAction({ tabId: 1, action, ...params });
  return res.fingerprints;
}

function stackAt(...topmostFirst: FakeElement[]) {
  (doc as any).elementsFromPoint = () => topmostFirst;
}

/** Source and drop target 190 px apart, as in the drag tests of v3-input.test.ts. */
function dragPair() {
  const src = doc.el('div', { id: 'src', draggable: 'true' }, 'Card');
  const dst = doc.el('div', { id: 'dst' }, 'Column');
  (dst as any).getBoundingClientRect = () => ({ x: 200, y: 200, left: 200, top: 200, width: 100, height: 40, right: 300, bottom: 240 });
  doc.body.append(src, dst);
  (doc as any).elementsFromPoint = (x: number, y: number) => [src, dst].filter((el) => {
    const r = el.getBoundingClientRect();
    return x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height;
  });
}

beforeEach(async () => {
  cdp.length = 0;
  urlNow = 'https://example.test/page';
  navUrl = null;
  navTrigger = 'mousePressed';
  navStartDelayMs = 0;
  navDelayMs = 0;
  for (const timer of navTimers) clearTimeout(timer);
  navTimers = [];
  webRequestListeners.start.length = 0;
  webRequestListeners.headers.length = 0;
  webRequestListeners.error.length = 0;
  await detachCdp(1);
  clearOpenDialog(1);
  doc = installFakePage();
  (globalThis as any).innerWidth = 1000;
  (globalThis as any).innerHeight = 700;
  fallbackByTab.clear();
  PAGE_DOM_INSTALL(PAGE_DOM_VERSION);
  installNativeValueSetter();
});

/** A click on a plain button: it navigates nowhere and opens no dialog. */
async function clickOnButton(extra: Record<string, unknown> = {}) {
  const btn = doc.el('button', { id: 'go' }, 'Go');
  doc.body.append(btn);
  stackAt(btn);
  return handleClick({ tabId: 1, target: '#go', timings: true, ...extra } as any);
}

describe('the settle after an input', () => {
  it('a click that neither navigates nor opens a dialog settles fast (median ≤ 60 ms)', async () => {
    const res = await clickOnButton();
    expect(res).toMatchObject({ success: true });
    expect(res.timings!.settle_ms).toBeLessThanOrEqual(60);
  }, 10_000);

  it('a click that navigates is reported, before the quiet signal', async () => {
    navUrl = 'https://example.test/next';
    const res = await clickOnButton();
    expect(res).toMatchObject({ success: true, navigated: 'https://example.test/next' });
    expect(res.text).toContain('navigated: https://example.test/next');
  }, 10_000);

  it('a navigation that starts after the early return is not reported', async () => {
    // The page navigates long after the fast settle has already returned.
    const late = setTimeout(() => { urlNow = 'https://example.test/late'; }, 200);
    try {
      const fast = await clickOnButton();
      expect(fast.navigated).toBeUndefined();
    } finally {
      clearTimeout(late);
    }
  }, 10_000);

  it('settle: full waits the whole window', async () => {
    const res = await clickOnButton({ settle: 'full' });
    expect(res).toMatchObject({ success: true });
    expect(res.timings!.settle_ms).toBeGreaterThanOrEqual(290);
    expect(res.timings!.settle_ms).toBeLessThanOrEqual(400);
  }, 10_000);

  it('settle: none does not wait at all', async () => {
    const res = await clickOnButton({ settle: 'none' });
    expect(res).toMatchObject({ success: true });
    expect(res.timings!.settle_ms).toBeLessThanOrEqual(5);
  }, 10_000);

  it('a navigation that started but never lands ends the wait at the 300 ms ceiling', async () => {
    // The main frame request started, but the tab never shows the new URL: the
    // settle waits for it until the ceiling, not for ever.
    navUrl = 'https://example.test/never';
    navDelayMs = 60_000;
    const res = await clickOnButton();
    expect(res.timings!.settle_ms).toBeGreaterThanOrEqual(290);
    expect(res.timings!.settle_ms).toBeLessThanOrEqual(400);
  }, 10_000);
});

describe('the navigation the settle must not lose', () => {
  it('a type that submits and navigates reports the navigation', async () => {
    // The request starts on the Enter key, and the tab shows the new URL after
    // the fast grace window: a settle that only watches the URL loses it.
    navUrl = 'https://example.test/typed';
    navTrigger = 'enterKey';
    navDelayMs = 80;
    const field = doc.el('input', { id: 'q' });
    doc.body.append(field);
    stackAt(field);
    const res = await handleType({ tabId: 1, target: '#q', text: 'go', submit: true });
    expect(res).toMatchObject({ success: true, navigated: 'https://example.test/typed' });
    expect(res.text).toContain('navigated: https://example.test/typed');
  }, 10_000);

  it('a drag that navigates reports the navigation', async () => {
    navUrl = 'https://example.test/dragged';
    navDelayMs = 80;
    dragPair();
    const res = await handleClick({ tabId: 1, target: '#src', dragTo: '#dst' });
    expect(res).toMatchObject({ success: true, navigated: 'https://example.test/dragged' });
    expect(res.text).toContain('navigated: https://example.test/dragged');
    expect(listenerCount()).toBe(0);
  }, 10_000);

  it('a drag whose navigation starts after the drag ends is reported', async () => {
    // The drop starts the navigation after the gesture is over: the watcher has
    // to live until the settle is over, or the navigation is lost.
    navUrl = 'https://example.test/dropped';
    navTrigger = 'mouseReleased';
    navDelayMs = 80;
    dragPair();
    const res = await handleClick({ tabId: 1, target: '#src', dragTo: '#dst' });
    expect(res).toMatchObject({ success: true, navigated: 'https://example.test/dropped' });
    expect(res.text).toContain('navigated: https://example.test/dropped');
  }, 10_000);

  it('a failed hover and a failed drag leave no watcher behind', async () => {
    const hover = await handleClick({ tabId: 1, target: '#missing', hover: true });
    expect(hover.success).toBe(false);
    expect(listenerCount()).toBe(0);
    const drag = await handleClick({ tabId: 1, target: '#missing', dragTo: '#gone' });
    expect(drag.success).toBe(false);
    expect(listenerCount()).toBe(0);
  }, 10_000);

  it('a fill whose focus click navigates reports the navigation', async () => {
    navUrl = 'https://example.test/filled';
    navDelayMs = 80;
    const field = doc.el('input', { id: 'f' });
    doc.body.append(field);
    stackAt(field);
    const res = await handleFill({ tabId: 1, fields: [{ target: '#f', value: 'x' }] });
    expect(res).toMatchObject({ success: true, navigated: 'https://example.test/filled' });
    expect(res.text).toContain('navigated: https://example.test/filled');
  }, 10_000);

  it("settle: 'none' does not wait for the response of a navigation it started", async () => {
    // The main frame request started and never gets a response: 'none' waits
    // for nothing, not even for that response (the old wait was 2 s).
    navUrl = 'https://example.test/never';
    navDelayMs = 60_000;
    const startedAt = Date.now();
    const res = await clickOnButton({ settle: 'none' });
    const elapsed = Date.now() - startedAt;
    expect(res.timings!.settle_ms).toBeLessThanOrEqual(50);
    expect(elapsed).toBeLessThan(1_000);
  }, 10_000);
});

describe('the fill path', () => {
  it('a picker field is set the way the picker sets it', async () => {
    const el = doc.el('input', { id: 'p', type: 'date' });
    doc.body.append(el);
    stackAt(el);
    const res = await handleFill({ tabId: 1, fields: [{ target: '#p', value: '2026-10-21' }] });
    expect(res).toMatchObject({ success: true, filled: 1 });
    expect(el.value).toBe('2026-10-21');
  }, 10_000);

  it('an ARIA checkbox the page ignores keeps its state, and the fill says so', async () => {
    const el = doc.el('div', { id: 'sw', role: 'checkbox', 'aria-checked': 'false' });
    doc.body.append(el);
    stackAt(el);
    const res = await handleFill({ tabId: 1, fields: [{ target: '#sw', value: true }] });
    expect(res.success).toBe(false);
    expect(res.error).toContain('VALUE_NOT_SET: kept aria-checked="false"');
  }, 10_000);

  it('a field whose fingerprint matches the safety check is filled', async () => {
    const el = doc.el('input', { id: 'f' });
    doc.body.append(el);
    stackAt(el);
    const [fingerprint] = await classified('browser_fill', { fields: [{ target: '#f' }] });
    const res = await handleFill({ tabId: 1, fields: [{ target: '#f', value: 'x' }], expectFingerprints: [fingerprint] });
    expect(res).toMatchObject({ success: true, filled: 1 });
    expect(el.value).toBe('x');
  }, 10_000);
});
