import { beforeEach, describe, expect, it } from 'vitest';
import { installFakePage, type FakeDocument, type FakeElement } from './helpers/fake-dom.js';

// chrome mock: executeScript runs the page function in-process against the fake page.
(globalThis as any).chrome = {
  tabs: { get: async (id: number) => ({ id, url: 'https://example.test/page', windowId: 1 }), query: async () => [], onRemoved: { addListener: () => {} } },
  scripting: { executeScript: async (o: { func: (...a: any[]) => unknown; args?: unknown[] }) => [{ result: await o.func(...(o.args ?? [])) }] },
  storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}), set: async () => {} } },
  debugger: { attach: async () => { throw new Error('no debugger in tests'); }, detach: async () => {}, sendCommand: async () => ({}), onDetach: { addListener: () => {} } },
};

const { PAGE_DOM_INSTALL, PAGE_DOM_VERSION } = await import('../extension/lib/page-dom.js');
const { handleSnapshot, handleGetPageText } = await import('../extension/handlers/inspection.js');
const { fallbackByTab } = await import('../extension/lib/state.js');
const { parseTarget } = await import('../extension/lib/target.js');

let doc: FakeDocument;
const D = () => (globalThis as any).__bcDom;

/** The line that marks the cut between the head and the tail of a tree that did not fit. */
const MIDDLE = /^… middle omitted \(\d+ chars\): the lines above and below are not contiguous$/u;
/** The line that ends a cut tree: the chars that are not shown. */
const TRAILING = /^… truncated \(\d+ more chars\): narrow with query or target$/u;

/** Depth-first element walk of the body, the way document.createTreeWalker yields it. */
function bodyWalker(root: FakeElement) {
  const nodes: FakeElement[] = [];
  const visit = (n: FakeElement) => { for (const c of n.children) { nodes.push(c); visit(c); } };
  visit(root);
  let i = 0;
  return { nextNode: () => nodes[i++] ?? null };
}

function install() {
  doc = installFakePage();
  (globalThis as any).NodeFilter = { SHOW_ELEMENT: 1 };
  (doc as any).createTreeWalker = () => bodyWalker(doc.body);
  fallbackByTab.clear();
  PAGE_DOM_INSTALL(PAGE_DOM_VERSION);
}

/** A page of `count` buttons, each one line long and long enough to overflow a small budget. */
function conversation(count: number) {
  for (let i = 0; i < count; i++) doc.body.append(doc.el('button', {}, `Message ${i} ${'x'.repeat(30)}`));
}

describe('browser_snapshot: a tree that does not fit the budget', () => {
  beforeEach(install);

  it('keeps the head and the tail, and marks the gap between them', async () => {
    conversation(9);
    const res = await handleSnapshot({ tabId: 1, maxChars: 300 });
    expect(res.truncated).toBe(true);
    const lines = res.text.split('\n');
    const marker = lines.findIndex((line) => MIDDLE.test(line));
    expect(marker).toBeGreaterThan(0);
    const head = lines.slice(1, marker);
    const tail = lines.slice(marker + 1, -1);
    // The head keeps the earliest lines, the tail the latest ones; the middle is gone.
    const headNumbers = head.map((line) => Number(/Message (\d+)/.exec(line)?.[1]));
    const tailNumbers = tail.map((line) => Number(/Message (\d+)/.exec(line)?.[1]));
    expect(headNumbers[0]).toBe(0);
    expect(tailNumbers.at(-1)).toBe(8);
    expect(headNumbers).toEqual([...headNumbers].sort((a, b) => a - b));
    expect(tailNumbers).toEqual([...tailNumbers].sort((a, b) => a - b));
    // The two halves do not touch: the lines between them are the gap the marker names.
    expect(tailNumbers[0]).toBeGreaterThan(headNumbers.at(-1)! + 1);
    // The trailing marker is still the last line, and it is the only truncation marker there.
    expect(lines.at(-1)).toMatch(TRAILING);
    expect(lines.filter((line) => TRAILING.test(line))).toHaveLength(1);
  });

  it('counts the chars the gap hides in the trailing marker', async () => {
    conversation(9);
    const cut = await handleSnapshot({ tabId: 1, maxChars: 300 });
    const whole = await handleSnapshot({ tabId: 1, maxChars: 50_000 });
    const cutLines = cut.text.split('\n');
    const marker = cutLines.findIndex((line) => MIDDLE.test(line));
    const head = cutLines.slice(1, marker);
    const tail = cutLines.slice(marker + 1, -1);
    const wholeLines = whole.text.split('\n').slice(1);
    // The gap is what the whole tree has and the cut tree does not show.
    const gap = wholeLines.slice(head.length, wholeLines.length - tail.length);
    expect(gap).toHaveLength(wholeLines.length - head.length - tail.length);
    const hidden = gap.reduce((sum, line) => sum + line.length + 1, 0);
    expect(cutLines.at(-1)).toBe(`… truncated (${hidden} more chars): narrow with query or target`);
  });

  it('a ref from the tail resolves, and carries its re-find descriptor', async () => {
    conversation(9);
    const res = await handleSnapshot({ tabId: 1, maxChars: 300 });
    const tailRef = res.refs[res.refs.length - 1].ref as string;
    const resolved = D().resolveTarget(parseTarget(tailRef));
    expect(resolved).toMatchObject({ via: 'ref' });
    expect((resolved as any).el.textContent).toContain('Message 8');
    expect(fallbackByTab.get(1)?.get(tailRef)).toBeTruthy();
  });

  it('a tail element that is one of several look-alikes keeps its row context', async () => {
    for (let i = 0; i < 6; i++) {
      doc.body.append(doc.el('div', { role: 'row' }, doc.el('span', {}, `Row ${i}`), doc.el('button', {}, 'Edit')));
    }
    const res = await handleSnapshot({ tabId: 1, maxChars: 300 });
    expect(res.truncated).toBe(true);
    const edits = res.text.split('\n').filter((line) => line.includes('"Edit"'));
    expect(edits.length).toBeGreaterThan(0);
    expect(edits.at(-1)).toContain('context="Row 5"');
  });

  it('a query that narrows the tree is printed whole', async () => {
    conversation(9);
    const res = await handleSnapshot({ tabId: 1, query: 'Message 8' });
    expect(res.truncated).toBe(false);
    expect(res.text).not.toMatch(MIDDLE);
    expect(res.text).toContain('Message 8');
  });

  it('a target subtree is printed whole when it fits', async () => {
    const first = doc.el('button', {}, 'Save');
    doc.body.append(first, doc.el('button', {}, 'Cancel'));
    const res = await handleSnapshot({ tabId: 1, target: 'text=Save' });
    expect(res.truncated).toBe(false);
    expect(res.text).not.toMatch(MIDDLE);
    expect(res.text).toContain('button "Save"');
  });
});

describe('browser_snapshot: a tree that fits the budget', () => {
  beforeEach(install);

  it('is printed whole, with no marker', async () => {
    doc.body.append(doc.el('button', {}, 'Save'), doc.el('button', {}, 'Cancel'));
    const res = await handleSnapshot({ tabId: 1 });
    expect(res.truncated).toBe(false);
    expect(res.text).toBe([
      'page: Fixture — https://example.test/page',
      'button "Save" [e1]',
      'button "Cancel" [e2]',
    ].join('\n'));
    expect(res.text).not.toMatch(/…/);
  });
});

describe('browser_text: its own truncation contract', () => {
  beforeEach(install);

  it('counts the chars it leaves out and says nothing about a middle', async () => {
    doc.body.append(doc.el('p', {}, 'Intro paragraph of the page'));
    const res = await handleGetPageText({ tabId: 1, maxChars: 5 });
    expect(res.truncated).toBe(true);
    expect(res.text.startsWith('Intro')).toBe(true);
    expect(res.text).toMatch(/\n… truncated \(\d+ more chars\)$/);
    expect(res.text).not.toContain('middle omitted');
    expect(res.length).toBe('Intro paragraph of the page'.length);
  });
});
