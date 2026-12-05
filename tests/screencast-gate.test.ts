import { beforeEach, describe, expect, it } from 'vitest';
import { installFakePage, type FakeDocument } from './helpers/fake-dom.js';

/**
 * The screencast is for tabs that draw no frames of their own (spec 012, B3 / US6).
 *
 * `withFrames` started a screencast around every hover, drag and wheel, because
 * a background tab holds each mouse move for the next frame (about a second
 * once it has been hidden a few seconds). A visible tab paints on its own, so
 * the screencast there buys nothing and costs an encoded frame per move.
 *
 * The page's own answer is `document.visibilityState`, read inside the page.
 * The tests below pin the gate and its two edges: a tab that turns hidden
 * mid-drag still gets its frames, and a tab that draws its own frames keeps
 * its time budget.
 */

const cdp: Array<{ method: string; params: Record<string, any> }> = [];
let doc: FakeDocument;
/** How long a drag step waits before the page is asked whether it still paints. */
let stepDelayMs = 0;
/** The page turns hidden after this many drag steps (0: never). */
let hideAfterStep = 0;
/** The page's visibility cannot be read (the one call that must fail alone). */
let failVisibilityRead = false;
let steps = 0;

(globalThis as any).chrome = {
  tabs: {
    get: async (id: number) => ({ id, url: 'https://example.test/page', windowId: 1 }),
    query: async () => [],
    onRemoved: { addListener: () => {} },
  },
  scripting: {
    executeScript: async (o: { func: (...a: any[]) => unknown; args?: unknown[] }) => {
      // The visibility read is the one call that must be able to fail on its
      // own: the page cannot be read, while the rest of the page still is.
      if (failVisibilityRead && String(o.func).includes('visibilityState')) throw new Error('cannot access');
      return [{ result: await o.func(...(o.args ?? [])) }];
    },
  },
  storage: {
    session: { get: async () => ({}), set: async () => {} },
    // The agent cursor is off: this file is about the frames, not the glide.
    local: { get: async () => ({ agentCursor: false }), set: async () => {} },
  },
  webRequest: {
    onBeforeRequest: { addListener: () => {}, removeListener: () => {} },
    onHeadersReceived: { addListener: () => {}, removeListener: () => {} },
    onErrorOccurred: { addListener: () => {}, removeListener: () => {} },
  },
  debugger: {
    attach: async () => {},
    detach: async () => {},
    sendCommand: async (_t: unknown, method: string, params: Record<string, any> = {}) => {
      cdp.push({ method, params });
      // A drag step carries the button; that is where a hidden tab holds the
      // move for the next frame, and where the page may turn hidden.
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && params.button === 'left') {
        steps += 1;
        if (hideAfterStep && steps >= hideAfterStep) doc.visibilityState = 'hidden';
        if (stepDelayMs) await new Promise((r) => setTimeout(r, stepDelayMs));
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

/** Source and drop target, as in the drag tests of v3-input.test.ts. */
function dragPair() {
  const src = doc.el('div', { id: 'src', draggable: 'true' }, 'Card');
  const dst = doc.el('div', { id: 'dst' }, 'Column');
  (src as any).getBoundingClientRect = () => ({ x: 20, y: 30, left: 20, top: 30, width: 60, height: 40, right: 80, bottom: 70 });
  (dst as any).getBoundingClientRect = () => ({ x: 850, y: 550, left: 850, top: 550, width: 100, height: 40, right: 950, bottom: 590 });
  doc.body.append(src, dst);
  (doc as any).elementsFromPoint = (x: number, y: number) => [src, dst].filter((el) => {
    const r = el.getBoundingClientRect();
    return x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height;
  });
  (doc as any).elementFromPoint = (x: number, y: number) => (doc as any).elementsFromPoint(x, y)[0] ?? null;
  (doc as any).defaultView.innerWidth = 1000;
  (doc as any).defaultView.innerHeight = 700;
}

const screencastStarts = () => cdp.filter((c) => c.method === 'Page.startScreencast');

beforeEach(async () => {
  cdp.length = 0;
  stepDelayMs = 0;
  hideAfterStep = 0;
  steps = 0;
  failVisibilityRead = false;
  await detachCdp(1);
  doc = installFakePage();
  (globalThis as any).innerWidth = 1000;
  (globalThis as any).innerHeight = 700;
  fallbackByTab.clear();
  PAGE_DOM_INSTALL(PAGE_DOM_VERSION);
});

describe('the screencast gate (spec 012, B3)', () => {
  it('a drag in a visible tab does not start a screencast', async () => {
    doc.visibilityState = 'visible';
    dragPair();
    const res = await handleClick({ tabId: 1, target: '#src', dragTo: '#dst' });
    expect(res).toMatchObject({ success: true });
    expect(screencastStarts()).toHaveLength(0);
  }, 20_000);

  it('a drag in a background tab still starts the screencast, and stops it after', async () => {
    doc.visibilityState = 'hidden';
    dragPair();
    const res = await handleClick({ tabId: 1, target: '#src', dragTo: '#dst' });
    expect(res).toMatchObject({ success: true });
    expect(screencastStarts()).toHaveLength(1);
    expect(cdp.filter((c) => c.method === 'Page.stopScreencast')).toHaveLength(1);
  }, 20_000);

  it('a tab that turns hidden mid-drag gets the screencast while the drag runs', async () => {
    doc.visibilityState = 'visible';
    dragPair();
    // The tab turns hidden after the first drag step, and that step takes the
    // frame time a hidden tab has: the drag must not stall, and the frames
    // must come from the screencast from then on.
    hideAfterStep = 1;
    stepDelayMs = 250;
    const res = await handleClick({ tabId: 1, target: '#src', dragTo: '#dst' });
    expect(res).toMatchObject({ success: true });
    expect(screencastStarts()).toHaveLength(1);
    // The release still went out: the drag finished, it did not stall.
    expect(cdp.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseReleased')).toBe(true);
  }, 20_000);

  it('a visible tab keeps its time budget: the drag does not wait for frames', async () => {
    // The budget is the contract; the fake page has no frame delays, so this
    // proves the drag does not wait for a screencast, not that a real browser
    // would be this fast. The real measurement is on the mirror (T064).
    doc.visibilityState = 'visible';
    dragPair();
    const res = await handleClick({ tabId: 1, target: '#src', dragTo: '#dst', timings: true });
    expect(res).toMatchObject({ success: true });
    expect(res.timings!.interaction_ms).toBeLessThanOrEqual(450);
    expect(screencastStarts()).toHaveLength(0);
  }, 20_000);

  it('a hover in a visible tab does not start a screencast either', async () => {
    doc.visibilityState = 'visible';
    dragPair();
    const res = await handleClick({ tabId: 1, target: '#src', hover: true });
    expect(res).toMatchObject({ success: true });
    expect(screencastStarts()).toHaveLength(0);
  }, 20_000);

  it('a page that cannot be read keeps the screencast: a background drag without frames is worse', async () => {
    // The visibility read fails: the tab may well be a background one, so the
    // frames come from the screencast as they did before the gate.
    failVisibilityRead = true;
    doc.visibilityState = 'visible';
    dragPair();
    const res = await handleClick({ tabId: 1, target: '#src', dragTo: '#dst' });
    expect(res).toMatchObject({ success: true });
    expect(screencastStarts()).toHaveLength(1);
  }, 20_000);
});
