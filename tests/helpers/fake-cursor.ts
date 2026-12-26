import { FakeElement, type FakeDocument } from './fake-dom.js';

/**
 * The selectors the page runtime uses to recognise its own overlays:
 * `[id^="__bc-"]` and `[data-bc-cursor]`, in a comma list. The fake DOM's own
 * `matches` knows neither `^=` nor a comma list, so the cursor node answers
 * `closest` on its own.
 */
export function matchesOverlaySelector(el: FakeElement, sel: string): boolean {
  return sel.split(',').some((part) => {
    const s = part.trim();
    const attr = /^\[([\w-]+)(\^=|=)?["']?([^"'\]]*)["']?\]$/.exec(s);
    if (attr) {
      const [, name, op, value] = attr;
      const have = el.getAttribute(name);
      if (have == null) return false;
      if (!op) return true;
      return op === '^=' ? have.startsWith(value) : have === value;
    }
    if (s.startsWith('#')) return el.id === s.slice(1);
    return false;
  });
}

/**
 * The agent cursor, as the fake page has to hold it for the cursor code
 * (extension/lib/page-dom.js) to work: the page creates the element, looks it
 * up, animates it and moves it. The fake page has no such element, so without
 * this every cursor call returns 0 and the glide never happens — a test that
 * wants the glide has to ask for it here.
 *
 * The cursor node is a real element of the fake tree: the page appends it to
 * the document element, so a test can see what the extension does to the
 * page's own [id] space (spec 012, T4). Its id comes from its attributes and
 * it keeps the attributes the page sets on it, so the page can look it up
 * either by id or by attribute.
 */
export class FakeCursorNode extends FakeElement {
  /** The page writes the cursor's style as an object, not as a style attribute. */
  style: Record<string, string> = {};
  animations: Array<{ frames: Keyframe[]; options: KeyframeAnimationOptions }> = [];
  /** Where the cursor is now: the page glides from this point to the next one. */
  __bcPos?: { x: number; y: number };
  __bcIdle?: ReturnType<typeof setTimeout>;

  constructor(doc: FakeDocument) {
    super(doc, 'DIV');
  }

  override get id(): string { return this.attrs.get('id') ?? ''; }
  override set id(value: string) { this.attrs.set('id', value); }

  animate(frames: Keyframe[], options: KeyframeAnimationOptions) {
    this.animations.push({ frames, options });
    return { onfinish: null } as unknown as { onfinish: null };
  }
  getAnimations() { return []; }
  get lastChild() { return this.childNodes.at(-1); }
  get lastElementChild() { return this.lastChild; }
  /** The closest ancestor (or the node itself) that matches the overlay selectors. */
  closest(sel: string): FakeCursorNode | null {
    // Like the real DOM, `closest` does not cross a shadow boundary.
    let cur: FakeElement | null = this;
    while (cur) {
      if (matchesOverlaySelector(cur, sel)) return cur as FakeCursorNode;
      cur = cur.parentElement;
    }
    return null;
  }
  appendChild(child: FakeElement) {
    child.parentNode = this;
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: FakeElement, before?: FakeElement) {
    const at = before ? this.childNodes.indexOf(before) : 0;
    child.parentNode = this;
    child.parentElement = this;
    this.childNodes.splice(at < 0 ? 0 : at, 0, child);
    return child;
  }
}

/**
 * Let the fake document hold the agent cursor: `document.createElement` and
 * `createElementNS` make cursor nodes, the page finds them by id or by
 * attribute, and the root can append one (the page puts the cursor in the
 * document element).
 */
export function installFakeCursor(doc: FakeDocument) {
  const root = doc.documentElement as any;
  const nodes: FakeCursorNode[] = [];
  const make = () => { const node = new FakeCursorNode(doc); nodes.push(node); return node; };
  (doc as any).createElement = make;
  (doc as any).createElementNS = make;
  (doc as any).getElementById = (id: string) => nodes.find((n) => n.id === id) ?? doc.querySelector(`#${id}`);
  const baseQuery = (doc as any).querySelector.bind(doc);
  (doc as any).querySelector = (sel: string) => {
    // The page may look the cursor up by the attribute that marks it.
    const attr = /^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(sel.trim());
    if (attr) {
      const [, name, value] = attr;
      const hit = nodes.find((n) => n.hasAttribute(name) && (value === undefined || n.getAttribute(name) === value));
      if (hit) return hit;
    }
    return baseQuery(sel);
  };
  root.appendChild = (child: FakeCursorNode) => {
    child.parentNode = root;
    child.parentElement = root;
    root.childNodes.push(child);
    return child;
  };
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
