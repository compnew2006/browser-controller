import { beforeEach, describe, expect, it } from 'vitest';
import { installFakePage, type FakeDocument, type FakeElement } from './helpers/fake-dom.js';
import { installFakeCursor, type FakeCursorNode } from './helpers/fake-cursor.js';

const { PAGE_DOM_INSTALL, PAGE_DOM_VERSION } = await import('../extension/lib/page-dom.js');

let doc: FakeDocument;
let cursorNodes: FakeCursorNode[];

beforeEach(() => {
  doc = installFakePage();
  cursorNodes = installFakeCursor(doc).nodes;
  // The real document answers with every element, the ones outside <body>
  // included: the cursor lives on the document element, so a fake that only
  // searched the body would never see it.
  const wide = (sel: string) => doc.documentElement.selfAndDescendants().filter((e) => e.matches(sel));
  (doc as any).querySelectorAll = wide;
  (doc as any).querySelector = (sel: string) => wide(sel)[0] ?? null;
  PAGE_DOM_INSTALL(PAGE_DOM_VERSION);
});

const D = () => (globalThis as any).__bcDom;

/** The cursor the page injected: the element it appended to the document element. */
function cursorElement(): FakeCursorNode {
  const last = doc.documentElement.children.at(-1) as FakeCursorNode;
  expect(last).toBeTruthy();
  return last;
}

/** What an outside agent reads: every element that carries an id, and where it is. */
function rawIdFingerprint(): string[] {
  return doc.documentElement.selfAndDescendants()
    .filter((el) => el.id)
    .map((el) => `${el.id}@${JSON.stringify(el.getBoundingClientRect())}`);
}

/** The same list without the extension's own elements: the neutral fingerprint. */
function neutralIdFingerprint(): string[] {
  return doc.documentElement.selfAndDescendants()
    .filter((el) => el.id && !D().isExtensionNode(el))
    .map((el) => `${el.id}@${JSON.stringify(el.getBoundingClientRect())}`);
}

describe('the page\'s [id] fingerprint (spec 012, T4)', () => {
  it('the injected cursor leaves the page\'s [id] fingerprint alone', () => {
    // The page's own content: one element with an id.
    doc.body.append(doc.el('button', { id: 'go' }, 'Go'));
    D().cursor(20, 30);
    expect(cursorNodes.length).toBeGreaterThan(0);
    expect(cursorElement()).toBeTruthy();
    // An outside agent reads `document.querySelectorAll('[id]')` and compares the
    // rectangles: the cursor must not be in that space at all, or its movement
    // reads as a page change (spec 012, FR-004 / SC-004).
    expect(rawIdFingerprint()).toEqual(neutralIdFingerprint());
  });

  it('the cursor keeps no id of its own', () => {
    doc.body.append(doc.el('button', { id: 'go' }, 'Go'));
    D().cursor(20, 30);
    const cursor = cursorElement();
    expect(cursor.id).toBe('');
    expect(doc.documentElement.selfAndDescendants().filter((el) => el.id)).toHaveLength(1);
  });

  it('a page element keeps its id and its place', () => {
    const button = doc.el('button', { id: 'go' }, 'Go');
    doc.body.append(button);
    const before = JSON.stringify(button.getBoundingClientRect());
    D().cursor(20, 30);
    expect(button.id).toBe('go');
    expect(JSON.stringify(button.getBoundingClientRect())).toBe(before);
    expect(doc.getElementById('go')).toBe(button);
  });
});

describe('the exclusion of the injected elements (spec 012, T4)', () => {
  it('the cursor is not page content: it is not found by text', () => {
    doc.body.append(doc.el('button', { id: 'go' }, 'Go'));
    D().cursor(20, 30);
    const cursor = cursorElement();
    cursor.setAttribute('aria-label', 'agent pointer');
    // The page can read its own button ...
    expect(D().byText('go').map((el: FakeElement) => el.id)).toEqual(['go']);
    // ... but not the pointer the extension injected.
    expect(D().byText('agent pointer')).toEqual([]);
    expect(D().isExtensionNode(cursor)).toBe(true);
  });

  it('text inside an extension-marked element is not page text', () => {
    // The cursor is injected outside the body, but nothing keeps it there
    // forever: the filter that skips the extension's own text must follow the
    // marker, not the place.
    const marked = doc.el('div', { 'data-bc-cursor': '1' }, 'pointer tip');
    doc.body.append(marked);
    expect(D().flatText(doc.body)).not.toContain('pointer tip');
  });

  it('the lock shield keeps its id and stays excluded', () => {
    const shield = doc.el('div', { id: '__bc-lock-shield' });
    doc.body.append(shield);
    expect(D().isExtensionNode(shield)).toBe(true);
    expect(shield.id).toBe('__bc-lock-shield');
  });

  it('the extension\'s own attributes mark the cursor, and only the cursor', () => {
    // The upload marker sits on a real page element (the file input the agent
    // fills), and the print guard writes its flag on <html>. Neither is the
    // extension's own element: excluding them would hide real page content.
    const input = doc.el('input', { type: 'file', id: 'upload', 'data-bc-upload': 'token-1' });
    doc.body.append(input);
    (doc.documentElement as any).setAttribute('data-bc-print', 'window.print');
    expect(D().isExtensionNode(input)).toBe(false);
    expect(D().isExtensionNode(doc.documentElement as any)).toBe(false);
  });

  it('a cursor inside a shadow root does not leak into the page', () => {
    doc.body.append(doc.el('button', { id: 'go' }, 'Go'));
    D().cursor(20, 30);
    const cursor = cursorElement();
    // The cursor moves into a shadow root whose host is ordinary page content:
    // the marker on the cursor itself decides, not the host.
    const host = doc.el('div', { id: 'host' });
    doc.body.append(host);
    const shadow = host.attachShadow();
    (cursor as any).parentNode = shadow;
    (cursor as any).parentElement = null;
    shadow.append(cursor as any);
    expect(D().isExtensionNode(cursor)).toBe(true);
  });

  it('I3: the user-control host outside the shield is excluded wherever it lives', () => {
    // If the page removes the shield, the notch host is re-appended to <html>:
    // snapshot/find/text must still not read the pill/notch (Law 5), and its
    // closed shadow root must not be opened for the agent.
    const host = doc.el('bc-user-control', { 'data-bc-user-control': '1' });
    (host as any).__bcUserControlHost = true;
    const shadow = host.attachShadow();
    const inner = doc.el('span', {}, 'You are controlling this tab Done');
    shadow.append(inner);
    doc.body.append(host);
    expect(D().isExtensionNode(host)).toBe(true);
    expect(D().isExtensionNode(inner)).toBe(true);
    expect(D().shadowOf(host)).toBeNull();
    expect(D().flatText(doc.body)).not.toContain('You are controlling');
    expect(D().byText('You are controlling this tab Done')).toEqual([]);
    // Hit-testing is transparent to it too, like the cursor.
    const button = doc.el('button', { id: 'go' }, 'Go');
    doc.body.append(button);
    (host as any).closest = (sel: string) => (sel.split(',').some((part) => {
      try { return host.matches(part.trim()); } catch { return false; }
    }) ? host : null);
    (doc as any).elementsFromPoint = () => [host, button];
    expect(D().elementAt(20, 30)).toBe(button);
  });

  it('the shield\'s own label is not page content either', () => {
    // The badge is a child of the shield: the walk climbs to the parent, and
    // the parent's id decides. Without that hop the badge would read as page
    // content and turn up in `find`.
    const shield = doc.el('div', { id: '__bc-lock-shield' }, doc.el('div', { class: '__bc-shield-label' }, 'browser_click'));
    doc.body.append(shield);
    const badge = shield.children[0];
    expect(D().isExtensionNode(badge)).toBe(true);
    expect(D().byText('browser_click')).toEqual([]);
  });

  it('the cursor is transparent to hit-testing', () => {
    // The pointer paints over the page: a click must be judged against the
    // page underneath, never against the extension's own arrow.
    const button = doc.el('button', { id: 'go' }, 'Go');
    doc.body.append(button);
    D().cursor(20, 30);
    const arrow = cursorElement().lastChild as unknown as FakeElement;
    (doc as any).elementsFromPoint = () => [arrow, button];
    expect(D().elementAt(20, 30)).toBe(button);
  });

  it('an element inside a shadow root reaches its host and does not leak', () => {
    // The host decides for the whole shadow tree: the walk climbs to the host
    // through `parentNode.host`, so an unmarked element under the extension's
    // own node is the extension's too. Without that step the element would
    // read as page content.
    D().cursor(20, 30);
    const cursor = cursorElement();
    const shadow = (cursor as any).attachShadow();
    const inner = doc.el('span', {}, 'inner');
    shadow.append(inner);
    expect(inner.parentElement).toBe(null);
    expect(D().isExtensionNode(inner)).toBe(true);
  });
});
