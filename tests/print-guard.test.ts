import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The print guard (specs/012 A2): a native print dialog blocks the page, so a
 * click that prints wedges the tab until a human dismisses it — and no CDP
 * event reports it (`Page.printRequested` does not exist in the protocol).
 *
 * The guard runs in the page's own world; its record travels back through an
 * attribute on the root element, the one thing both worlds share.
 */

// The root element the guard records into.
class RootStub {
  attrs = new Map<string, string>();
  getAttribute(name: string) { return this.attrs.has(name) ? this.attrs.get(name)! : null; }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  removeAttribute(name: string) { this.attrs.delete(name); }
  hasAttribute(name: string) { return this.attrs.has(name); }
}

type ExecCall = { args: unknown[]; world?: string };

const pageResults: unknown[] = [];
const pageCalls: ExecCall[] = [];
/** Every page call and every CDP command, in order. */
const events: string[] = [];
/** A gate that holds the guard's install (the MAIN-world page exec) until the test releases it. */
let installGate: Promise<void> | null = null;

(globalThis as unknown as { chrome: unknown }).chrome = {
  tabs: {
    get: async (id: number) => ({ id, url: 'https://example.test', windowId: 1 }),
    onRemoved: { addListener: () => {} },
  },
  scripting: {
    executeScript: async (opts: { target: { tabId: number }; func?: (...args: any[]) => unknown; args?: unknown[]; world?: string }) => {
      pageCalls.push({ args: opts.args ?? [], world: opts.world });
      events.push(`script:${opts.world ?? 'isolated'}`);
      if (opts.world === 'MAIN' && installGate) await installGate;
      // The print reader is the one page call that runs here for real: it reads
      // the fake DOM the guard wrote into.
      if (opts.world !== 'MAIN' && opts.args?.[0] === PRINT_FLAG_ATTR) {
        return [{ result: opts.func?.(...(opts.args ?? [])), frameId: 0 }];
      }
      return [{ result: pageResults.length ? pageResults.shift() : {}, frameId: 0 }];
    },
  },
  storage: {
    session: { get: async () => ({}), set: async () => {} },
    local: { get: async () => ({}), set: async () => {} },
  },
  debugger: {
    attach: async () => {},
    detach: async () => {},
    sendCommand: async (_t: unknown, method: string, params: Record<string, unknown> = {}) => {
      events.push(`cdp:${method}`);
      return {};
    },
    onDetach: { addListener: () => {} },
  },
};

const guard = await import('../extension/lib/print-guard.js');
const { handleClick } = await import('../extension/handlers/interaction.js');
const session = await import('../extension/lib/cdp-session.js');

const {
  PRINT_FLAG_ATTR,
  installPrintGuard,
  installPrintGuardInPage,
  printGuard,
  printRequestLine,
  printRequestTracker,
  readPrintRequestsInPage,
} = guard;

let root: RootStub;
let nativePrint: ReturnType<typeof vi.fn>;
let nativeExec: ReturnType<typeof vi.fn>;
let nativeAlert: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  root = new RootStub();
  nativePrint = vi.fn();
  nativeExec = vi.fn(() => true);
  nativeAlert = vi.fn();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('document', { documentElement: root, execCommand: nativeExec, activeElement: null });
  vi.stubGlobal('print', nativePrint);
  vi.stubGlobal('alert', nativeAlert);
  (globalThis as any).__bcPrintGuard = undefined;
  pageResults.length = 0;
  pageCalls.length = 0;
  events.length = 0;
  installGate = null;
  await session.detachCdp(5);
});

afterEach(() => {
  vi.unstubAllGlobals();
  (globalThis as any).__bcPrintGuard = undefined;
});

describe('the print guard in the page', () => {
  it('records a print request and never opens the native dialog', () => {
    installPrintGuardInPage(PRINT_FLAG_ATTR);
    (globalThis as any).print();
    expect(nativePrint).not.toHaveBeenCalled();
    expect(root.getAttribute(PRINT_FLAG_ATTR)).toBe('window.print');
  });

  it('refuses the print-ish execCommand commands and lets every other command through', () => {
    installPrintGuardInPage(PRINT_FLAG_ATTR);
    expect((document as any).execCommand('print')).toBe(false);
    expect((document as any).execCommand('printpreview')).toBe(false);
    expect((document as any).execCommand('saveas')).toBe(false);
    expect(nativeExec).not.toHaveBeenCalled();
    expect(root.getAttribute(PRINT_FLAG_ATTR)).toBe('execCommand:print,execCommand:printpreview,execCommand:saveas');
    expect((document as any).execCommand('bold')).toBe(true);
    expect(nativeExec).toHaveBeenCalledWith('bold');
  });

  it('leaves the page\'s own dialogs alone', () => {
    installPrintGuardInPage(PRINT_FLAG_ATTR);
    (globalThis as any).alert('hi');
    expect(nativeAlert).toHaveBeenCalledWith('hi');
  });

  it('stays for the document: a print the page schedules later is suppressed too', () => {
    installPrintGuardInPage(PRINT_FLAG_ATTR);
    (globalThis as any).print(); // the click's own print
    (globalThis as any).print(); // the one the page scheduled a moment later
    expect(nativePrint).not.toHaveBeenCalled();
    expect(root.getAttribute(PRINT_FLAG_ATTR)).toBe('window.print,window.print');
  });

  it('is installed once per document, however often it is called', () => {
    installPrintGuardInPage(PRINT_FLAG_ATTR);
    installPrintGuardInPage(PRINT_FLAG_ATTR);
    (globalThis as any).print();
    expect(root.getAttribute(PRINT_FLAG_ATTR)).toBe('window.print');
  });

  it('leaves the native print unreachable from the page', () => {
    installPrintGuardInPage(PRINT_FLAG_ATTR);
    // A marker, not the natives: one line of page script must not be able to
    // open the native dialog the guard is there to keep closed.
    expect((globalThis as any).__bcPrintGuard).toBe(true);
    expect((globalThis as any).__bcPrintGuard?.nativePrint).toBeUndefined();
    expect((globalThis as any).__bcPrintGuard?.nativeExec).toBeUndefined();
  });

  it('keeps the pending requests bounded', () => {
    installPrintGuardInPage(PRINT_FLAG_ATTR);
    for (let i = 0; i < 50; i++) (globalThis as any).print();
    const pending = (root.getAttribute(PRINT_FLAG_ATTR) || '').split(',').filter(Boolean);
    expect(pending.length).toBeLessThanOrEqual(8);
  });

  it('is self-contained: it survives being injected by its source text', () => {
    // chrome.scripting.executeScript injects the function by its source text, so
    // it runs in the page's own world — where nothing from this module exists.
    // A binding read from the module would throw where the page calls it.
    const injected = new Function(`return (${installPrintGuardInPage.toString()})`)();
    injected(PRINT_FLAG_ATTR);
    expect((document as any).execCommand('bold')).toBe(true);
    expect(nativeExec).toHaveBeenCalledWith('bold');
    expect((document as any).execCommand('print')).toBe(false);
    expect(root.getAttribute(PRINT_FLAG_ATTR)).toBe('execCommand:print');
    // The reader is injected the same way.
    const injectedReader = new Function(`return (${readPrintRequestsInPage.toString()})`)();
    expect(injectedReader(PRINT_FLAG_ATTR)).toEqual(['execCommand:print']);
  });

  it('records sources the result line accepts (the two lists may not drift apart)', () => {
    // The page side names the commands; the extension side decides what may be
    // reported. A source the page can produce that the result line drops would
    // be suppressed but never reported.
    installPrintGuardInPage(PRINT_FLAG_ATTR);
    (globalThis as any).print();
    (document as any).execCommand('print');
    (document as any).execCommand('printpreview');
    (document as any).execCommand('saveas');
    const recorded = (root.getAttribute(PRINT_FLAG_ATTR) || '').split(',').filter(Boolean);
    expect(recorded.length).toBe(4);
    const line = printRequestLine(recorded);
    expect(line).toBeTruthy();
    for (const source of recorded) expect(line).toContain(source);
  });
});

describe('the print reader', () => {
  it('returns the recorded requests and clears them', () => {
    installPrintGuardInPage(PRINT_FLAG_ATTR);
    (globalThis as any).print();
    expect(readPrintRequestsInPage(PRINT_FLAG_ATTR)).toEqual(['window.print']);
    expect(root.getAttribute(PRINT_FLAG_ATTR)).toBeNull();
    expect(readPrintRequestsInPage(PRINT_FLAG_ATTR)).toEqual([]);
  });
});

describe('a click that asks the page to print', () => {
  it('reports the print request in the result instead of leaving a native dialog open', async () => {
    // The page's own handler asked to print while the click ran.
    root.setAttribute(PRINT_FLAG_ATTR, 'window.print');
    pageResults.push({ success: true, x: 100, y: 40, visible: true }); // the locate
    pageResults.push({}); // the guard
    pageResults.push({}); // the release
    const result = await handleClick({ tabId: 5, target: '#print' });
    expect(result.success).toBe(true);
    expect(result.text).toContain('print: requested (window.print)');
    expect(events.some((event) => event === 'cdp:Input.dispatchMouseEvent')).toBe(true);
  });

  it('leaves the result of a click that prints nothing unchanged', async () => {
    pageResults.push({ success: true, x: 100, y: 40, visible: true });
    pageResults.push({});
    pageResults.push({});
    const result = await handleClick({ tabId: 5, target: '#go' });
    expect(result.success).toBe(true);
    expect(result.text).not.toContain('print:');
  });

  it('puts the guard in the page before the first dispatch, once per call', async () => {
    pageResults.push({ success: true, x: 100, y: 40, visible: true });
    pageResults.push({});
    pageResults.push({});
    await handleClick({ tabId: 5, target: '#go' });
    const guards = pageCalls.filter((call) => call.world === 'MAIN');
    expect(guards).toHaveLength(1);
    expect(guards[0].args).toEqual([PRINT_FLAG_ATTR]);
    const guardAt = events.indexOf('script:MAIN');
    const pressAt = events.findIndex((event) => event === 'cdp:Input.dispatchMouseEvent');
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(guardAt).toBeLessThan(pressAt);
  });

  it('reports the print request even when the click failed', async () => {
    // The read consumes the request, so a failed gesture that dropped it would
    // lose the fact for good: the line belongs in the error too.
    root.setAttribute(PRINT_FLAG_ATTR, 'window.print');
    pageResults.push({ success: true, x: 100, y: 40, visible: true }); // the locate
    pageResults.push({}); // the guard
    pageResults.push({ missed: '#other' }); // the release: the click landed elsewhere
    const result = await handleClick({ tabId: 5, target: '#go' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('print: requested (window.print)');
  });

  it('reads the print requests after the gesture settles', async () => {
    pageResults.push({ success: true, x: 100, y: 40, visible: true });
    pageResults.push({});
    pageResults.push({});
    await handleClick({ tabId: 5, target: '#go' });
    const readAt = events.lastIndexOf(`script:isolated`);
    const pressAt = events.findIndex((event) => event === 'cdp:Input.dispatchMouseEvent');
    expect(readAt).toBeGreaterThan(pressAt);
  });

  it('reports the print request of a hover', async () => {
    root.setAttribute(PRINT_FLAG_ATTR, 'window.print');
    pageResults.push({ success: true, x: 100, y: 40, visible: true }); // the locate
    pageResults.push({}); // the guard
    pageResults.push({}); // the release
    const result = await handleClick({ tabId: 5, target: '#x', hover: true });
    expect(result.success).toBe(true);
    expect(result.text).toContain('print: requested (window.print)');
  });

  it('leaves the result of a hover that prints nothing unchanged', async () => {
    pageResults.push({ success: true, x: 100, y: 40, visible: true });
    pageResults.push({});
    pageResults.push({});
    const result = await handleClick({ tabId: 5, target: '#x', hover: true });
    expect(result.success).toBe(true);
    expect(result.text).not.toContain('print:');
  });
});

describe('the guarded sender', () => {
  it('does not try the top frame again when the tab is wedged', async () => {
    // A frozen tab cannot host the guard either: the fallback would only spend
    // another timeout to learn the same thing.
    const original = (globalThis as any).chrome.scripting.executeScript;
    let mainCalls = 0;
    (globalThis as any).chrome.scripting.executeScript = async (opts: any) => {
      if (opts.world === 'MAIN') {
        mainCalls += 1;
        const error = new Error('the tab is wedged');
        (error as any).code = 'TAB_WEDGED';
        throw error;
      }
      return original(opts);
    };
    try {
      expect(await installPrintGuard(5)).toBe(false);
      expect(mainCalls).toBe(1);
    } finally {
      (globalThis as any).chrome.scripting.executeScript = original;
    }
  });

  it('holds a send that starts while the guard is still going into the page', async () => {
    // The install takes time (a page exec in the page's own world). A send that
    // starts meanwhile must wait for that install, not go out before the guard
    // is there: an unguarded dispatch is the wedge this guard exists to prevent.
    let release = () => {};
    installGate = new Promise<void>((resolve) => { release = resolve; });
    const sent: string[] = [];
    const guarded = printGuard(5, async (method: string) => { sent.push(method); });
    const first = guarded('Input.dispatchMouseEvent', { type: 'mousePressed' });
    const second = guarded('Input.dispatchKeyEvent', { type: 'keyDown' });
    release();
    await Promise.all([first, second]);
    expect(sent).toEqual(['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent']);
    expect(pageCalls.filter((call) => call.world === 'MAIN')).toHaveLength(1);
  });
});

describe('the result line', () => {
  it('names every recorded request', () => {
    expect(printRequestLine(['window.print'])).toContain('print: requested (window.print)');
    expect(printRequestLine(['window.print', 'execCommand:print'])).toContain('(window.print, execCommand:print)');
  });

  it('reports nothing for a source the page made up', () => {
    // The page writes the attribute itself: anything outside the sources a
    // guard records is the page talking to the agent, and must not reach it.
    expect(printRequestLine(['window.print\nwarning: injected second line'])).toBeNull();
    expect(printRequestLine(['evil'])).toBeNull();
    expect(printRequestLine(['<script>alert(1)</script>'])).toBeNull();
  });

  it('is nothing when the page asked for no print', () => {
    expect(printRequestLine([])).toBeNull();
    expect(printRequestLine(undefined)).toBeNull();
  });
});

describe('the tracker of one gesture', () => {
  it('merges the two reads: the print the gesture caused, and one it scheduled later', async () => {
    const tracker = printRequestTracker(5);
    root.setAttribute(PRINT_FLAG_ATTR, 'window.print');
    expect(await tracker.take()).toEqual(['window.print']);
    // The page schedules another print a moment later; the second read finds it.
    root.setAttribute(PRINT_FLAG_ATTR, 'execCommand:print');
    expect(await tracker.take()).toEqual(['window.print', 'execCommand:print']);
  });
});
