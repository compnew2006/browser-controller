import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

/**
 * User-control pill/notch (design 2026-12-14, Task 2): the isolated-world
 * page script (extension/control/user-control-notch.js) detects empty-area
 * clicks and renders the protected pill/notch; the background side
 * (extension/lib/user-control-ui.js + overlay/events wiring) validates the
 * runtime messages and drives the Task 1 state machine. The router/CDP gate
 * that freezes the agent is Task 3 and is not claimed here.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOTCH_SOURCE = () => [
  'extension/control/user-control-notch-assets.js',
  'extension/control/user-control-notch.js',
].map((file) => fs.readFileSync(path.join(ROOT, file), 'utf8')).join('\n');

// ---------------------------------------------------------------------------
// A small DOM for the injected page script: elements with parents, a closed
// shadow root, hit-test stacks the test controls, and window-capture listeners.
// ---------------------------------------------------------------------------

type Listener = (event: FakeEvent) => void;

interface FakeEvent {
  type: string;
  isTrusted: boolean;
  button: number;
  detail: number;
  clientX: number;
  clientY: number;
  target: unknown;
  currentTarget: unknown;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  __bcAgentInputPermitId?: string;
  preventDefault: () => void;
  stopPropagation: () => void;
  stopImmediatePropagation: () => void;
  composedPath: () => unknown[];
}

class FakeShadowRoot {
  childNodes: FakeElement[] = [];
  host: FakeElement;
  innerHit: FakeElement | null = null;
  constructor(host: FakeElement) { this.host = host; }
  append(...nodes: FakeElement[]) {
    for (const n of nodes) { n.parentNode = this as unknown as FakeElement; n.parentElement = null; this.childNodes.push(n); }
    return this;
  }
  querySelectorAll(sel: string) { return this.childNodes.flatMap((c) => c.selfAndDescendants()).filter((e) => e.matches(sel)); }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  elementFromPoint() { return this.innerHit; }
}

class FakeElement {
  nodeType = 1;
  tagName: string;
  attrs = new Map<string, string>();
  dataset: Record<string, string>;
  style: Record<string, string>;
  childNodes: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  parentNode: FakeElement | null = null;
  shadowRoot: FakeShadowRoot | null = null;
  shadowMode: string | null = null;
  listeners = new Map<string, Listener[]>();
  rect = { left: 400, top: 12, width: 320, height: 44, right: 720, bottom: 56, x: 400, y: 12 };
  cursor = 'auto';
  disabled = false;
  type = '';
  isContentEditable = false;
  ownerDocument: FakeDocument;
  __bcVaultHost?: boolean;
  __bcUserControlHost?: boolean;

  constructor(doc: FakeDocument, tag: string, attrs: Record<string, string> = {}) {
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    // dataset/style writes are attribute mutations in Chrome: route them
    // through setAttribute/removeAttribute so observers actually see them.
    const dataAttr = (prop: string) => `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
    this.dataset = new Proxy({}, {
      get: (_t, prop) => (typeof prop === 'string' ? this.getAttribute(dataAttr(prop)) ?? undefined : undefined),
      set: (_t, prop, value) => { this.setAttribute(dataAttr(String(prop)), String(value)); return true; },
      deleteProperty: (_t, prop) => { this.removeAttribute(dataAttr(String(prop))); return true; },
      has: (_t, prop) => typeof prop === 'string' && this.hasAttribute(dataAttr(prop)),
    }) as Record<string, string>;
    const styleBacking: Record<string, string> = { cssText: '' };
    this.style = new Proxy(styleBacking, {
      set: (target, prop, value) => {
        const changed = target[String(prop)] !== value;
        target[String(prop)] = value;
        if (changed) this.ownerDocument.notifyMutation({ type: 'attributes', target: this, attributeName: 'style' });
        return true;
      },
    });
    for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
  }
  get children() { return this.childNodes; }
  get id() { return this.attrs.get('id') ?? ''; }
  set id(v: string) { this.attrs.set('id', v); }
  get className() { return this.attrs.get('class') ?? ''; }
  set className(v: string) { this.attrs.set('class', v); }
  get textContent(): string { return (this.ownText ?? '') + this.childNodes.map((c) => c.textContent).join(''); }
  ownText = '';
  set textContent(v: string) {
    const hadChildren = this.childNodes.length > 0;
    this.ownText = v;
    for (const c of this.childNodes) { c.parentElement = null; c.parentNode = null; }
    this.childNodes = [];
    if (hadChildren) this.ownerDocument.notifyMutation({ type: 'childList', target: this });
  }
  get isConnected(): boolean {
    let cur: FakeElement | null = this;
    while (cur?.parentElement) cur = cur.parentElement;
    return cur === this.ownerDocument.documentElement || cur === this.ownerDocument.body;
  }
  append(...nodes: FakeElement[]) {
    for (const n of nodes) {
      const oldParent = n.parentElement;
      if (oldParent && oldParent !== this) {
        oldParent.childNodes = oldParent.childNodes.filter((c) => c !== n);
        this.ownerDocument.notifyMutation({ type: 'childList', target: oldParent });
      }
      if (!this.childNodes.includes(n)) this.childNodes.push(n);
      n.parentNode = this; n.parentElement = this;
      this.ownerDocument.notifyMutation({ type: 'childList', target: this });
    }
    return this;
  }
  appendChild(node: FakeElement) { return this.append(node), node; }
  remove() {
    const parent = this.parentElement ?? (this.parentNode as FakeElement | null);
    if (parent?.childNodes) {
      parent.childNodes = parent.childNodes.filter((c) => c !== this);
      if (this.parentElement) this.ownerDocument.notifyMutation({ type: 'childList', target: this.parentElement });
    }
    this.parentElement = null;
    this.parentNode = null;
  }
  attachShadow(init: { mode: string }) {
    this.shadowMode = init.mode;
    const root = new FakeShadowRoot(this);
    if (init.mode === 'open') this.shadowRoot = root;
    this.closedRoot = root;
    return root;
  }
  closedRoot: FakeShadowRoot | null = null;
  setAttribute(n: string, v: string) {
    const changed = this.attrs.get(n) !== String(v);
    this.attrs.set(n, String(v));
    if (n === 'type') this.type = String(v);
    if (changed) this.ownerDocument.notifyMutation({ type: 'attributes', target: this, attributeName: n });
  }
  getAttribute(n: string) { return this.attrs.get(n) ?? null; }
  removeAttribute(n: string) {
    if (!this.attrs.delete(n)) return;
    this.ownerDocument.notifyMutation({ type: 'attributes', target: this, attributeName: n });
  }
  hasAttribute(n: string) { return this.attrs.has(n); }
  getAttributeNames() { return [...this.attrs.keys()]; }
  addEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
  contains(other: unknown): boolean {
    if (other === this) return true;
    return this.childNodes.some((c) => c.contains(other));
  }
  closest(sel: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(sel)) return cur;
      const parent: FakeElement | null = cur.parentElement
        ?? ((cur.parentNode as unknown) instanceof FakeShadowRoot
          ? ((cur.parentNode as unknown) as FakeShadowRoot).host : null);
      cur = parent;
    }
    return null;
  }
  matches(sel: string): boolean {
    return sel.split(',').some((part) => {
      const s = part.trim();
      const m = s.match(/^([a-zA-Z0-9-]*)((?:[#.][\w-]+)*)((?:\[[^\]]+\])*)$/);
      if (!m) return false;
      const [, tag, idcls, attrPart] = m;
      if (tag && tag.toUpperCase() !== this.tagName) return false;
      for (const t of idcls.match(/[#.][\w-]+/g) ?? []) {
        if (t[0] === '#' && this.id !== t.slice(1)) return false;
        if (t[0] === '.' && !this.className.split(/\s+/).includes(t.slice(1))) return false;
      }
      for (const a of attrPart.match(/\[[^\]]+\]/g) ?? []) {
        const am = a.match(/^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/);
        if (!am) return false;
        const have = this.getAttribute(am[1]);
        if (have == null) return false;
        if (am[2] !== undefined && have !== am[2]) return false;
      }
      return true;
    });
  }
  selfAndDescendants(): FakeElement[] {
    return [this, ...this.childNodes.flatMap((c) => c.selfAndDescendants())];
  }
  querySelectorAll(sel: string) { return this.childNodes.flatMap((c) => c.selfAndDescendants()).filter((e) => e.matches(sel)); }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  getBoundingClientRect() { return { ...this.rect }; }
  focus() { this.ownerDocument.activeElement = this; }
}

class FakeDocument {
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  focused = true;
  stack: FakeElement[] = [];
  listeners = new Map<string, Listener[]>();
  mutationObservers = new Set<{ enqueue: (record: { type: string; target: FakeElement }) => void }>();
  notifyMutation(record: { type: string; target: FakeElement; attributeName?: string }) {
    for (const observer of [...this.mutationObservers]) observer.enqueue(record);
  }
  constructor() {
    this.documentElement = new FakeElement(this, 'html');
    this.body = new FakeElement(this, 'body');
    this.documentElement.append(this.body);
  }
  el(tag: string, attrs: Record<string, string> = {}, ...kids: FakeElement[]) {
    return new FakeElement(this, tag, attrs).append(...kids);
  }
  createElement(tag: string) { return new FakeElement(this, tag); }
  getElementById(id: string) {
    return this.documentElement.selfAndDescendants().find((e) => e.id === id) ?? null;
  }
  querySelector(sel: string) { return this.documentElement.querySelector(sel); }
  elementsFromPoint() { return [...this.stack]; }
  elementFromPoint() { return this.stack[0] ?? null; }
  hasFocus() { return this.focused; }
  addEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
}

interface Page {
  api: any;
  doc: FakeDocument;
  sent: Array<Record<string, unknown>>;
  respond: (response: unknown) => void;
  windowListeners: Map<string, Listener[]>;
  sandbox: Record<string, any>;
  shield: FakeElement;
}

function loadPage({ topFrame = true }: { topFrame?: boolean } = {}): Page {
  const doc = new FakeDocument();
  const shield = doc.el('div', { id: '__bc-lock-shield' });
  doc.documentElement.append(shield);
  const sent: Array<Record<string, unknown>> = [];
  let pendingRespond: ((response: unknown) => void) | null = null;
  const windowListeners = new Map<string, Listener[]>();
  const sandbox: Record<string, any> = {
    console,
    Date,
    setTimeout,
    clearTimeout,
    document: doc,
    chrome: {
      runtime: {
        sendMessage: (msg: Record<string, unknown>, cb?: (r: unknown) => void) => {
          sent.push(msg);
          pendingRespond = cb ?? null;
        },
        lastError: undefined,
      },
    },
    getComputedStyle: (el: FakeElement) => ({ cursor: el.cursor, display: 'block', visibility: 'visible', opacity: '1' }),
    // A MutationObserver that actually delivers, as Chrome does (microtask
    // batches): a no-op here hid the pill pulse burning its own anti-removal
    // budget (review I1).
    MutationObserver: class {
      cb: (records: unknown[]) => void;
      records: Array<{ type: string; target: FakeElement }> = [];
      observations: Array<{ target: FakeElement; opts: Record<string, boolean> }> = [];
      scheduled = false;
      constructor(cb: (records: unknown[]) => void) { this.cb = cb; doc.mutationObservers.add(this); }
      observe(target: FakeElement, opts: Record<string, boolean> = {}) { doc.mutationObservers.add(this); this.observations.push({ target, opts }); }
      disconnect() { this.observations = []; this.records = []; doc.mutationObservers.delete(this); }
      takeRecords() { const records = this.records; this.records = []; return records; }
      enqueue(record: { type: string; target: FakeElement }) {
        const ancestorOf = (a: FakeElement, b: FakeElement) => {
          for (let cur: FakeElement | null = b; cur; cur = cur.parentElement) if (cur === a) return true;
          return false;
        };
        const hit = this.observations.some(({ target, opts }) => (record.type === 'attributes'
          ? !!opts.attributes && target === record.target
          : !!opts.childList && (target === record.target || (!!opts.subtree && ancestorOf(target, record.target)))));
        if (!hit) return;
        this.records.push(record);
        if (!this.scheduled) {
          this.scheduled = true;
          queueMicrotask(() => {
            this.scheduled = false;
            const records = this.takeRecords();
            if (records.length) this.cb(records);
          });
        }
      }
    },
    IntersectionObserver: class {
      static instances: any[] = [];
      cb: (entries: unknown[]) => void;
      constructor(cb: (entries: unknown[]) => void) { this.cb = cb; (this.constructor as any).instances.push(this); }
      observe() {}
      disconnect() {}
      report(isVisible: boolean) { this.cb([{ isVisible }]); }
    },
    addEventListener: (type: string, fn: Listener) => {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    removeEventListener: (type: string, fn: Listener) => {
      windowListeners.set(type, (windowListeners.get(type) ?? []).filter((f) => f !== fn));
    },
  };
  sandbox.window = sandbox;
  sandbox.top = topFrame ? sandbox : { name: 'parent' };
  sandbox.globalThis = sandbox;
  sandbox.__bcAgentInputPermit = null;
  sandbox.__bcAgentInputUntil = 0;
  vm.createContext(sandbox);
  vm.runInContext(NOTCH_SOURCE(), sandbox);
  return {
    api: sandbox.__bcUserControl,
    doc,
    sent,
    respond: (response: unknown) => { const cb = pendingRespond; pendingRespond = null; cb?.(response); },
    windowListeners,
    sandbox,
    shield,
  };
}

function makeEvent(page: Page, type: string, target: unknown, opts: Partial<FakeEvent> = {}): FakeEvent {
  const path: unknown[] = [target];
  let cur = target as FakeElement | null;
  while (cur?.parentElement) { cur = cur.parentElement; path.push(cur); }
  path.push(page.doc, page.sandbox);
  const event: FakeEvent = {
    type,
    isTrusted: true,
    button: 0,
    detail: 1,
    clientX: 100,
    clientY: 200,
    target,
    currentTarget: null,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { event.defaultPrevented = true; },
    stopPropagation() { event.propagationStopped = true; },
    stopImmediatePropagation() { event.propagationStopped = true; },
    composedPath: () => path,
    ...opts,
  };
  return event;
}

/** A trusted primary click at (100,200) over `stack`, through window capture. */
function clickPage(page: Page, stack: FakeElement[], opts: Partial<FakeEvent> = {}) {
  page.doc.stack = stack;
  const target = stack[0] ?? page.doc.body;
  const events: FakeEvent[] = [];
  for (const type of ['pointerdown', 'pointerup', 'click']) {
    const event = makeEvent(page, type, target, opts);
    events.push(event);
    for (const fn of [...(page.windowListeners.get(type) ?? [])]) fn(event);
    if (event.propagationStopped && type !== 'click') {
      // The shield would stop the rest; a click still follows pointerup in Chrome.
      continue;
    }
  }
  return events;
}

function hostOf(page: Page): FakeElement {
  const host = page.shield.childNodes.find((c) => c.getAttribute('data-bc-user-control') != null)
    ?? page.doc.documentElement.selfAndDescendants().find((c) => c.getAttribute('data-bc-user-control') != null);
  expect(host, 'user-control host is rendered').toBeTruthy();
  return host!;
}
function shadowText(page: Page): string {
  return hostOf(page).closedRoot!.childNodes.map((c) => c.textContent).join(' ');
}
function shadowButton(page: Page, cls: string): FakeElement {
  const button = hostOf(page).closedRoot!.querySelector(`.${cls}`);
  expect(button, `.${cls} button`).toBeTruthy();
  return button!;
}
function clickShadow(page: Page, button: FakeElement, opts: Partial<FakeEvent> = {}) {
  const host = hostOf(page);
  page.doc.stack = [host, page.shield, page.doc.body];
  host.closedRoot!.innerHit = button;
  const event = makeEvent(page, 'click', host, { clientX: 560, clientY: 34, ...opts });
  event.currentTarget = button;
  // Window capture first (empty-area handler must ignore our own host), then the button.
  for (const fn of [...(page.windowListeners.get('click') ?? [])]) fn(event);
  if (!event.propagationStopped) for (const fn of [...(button.listeners.get('click') ?? [])]) fn(event);
  return event;
}

const AGENT_CONFIG = { token: 'tok-agent-1', phase: 'agent', agentName: 'Vitest', lang: 'en', armMs: 600 };

describe('user-control page script: empty-area detection', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('exposes the configure/show/hide interface in a closed shadow root with no id and no page-visible token', () => {
    const page = loadPage();
    expect(Object.keys(page.api).sort()).toEqual(['configure', 'hide', 'setPointerPermit', 'showAgentPill', 'showPending', 'showUserNotch']);
    expect(page.api.configure({ ...AGENT_CONFIG })).toBe(true);
    const host = hostOf(page);
    expect(host.id).toBe('');
    expect(host.shadowMode).toBe('closed');
    expect(host.shadowRoot).toBeNull();
    expect(host.parentElement).toBe(page.shield); // snapshot exclusion follows the shield ancestor
    expect(host.getAttributeNames().join(' ')).not.toContain(AGENT_CONFIG.token);
    expect(shadowText(page)).not.toContain(AGENT_CONFIG.token);
    expect(shadowText(page)).toContain('Vitest');
    expect(shadowText(page)).toMatch(/empty area/i);
  });

  it('takes over on an empty body/container click and consumes it', () => {
    const page = loadPage();
    page.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600);
    const container = page.doc.el('div');
    page.doc.body.append(container);
    const events = clickPage(page, [page.shield, container, page.doc.body]);
    expect(page.sent).toEqual([{ type: 'userControlTakeover', token: AGENT_CONFIG.token }]);
    expect(events.at(-1)!.defaultPrevented).toBe(true);
    expect(shadowText(page)).toMatch(/handing over|taking control/i);
    page.respond({ success: true, phase: 'user' });
    expect(shadowText(page)).toMatch(/you are controlling|you control/i);
    expect(shadowButton(page, 'bc-uc-done').textContent).toMatch(/done/i);
  });

  it.each([
    ['button', () => ({ el: 'button' })],
    ['link', () => ({ el: 'a', attrs: { href: 'https://example.test/' } })],
    ['input', () => ({ el: 'input', attrs: { type: 'text' } })],
    ['select', () => ({ el: 'select' })],
    ['textarea', () => ({ el: 'textarea' })],
    ['label', () => ({ el: 'label' })],
    ['summary', () => ({ el: 'summary' })],
    ['iframe', () => ({ el: 'iframe' })],
    ['canvas', () => ({ el: 'canvas' })],
    ['video', () => ({ el: 'video' })],
    ['role button', () => ({ el: 'div', attrs: { role: 'button' } })],
    ['tabindex', () => ({ el: 'div', attrs: { tabindex: '0' } })],
  ])('does not take over on a %s; the pill pulses a hint instead', (_name, make) => {
    const page = loadPage();
    page.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600);
    const spec = make() as { el: string; attrs?: Record<string, string> };
    const target = page.doc.el(spec.el, spec.attrs ?? {});
    page.doc.body.append(target);
    clickPage(page, [page.shield, target, page.doc.body]);
    expect(page.sent).toEqual([]);
    expect(hostOf(page).closedRoot!.querySelector('.bar')!.dataset.pulse).toBeTruthy();
    expect(hostOf(page).getAttribute('data-pulse')).toBeNull(); // pulse must not write to the observed host (I1)
    expect(shadowText(page)).toMatch(/empty area/i);
  });

  it('does not take over on contenteditable, a button child, cursor-pointer, or an iframe under a transparent layer', () => {
    const page = loadPage();
    page.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600);

    const editable = page.doc.el('div', { contenteditable: 'true' });
    editable.isContentEditable = true;
    page.doc.body.append(editable);
    clickPage(page, [page.shield, editable, page.doc.body]);
    expect(page.sent).toEqual([]);

    const span = page.doc.el('span');
    const button = page.doc.el('button', {}, span);
    page.doc.body.append(button);
    clickPage(page, [page.shield, span, button, page.doc.body]);
    expect(page.sent).toEqual([]);

    const pointer = page.doc.el('div');
    pointer.cursor = 'pointer';
    page.doc.body.append(pointer);
    clickPage(page, [page.shield, pointer, page.doc.body]);
    expect(page.sent).toEqual([]);

    const layer = page.doc.el('div');
    const frame = page.doc.el('iframe');
    page.doc.body.append(layer, frame);
    clickPage(page, [page.shield, layer, frame, page.doc.body]);
    expect(page.sent).toEqual([]);
  });

  it('ignores synthetic and agent-permit clicks without consuming them', () => {
    const page = loadPage();
    page.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600);
    const synthetic = clickPage(page, [page.shield, page.doc.body], { isTrusted: false });
    expect(page.sent).toEqual([]);
    expect(synthetic.at(-1)!.defaultPrevented).toBe(false);

    page.sandbox.__bcAgentInputPermit = {
      id: 'permit-1', until: Date.now() + 500, eventTypes: ['pointerdown', 'pointerup', 'click'], x: 100, y: 200,
    };
    const agent = clickPage(page, [page.shield, page.doc.body], { __bcAgentInputPermitId: 'permit-1' });
    expect(page.sent).toEqual([]);
    expect(agent.at(-1)!.defaultPrevented).toBe(false);
  });

  it('does not take over before the arm delay, on a drag, or with a non-primary button', () => {
    const page = loadPage();
    page.api.configure({ ...AGENT_CONFIG });
    clickPage(page, [page.shield, page.doc.body]);
    expect(page.sent).toEqual([]);
    vi.advanceTimersByTime(600);

    page.doc.stack = [page.shield, page.doc.body];
    for (const [type, x] of [['pointerdown', 100], ['pointerup', 160], ['click', 160]] as const) {
      const event = makeEvent(page, type, page.doc.body, { clientX: x });
      for (const fn of [...(page.windowListeners.get(type) ?? [])]) fn(event);
    }
    expect(page.sent).toEqual([]);

    clickPage(page, [page.shield, page.doc.body], { button: 2 });
    expect(page.sent).toEqual([]);
  });

  it('pill click takes over (full-screen fallback); a failed takeover returns to the pill', () => {
    const page = loadPage();
    page.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600);
    clickShadow(page, shadowButton(page, 'bc-uc-pill'));
    expect(page.sent).toEqual([{ type: 'userControlTakeover', token: AGENT_CONFIG.token }]);
    clickPage(page, [page.shield, page.doc.body]);
    expect(page.sent).toHaveLength(1); // sends once while pending
    page.respond({ success: false });
    vi.advanceTimersByTime(600);
    clickShadow(page, shadowButton(page, 'bc-uc-pill'));
    expect(page.sent).toHaveLength(2);
  });

  it('re-configuring the same phase does not re-arm the pill on every agent call', () => {
    const page = loadPage();
    page.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600);
    page.api.configure({ ...AGENT_CONFIG, expiresAt: Date.now() + 30_000 });
    clickPage(page, [page.shield, page.doc.body]);
    expect(page.sent).toEqual([{ type: 'userControlTakeover', token: AGENT_CONFIG.token }]);
  });

  it('a child frame has no pill but its empty area still takes over', () => {
    const page = loadPage({ topFrame: false });
    page.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600);
    expect(page.shield.childNodes).toEqual([]);
    clickPage(page, [page.shield, page.doc.body]);
    expect(page.sent).toEqual([{ type: 'userControlTakeover', token: AGENT_CONFIG.token }]);
  });

  it('C1: agent CDP input in an offset child frame is not an owner click (permit coords are top-viewport)', () => {
    const page = loadPage({ topFrame: false });
    page.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600);
    // The iframe sits at (400,100) in the top viewport, so the agent's CDP
    // click at top-viewport (500,300) arrives frame-local as (100,200). The
    // permit carries the top-viewport point; no permit-id mark exists yet at
    // window capture (the shield marks later, at document capture).
    page.sandbox.__bcAgentInputPermit = {
      id: 'permit-frame', until: Date.now() + 500,
      eventTypes: ['pointerdown', 'pointerup', 'click'], x: 500, y: 300,
    };
    const agent = clickPage(page, [page.shield, page.doc.body], { clientX: 100, clientY: 200 });
    expect(page.sent).toEqual([]); // no unrequested takeover
    expect(agent.every((e) => !e.defaultPrevented && !e.propagationStopped)).toBe(true); // not consumed
    // The owner's own click in the same frame still takes over once no permit is live.
    page.sandbox.__bcAgentInputPermit = null;
    clickPage(page, [page.shield, page.doc.body], { clientX: 100, clientY: 200 });
    expect(page.sent).toEqual([{ type: 'userControlTakeover', token: AGENT_CONFIG.token }]);
  });

  it('I1: interactive-click pulses do not burn the host anti-removal budget or re-arm the pill', async () => {
    const flushMutations = () => vi.advanceTimersByTimeAsync(0);
    const page = loadPage();
    page.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600);
    const button = page.doc.el('button');
    page.doc.body.append(button);
    for (let i = 0; i < 4; i++) {
      clickPage(page, [page.shield, button, page.doc.body]);
      await flushMutations(); // Chrome delivers the pulse's own mutations here
      vi.advanceTimersByTime(1600); // pulse timer clears
      await flushMutations();
    }
    expect(page.sent).toEqual([]);
    // The page now removes the host: the removal observer must still correct it.
    const host = hostOf(page);
    host.remove();
    await flushMutations();
    expect(host.isConnected).toBe(true);
    expect(host.parentElement).toBe(page.shield);

    // And a pulse must not delay a legitimate empty-area takeover by re-arming.
    const page2 = loadPage();
    page2.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600);
    const button2 = page2.doc.el('button');
    page2.doc.body.append(button2);
    clickPage(page2, [page2.shield, button2, page2.doc.body]);
    await flushMutations();
    vi.advanceTimersByTime(100); // well inside any 600ms re-arm the pulse might cause
    clickPage(page2, [page2.shield, page2.doc.body]);
    expect(page2.sent).toEqual([{ type: 'userControlTakeover', token: AGENT_CONFIG.token }]);
  });

  it('Fix 3: an agent pointer permit takes the pill out of native hit-testing, then restores owner access without re-arming', async () => {
    const flushMutations = () => vi.advanceTimersByTimeAsync(0);
    const page = loadPage();
    page.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600); // armed
    const host = hostOf(page);
    expect(host.style.cssText).toContain('pointer-events: auto !important');

    // While the permit is live the pill must not be the native hit target:
    // a page button centred behind it is the agent's click target.
    for (let i = 0; i < 4; i++) {
      expect(page.api.setPointerPermit(true)).toBe(true);
      expect(host.style.cssText).toContain('pointer-events: none !important');
      expect(host.style.cssText).not.toContain('pointer-events: auto');
      await flushMutations();
      expect(page.api.setPointerPermit(false)).toBe(true);
      expect(host.style.cssText).toContain('pointer-events: auto !important');
      await flushMutations();
    }
    // Permit toggles are our own writes: no re-arm, so the pill works at once.
    clickShadow(page, shadowButton(page, 'bc-uc-pill'));
    expect(page.sent).toEqual([{ type: 'userControlTakeover', token: AGENT_CONFIG.token }]);

    // Nor do they burn the anti-restyle budget: a page restyle is still undone.
    const page2 = loadPage();
    page2.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600);
    for (let i = 0; i < 4; i++) {
      page2.api.setPointerPermit(true);
      await flushMutations();
      page2.api.setPointerPermit(false);
      await flushMutations();
    }
    const host2 = hostOf(page2);
    host2.style.cssText = 'position: fixed !important; top: 0 !important';
    await flushMutations();
    expect(host2.style.cssText).toContain('pointer-events: auto !important');
    expect(host2.style.cssText).toContain('top: 12px !important');
  });

  it('I2: a cold drag trailing click does not take over, even after the dedupe window', () => {
    const page = loadPage();
    page.api.configure({ ...AGENT_CONFIG });
    vi.advanceTimersByTime(600); // armed; no handled pointerup has ever happened
    page.doc.stack = [page.shield, page.doc.body];
    const fire = (type: string, x: number) => {
      const event = makeEvent(page, type, page.doc.body, { clientX: x });
      for (const fn of [...(page.windowListeners.get(type) ?? [])]) fn(event);
      return event;
    };
    fire('pointerdown', 100);
    fire('pointerup', 160); // dragged >8px: not a click
    vi.advanceTimersByTime(1500); // trailing click lands after the 1s dedupe window
    const trailing = fire('click', 160);
    expect(page.sent).toEqual([]);
    expect(trailing.defaultPrevented).toBe(true); // consumed, never reaches the page
    // A genuine empty-area click afterwards still takes over.
    clickPage(page, [page.shield, page.doc.body]);
    expect(page.sent).toEqual([{ type: 'userControlTakeover', token: AGENT_CONFIG.token }]);
  });
});

describe('user-control page script: Done notch', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function userPage(lang = 'en') {
    const page = loadPage();
    page.api.configure({ token: 'tok-user-1', phase: 'user', agentName: 'Vitest', lang, armMs: 600 });
    return page;
  }

  it('restores the notch from navigation config, in Arabic when asked, with a keyboard-accessible Done', () => {
    const page = userPage('ar');
    expect(shadowText(page)).toMatch(/أنت/);
    const done = shadowButton(page, 'bc-uc-done');
    expect(done.tagName).toBe('BUTTON');
    expect(done.type).toBe('button');
    expect(done.textContent).toMatch(/تم/);
    expect(page.shield.style.background ?? page.shield.style.cssText).toBeTruthy();
    vi.advanceTimersByTime(600);
    clickShadow(page, done, { detail: 0, clientX: 0, clientY: 0 }); // keyboard Enter/Space click
    expect(page.sent).toEqual([{ type: 'userControlDone', token: 'tok-user-1' }]);
  });

  it('Done sends once; a failure re-arms for retry', () => {
    const page = userPage();
    vi.advanceTimersByTime(600);
    const done = shadowButton(page, 'bc-uc-done');
    clickShadow(page, done);
    clickShadow(page, done);
    expect(page.sent).toHaveLength(1);
    page.respond({ success: false });
    clickShadow(page, shadowButton(page, 'bc-uc-done'));
    expect(page.sent).toHaveLength(1); // re-arming after the failure
    vi.advanceTimersByTime(600);
    clickShadow(page, shadowButton(page, 'bc-uc-done'));
    expect(page.sent).toHaveLength(2);
    page.respond({ success: true, phase: 'agent' });
    expect(shadowText(page)).toMatch(/empty area/i);
  });

  it('Fix 3: a pointer permit makes the Done notch click-through only until the permit ends', async () => {
    const page = userPage();
    vi.advanceTimersByTime(600); // armed
    const host = hostOf(page);
    expect(page.api.setPointerPermit(true)).toBe(true);
    expect(host.style.cssText).toContain('pointer-events: none !important');
    await vi.advanceTimersByTimeAsync(0);
    expect(page.api.setPointerPermit(false)).toBe(true);
    expect(host.style.cssText).toContain('pointer-events: auto !important');
    await vi.advanceTimersByTimeAsync(0);
    // Owner access is back immediately: no re-arm delay after a permit.
    clickShadow(page, shadowButton(page, 'bc-uc-done'));
    expect(page.sent).toEqual([{ type: 'userControlDone', token: 'tok-user-1' }]);
  });

  it('synthetic, agent-permit, covered, moved, unarmed and unfocused Done clicks fail', () => {
    const page = userPage();
    const done = () => shadowButton(page, 'bc-uc-done');
    clickShadow(page, done()); // unarmed
    expect(page.sent).toEqual([]);
    vi.advanceTimersByTime(600);

    clickShadow(page, done(), { isTrusted: false });
    expect(page.sent).toEqual([]);

    page.sandbox.__bcAgentInputPermit = {
      id: 'permit-2', until: Date.now() + 500, eventTypes: ['click'], x: 560, y: 34,
    };
    clickShadow(page, done(), { __bcAgentInputPermitId: 'permit-2' });
    expect(page.sent).toEqual([]);
    page.sandbox.__bcAgentInputPermit = null;

    // Covered: something else is topmost at the click point.
    const cover = page.doc.el('div');
    page.doc.body.append(cover);
    const host = hostOf(page);
    page.doc.stack = [cover, host, page.shield];
    host.closedRoot!.innerHit = done();
    const covered = makeEvent(page, 'click', host, { clientX: 560, clientY: 34 });
    covered.currentTarget = done();
    for (const fn of [...(done().listeners.get('click') ?? [])]) fn(covered);
    expect(page.sent).toEqual([]);

    // Moved since arming: the page shifted the notch under the pointer.
    host.rect = { ...host.rect, left: 100, right: 420 };
    clickShadow(page, done());
    expect(page.sent).toEqual([]);
    vi.advanceTimersByTime(600);

    page.doc.focused = false;
    clickShadow(page, done());
    expect(page.sent).toEqual([]);
    page.doc.focused = true;
    clickShadow(page, done());
    expect(page.sent).toEqual([{ type: 'userControlDone', token: 'tok-user-1' }]);
  });

  it('M4: a duplicate Done answered as resuming renders the handover bar, not a live Done', () => {
    const page = userPage();
    vi.advanceTimersByTime(600);
    clickShadow(page, shadowButton(page, 'bc-uc-done'));
    page.respond({ success: true, phase: 'resuming' });
    expect(hostOf(page).closedRoot!.querySelector('.bc-uc-done')).toBeNull();
    expect(shadowText(page)).toMatch(/handing over|taking control/i);
  });

  it('pending and resuming configs show the handover state with no Done; hide removes the UI and its listeners', () => {
    const page = loadPage();
    page.api.configure({ token: 'tok-p', phase: 'takeover-pending', agentName: 'Vitest', lang: 'en', armMs: 600 });
    expect(shadowText(page)).toMatch(/handing over|taking control/i);
    expect(hostOf(page).closedRoot!.querySelector('.bc-uc-done')).toBeNull();
    page.api.showUserNotch();
    expect(shadowButton(page, 'bc-uc-done')).toBeTruthy();
    page.api.showPending();
    expect(hostOf(page).closedRoot!.querySelector('.bc-uc-done')).toBeNull();
    page.api.showAgentPill();
    expect(shadowButton(page, 'bc-uc-pill')).toBeTruthy();
    page.api.hide();
    expect(page.shield.childNodes).toEqual([]);
    vi.advanceTimersByTime(600);
    clickPage(page, [page.shield, page.doc.body]);
    expect(page.sent).toEqual([]);
  });

  it('an expiring agent pill hides itself with the shield linger', () => {
    const page = loadPage();
    page.api.configure({ ...AGENT_CONFIG, expiresAt: Date.now() + 1000 });
    expect(page.shield.childNodes).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(page.shield.childNodes).toEqual([]);
    clickPage(page, [page.shield, page.doc.body]);
    expect(page.sent).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Background side: validation, transitions, overlay lifecycle.
// ---------------------------------------------------------------------------

const injections: Array<Record<string, any>> = [];
let executeScriptImpl: (opts: Record<string, any>) => Promise<unknown>;
(globalThis as unknown as { chrome: unknown }).chrome = {
  runtime: {
    id: 'extension-id',
    getURL: (p: string) => `chrome-extension://extension-id/${p}`,
    sendMessage: async () => {},
    onMessage: { addListener: () => {} },
  },
  i18n: { getUILanguage: () => 'en' },
  scripting: {
    executeScript: (opts: Record<string, any>) => {
      injections.push(opts);
      return executeScriptImpl(opts);
    },
  },
  storage: {
    session: { get: async () => ({}), set: async () => {} },
    local: { get: async () => ({ agentMouseMovementLock: true, agentCursor: false }), set: async () => {} },
  },
  tabs: { get: async (id: number) => ({ id, windowId: 1, url: 'https://example.test/' }) },
};

const ui = await import('../extension/lib/user-control-ui.js');
const overlay = await import('../extension/lib/overlay.js');
const state = await import('../extension/lib/user-control.js');

function defaultExecuteScript(opts: Record<string, any>) {
  const frameIds = opts.target.frameIds ?? (opts.target.allFrames ? [0, 2] : [0]);
  return Promise.resolve(frameIds.map((frameId: number) => ({ frameId, documentId: `doc-${frameId}`, result: true })));
}

function configureArgs() {
  return injections
    .filter((i) => typeof i.func === 'function' && i.func.toString().includes('__bcUserControl'))
    .map((i) => i.args?.[0])
    .filter(Boolean);
}

async function installAgentUi(tabId: number) {
  const ok = await overlay.showLockShield(tabId, 'agent Vitest controlling the tab', false, true, {
    sessionId: 's1', agentName: 'Vitest', taskId: null,
  });
  expect(ok).toBe(true);
  const config = configureArgs().at(-1);
  expect(config).toMatchObject({ phase: 'agent', agentName: 'Vitest' });
  expect(typeof config.token).toBe('string');
  return config.token as string;
}

function sendMessage(msg: Record<string, unknown>, sender: Record<string, unknown>) {
  return new Promise<{ handled: boolean; response: any }>((resolve) => {
    const handled = ui.handleUserControlMessage(msg, sender, (response: unknown) => resolve({ handled: true, response }));
    if (!handled) resolve({ handled, response: undefined });
  });
}
const senderFor = (tabId: number, frameId = 0, documentId: string | undefined = `doc-${frameId}`) => ({
  id: 'extension-id', tab: { id: tabId }, frameId, documentId, url: 'https://example.test/',
});

describe('user-control background validation and transitions', () => {
  beforeEach(() => {
    injections.length = 0;
    executeScriptImpl = defaultExecuteScript;
  });
  afterEach(async () => {
    for (const tabId of [11, 12, 13, 14, 15, 16, 17, 18, 19]) {
      state.forgetUserControl(tabId);
      ui.forgetUserControlUi(tabId);
      await overlay.hideLockShield(tabId).catch(() => {});
    }
  });

  it('installs the UI only for movement shields with a recorded context', async () => {
    await overlay.showLockShield(11, 'agent controlling the tab', false, false, { sessionId: 's1', agentName: 'Vitest' });
    expect(injections.some((i) => i.files?.includes('control/user-control-notch.js'))).toBe(false);
    await overlay.hideLockShield(11);
    injections.length = 0;
    await installAgentUi(11);
    const files = injections.filter((i) => i.files);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ target: { tabId: 11, allFrames: true }, world: 'ISOLATED' });
    expect(ui.userControlUiFor(11)).toMatchObject({
      phase: 'agent',
      context: { sessionId: 's1', agentName: 'Vitest', taskId: null },
    });
    expect(ui.userControlUiFor(11)).not.toHaveProperty('token');
  });

  it('takeover validates sender, tab, frame, document, token and phase, then suspends the shield into user control', async () => {
    const token = await installAgentUi(12);
    for (const [msg, sender] of [
      [{ type: 'userControlTakeover', token: 'wrong' }, senderFor(12)],
      [{ type: 'userControlTakeover', token }, { ...senderFor(12), id: 'other-extension' }],
      [{ type: 'userControlTakeover', token }, senderFor(99)],
      [{ type: 'userControlTakeover', token }, senderFor(12, 7, 'doc-7')],
      [{ type: 'userControlTakeover', token }, senderFor(12, 0, 'doc-stale')],
      [{ type: 'userControlTakeover', token, extra: true }, senderFor(12)],
    ] as const) {
      const { response } = await sendMessage({ ...msg }, { ...sender });
      expect(response).toMatchObject({ success: false });
      expect(state.userControlFor(12)).toBeNull();
    }

    const { handled, response } = await sendMessage({ type: 'userControlTakeover', token }, senderFor(12, 2));
    expect(handled).toBe(true);
    expect(response).toMatchObject({ success: true, phase: 'user' });
    expect(state.userControlFor(12)).toMatchObject({ phase: 'user', sessionId: 's1', agentName: 'Vitest' });
    expect(configureArgs().map((c) => c.phase)).toContain('takeover-pending');
    expect(configureArgs().at(-1)).toMatchObject({ phase: 'user' });
    // The shield's input listeners were suspended (a removal injection), not merely relabelled.
    expect(injections.some((i) => typeof i.func === 'function'
      && i.func.toString().includes('__bcShieldDocListeners')
      && i.func.toString().includes('removeEventListener'))).toBe(true);

    // A duplicate takeover in user phase is idempotent, not a second record.
    const again = await sendMessage({ type: 'userControlTakeover', token }, senderFor(12));
    expect(again.response).toMatchObject({ success: true, phase: 'user' });
    expect(state.userControlFor(12)?.epoch).toBe(1);
  });

  it('Done validates phase and top frame, restores the shield before finishing, and rotates the token', async () => {
    const token = await installAgentUi(13);
    const early = await sendMessage({ type: 'userControlDone', token }, senderFor(13));
    expect(early.response).toMatchObject({ success: false }); // still agent phase

    await sendMessage({ type: 'userControlTakeover', token }, senderFor(13));
    const childDone = await sendMessage({ type: 'userControlDone', token }, senderFor(13, 2));
    expect(childDone.response).toMatchObject({ success: false }); // Done is top-frame only
    expect(state.userControlFor(13)?.phase).toBe('user');

    injections.length = 0;
    const { response } = await sendMessage({ type: 'userControlDone', token }, senderFor(13));
    expect(response).toMatchObject({ success: true, phase: 'agent' });
    expect(state.userControlFor(13)).toBeNull();
    const phases = configureArgs().map((c) => c.phase);
    expect(phases).toContain('resuming');
    expect(phases.at(-1)).toBe('agent');
    expect(configureArgs().at(-1).token).not.toBe(token);
    // Shield reinstall happened (listener install) before the agent pill returned.
    const shieldInstall = injections.findIndex((i) => typeof i.func === 'function'
      && i.func.toString().includes('__bc-lock-shield') && i.args?.[2] === true);
    const pillAt = injections.findIndex((i) => i.args?.[0]?.phase === 'agent');
    expect(shieldInstall).toBeGreaterThanOrEqual(0);
    expect(pillAt).toBeGreaterThan(shieldInstall);

    const replay = await sendMessage({ type: 'userControlDone', token }, senderFor(13));
    expect(replay.response).toMatchObject({ success: false });
  });

  it('a failed shield restore on Done returns to user control for retry', async () => {
    const token = await installAgentUi(14);
    await sendMessage({ type: 'userControlTakeover', token }, senderFor(14));
    const real = executeScriptImpl;
    executeScriptImpl = (opts) => (typeof opts.func === 'function' && opts.func.toString().includes('__bc-lock-shield')
      ? Promise.reject(new Error('cannot inject'))
      : real(opts));
    const failed = await sendMessage({ type: 'userControlDone', token }, senderFor(14));
    expect(failed.response).toMatchObject({ success: false });
    expect(state.userControlFor(14)?.phase).toBe('user');
    expect(configureArgs().at(-1)).toMatchObject({ phase: 'user' });

    executeScriptImpl = real;
    const retry = await sendMessage({ type: 'userControlDone', token }, senderFor(14));
    expect(retry.response).toMatchObject({ success: true, phase: 'agent' });
    expect(state.userControlFor(14)).toBeNull();
  });

  it('navigation refresh restores the correct phase without re-blocking the user', async () => {
    const token = await installAgentUi(15);
    await sendMessage({ type: 'userControlTakeover', token }, senderFor(15));
    injections.length = 0;
    await expect(overlay.refreshLockShield(15, 0)).resolves.toBe(true);
    expect(configureArgs().at(-1)).toMatchObject({ phase: 'user' });
    // No input-listener install on the new document while the user controls it.
    expect(injections.some((i) => typeof i.func === 'function'
      && i.func.toString().includes('addEventListener') && i.args?.[2] === true)).toBe(false);
    await sendMessage({ type: 'userControlDone', token }, senderFor(15));
    injections.length = 0;
    await expect(overlay.refreshLockShield(15, 0)).resolves.toBe(true);
    expect(configureArgs().at(-1)).toMatchObject({ phase: 'agent' });
  });

  it('I4: navigation refresh during takeover-pending joins the in-flight completion instead of racing it', async () => {
    const token = await installAgentUi(16);
    let releaseSuspend!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSuspend = resolve; });
    const real = executeScriptImpl;
    executeScriptImpl = (opts) => (typeof opts.func === 'function'
      && opts.func.toString().includes('__bcShieldDocListeners')
      && opts.func.toString().includes('removeEventListener')
      ? gate.then(() => [{ frameId: 0, documentId: 'doc-0', result: true }, { frameId: 2, documentId: 'doc-2', result: true }])
      : real(opts));
    injections.length = 0;
    const message = sendMessage({ type: 'userControlTakeover', token }, senderFor(16));
    // Wait until the message handler is parked inside the shield suspend.
    for (let i = 0; i < 100 && !injections.some((x) => typeof x.func === 'function'
      && x.func.toString().includes('removeEventListener')); i++) await Promise.resolve();
    const refresh = ui.refreshUserControlUi(16); // navigation during takeover-pending
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    releaseSuspend();
    const [{ response }] = await Promise.all([message, refresh]);
    executeScriptImpl = real;
    expect(response).toMatchObject({ success: true, phase: 'user' }); // not SUSPEND_FAILED from the loser
    expect(state.userControlFor(16)?.phase).toBe('user');
    const suspends = injections.filter((x) => typeof x.func === 'function'
      && x.func.toString().includes('__bcShieldDocListeners')
      && x.func.toString().includes('removeEventListener'));
    expect(suspends).toHaveLength(1); // one completion ran, the duplicate joined it
    expect(configureArgs().at(-1)).toMatchObject({ phase: 'user' });
  });

  it('I4: navigation refresh during resuming joins the in-flight resume instead of racing it', async () => {
    const token = await installAgentUi(17);
    await sendMessage({ type: 'userControlTakeover', token }, senderFor(17));
    let releaseRestore!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRestore = resolve; });
    const real = executeScriptImpl;
    const isRestore = (opts: Record<string, any>) => typeof opts.func === 'function'
      && opts.func.toString().includes('__bc-lock-shield') && opts.args?.[2] === true;
    executeScriptImpl = (opts) => (isRestore(opts)
      ? gate.then(() => [{ frameId: 0, documentId: 'doc-0', result: true }])
      : real(opts));
    injections.length = 0;
    const message = sendMessage({ type: 'userControlDone', token }, senderFor(17));
    for (let i = 0; i < 100 && !injections.some(isRestore); i++) await Promise.resolve();
    const refresh = ui.refreshUserControlUi(17); // navigation during resuming
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    releaseRestore();
    const [{ response }] = await Promise.all([message, refresh]);
    executeScriptImpl = real;
    expect(response).toMatchObject({ success: true, phase: 'agent' });
    expect(state.userControlFor(17)).toBeNull();
    expect(injections.filter(isRestore)).toHaveLength(1);
    expect(configureArgs().at(-1)).toMatchObject({ phase: 'agent' });
    expect(configureArgs().at(-1).token).not.toBe(token);
  });

  it('M6: a frame whose configure result is missing is not recorded as trusted UI', async () => {
    const real = executeScriptImpl;
    executeScriptImpl = (opts) => (typeof opts.func === 'function' && opts.func.toString().includes('__bcUserControl')
      ? Promise.resolve([{ frameId: 0, documentId: 'doc-0', result: undefined }])
      : real(opts));
    const accepted = await ui.installUserControlUi(18, { sessionId: 's1', agentName: 'Vitest', taskId: null });
    executeScriptImpl = real;
    expect(accepted).toBe(false);
  });

  it('M7: context updates do not clobber a recorded taskId, and derivation does not cross-attribute the agent name', async () => {
    await installAgentUi(19);
    await ui.updateUserControlContext(19, { sessionId: 's1', agentName: null, taskId: 'task-1' });
    await ui.updateUserControlContext(19, { sessionId: 's1', agentName: null, taskId: null });
    expect(ui.userControlUiFor(19)?.context).toMatchObject({ agentName: 'Vitest', taskId: 'task-1' });
    expect(ui.deriveShieldContext({ sessionId: 's2' }, { sessionId: 's1', agentName: 'Other' }, []))
      .toMatchObject({ sessionId: 's2', agentName: null });
    expect(ui.deriveShieldContext({ sessionId: 's1' }, { sessionId: 's1', agentName: 'Vitest' }, []))
      .toMatchObject({ sessionId: 's1', agentName: 'Vitest' });
  });
});
