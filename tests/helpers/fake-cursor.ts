import type { FakeDocument } from './fake-dom.js';

/**
 * The agent cursor, as the fake page has to hold it for the cursor code
 * (extension/lib/page-dom.js) to work: the page creates the element, looks it
 * up by its id, animates it and moves it. The fake page has no such element,
 * so without this every cursor call returns 0 and the glide never happens —
 * a test that wants the glide has to ask for it here.
 *
 * The cursor node is not a FakeElement: the page assigns its `id` (a
 * FakeElement's id comes from its attributes and cannot be assigned), and it
 * needs `style`, `animate` and `getAnimations`, which the fake page has not.
 */
class FakeCursorNode {
  id = '';
  style: Record<string, string> = {};
  children: FakeCursorNode[] = [];
  /** Where the cursor is now: the page glides from this point to the next one. */
  __bcPos?: { x: number; y: number };
  __bcIdle?: ReturnType<typeof setTimeout>;

  setAttribute() {}
  appendChild(child: FakeCursorNode) { this.children.push(child); return child; }
  insertBefore(child: FakeCursorNode) { this.children.unshift(child); }
  get lastChild() { return this.children.at(-1); }
  get lastElementChild() { return this.lastChild; }
  animate() { return { onfinish: null } as { onfinish: null }; }
  getAnimations() { return []; }
}

/**
 * Let the fake document hold the agent cursor: `document.createElement` and
 * `createElementNS` make cursor nodes, `getElementById` finds them, and the
 * root can append one (the page puts the cursor in the document element).
 */
export function installFakeCursor(doc: FakeDocument) {
  const root = doc.documentElement as any;
  const nodes: FakeCursorNode[] = [];
  const make = () => { const node = new FakeCursorNode(); nodes.push(node); return node; };
  (doc as any).createElement = make;
  (doc as any).createElementNS = make;
  (doc as any).getElementById = (id: string) => nodes.find((n) => n.id === id) ?? doc.querySelector(`#${id}`);
  root.appendChild = (child: FakeCursorNode) => { nodes.push(child); root.children.push(child); return child; };
  Object.defineProperty(root, 'lastElementChild', {
    configurable: true,
    get() { return root.children.at(-1); },
  });
  return { nodes };
}

/** The page's visibility: the fake page is visible unless a test says otherwise. */
export function setVisibility(doc: FakeDocument, state: 'visible' | 'hidden') {
  (doc as any).visibilityState = state;
}
