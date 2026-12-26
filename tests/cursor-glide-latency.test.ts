import { beforeEach, describe, expect, it } from 'vitest';
import { installFakePage, type FakeDocument, type FakeElement } from './helpers/fake-dom.js';
import { installFakeCursor } from './helpers/fake-cursor.js';

/**
 * The agent cursor's glide is cosmetic; the input it decorates is not
 * (spec 012, B2 / US4).
 *
 * The glide takes 260 ms and more today, and the caller waited for it inside
 * the target resolution, so a click spent its time watching an animation and
 * a drag paced its real moves over the same animation. The tests below pin
 * the separation: the resolution measures the target and nothing else, and a
 * drag sends its moves without waiting for the glide.
 *
 * The second block pins where the press goes when the page is still moving the
 * target: the place is measured before the glide and again after it, and a
 * target that moved in between is measured until it holds still — the press
 * must not go to the place the target had (US4 AS2).
 */

const cdp: Array<{ method: string; params: Record<string, any>; at: number }> = [];
let doc: FakeDocument;
/** The agent cursor is on unless a test says otherwise. */
let agentCursor = true;
/** The fake page's agent cursor: the tests reach for its node. */
let cursor: { nodes: any[] };

(globalThis as any).chrome = {
  tabs: {
    get: async (id: number) => ({ id, url: 'https://example.test/page', windowId: 1 }),
    query: async () => [],
    onRemoved: { addListener: () => {} },
  },
  scripting: {
    executeScript: async (o: { func: (...a: any[]) => unknown; args?: unknown[] }) => [{ result: await o.func(...(o.args ?? [])) }],
  },
  storage: {
    session: { get: async () => ({}), set: async () => {} },
    // The agent cursor is on: the glide is what these tests are about.
    local: { get: async () => ({ agentCursor }), set: async () => {} },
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
      cdp.push({ method, params, at: Date.now() });
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        const hit = ((doc as any).elementsFromPoint?.(params.x, params.y) ?? [])[0];
        if (hit && typeof hit.focus === 'function') hit.focus();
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

/** The element at a point, as the page's hit test sees it. */
function hitAt(px: number, py: number) {
  return doc.body.selfAndDescendants().find((e) => {
    const r = (e as any).getBoundingClientRect?.();
    return r && px >= r.left && px <= r.right && py >= r.top && py <= r.bottom;
  }) ?? null;
}

/** A button the click can land on, and the point it stands at. */
function button(id: string, x = 20, y = 30) {
  const el = doc.el('button', { id }, 'Go');
  (el as any).getBoundingClientRect = () => ({ x, y, left: x, top: y, width: 40, height: 20, right: x + 40, bottom: y + 20 });
  doc.body.append(el);
  (doc as any).elementsFromPoint = (px: number, py: number) => {
    const hit = hitAt(px, py);
    return hit ? [hit] : [];
  };
  // The page's hit test and the viewport: without them every element counts as
  // scrolled into view, and the cursor's glide is replaced by a re-measure.
  (doc as any).elementFromPoint = hitAt;
  (doc as any).defaultView.innerWidth = 1000;
  (doc as any).defaultView.innerHeight = 700;
  return el;
}

/**
 * The target moves while the cursor glides to it: the glide's animation is
 * what starts the move, so it happens after the first measurement and before
 * the one that follows the glide.
 */
function moveDuringGlide(node: { animate: (...a: any[]) => unknown }, el: FakeElement, x: number, y: number) {
  const original = node.animate.bind(node);
  node.animate = (...args: any[]) => {
    (el as any).getBoundingClientRect = () => ({ x, y, left: x, top: y, width: 40, height: 20, right: x + 40, bottom: y + 20 });
    return original(...args);
  };
}

/**
 * The page slides the target and keeps sliding it: every measurement finds it
 * further up, until the slide is over. This is what a widget that opens under
 * the pointer does to the element below it — a jQuery animation, which no
 * animation API reports.
 */
function slidingUp(el: FakeElement, x: number, y: number, ms: number) {
  const start = Date.now();
  (el as any).getBoundingClientRect = () => {
    const top = y - Math.min(Date.now() - start, ms);
    return { x, y: top, left: x, top, width: 40, height: 20, right: x + 40, bottom: top + 20 };
  };
}

/**
 * The page slides the target slowly: a couple of pixels a second, so the frame
 * between two measurements sees less than a pixel of it and misses the move,
 * while the glide's own window (tens of milliseconds) sees more than a pixel
 * and catches it. The slide stops after `total` pixels.
 *
 * This is the case that separates the two windows: the press must wait for the
 * slow slide to end, not for a frame to pass.
 */
function slowSlide(el: FakeElement, x: number, y: number, total: number, rate: number) {
  const start = Date.now();
  (el as any).getBoundingClientRect = () => {
    const moved = Math.min((Date.now() - start) * rate, total);
    const top = y - moved;
    return { x, y: top, left: x, top, width: 40, height: 20, right: x + 40, bottom: top + 20 };
  };
}

/** Source and drop target, as in the drag tests of v3-input.test.ts. */
function dragPair() {
  const src = doc.el('div', { id: 'src', draggable: 'true' }, 'Card');
  const dst = doc.el('div', { id: 'dst' }, 'Column');
  // The drop target is far away: the glide to it is the longest one the page can ask for.
  (dst as any).getBoundingClientRect = () => ({ x: 850, y: 550, left: 850, top: 550, width: 100, height: 40, right: 950, bottom: 590 });
  doc.body.append(src, dst);
  (doc as any).elementsFromPoint = (x: number, y: number) => [src, dst].filter((el) => {
    const r = el.getBoundingClientRect();
    return x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height;
  });
}

beforeEach(async () => {
  cdp.length = 0;
  agentCursor = true;
  await detachCdp(1);
  doc = installFakePage();
  cursor = installFakeCursor(doc);
  (globalThis as any).innerWidth = 1000;
  (globalThis as any).innerHeight = 700;
  fallbackByTab.clear();
  PAGE_DOM_INSTALL(PAGE_DOM_VERSION);
});

describe('the agent cursor glide (spec 012, B2)', () => {
  it('a drag does not wait for the glide: its moves go out without it', async () => {
    button('first');
    dragPair();
    // The first click puts the cursor somewhere, so the next glide has a
    // distance to travel — a fresh cursor does not glide at all.
    await handleClick({ tabId: 1, target: '#first' });
    const res = await handleClick({ tabId: 1, target: '#src', dragTo: '#dst', timings: true });
    expect(res).toMatchObject({ success: true });
    expect(res.timings!.interaction_ms).toBeLessThanOrEqual(450);
  }, 20_000);

  it("the click's target resolution measures the target, not the glide", async () => {
    button('first');
    button('second', 300, 300);
    await handleClick({ tabId: 1, target: '#first' });
    const res = await handleClick({ tabId: 1, target: '#second', timings: true });
    expect(res).toMatchObject({ success: true });
    expect(res.timings!.target_resolution_ms).toBeLessThanOrEqual(60);
  }, 20_000);

  it("the drag's moves go out back to back, not paced over the glide", async () => {
    button('first');
    dragPair();
    await handleClick({ tabId: 1, target: '#first' });
    const before = cdp.length;
    await handleClick({ tabId: 1, target: '#src', dragTo: '#dst' });
    const moves = cdp.slice(before).filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseMoved');
    expect(moves.length).toBeGreaterThan(3);
    const spread = moves.at(-1)!.at - moves[0].at;
    expect(spread).toBeLessThanOrEqual(50);
  }, 20_000);

  it('the glide never holds the input for longer than its ceiling', async () => {
    // The glide is cosmetic: it must not hold up the input it decorates.
    button('first', 300, 300);
    button('second', 20, 30);
    await handleClick({ tabId: 1, target: '#first' });
    const res = await handleClick({ tabId: 1, target: '#second', timings: true });
    expect(res.timings!.cursor_glide_ms).toBeGreaterThan(0);
    expect(res.timings!.cursor_glide_ms).toBeLessThanOrEqual(200);
  }, 20_000);

  it('a target that moves during the glide is clicked where it is now', async () => {
    button('first', 300, 300);
    const moving = button('moving', 20, 30);
    await handleClick({ tabId: 1, target: '#first' });
    // The target moves while the cursor glides to it.
    moveDuringGlide(cursor.nodes[0], moving, 200, 300);
    await handleClick({ tabId: 1, target: '#moving', timings: true });
    const press = cdp.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed').at(-1);
    expect(press?.params).toMatchObject({ x: 220, y: 310 });
  }, 20_000);

  it('with the agent cursor off, the click is the same', async () => {
    agentCursor = false;
    button('only');
    const res = await handleClick({ tabId: 1, target: '#only', timings: true });
    expect(res).toMatchObject({ success: true });
    expect(res.text).toContain('clicked #only');
    const press = cdp.find((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed');
    expect(press?.params).toMatchObject({ x: 40, y: 40 });
    expect(res.timings!.cursor_glide_ms).toBeLessThan(20);
    // The cursor stays out of the page entirely: no cursor node was created.
    expect(cursor.nodes).toHaveLength(0);
  }, 20_000);

  it('the glide is still waited for before the click lands', async () => {
    // The separation is not a shortcut: the click still waits for the cursor
    // to arrive, and the target is measured again after it.
    button('first');
    button('second', 300, 300);
    await handleClick({ tabId: 1, target: '#first' });
    const res = await handleClick({ tabId: 1, target: '#second', timings: true });
    expect(res).toMatchObject({ success: true });
    expect(res.timings!.cursor_glide_ms).toBeGreaterThan(0);
  }, 20_000);
});

describe('the place the press goes to (spec 012, US4 AS2)', () => {
  it('a target the page keeps moving is pressed where it holds still', async () => {
    // The page is still sliding the target when the click arrives (a widget
    // that opened under the pointer pushes the headers down). The place is
    // measured while it moves, so the press must wait for it to stop.
    button('first', 300, 300);
    const moving = button('moving', 20, 500);
    await handleClick({ tabId: 1, target: '#first' });
    slidingUp(moving, 20, 500, 300);
    const res = await handleClick({ tabId: 1, target: '#moving', timings: true });
    expect(res).toMatchObject({ success: true });
    // The slide is over 300 px higher: the press goes to the place it held.
    const press = cdp.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed').at(-1);
    expect(press?.params).toMatchObject({ x: 40, y: 210 });
    // The wait for the target to hold still is its own phase, not the glide's.
    expect(res.timings!.target_stability_ms).toBeGreaterThan(0);
    expect(res.timings!.cursor_glide_ms).toBeLessThanOrEqual(200);
  }, 20_000);

  it('a target the page moves is caught even when the cursor did not glide', async () => {
    // The first action of a page has no glide: the cursor node is new, so there
    // is no glide to separate two measurements. The target is measured again
    // after a frame, so a target the page moves is still caught.
    const moving = button('moving', 20, 500);
    slidingUp(moving, 20, 500, 300);
    const res = await handleClick({ tabId: 1, target: '#moving', timings: true });
    expect(res).toMatchObject({ success: true });
    const press = cdp.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed').at(-1);
    expect(press?.params).toMatchObject({ x: 40, y: 210 });
    expect(res.timings!.target_stability_ms).toBeGreaterThan(0);
  }, 20_000);

  it('a target that drifts slower than a frame sees is caught over the glide', async () => {
    // The page slides the target a few pixels a second: a frame between two
    // measurements sees less than a pixel of it and misses the move, while the
    // glide's own window (tens of milliseconds) sees more than a pixel of it.
    // The press must wait for the slide to end, not for a frame to pass.
    button('first', 300, 300);
    const moving = button('moving', 20, 500);
    await handleClick({ tabId: 1, target: '#first' });
    // 0.03 px per ms: over the glide's ~130 ms that is ~4 px, over a 16 ms
    // frame less than half a pixel. The slide ends 30 px up.
    slowSlide(moving, 20, 500, 30, 0.03);
    const res = await handleClick({ tabId: 1, target: '#moving', timings: true });
    expect(res).toMatchObject({ success: true });
    const press = cdp.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed').at(-1);
    // The press goes to the place the target holds, not to the place it had
    // when the glide ended.
    expect(press?.params.y).toBeGreaterThan(478);
    expect(press?.params.y).toBeLessThan(482);
    expect(res.timings!.target_stability_ms).toBeGreaterThan(0);
  }, 20_000);

  it('a target that holds still is pressed without waiting for anything', async () => {
    button('first', 300, 300);
    button('second', 20, 500);
    await handleClick({ tabId: 1, target: '#first' });
    const res = await handleClick({ tabId: 1, target: '#second', timings: true });
    expect(res).toMatchObject({ success: true });
    const press = cdp.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed').at(-1);
    expect(press?.params).toMatchObject({ x: 40, y: 510 });
    expect(res.timings!.target_stability_ms).toBeLessThan(20);
  }, 20_000);

  it('with the agent cursor off, the press waits for nothing', async () => {
    // No glide means one place only, so nothing differs and the click is the
    // one it was before (US4 AS3).
    agentCursor = false;
    button('only', 20, 500);
    const res = await handleClick({ tabId: 1, target: '#only', timings: true });
    expect(res).toMatchObject({ success: true });
    const press = cdp.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed').at(-1);
    expect(press?.params).toMatchObject({ x: 40, y: 510 });
    expect(res.timings!.target_stability_ms).toBeLessThan(20);
  }, 20_000);
});
