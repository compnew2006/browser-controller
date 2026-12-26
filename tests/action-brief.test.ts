import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { installFakePage, type FakeDocument } from './helpers/fake-dom.js';
import { clickTool } from '../mcp-server/src/tools/click.js';
import { typeTool } from '../mcp-server/src/tools/type.js';
import { fillTool } from '../mcp-server/src/tools/fill.js';
import { batchTool, useToolRegistry } from '../mcp-server/src/tools/batch.js';
import { parseToolParams } from '../mcp-server/src/tools/params.js';
import type { ToolHost } from '../mcp-server/src/tools/types.js';

/**
 * The brief gesture result (spec 012, D2 / T7).
 *
 * A gesture answers with several lines: the gesture itself, then what it
 * navigated or opened, then the notes. An agent that only needs to know that
 * the gesture happened pays for all of it. `brief: true` returns the gesture
 * line alone; without it the shape stays exactly what it is today.
 *
 * The two halves live in different places: the schema on the MCP side (a
 * `.strict()` schema refuses a parameter it does not know, so the option has
 * to be declared) and the result on the extension side (the lines are built
 * there).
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
      // A press focuses the element under the point; inserted text goes to
      // whatever has focus.
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        const hit = ((doc as any).elementsFromPoint?.(params.x, params.y) ?? [])[0];
        if (hit && typeof hit.focus === 'function') hit.focus();
      }
      if (method === 'Input.insertText') {
        const el = doc.activeElement as any;
        if (el) el.value = `${el.value ?? ''}${params.text}`;
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' && navUrl !== null) {
        // Chrome delivers the main-frame request AFTER the dispatch that caused
        // it has been answered, so the event arrives on a later tick.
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
const { handleClick, handleType } = await import('../extension/handlers/interaction.js');
const { handleFill } = await import('../extension/handlers/interaction-advanced.js');
const { detachCdp } = await import('../extension/lib/cdp-session.js');
const { fallbackByTab } = await import('../extension/lib/state.js');

/** A button the click can land on. Its label is what the answer names. */
function button(id: string, label = 'Go') {
  const el = doc.el('button', { id }, label);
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

/** The elements the fake page places on it, so a point can find the one under it. */
const boxes: Array<{ el: any; rect: { left: number; top: number; right: number; bottom: number } }> = [];

/**
 * An element with its own place on the page. Two of them can be told apart,
 * which a drag needs: it presses one and drops on the other.
 */
function box(id: string, x: number, y: number, width = 40, height = 20) {
  const el = doc.el('div', { id }, id);
  const rect = { left: x, top: y, right: x + width, bottom: y + height };
  (el as any).getBoundingClientRect = () => ({ x, y, left: x, top: y, width, height, right: rect.right, bottom: rect.bottom });
  doc.body.append(el);
  boxes.push({ el, rect });
  const at = (px: number, py: number) => boxes
    .filter((b) => px >= b.rect.left && px <= b.rect.right && py >= b.rect.top && py <= b.rect.bottom)
    .map((b) => b.el);
  (doc as any).elementsFromPoint = at;
  (doc as any).elementFromPoint = (px: number, py: number) => at(px, py)[0] ?? null;
  return el;
}

/**
 * A click that navigates: the tab starts on one page and shows another after.
 * The page is put back before every click, so two clicks in one test see the
 * same start — the first one must not spend the navigation for the second.
 */
async function navigatingClick(params: Record<string, unknown>) {
  urlNow = 'https://example.test/page';
  navUrl = 'https://example.test/next';
  return handleClick({ tabId: 1, ...params } as never);
}

beforeEach(async () => {
  cdp.length = 0;
  urlNow = 'https://example.test/page';
  navUrl = null;
  navDelayMs = 60;
  boxes.length = 0;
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

describe('the gesture result with brief (extension)', () => {
  it('with brief: true the answer is the gesture line alone', async () => {
    // A click that navigates: the full answer carries the navigation line too.
    button('g');
    const full = await navigatingClick({ target: '#g' });
    expect(full.text.split('\n').length).toBeGreaterThan(1);

    const brief = await navigatingClick({ target: '#g', brief: true });
    expect(brief.text).toBe(full.text.split('\n')[0]);
    // The size the feature is bought for: a short gesture line is tiny.
    expect(Buffer.byteLength(brief.text, 'utf8')).toBeLessThanOrEqual(10);
  }, 20_000);

  it('without brief the answer keeps every line it had', async () => {
    button('g');
    const without = await navigatingClick({ target: '#g' });
    expect(without.text).toContain('navigated: https://example.test/next');
    expect(without.text.split('\n')[0]).toContain('clicked');
  }, 20_000);

  it('brief: false is the same as no brief at all', async () => {
    button('g');
    const without = await navigatingClick({ target: '#g' });
    const explicit = await navigatingClick({ target: '#g', brief: false });
    expect(explicit.text).toBe(without.text);
  }, 20_000);

  it('with brief: true a typed answer is the gesture line alone', async () => {
    const field = doc.el('input', { id: 'q' });
    doc.body.append(field);
    (doc as any).elementsFromPoint = () => [field];
    const full = await handleType({ tabId: 1, target: '#q', text: 'abc' } as never);
    // The read-back of the value is a second line: brief drops it.
    expect(full.text).toBe('typed 3 chars into #q\nvalue: "abc"');
    const brief = await handleType({ tabId: 1, target: '#q', text: 'abc', brief: true } as never);
    expect(brief.text).toBe('typed 3 chars into #q');
  }, 20_000);

  it('a filled answer keeps every line it has', async () => {
    const field = doc.el('input', { id: 'q' });
    doc.body.append(field);
    (doc as any).elementsFromPoint = () => [field];
    // The page navigates on its own while the fill settles, so the answer
    // carries the navigation line.
    navTimers.push(setTimeout(() => { urlNow = 'https://example.test/next'; }, 40));
    const full = await handleFill({ tabId: 1, fields: [{ target: '#q', value: 'abc' }], settle: 'full' } as never);
    expect(full.text).toBe('filled 1 fields\nnavigated: https://example.test/next');
  }, 20_000);

  it('with brief: true a filled answer is the gesture line alone', async () => {
    const field = doc.el('input', { id: 'q' });
    doc.body.append(field);
    (doc as any).elementsFromPoint = () => [field];
    navTimers.push(setTimeout(() => { urlNow = 'https://example.test/next'; }, 40));
    const brief = await handleFill({ tabId: 1, fields: [{ target: '#q', value: 'abc' }], settle: 'full', brief: true } as never);
    expect(brief.text).toBe('filled 1 fields');
  }, 20_000);

  it('with brief: true a hovered answer is the gesture line alone', async () => {
    // A point outside the viewport: the answer warns about it in a second line.
    const full = await handleClick({ tabId: 1, target: '900,900', hover: true } as never);
    expect(full.text).toBe('hovered 900,900\nwarning: point is outside the viewport');
    const brief = await handleClick({ tabId: 1, target: '900,900', hover: true, brief: true } as never);
    expect(brief.text).toBe('hovered 900,900');
  }, 20_000);

  it('with brief: true a dragged answer is the gesture line alone', async () => {
    box('src', 20, 30);
    box('dst', 200, 300);
    // The drag navigates: the full answer carries the navigation line too.
    const full = await navigatingClick({ target: '#src', dragTo: '#dst' });
    expect(full.text).toBe('dragged #src → #dst\nnavigated: https://example.test/next');
    const brief = await navigatingClick({ target: '#src', dragTo: '#dst', brief: true });
    expect(brief.text).toBe('dragged #src → #dst');
  }, 20_000);

  it('the flag is passed to the hover and drag paths too', () => {
    // The two answers above catch a hover or a drag that drops the flag. This
    // one catches the other half: a call site that stops passing it.
    const source = fs.readFileSync(path.join(__dirname, '..', 'extension', 'handlers', 'interaction.js'), 'utf8');
    expect(source).toMatch(/hoverTo\([^;]*?,\s*brief\s*\)/s);
    expect(source).toMatch(/dragBetween\([^;]*?,\s*brief\s*\)/s);
  });
});

describe('the brief option in the tool schemas (MCP side)', () => {
  it('the three action tools accept brief', () => {
    const click = parseToolParams(clickTool, { tabId: 1, target: '#g', brief: true });
    const type = parseToolParams(typeTool, { tabId: 1, target: '#g', text: 'x', brief: true });
    const fill = parseToolParams(fillTool, { tabId: 1, fields: [{ target: '#g', value: 'x' }], brief: true });
    expect(click.brief).toBe(true);
    expect(type.brief).toBe(true);
    expect(fill.brief).toBe(true);
  });

  it('brief is optional: the tools work without it', () => {
    const click = parseToolParams(clickTool, { tabId: 1, target: '#g' });
    expect(click.brief).toBeUndefined();
  });

  it('the schema stays strict: an unknown option is still refused', () => {
    expect(() => parseToolParams(clickTool, { tabId: 1, target: '#g', briefish: true })).toThrow(/INVALID_ARGUMENT/);
  });

  it('brief reaches the extension unchanged', async () => {
    const sent: Array<{ tool: string; params: Record<string, unknown> }> = [];
    const host: ToolHost = {
      async callTool(tool, params) {
        sent.push({ tool, params });
        return { success: true, text: 'ok' };
      },
    };
    await clickTool.handler(host, { tabId: 1, target: '#g', brief: true });
    const forwarded = sent.find((c) => c.tool === 'browser_click');
    expect(forwarded?.params.brief).toBe(true);
  });

  it('a batch step can ask for the brief answer too', async () => {
    // The step's params are validated by the step's own tool, so a step takes
    // the same options a direct call takes — `brief` among them.
    useToolRegistry((name) => (name === 'browser_click' ? clickTool : undefined));
    const sent: Array<{ tool: string; params: Record<string, unknown> }> = [];
    const host: ToolHost = {
      async callTool(tool, params) {
        sent.push({ tool, params });
        return { success: true, text: 'ok' };
      },
    };
    const res = await batchTool.handler(host, {
      tabId: 1,
      actions: [{ tool: 'browser_click', params: { target: '#g', brief: true } }],
    });
    expect(res.isError).not.toBe(true);
    const forwarded = sent.find((c) => c.tool === 'browser_click');
    expect(forwarded?.params.brief).toBe(true);
  });
});
