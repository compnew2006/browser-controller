/**
 * Trusted input over CDP (Input.dispatchMouseEvent / Input.dispatchKeyEvent).
 *
 * Synthetic DOM events (el.dispatchEvent) are isTrusted:false, never move real
 * focus, never run default actions (Tab focus traversal, Enter form submit,
 * autocomplete menus) and never fire focus/blur while the window is in the
 * background. Legacy grids and lookup widgets depend on all of that, so the
 * write tools now drive the page the way a user does, like Claude in Chrome.
 * There is no synthetic fallback: when the debugger cannot attach, input fails
 * with DEBUGGER_UNAVAILABLE (requireSender).
 */
import { ensureCdp, ensureViewport, hasCdp, getOpenDialog, subscribeCdpEvents, holdFileChooser } from './cdp-session.js';
import { safeExec, execDom, getFallback, wedgedError } from './page-exec.js';
import { wedgedTabs } from './state.js';
import { agentCursorEnabled, dispatchAgentInput } from './overlay.js';
import { parseTarget } from './target.js';
import { refErrorMessage } from './ref-errors.js';
import { sleep } from './timing.js';
import { untilStill, stablePlace } from './aim-stability.js';
import { releaseShield, inputBlockedError } from './input-outcome.js';
import { printGuard } from './print-guard.js';

export { modifierBits, keyDefinition, cdpKeyPress } from './keys.js';
export { releaseShield, inputBlockedError };

/** The CDP `buttons` bitmask of one mouse button (left=1, right=2, middle=4). */
export const buttonMask = (button) => ({ left: 1, right: 2, middle: 4 })[button] ?? 0;

// A human-scale gesture: canvas apps that forward the pointer to another
// machine (Google Remote Desktop) track it by its move stream and sample the
// button state on their own frame clock. One teleporting move, a press and a
// release inside ~16 ms is not a gesture they ever see from a person, and the
// press is dropped. Approach in steps, settle, then hold the button down.
export const PRESS_HOLD_MS = 70;
export const APPROACH_STEPS = [[-28, -18], [-14, -9], [-5, -3], [0, 0]];
export const APPROACH_STEP_MS = 16;

export async function cdpClickAt(send, x, y, { button = 'left', clickCount = 1, modifiers = 0 } = {}) {
  // Every dispatch carries the `buttons` bitmask of what is held: CDP defaults
  // it to 0, so a press without it is pointerdown with buttons: 0 — nothing
  // held — which canvas apps reading event.buttons (Remote Desktop) ignore.
  for (const [dx, dy] of APPROACH_STEPS) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + dx, y: y + dy, buttons: 0, modifiers });
    await sleep(APPROACH_STEP_MS);
  }
  for (let n = 1; n <= clickCount; n++) {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: buttonMask(button), clickCount: n, modifiers });
    await sleep(PRESS_HOLD_MS);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: n, modifiers });
  }
}

/**
 * Page-side: resolve `target` (the parsed lib/target.js object) through the shared DOM
 * runtime (D.resolveTarget), scroll it into view when it is not in full view, optionally
 * focus/select it, and return its centre in TOP-level viewport coordinates (what CDP expects).
 * A point `target` is returned as it is: no scroll, no focus, no element checks.
 * The legacy input window is used only when the movement lock is off. With
 * `cursor` ({ effect, count }) the agent cursor glides to the resolved centre.
 * Kept self-contained: it is serialized into the page by chrome.scripting.
 */
function pageLocate(fb, mode, cursor, check, target, expect) {
  // `fb` is the snapshot's fallback descriptor of a ref target (lib/state.js fallbacks).
  const D = globalThis.__bcDom;
  // An older runtime (installed before an extension update) has no cursor, clickTarget or resolveTarget.
  if (!D || !D.clickTarget || (cursor && !D.cursor) || (target && !D.resolveTarget) || (expect && !D.safetyFingerprint) || !D.deepActiveElement) return { __needDom: true };
  // A press watch is this measurement's own (watchPress below): an earlier call's is dropped.
  if (globalThis.__bcPressWatch) { globalThis.__bcPressWatch.off(); globalThis.__bcPressWatch = null; }
  let el = null;
  let via = 'ref';
  let viewPoint = null;
  if (target) {
    const r = D.resolveTarget(target, fb);
    if (r.error) return { success: false, error: r.error, url: location.href, ...(r.issued !== undefined ? { issued: r.issued } : {}), ...(r.earlier ? { earlier: true } : {}) };
    el = r.el || null;
    via = r.via;
    viewPoint = r.point || null;
  }
  // The element the keyboard reaches (one walk shared with the safety classifier).
  const deepActive = () => D.deepActiveElement();
  // Inputs that take no typed text (the rest are text-like, and readonly applies to them).
  const NON_TEXT_INPUTS = ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color', 'hidden'];
  // Modes whose input is keys: browser_type and the text fields of browser_fill.
  const keyed = mode === 'keys' || mode === 'edit' || mode === 'active' || mode === 'focused' || mode === 'focused-clear';
  if (!el && !viewPoint && (mode === 'active' || mode === 'focused' || mode === 'focused-clear')) {
    el = deepActive();
    via = 'active';
    // Typing without a target needs a real field (text-like input, textarea, contenteditable),
    // not a button, a select or the page body. Keys without text need no field.
    const typable = !!el && (el.isContentEditable || el.tagName === 'TEXTAREA'
      || (el.tagName === 'INPUT' && !NON_TEXT_INPUTS.includes(el.type)));
    if (mode !== 'active' && !typable) {
      return { success: false, error: 'NO_FOCUS' };
    }
    if (mode !== 'active' && readOnlyField(el)) {
      return { success: false, error: `ELEMENT_READONLY: the focused field ${D.describe(el)} is read-only; nothing was typed.` };
    }
  }
  if (!el && !viewPoint) return { success: false, error: 'REF_GONE', url: location.href };
  const activityElementId = typeof el?.id === 'string' ? el.id.trim().slice(0, 160) : '';
  // The element the safety check classified (browser_classify_action): another one here is refused
  // before any scroll, focus or input. The caller words the error (SAFETY_TARGET_CHANGED).
  if (expect && el && D.safetyFingerprint(el) !== expect) return { success: false, error: 'SAFETY_TARGET_CHANGED' };
  // Text into a read-only field changes nothing: refused before anything is sent.
  if (mode === 'edit' && readOnlyField(el)) {
    return { success: false, error: `ELEMENT_READONLY: ${D.describe(el)} is read-only; nothing was typed.` };
  }

  // The agent's trusted input passes the user-input block (see overlay.js).
  if (!window.__bcMouseMovementLockActive) window.__bcAgentInputUntil = Date.now() + 8000;

  if (viewPoint) {
    // A point is aimed at as it is: no scroll, no focus, no element checks. `visible`
    // here means the point is inside the viewport.
    const inView = viewPoint.x >= 0 && viewPoint.y >= 0 && viewPoint.x <= window.innerWidth && viewPoint.y <= window.innerHeight;
    const cursorMs = cursor && inView && D.cursor ? D.cursor(viewPoint.x, viewPoint.y, cursor.effect, cursor.count) : 0;
    if (check === 'click' || check === 'hover') watchInput(null, viewPoint, { press: check === 'click', move: check === 'hover' });
    return {
      success: true,
      x: viewPoint.x, y: viewPoint.y,
      zeroViewport: window.innerWidth === 0 || window.innerHeight === 0,
      visible: inView,
      focused: false,
      needsSelectAll: false,
      hasText: false,
      ...(activityElementId ? { activityElementId } : {}),
      ...(cursorMs ? { cursorMs } : {}),
      via: 'point',
    };
  }

  // Scrolled only when it is not in full view: a scroll runs the page's scroll handlers, and
  // those can move the target itself (a menu that follows the scroll animates away from the
  // point measured here). `scrolled` tells the caller to measure again until it holds still.
  const scrolled = via !== 'active' && !inFullView(D, el);
  if (scrolled) el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
  // A target in a running animation or transition (a dialog that grows into place) is measured until still too.
  const moving = !scrolled && animating(el);
  if (mode === 'focus' || mode === 'clear' || mode === 'focused-clear') {
    if (typeof el.focus === 'function') el.focus();
    if (mode === 'clear' || mode === 'focused-clear') {
      if (el.isContentEditable) {
        const r = el.ownerDocument.createRange();
        r.selectNodeContents(el);
        const s = el.ownerDocument.defaultView.getSelection();
        s.removeAllRanges();
        s.addRange(r);
      } else if (typeof el.select === 'function') {
        el.select();
      }
    }
  }

  const { x, y, rect } = D.centerOf(el);
  const hasValue = 'value' in el && !el.isContentEditable && typeof el.value === 'string';
  // The field the caller aimed at and its value now (read back by lib/input-outcome.js pageRelease).
  window.__bcLocatedEl = el;
  window.__bcLocatedValue = hasValue ? el.value : el.isContentEditable ? el.textContent : null;
  let fullySelected = false;
  try { fullySelected = el.selectionStart === 0 && el.selectionEnd === el.value.length; } catch { /* number/email inputs */ }
  // A click must reach its target: hidden, disabled or covered (lib/page-dom.js
  // clickTarget) is a failure, measured before anything is clicked. A checkbox
  // hidden under its visible <label> is clicked through that label instead.
  let point = { x, y };
  let box = rect;
  let reportVia = via;
  let onLabel = false;
  if (check === 'click') {
    const aim = D.clickTarget(el);
    if (aim.message) return { success: false, error: aim.message, x, y };
    if (aim.via) {
      point = { x: aim.x, y: aim.y };
      box = aim.node.getBoundingClientRect();
      reportVia = aim.via;
      onLabel = aim.via === 'label';
    }
  }
  if (check === 'click' || check === 'hover' || keyed) watchInput(el, point, { press: check === 'click', move: check === 'hover', keys: keyed });
  const isFocused = () => {
    const a = deepActive();
    return a === el || D.composedContains(el, a);
  };
  // Focus for keys (browser_type): a click on these controls does more than focus them (it moves
  // a slider to the click point, toggles a box, opens a picker, presses a button, follows a link),
  // so they take the focus without one.
  if ((mode === 'keys' || mode === 'edit') && !isFocused() && clickActs(el) && typeof el.focus === 'function') el.focus();
  const focused = isFocused();
  // Agent cursor (lib/page-dom.js): glide to the point the real input will hit.
  const cursorMs = cursor && box.width > 0 && box.height > 0 && D.cursor ? D.cursor(point.x, point.y, cursor.effect, cursor.count) : 0;
  const activityLabel = D.activityLabelOf?.(el) || '';
  return {
    success: true,
    x: point.x, y: point.y,
    zeroViewport: window.innerWidth === 0 || window.innerHeight === 0,
    visible: box.width > 0 && box.height > 0,
    focused,
    ...(scrolled ? { scrolled: true } : {}),
    ...(moving ? { moving: true } : {}),
    // clear: a value that select() could not select still needs Ctrl+A.
    needsSelectAll: hasValue && el.value.length > 0 && !fullySelected,
    hasText: hasValue ? el.value.length > 0 : (el.textContent || '').length > 0,
    ...(cursorMs ? { cursorMs } : {}),
    ...(reportVia !== 'ref' ? { via: reportVia } : {}),
    ...(onLabel ? { onLabel: true } : {}),
    ...(activityLabel ? { activityLabel } : {}),
    // Retain only the resolved page element's DOM id; never copy the caller's selector.
    ...(activityElementId ? { activityElementId } : {}),
    // A fallback re-resolution says what it actually hit, so a wrong guess is visible.
    ...(via === 'fallback' ? { target: { role: D.roleOf(el), name: D.nameOf(el).slice(0, 60) } } : {}),
  };

  /**
   * Is `el` wholly inside the viewport (its own frame's and the top one), with nothing over its
   * centre? A box larger than the viewport counts when its centre is inside. An element clipped
   * by a scroll box, or under a sticky header, is not in full view.
   */
  function inFullView(dom, node) {
    const r = node.getBoundingClientRect();
    const own = (node.ownerDocument && node.ownerDocument.defaultView) || window;
    const c = dom.centerOf(node);
    const fits = (lo, size, max) => (size <= max ? lo >= 0 && lo + size <= max : lo + size / 2 >= 0 && lo + size / 2 <= max);
    if (!fits(r.left, r.width, own.innerWidth) || !fits(r.top, r.height, own.innerHeight)) return false;
    if (!fits(c.x - r.width / 2, r.width, window.innerWidth) || !fits(c.y - r.height / 2, r.height, window.innerHeight)) return false;
    let hit = null;
    try { hit = dom.elementAt(c.x, c.y); } catch { return false; }
    return !!hit && (hit === node || dom.composedContains(node, hit) || dom.labelsOf(node).some((l) => dom.composedContains(l, hit)));
  }

  /** Does a CSS animation or transition run on `node` or on an element around it? */
  function animating(node) {
    let running;
    try { running = typeof node.ownerDocument.getAnimations === 'function' ? node.ownerDocument.getAnimations() : []; } catch { return false; }
    return running.some((a) => {
      const t = a.playState === 'running' && a.effect && a.effect.target;
      return !!t && (t === node || D.composedContains(t, node));
    });
  }

  /** Controls whose click does more than focus them. */
  function clickActs(node) {
    const type = String(node.type || '').toLowerCase();
    if (node.tagName === 'INPUT') return ['checkbox', 'radio', 'range', 'color', 'file', 'submit', 'reset', 'button', 'image'].includes(type);
    return ['BUTTON', 'SELECT', 'SUMMARY'].includes(node.tagName) || (node.tagName === 'A' && node.hasAttribute('href'));
  }

  /** A text field that takes no typing: readonly applies to textareas and text-like inputs only. */
  function readOnlyField(node) {
    if (!node || node.readOnly !== true) return false;
    return node.tagName === 'TEXTAREA' || (node.tagName === 'INPUT' && !NON_TEXT_INPUTS.includes(String(node.type || 'text').toLowerCase()));
  }

  /**
   * Record the trusted input this measurement is for as the page gets it (pageRelease reads
   * it): whether any of it arrived (a Chrome dialog over the tab, such as a password-breach
   * warning, takes all of it), and what a press landed on (the target can still move between
   * this measurement and the click). Watched in the top window and the target's own frame.
   * Input that goes into a cross-origin frame or a plugin never reaches them: `blind`, not judged.
   */
  function watchInput(node, at, { press = false, move = false, keys = false }) {
    const opaque = (n) => !!n && ['IFRAME', 'FRAME', 'EMBED', 'OBJECT'].includes(n.tagName);
    let under = null;
    try { under = at ? D.elementAt(at.x, at.y) : null; } catch { /* detached mid-hit-test */ }
    const doc = (node || under || document).ownerDocument || document;
    const wins = [window, doc.defaultView]
      .filter((w, i, all) => w && typeof w.addEventListener === 'function' && all.indexOf(w) === i);
    const groups = { press: ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'], move: ['pointermove', 'mousemove', 'pointerover', 'mouseover'], keys: ['keydown', 'keyup'] };
    const watched = Object.keys(groups).filter((g) => ({ press, move, keys })[g]);
    const types = watched.flatMap((g) => groups[g]);
    const watch = {
      el: node, hoverEl: node || under, hit: null, watched, seen: new Set(),
      blind: wins.length === 0 || opaque(node) || opaque(under) || (keys && !press && opaque(node || deepActive())),
      off: () => {},
    };
    const record = (e) => {
      if (!e.isTrusted) return;
      watch.seen.add(watched.find((g) => groups[g].includes(e.type)));
      if (press && !watch.hit && (e.type === 'pointerdown' || e.type === 'mousedown')) watch.hit = (e.composedPath && e.composedPath()[0]) || e.target;
    };
    for (const w of wins) for (const t of types) w.addEventListener(t, record, true);
    watch.off = () => { for (const w of wins) for (const t of types) w.removeEventListener(t, record, true); };
    globalThis.__bcPressWatch = watch;
  }
}

/**
 * Page-side: what is at a top-level viewport point (pierces shadow roots and
 * same-origin frames), retain the legacy input window when the movement lock
 * is off, and glide the agent cursor there.
 */
function pagePointInfo(x, y, effect, count) {
  const D = globalThis.__bcDom;
  if (!D || (effect && !D.cursor)) return { __needDom: true };
  if (!window.__bcMouseMovementLockActive) window.__bcAgentInputUntil = Date.now() + 8000;
  const inView = x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight;
  const cursorMs = effect && D.cursor ? D.cursor(x, y, effect, count) : 0;
  const el = D.elementAt(x, y);
  if (!el) return { inView, cursorMs };
  // Report the control that owns the point (e.g. the <button> around an <svg>).
  let owner = el;
  for (let cur = el, i = 0; cur && i < 6; i++) {
    if (D.isInteractive(cur)) { owner = cur; break; }
    let r = null;
    try { r = cur.getRootNode(); } catch {}
    cur = cur.parentElement || (r && r.host) || null;
  }
  const name = D.nameOf(owner).slice(0, 60);
  return { inView, cursorMs, hit: { role: D.roleOf(owner), ...(name ? { name } : {}), tag: owner.tagName.toLowerCase() } };
}

/**
 * Describe the element at (x, y), let trusted input through the shield, and —
 * when the agent cursor is switched on — glide it there (`effect`: 'move' |
 * 'click', see lib/page-dom.js), resolving once it has arrived so the real
 * input lands under it.
 */
export async function pointInfo(tabId, x, y, effect = 'move', count = 1) {
  const cursor = (await agentCursorEnabled(tabId)) ? effect : null;
  let info = {};
  try { info = (await execDom(tabId, pagePointInfo, [x, y, cursor, count])) || {}; } catch { /* protected page: input still works */ }
  if (info.cursorMs > 0) await sleep(info.cursorMs);
  return info;
}

/**
 * What a `target` locator aims at: the parsed locator and, for a ref, its snapshot
 * fallback (the descriptor the page re-finds a re-rendered element with). Throws
 * INVALID_ARGUMENT for a blank target.
 */
export function targetAim(tabId, target) {
  const parsed = parseTarget(target);
  return { parsed, fb: parsed.kind === 'ref' ? getFallback(tabId, parsed.ref) : null };
}

/**
 * A ref miss on the target path is worded here. The page says whether the ref was
 * ever issued (`issued`); without that, the extension's own record decides
 * (fallbackByTab). Either way it goes through refErrorMessage, as every ref tool does.
 */
export function wordTargetRefMiss(tabId, parsed, loc) {
  if (!parsed || parsed.kind !== 'ref' || loc?.error !== 'REF_GONE') return loc;
  const known = loc.issued !== undefined ? loc.issued : getFallback(tabId, parsed.ref);
  return { ...loc, error: refErrorMessage(parsed.ref, known, !!loc.earlier) };
}

/** The refusal when the element at dispatch time is not the one the safety check classified. No input was sent. */
export function targetChangedError() {
  return new Error('SAFETY_TARGET_CHANGED: the target changed after the safety check; no input was sent. Review the page and try again.');
}

/**
 * The one fingerprint a click or type call must still find, from the wire field `expectFingerprints`
 * (set by the server after its safety check). No array, or an empty one (a point or drag, which the
 * classifier does not probe), means nothing to compare. More than one entry cannot match one element.
 */
export function expectedFingerprint(expectFingerprints) {
  if (!Array.isArray(expectFingerprints) || expectFingerprints.length === 0) return null;
  if (expectFingerprints.length !== 1 || typeof expectFingerprints[0] !== 'string') throw targetChangedError();
  return expectFingerprints[0];
}

/**
 * Locate the element (or point) a tool acts on: `target` is the shared locator contract
 * (contract principle 2). Without one, `mode` decides (the active or focused element).
 * Throws INVALID_ARGUMENT for a blank target.
 */
export async function locateTarget(tabId, { target, mode = 'none', cursor = null, check = null, expect = null }) {
  const parsed = target == null ? null : parseTarget(target);
  // A ref on the target path keeps its snapshot fallback (the re-render re-find the ref path always had).
  const aimFb = parsed?.kind === 'ref' ? getFallback(tabId, parsed.ref) : null;
  const run = async (cur) => {
    const res = await execDom(tabId, pageLocate, [aimFb, mode, cur, check, parsed, expect]);
    if (res?.error === 'SAFETY_TARGET_CHANGED') throw targetChangedError();
    return res;
  };
  let loc = await run(cursor);
  // Never-shown background tab: size its viewport, then measure again.
  if (loc?.success && loc.zeroViewport && hasCdp(tabId)) {
    const first = loc;
    await ensureViewport(tabId).catch(() => {});
    // The cursor's effect already played: just move it to the real point.
    loc = await run(cursor && { effect: 'track' });
    if (first.via === 'fallback' && loc?.success) loc = { ...loc, via: 'fallback' };
  }
  if (loc?.success && (loc.scrolled || loc.moving)) loc = await untilStill(() => run(cursor && { effect: 'track' }), loc);
  return wordTargetRefMiss(tabId, parsed, loc);
}

/**
 * locateTarget for mouse input: the target's place, measured. With the agent
 * cursor switched on, the cursor starts its glide to that point (`effect`:
 * 'move' | 'click'). The glide is cosmetic, so the caller waits for it apart
 * from the resolution — see glideTo.
 */
export async function locatePointer(tabId, target, effect, count = 1) {
  const aim = pointerAim(target, effect);
  if (!(await agentCursorEnabled(tabId))) return locateTarget(tabId, aim);
  return await locateTarget(tabId, { ...aim, cursor: { effect, count } });
}

/**
 * The end of the agent cursor's glide: the cursor arrives, and the target is
 * measured again — a layout shift during the animation must not make the click
 * miss. The location to act on is the one measured now, never the first one.
 * The wait is the glide's own time: it is not part of resolving the target.
 */
export async function glideTo(tabId, target, effect, loc) {
  if (!loc?.success || !(loc.cursorMs > 0)) return loc;
  const aim = pointerAim(target, effect);
  await sleep(loc.cursorMs);
  // A throw here (the target changed) must not leave the press watch armed.
  const again = await locateTarget(tabId, { ...aim, cursor: { effect: 'track' } }).catch(async (err) => { await releaseShield(tabId); throw err; });
  // The answer is the measurement after the glide, never the first one: a target that
  // vanished or became blocked during the glide is reported, not clicked where it was.
  if (!again?.success) { await releaseShield(tabId); return again; }
  // The first measurement re-found a stale ref; the second one reads the re-bound registry entry.
  return loc.via === 'fallback' ? { ...again, via: 'fallback' } : again;
}

/** The aim for a pointer effect: a click is checked against the target, a move is not. */
function pointerAim(target, effect) {
  return effect === 'click' ? { ...target, check: 'click' } : target;
}

/**
 * The place the input goes to: the target's place, measured once more when the
 * page is moving it, and acted on only where it holds still (spec 012, US4 AS2).
 * The rule and its wait live in lib/aim-stability.js; this is the measurement
 * the rule needs.
 */
export async function stablePoint(tabId, target, effect, prev, loc) {
  const aim = pointerAim(target, effect);
  // A throw here (the target changed) must not leave the press watch armed.
  const measure = () => locateTarget(tabId, { ...aim, cursor: { effect: 'track' } })
    .catch(async (err) => { await releaseShield(tabId); throw err; });
  return stablePlace(measure, prev, loc, { cursorOn: await agentCursorEnabled(tabId) });
}

/**
 * The tab's CDP session. Browser input never falls back to synthetic events:
 * when the debugger cannot attach this throws DEBUGGER_UNAVAILABLE.
 */
export async function requireSender(tabId, timings) {
  try {
    return await ensureCdp(tabId, timings);
  } catch (err) {
    throw new Error(`DEBUGGER_UNAVAILABLE: could not attach the debugger to tab ${tabId} (${String(err?.message || err)}). Browser input needs it.`, { cause: err });
  }
}

/** A page-controlled text cut to `max` characters for a result line ("…" marks the cut). */
export function clipText(text, max = 200) {
  const chars = [...String(text ?? '')];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

/** `confirm "Delete this item?"`: the dialog as a result line names it (type, clipped message). */
export function dialogSummary(dialog) {
  return `${dialog.type ?? 'dialog'} "${clipText(dialog.message ?? '')}"`;
}

/** How long one input dispatch may take before the tab counts as unresponsive. */
export const INPUT_BUDGET_MS = 5_000;

const cancelledError = () => new Error('TIMEOUT: the call ran out of time, so the input was stopped before it was sent; nothing more was pressed or typed.');

/** A release (mouse up, key up) completes a press that already went out: it is sent even when the call is cancelled. */
const isRelease = (method, params) => (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased')
  || (method === 'Input.dispatchKeyEvent' && params?.type === 'keyUp');

/**
 * Refuse an input before anything is sent: a JS dialog is open on the tab (the page
 * takes no input until it is answered), or the call was already cancelled.
 */
export function assertInputReady(tabId, signal) {
  const open = getOpenDialog(tabId);
  if (open) throw new Error(`DIALOG_OPEN: a ${dialogSummary(open)} is open on tab ${tabId}; answer it with browser_handle_dialog first.`);
  if (signal?.aborted) throw cancelledError();
}

/**
 * The CDP send for one input call. Two things a bare `await send(...)` gets wrong:
 *  - A JS dialog that an input opens (confirm() in a click handler) blocks the page, so the
 *    renderer never acks the dispatch that opened it. Each dispatch therefore races the tab's
 *    Page.javascriptDialogOpening event: once a dialog is open the dispatch in flight is
 *    abandoned (its late ack or rejection is swallowed), no later dispatch is sent, and
 *    `blocked` holds the dialog.
 *  - A renderer that never acks at all: after INPUT_BUDGET_MS the tab is marked wedged
 *    (wedgedTabs, as safeExec does) and the call fails with the wedged-tab text.
 * A cancelled call (`signal`, the bridge timed it out) starts no new dispatch; a release still
 * goes out, so no button or key is left down. `send(method, params)` resolves true when the
 * dispatch was sent and false when a dialog already blocks the page. A file chooser the input
 * opens is intercepted, not shown (holdFileChooser); close() ends the watch and the hold.
 */
export function inputSession(tabId, cdpSend, signal, activityRecorder) {
  assertInputReady(tabId, signal);
  let blocked = null;
  let wake;
  const opened = new Promise((resolve) => { wake = resolve; });
  const off = subscribeCdpEvents(tabId, (method) => {
    if (method !== 'Page.javascriptDialogOpening' || blocked) return;
    blocked = getOpenDialog(tabId) ?? { type: 'dialog', message: '' };
    wake();
  });
  const chooser = holdFileChooser(tabId, cdpSend); // the bare sender: its switch-on must not wait for the guard
  const send = printGuard(tabId, cdpSend); // the print guard goes into the page before the first dispatch
  return {
    get blocked() { return blocked; },
    /** The sender as it is (guarded, like the dispatches), for calls that are not input dispatches (file upload, the screencast, the drag interception). */
    raw: send,
    async send(method, params = {}) {
      if (blocked) return false;
      if (signal?.aborted && !isRelease(method, params)) throw cancelledError();
      await chooser.ready;
      let dispatch;
      try {
        dispatch = dispatchAgentInput(tabId, send, method, params);
      } catch (error) {
        activityRecorder?.observe?.(method, params, 'unknown');
        throw error;
      }
      dispatch.catch(() => {}); // a late ack or rejection after the dialog or the budget is swallowed
      let timer;
      let outcome;
      try {
        outcome = await Promise.race([
          dispatch.then(() => 'acked'),
          opened.then(() => 'dialog'),
          new Promise((resolve) => { timer = setTimeout(() => resolve('stalled'), INPUT_BUDGET_MS); }),
        ]);
      } catch (error) {
        activityRecorder?.observe?.(method, params, 'unknown');
        throw error;
      } finally { clearTimeout(timer); }
      if (outcome === 'acked') activityRecorder?.observe?.(method, params, 'sent');
      else activityRecorder?.observe?.(method, params, 'unknown');
      if (outcome === 'stalled') {
        wedgedTabs.set(tabId, Date.now());
        throw wedgedError(tabId, INPUT_BUDGET_MS);
      }
      return true;
    },
    close() { off(); chooser.release(); },
  };
}

/**
 * Focus a target the way a person does: a trusted click on it, unless it already
 * has focus. A control that a click would change (a slider, a checkbox, a picker,
 * a button, a link) is focused without one (pageLocate mode 'keys'). A failed
 * check (hidden, disabled, covered; with `edit`, read-only too) comes back with
 * nothing clicked. `clicked` says the click went out.
 */
export async function focusByClick(tabId, input, target, { edit = false, expect = null } = {}) {
  const loc = await locateTarget(tabId, { target, mode: edit ? 'edit' : 'keys', check: 'click', expect });
  // The check speaks of a click; for keys what matters is that nothing was typed.
  if (!loc.success) return { ...loc, error: String(loc.error).replace(/nothing was clicked\.$/, 'nothing was typed.') };
  if (loc.focused || input.blocked) return loc;
  await sleep(await cursorTo(tabId, loc.x, loc.y, 'click'));
  await cdpClickAt(input.send, loc.x, loc.y);
  return { ...loc, clicked: true };
}

/** Page-side: select everything in the field that has focus (a DOM selection, no key events). */
function pageSelectFocused() {
  let a = document.activeElement;
  for (let i = 0; a && i < 10; i++) {
    if (a.shadowRoot && a.shadowRoot.activeElement) { a = a.shadowRoot.activeElement; continue; }
    if (a.tagName !== 'IFRAME') break;
    try { a = a.contentDocument.activeElement; } catch { break; }
  }
  if (!a || a === document.body || a === document.documentElement) return {};
  if (a.isContentEditable) {
    const r = a.ownerDocument.createRange();
    r.selectNodeContents(a);
    const s = a.ownerDocument.defaultView.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  } else if (typeof a.select === 'function') {
    a.select();
  }
  return {};
}

/** First step of clear: select the focused field's whole contents, so the next insert or Backspace replaces them. */
export async function selectFocused(tabId) {
  await safeExec(tabId, pageSelectFocused, []);
}

function pageCursor(x, y, effect, count) {
  const D = globalThis.__bcDom;
  if (!D || !D.cursor) return { __needDom: true };
  return { ms: D.cursor ? D.cursor(x, y, effect, count) : 0 };
}

/**
 * Glide the agent cursor to (x, y) without waiting; returns the glide's
 * duration in ms (0: nothing to wait for, or the cursor is switched off).
 * Cosmetic, never throws.
 */
export async function cursorTo(tabId, x, y, effect = 'move', count = 1) {
  if (!(await agentCursorEnabled(tabId))) return 0;
  try { return (await execDom(tabId, pageCursor, [x, y, effect, count]))?.ms || 0; } catch { return 0; }
}
