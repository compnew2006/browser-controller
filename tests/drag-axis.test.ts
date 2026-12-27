import { beforeEach, describe, expect, it } from 'vitest';
import { installFakePage, type FakeDocument, type FakeElement } from './helpers/fake-dom.js';

/* The direction of a drag (specs/012, Phase A, T1).
 *
 * A widget that reads its direction from the element the pointer is on (a
 * resize handle reads its axis on mouseover, and only while it is not
 * resizing yet) starts its gesture on the first move that leaves the pressed
 * element: the mouse widget waits for the pointer to travel a pixel, and
 * the first step of a drag usually leaves a handle, which is smaller than a
 * tenth of the drag. The widget then reads the direction of a neighbour and
 * only one axis follows the pointer.
 *
 * The fix sends one move inside the pressed element, so the gesture starts
 * there. These tests hold that contract: the first move after the press is a
 * pixel away from the press point and strictly inside the pressed element.
 */

const cdp: Array<{ method: string; params: Record<string, any> }> = [];
let doc: FakeDocument;

(globalThis as any).chrome = {
  tabs: { get: async (id: number) => ({ id, url: 'https://example.test/', windowId: 1 }), query: async () => [], onRemoved: { addListener: () => {} } },
  scripting: { executeScript: async (o: { func: (...a: any[]) => unknown; args?: unknown[] }) => [{ result: await o.func(...(o.args ?? [])) }] },
  storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({ agentCursor: false }), set: async () => {} } },
  debugger: {
    attach: async () => {},
    detach: async () => {},
    sendCommand: async (_t: unknown, method: string, params: Record<string, any> = {}) => { cdp.push({ method, params }); return {}; },
    onEvent: { addListener: () => {} },
    onDetach: { addListener: () => {} },
  },
};

const { PAGE_DOM_INSTALL, PAGE_DOM_VERSION } = await import('../extension/lib/page-dom.js');
const { handleClick } = await import('../extension/handlers/interaction.js');
const { fallbackByTab } = await import('../extension/lib/state.js');

const mouseEvents = () => cdp.filter((c) => c.method === 'Input.dispatchMouseEvent');
/** The press, the release and every move with the button down, in the order they went out. */
const gesture = () => mouseEvents().filter((c) => ['mousePressed', 'mouseReleased'].includes(c.params.type) || (c.params.type === 'mouseMoved' && c.params.button === 'left'));
const rectOf = (el: FakeElement) => (el as any).getBoundingClientRect() as { left: number; top: number; width: number; height: number };
/** Strictly inside the element's own box: the pixel at its right or bottom edge is not its own. */
const inside = (el: FakeElement, x: number, y: number) => {
  const r = rectOf(el);
  return x >= r.left && x < r.left + r.width && y >= r.top && y < r.top + r.height;
};
/** How far the pointer travelled from the press: the distance a mouse widget waits for. */
const distanceFrom = (press: { x: number; y: number }, move: { x: number; y: number }) => Math.max(Math.abs(press.x - move.x), Math.abs(press.y - move.y));

/** A box at a fixed viewport position. */
function boxAt(id: string, left: number, top: number, width: number, height: number): FakeElement {
  const el = doc.el('div', { id }, id);
  (el as any).getBoundingClientRect = () => ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height });
  doc.body.append(el);
  return el;
}

beforeEach(() => {
  cdp.length = 0;
  doc = installFakePage();
  (globalThis as any).innerWidth = 1000;
  (globalThis as any).innerHeight = 700;
  fallbackByTab.clear();
  PAGE_DOM_INSTALL(PAGE_DOM_VERSION);
  // The hit test of the fake page: the body children, topmost first.
  (doc as any).elementsFromPoint = (x: number, y: number) => doc.body.children.filter((el) => inside(el, x, y));
});

describe('the direction of a drag: the gesture starts inside the pressed element', () => {
  it('sends the first move after the press a pixel away, inside the element that was pressed on', async () => {
    const handle = boxAt('handle', 158, 158, 16, 16);
    boxAt('drop', 400, 400, 100, 40);
    const result = await handleClick({ tabId: 5, target: '#handle', dragTo: '#drop' });
    expect(result).toMatchObject({ success: true });
    const events = gesture();
    const press = events.find((c) => c.params.type === 'mousePressed');
    const first = events[events.indexOf(press!) + 1];
    expect(first.params.type).toBe('mouseMoved');
    expect(distanceFrom(press!.params, first.params)).toBeGreaterThanOrEqual(1);
    expect(inside(handle, first.params.x, first.params.y)).toBe(true);
  });

  it('a pressed handle of two pixels starts the gesture inside it, not on its edge', async () => {
    // The neighbour of a small handle is what the first drag step lands on.
    const cover = boxAt('cover', 160, 150, 40, 40);
    const handle = boxAt('handle', 158, 158, 2, 2);
    boxAt('drop', 400, 400, 100, 40);
    const result = await handleClick({ tabId: 5, target: '#handle', dragTo: '#drop' });
    expect(result).toMatchObject({ success: true });
    const events = gesture();
    const press = events.find((c) => c.params.type === 'mousePressed');
    const first = events[events.indexOf(press!) + 1];
    expect(first.params.type).toBe('mouseMoved');
    expect(distanceFrom(press!.params, first.params)).toBeGreaterThanOrEqual(1);
    expect(inside(handle, first.params.x, first.params.y)).toBe(true);
    expect(inside(cover, first.params.x, first.params.y)).toBe(false);
  });

  it('a pressed handle of one pixel gets no move at all: the drag sends none to another element', async () => {
    // No point inside a one-pixel box is a pixel away from its centre, so the
    // gesture cannot start there: the drag must not invent a move that lands
    // on the element next to it.
    const cover = boxAt('cover', 159, 150, 6, 40);
    const handle = boxAt('handle', 158, 158, 1, 1);
    boxAt('drop', 400, 400, 100, 40);
    const result = await handleClick({ tabId: 5, target: '#handle', dragTo: '#drop' });
    expect(result).toMatchObject({ success: true });
    const moves = gesture().filter((c) => c.params.type === 'mouseMoved');
    expect(moves).toHaveLength(10); // the ten steps, and no move of the fix
    expect(moves.some((m) => inside(cover, m.params.x, m.params.y))).toBe(false);
  });

  it('a drag on an element that reads no direction still presses on it, releases on the drop point and steps on the same line', async () => {
    const src = boxAt('src', 10, 10, 100, 40);
    boxAt('drop', 200, 200, 100, 40);
    await handleClick({ tabId: 5, target: '#src', dragTo: '#drop' });
    const events = gesture();
    const press = events.find((c) => c.params.type === 'mousePressed');
    const release = events.find((c) => c.params.type === 'mouseReleased');
    expect(press?.params).toMatchObject({ x: 60, y: 30 });
    expect(release?.params).toMatchObject({ x: 250, y: 220 });
    // The first move is the one inside the source; the ten steps after it are the
    // points they were before: the extra move does not bend the path.
    const steps = events.filter((c) => c.params.type === 'mouseMoved').slice(1);
    expect(steps.map((c) => [c.params.x, c.params.y])).toEqual([
      [79, 49], [98, 68], [117, 87], [136, 106], [155, 125],
      [174, 144], [193, 163], [212, 182], [231, 201], [250, 220],
    ]);
    expect(inside(src, press?.params.x ?? 0, press?.params.y ?? 0)).toBe(true);
  });

  it('every event of the gesture reports the held button in the buttons bitmask', async () => {
    boxAt('src', 10, 10, 100, 40);
    boxAt('drop', 200, 200, 100, 40);
    await handleClick({ tabId: 5, target: '#src', dragTo: '#drop' });
    // CDP defaults buttons to 0: without the mask the page sees a press with
    // nothing held and moves that contradict it (canvas apps ignore both).
    for (const e of gesture()) {
      expect(e.params.buttons).toBe(e.params.type === 'mouseReleased' ? 0 : 1);
    }
    expect(mouseEvents()[0].params).toMatchObject({ type: 'mouseMoved', buttons: 0 });
  });

  it('a drag from a point starts the gesture inside the element under that point', async () => {
    const handle = boxAt('handle', 158, 158, 16, 16);
    boxAt('drop', 400, 400, 100, 40);
    const result = await handleClick({ tabId: 5, target: '166,166', dragTo: '#drop' });
    expect(result).toMatchObject({ success: true });
    const events = gesture();
    const press = events.find((c) => c.params.type === 'mousePressed');
    const first = events[events.indexOf(press!) + 1];
    expect(first.params.type).toBe('mouseMoved');
    expect(distanceFrom(press!.params, first.params)).toBeGreaterThanOrEqual(1);
    expect(inside(handle, first.params.x, first.params.y)).toBe(true);
  });
});
