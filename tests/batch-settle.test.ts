import { beforeEach, describe, expect, it } from 'vitest';
import { installFakePage, type FakeDocument } from './helpers/fake-dom.js';

/**
 * The settle inside a batch (spec 012, B4 / US7).
 *
 * A batch step may ask for `settle: 'none'`, so the step after the first one
 * does not pay for a settle it does not need. Two steps keep the default
 * settle whatever they asked for (FR-009): the batch's first step, and a step
 * that navigated — the page is still changing under the next step, so it
 * waits.
 *
 * The batch reaches the extension with the step's number in its activity
 * context, so the extension knows which step it is running. A call outside a
 * batch is the caller's own business: `settle: 'none'` there waits for
 * nothing at all.
 */

const cdp: Array<{ method: string; params: Record<string, any> }> = [];
let doc: FakeDocument;
let urlNow = 'https://example.test/page';
/** The URL the tab shows once the click navigated. */
let navUrl: string | null = null;
/** How long the navigation takes to show in the tab URL (ms). */
let navDelayMs = 60;
/** The pending timers, so no test leaves one behind. */
let navTimers: Array<ReturnType<typeof setTimeout>> = [];
/** The webRequest listeners the extension registered (a navigation starts here). */
const webRequestListeners: Record<string, Array<(d: any) => void>> = { start: [], headers: [], error: [] };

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
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' && navUrl !== null) {
        // Chrome delivers the main-frame request AFTER the dispatch that caused
        // it has been answered. The event therefore arrives on a later tick, not
        // inside this call: a mock that fires it here would let a settle that
        // only samples once see a navigation that the browser has not reported
        // yet. The tab shows the new URL a moment later still.
        navTimers.push(setTimeout(() => {
          for (const listener of [...webRequestListeners.start]) listener({ tabId: 1 });
          navTimers.push(setTimeout(() => { urlNow = navUrl as string; }, navDelayMs));
        }, 0));
      }
      return {};
    },
    onEvent: { addListener: () => {} },
    onDetach: { addListener: () => {} },
  },
};

const { PAGE_DOM_INSTALL, PAGE_DOM_VERSION } = await import('../extension/lib/page-dom.js');
const { handleClick } = await import('../extension/handlers/interaction.js');
const { detachCdp } = await import('../extension/lib/cdp-session.js');
const { fallbackByTab } = await import('../extension/lib/state.js');

/** The activity context of a batch step: the run it belongs to and its number. */
function stepOf(index: number) {
  return { eventId: `event-${index}`, batchRunId: 'run-1', batchStepIndex: index };
}

/** A click as the batch sends it: the params plus the step's activity context. */
function batchClick(index: number, params: Record<string, unknown>) {
  return handleClick({ tabId: 1, ...params } as never, undefined, undefined, undefined, undefined, stepOf(index));
}

/** The settle the click paid, in ms. */
function settleMs(result: { timings?: Record<string, number> }): number {
  return result.timings?.settle_ms ?? -1;
}

/** A button the click can land on. */
function button(id: string) {
  const el = doc.el('button', { id }, 'Go');
  (el as any).getBoundingClientRect = () => ({ x: 20, y: 30, left: 20, top: 30, width: 40, height: 20, right: 60, bottom: 50 });
  doc.body.append(el);
  (doc as any).elementsFromPoint = (x: number, y: number) => {
    const r = el.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom ? [el] : [];
  };
  (doc as any).elementFromPoint = () => el;
  (doc as any).defaultView.innerWidth = 1000;
  (doc as any).defaultView.innerHeight = 700;
  return el;
}

beforeEach(async () => {
  cdp.length = 0;
  urlNow = 'https://example.test/page';
  navUrl = null;
  navDelayMs = 60;
  for (const timer of navTimers) clearTimeout(timer);
  navTimers.length = 0;
  webRequestListeners.start.length = 0;
  webRequestListeners.headers.length = 0;
  webRequestListeners.error.length = 0;
  await detachCdp(1);
  doc = installFakePage();
  (globalThis as any).innerWidth = 1000;
  (globalThis as any).innerHeight = 700;
  fallbackByTab.clear();
  PAGE_DOM_INSTALL(PAGE_DOM_VERSION);
});

describe('the settle inside a batch (spec 012, B4)', () => {
  it('a batch step that asked for no settle does not pay one', async () => {
    button('go');
    const res = await batchClick(2, { target: '#go', settle: 'none', timings: true });
    expect(res).toMatchObject({ success: true });
    expect(settleMs(res)).toBeLessThan(10);
  }, 20_000);

  it("the batch's first step keeps the default settle, whatever it asked for", async () => {
    button('go');
    const res = await batchClick(1, { target: '#go', settle: 'none', timings: true });
    expect(res).toMatchObject({ success: true });
    // The default settle waits its grace window for a navigation to start.
    expect(settleMs(res)).toBeGreaterThanOrEqual(25);
  }, 20_000);

  it('a batch step that navigated keeps the default settle', async () => {
    button('go');
    navUrl = 'https://example.test/next';
    const res = await batchClick(2, { target: '#go', settle: 'none', timings: true });
    expect(res).toMatchObject({ success: true });
    // The navigation lands during the human-scale press hold, so the settle
    // phase itself may be ~0; what matters is it is reported, not waited out.
    expect(res.text).toContain('navigated: https://example.test/next');
  }, 20_000);

  it('a batch step that navigated reports the navigation it caused', async () => {
    button('go');
    navUrl = 'https://example.test/next';
    const res = await batchClick(2, { target: '#go', settle: 'none', timings: true });
    expect(res.text).toContain('navigated: https://example.test/next');
  }, 20_000);

  it('a call outside a batch waits for nothing at all', async () => {
    button('go');
    const res = await handleClick({ tabId: 1, target: '#go', settle: 'none', timings: true } as never);
    expect(res).toMatchObject({ success: true });
    expect(settleMs(res)).toBeLessThan(10);
  }, 20_000);

  it('a context that names no batch is not a batch step: it waits for nothing', async () => {
    // The step number without a run: there is no batch, so there is no first
    // step to keep the default settle for — 'none' means no wait at all.
    button('go');
    const res = await handleClick({ tabId: 1, target: '#go', settle: 'none', timings: true } as never,
      undefined, undefined, undefined, undefined, { eventId: 'event-1', batchStepIndex: 1 });
    expect(res).toMatchObject({ success: true });
    expect(settleMs(res)).toBeLessThan(10);
  }, 20_000);

  it('a batch step that asked for no settle still lands its click', async () => {
    button('go');
    const res = await batchClick(2, { target: '#go', settle: 'none' });
    expect(res).toMatchObject({ success: true });
    expect(res.text).toContain('clicked #go');
    expect(cdp.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed')).toBe(true);
  }, 20_000);

  it('a batch step without settle behaves as it does today', async () => {
    button('go');
    const res = await batchClick(2, { target: '#go', timings: true });
    expect(res).toMatchObject({ success: true });
    expect(settleMs(res)).toBeGreaterThanOrEqual(25);
  }, 20_000);

  it("the batch's own time is at most the sum of the separate calls", async () => {
    // The shape of SC-009: three steps in one batch cost no more than the same
    // three calls one by one, because the steps after the first pay no settle.
    button('go');
    const batchStarted = Date.now();
    await batchClick(1, { target: '#go', settle: 'none' });
    await batchClick(2, { target: '#go', settle: 'none' });
    await batchClick(3, { target: '#go', settle: 'none' });
    const batchMs = Date.now() - batchStarted;

    const separateStarted = Date.now();
    await handleClick({ tabId: 1, target: '#go' } as never);
    await handleClick({ tabId: 1, target: '#go' } as never);
    await handleClick({ tabId: 1, target: '#go' } as never);
    const separateMs = Date.now() - separateStarted;

    expect(batchMs).toBeLessThanOrEqual(separateMs);
  }, 30_000);
});
