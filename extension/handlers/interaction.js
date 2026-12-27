/**
 * Interaction handlers: browser_click (also hover and dragTo) and browser_type (text,
 * key, clear, submit). Pointer and keyboard input is trusted CDP input only: with no
 * debugger the call fails with DEBUGGER_UNAVAILABLE and nothing is dispatched. A `target`
 * uses the shared locator contract (lib/target.js). Every dispatch goes through an input session
 * (lib/trusted-input.js inputSession): a JS dialog the input opens settles the call with a
 * `dialog:` line, a cancelled call sends nothing new. browser_fill and browser_handle_dialog
 * are in interaction-advanced.js.
 */
import { resolveTab } from '../lib/page-exec.js';
import { getOpenDialog } from '../lib/cdp-session.js';
import { parseTarget, targetLabel } from '../lib/target.js';
import { requireSender, locateTarget, locatePointer, glideTo, stablePoint, expectedFingerprint, focusByClick, selectFocused, releaseShield, cdpClickAt, buttonMask, cdpKeyPress, keyDefinition, modifierBits, cursorTo, assertInputReady, inputSession, dialogSummary, inputBlockedError } from '../lib/trusted-input.js';
import { sleep } from '../lib/timing.js';
import { reboundNote } from '../lib/ref-errors.js';
import { clearSelection, withFrames, interceptDrags } from '../lib/drag-input.js';
import { measureTarget } from '../lib/drag-axis.js';
import { watchMainFrame, untilResponse, downloadLine } from '../lib/main-frame.js';
import { printRequestLine, printRequestNote, printRequestTracker } from '../lib/print-guard.js';

const BUTTONS = new Set(['left', 'right', 'middle']);
/** Modifier names a click or a drag takes ("Control" and "ctrl" both work) and their CDP names. */
const MODIFIER_NAMES = { Alt: 'alt', Control: 'ctrl', Meta: 'meta', Shift: 'shift', alt: 'alt', ctrl: 'ctrl', meta: 'meta', shift: 'shift' };
/** Mouse moves between a drag's press and its release. */
const DRAG_STEPS = 10;
/**
 * A drag move this slow waited for a frame: the tab may have stopped painting
 * (a hidden tab holds each move for the next frame), so the page is asked
 * whether it still draws its own frames. A slow page alone does not change
 * anything: the question is cheap, and only the answer 'hidden' starts the
 * screencast (spec 012, B3).
 */
const SLOW_MOVE_MS = 150;
/** How long an input may take to show a navigation or a dialog; the result reports what it did. */
const SETTLE_MS = 300;
/** A fast settle waits this long for a navigation to start before it gives up on it. */
const SETTLE_GRACE_MS = 30;
/** How often the settle looks at the tab. */
const SETTLE_POLL_MS = 10;

/** Modifier bits for a list of names. */
function modifiersOf(names = []) {
  return modifierBits(names.map((m) => {
    const name = MODIFIER_NAMES[m];
    if (!name) throw new Error(`INVALID_ARGUMENT: unknown modifier ${m} (use Alt, Control, Meta or Shift)`);
    return name;
  }));
}

/** clickCount: 1 to 3 (double and triple click). */
function countOf(count) {
  const n = count ?? 1;
  if (!Number.isInteger(n) || n < 1 || n > 3) throw new Error(`INVALID_ARGUMENT: count must be 1, 2 or 3 (got ${count})`);
  return n;
}

/** "ctrl+a" / "Control+Shift+Tab" -> { key: 'a', mods: ['ctrl'] }; plain keys pass through. */
export function parseKeyCombo(key, modifiers = []) {
  const mods = [...modifiers];
  if (typeof key !== 'string' || key.length < 3 || !key.includes('+')) return { key, mods };
  const parts = key.split('+');
  const last = parts.pop() || '+';
  const alias = { control: 'ctrl', ctrl: 'ctrl', alt: 'alt', option: 'alt', shift: 'shift', meta: 'meta', cmd: 'meta', command: 'meta', win: 'meta' };
  for (const part of parts) {
    const m = alias[part.trim().toLowerCase()];
    if (!m) return { key, mods: [...modifiers] };
    if (!mods.includes(m)) mods.push(m);
  }
  return { key: last, mods };
}

/**
 * A `key` value as its key presses, in order: one key or combo ("Enter", "Control+a"), or
 * several separated by spaces ("ArrowDown ArrowDown Enter"). A value of only whitespace is
 * the Space key. Every token is checked before anything is sent: a name that is no key is UNKNOWN_KEY.
 */
function keyCombosOf(key) {
  const text = String(key);
  const tokens = /\S/.test(text) ? text.split(/\s+/).filter(Boolean) : [text];
  return tokens.map((token) => {
    const combo = parseKeyCombo(token);
    try { keyDefinition(combo.key); } catch {
      throw new Error(`UNKNOWN_KEY: "${token}" is not a key name (e.g. Enter, Tab, Escape, ArrowDown, a, ctrl+a). To type text, pass text.`);
    }
    return combo;
  });
}

/** The tab's URL, or null when the tab is gone. */
export async function tabUrl(tabId) {
  try { return (await chrome.tabs.get(tabId)).url ?? null; } catch { return null; }
}

/**
 * What an input did within SETTLE_MS: a top-level navigation, or a JS dialog that
 * was not open before the input. Returns as soon as either shows; the input has
 * already returned, so nothing here waits for the page to load.
 *
 * The mode decides how long it waits:
 *   - 'fast' (the default): it waits SETTLE_GRACE_MS for a navigation to start
 *     (navigationStarted reports one) and returns as soon as that grace window
 *     passes without one. A navigation that starts later is not reported;
 *     'full' is the way to wait for it. The window is measured from the start
 *     of the settle, not from the last change of the page.
 *   - 'full': the whole SETTLE_MS window, as before.
 *   - 'none': no wait at all — not even for a navigation the caller already
 *     knows about (the caller must not wait for one either).
 *
 * `navigationStarted` reports whether the main frame sent its request: the
 * caller watches the main frame itself, so a navigation that started inside the
 * grace window is waited for instead of being lost.
 */
export async function settle(tabId, urlBefore, dialogBefore = null, mode = 'fast', navigationStarted = null) {
  if (mode === 'none') return { navigated: null, dialog: null };
  const started = Date.now();
  const deadline = started + SETTLE_MS;
  for (;;) {
    const dialog = getOpenDialog(tabId);
    const url = await tabUrl(tabId);
    const navigated = url && url !== urlBefore ? url : null;
    const fresh = dialog && !(dialogBefore && dialogBefore.type === dialog.type && dialogBefore.message === dialog.message) ? dialog : null;
    if (navigated || fresh) return { navigated, dialog: fresh };
    const now = Date.now();
    if (now >= deadline) return { navigated, dialog: fresh };
    // The grace window in which a navigation would have started has passed.
    if (mode === 'fast' && !navigationStarted?.() && now - started >= SETTLE_GRACE_MS) {
      return { navigated, dialog: fresh };
    }
    await sleep(SETTLE_POLL_MS);
  }
}

/** The settle a call asked for: 'fast' (the default), 'full' or 'none'. */
export function settleMode(params) {
  const mode = params?.settle;
  return mode === 'full' || mode === 'none' ? mode : 'fast';
}

/**
 * How long a batch step watches the main frame for a navigation before it
 * decides there was none (spec 012, FR-009). The browser delivers the request
 * a few milliseconds after the click, so the watch has to outlast that.
 */
const NAV_WATCH_MS = 20;

/**
 * The settle a call really gets (spec 012, FR-009). A batch step that asked for
 * 'none' gets it, except the two cases that stay on the default settle: the
 * batch's first step, and a step that navigated (the page is still changing
 * under the next step, so it waits).
 *
 * A navigation is only known after the action: the browser delivers the
 * request a few milliseconds after the click, so the step watches the main
 * frame for that short window instead of sampling once — a sample taken at
 * once never sees it. A call outside a batch is the caller's own business:
 * 'none' means no wait at all.
 */
export async function effectiveSettle(asked, activityContext, navigationStarted) {
  if (asked !== 'none') return asked;
  if (!activityContext?.batchRunId) return 'none';
  if (activityContext.batchStepIndex === 1) return 'fast';
  if (await watchedNavigation(navigationStarted)) return 'fast';
  return 'none';
}

/** Whether a navigation started inside the watch window (the browser's timing decides). */
async function watchedNavigation(navigationStarted) {
  if (!navigationStarted) return false;
  const deadline = Date.now() + NAV_WATCH_MS;
  while (Date.now() < deadline) {
    if (navigationStarted()) return true;
    await sleep(2);
  }
  return navigationStarted();
}


/**
 * The answer of an input: its own lines, then what it navigated or opened, then the
 * notes (a ref re-found after the page changed: the last line of the reply).
 *
 * `brief` shortens the gesture result to its first line — the gesture itself,
 * without what it navigated, opened or re-found, and without a later line of its
 * own (the print request, the warning that a point is outside the viewport).
 * The router may still add a safety line after it (an open dialog, an
 * intercepted file chooser): those say what the page did, so they are not
 * dropped.
 */
function inputResult(lines, settled, data = {}, notes = [], brief = false) {
  const out = [...lines];
  if (settled?.navigated) out.push(`navigated: ${settled.navigated}`);
  if (settled?.dialog) out.push(`dialog: ${dialogSummary(settled.dialog)}`);
  out.push(...notes);
  return {
    success: true,
    // The guard keeps an empty answer an empty string, as it was before brief.
    text: brief ? (out[0] ?? '') : out.join('\n'),
    ...data,
    ...(settled?.navigated ? { navigated: settled.navigated } : {}),
    ...(settled?.dialog ? { dialog: settled.dialog } : {}),
  };
}

const pointOf = (loc) => ({ x: Math.round(loc.x), y: Math.round(loc.y) });
/** A point target outside the viewport lands nowhere: the answer says so. */
const outsideLines = (loc) => (loc.visible === false ? ['warning: point is outside the viewport'] : []);

/** A located ref that was re-found by its snapshot descriptor: one note line for it (lib/ref-errors.js). */
function reboundNotes(loc, targets) {
  if (loc?.via !== 'fallback') return [];
  return targets.map((t) => parseTarget(t)).filter((p) => p.kind === 'ref').map((p) => reboundNote(p.ref));
}

/** CLICK_MISSED: the press at `loc` landed on `hit` (pageRelease), not on `target`; what it then did is named. */
function missedError(target, loc, hit, settled) {
  const { x, y } = pointOf(loc);
  const then = [
    ...(settled?.navigated ? [`the page then navigated to ${settled.navigated}`] : []),
    ...(settled?.dialog ? [`it opened a ${dialogSummary(settled.dialog)}`] : []),
  ];
  return `CLICK_MISSED: the click at ${x},${y} landed on ${hit}, not on ${targetLabel(target)}: the target moved after it was measured${then.length ? `; ${then.join('; ')}` : ''}. Take a new snapshot before acting again.`;
}

/** Failed locate: release the input window and return the answer (nothing was sent). */
async function refused(tabId, loc) {
  await releaseShield(tabId);
  return { success: false, error: loc.error };
}

/**
 * Mouse move to a target, no press (hover:true). The tab draws frames while the move goes out
 * (a background tab otherwise holds it until its next frame), and a move the page never got
 * is INPUT_BLOCKED.
 */
async function hoverTo(tabId, input, target, mode = 'fast', activityContext, brief = false) {
  const urlBefore = await tabUrl(tabId);
  // The main frame is watched from before the move and until the settle is over:
  // a navigation the move started is seen, and no exit path leaves a listener behind.
  const main = watchMainFrame(tabId);
  try {
    const aim = { target, check: 'hover' };
    // The resolution and the cursor's glide are two steps: the glide is cosmetic.
    const measured = await locatePointer(tabId, aim, 'move');
    const glided = await glideTo(tabId, aim, 'move', measured);
    // A target the page moved while the cursor glided is measured again until
    // it holds still, so the mouse does not hover the place the target had.
    const loc = await stablePoint(tabId, aim, 'move', measured, glided);
    if (!loc.success) return refused(tabId, loc);
    const isPoint = parseTarget(target).kind === 'point';
    if (loc.visible === false && !isPoint) {
      await releaseShield(tabId);
      return { success: false, error: `ELEMENT_HIDDEN: ${targetLabel(target)} has no size on the page, so there is nothing to hover` };
    }
    let after = {};
    try {
      await withFrames(tabId, input.raw, () => input.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: loc.x, y: loc.y, buttons: 0 }));
    } finally {
      if (!input.blocked) after = await releaseShield(tabId);
    }
    const settled = input.blocked ? await settle(tabId, urlBefore, null, await effectiveSettle(mode, activityContext, () => main.facts.started), () => main.facts.started) : null;
    const { x, y } = pointOf(loc);
    if (after.moveSeen === false) return { success: false, error: inputBlockedError(`the mouse move to ${x},${y} on ${targetLabel(target)}`), at: { x, y } };
    // The page may have asked to print while the pointer moved over it.
    const printed = printRequestLine(await printRequestTracker(tabId).take());
    return inputResult([`hovered ${targetLabel(target)}`, ...outsideLines(loc), ...(printed ? [printed] : [])], settled, { input: 'cdp', at: { x, y } }, reboundNotes(loc, [target]), brief);
  } finally {
    main.stop();
  }
}

/**
 * Press on `from`, move in DRAG_STEPS steps to `to`, release. Both points are
 * measured after the last scroll: revealing one can move the other out of view,
 * so the two reveal orders are tried, and when neither keeps both in view the
 * drag is refused (TARGET_OFFSCREEN) with nothing pressed. A failure after the
 * press still releases the button, where the press is now. No text is selected at
 * the press (it would start Chrome's text drag), and the tab draws frames while
 * the drag runs (a background tab otherwise holds each move about a second). When
 * the page starts an HTML5 drag (draggable=true, a link, an image), Chrome hands it
 * over instead of starting its own (interceptDrags) and the rest of the gesture is
 * dragenter / dragover / drop at the same points.
 */
async function dragBetween(tabId, input, from, to, mode = 'fast', activityContext, brief = false) {
  const pair = async () => {
    const a = await measureTarget(tabId, from);
    if (a.error) return { error: a.error };
    const b = await measureTarget(tabId, to);
    if (b.error) return { error: b.error };
    return a.inView && b.inView ? { a, b } : null;
  };
  let points = null;
  const rebound = [];
  for (const first of [from, to]) {
    let loc;
    if (first === from) {
      const aim = { target: from };
      const measured = await locatePointer(tabId, aim, 'click');
      const glided = await glideTo(tabId, aim, 'click', measured);
      // A target the page moved while the cursor glided is measured again until
      // it stops: the press point is measured right after this, so it is a place
      // the target holds rather than a place it had.
      loc = await stablePoint(tabId, aim, 'click', measured, glided);
    } else {
      loc = await locateTarget(tabId, { target: to });
    }
    if (!loc.success) return refused(tabId, loc);
    rebound.push(...reboundNotes(loc, [first]));
    const m = await pair();
    if (m?.error) return refused(tabId, m);
    if (m) { points = m; break; }
  }
  if (!points) {
    await releaseShield(tabId);
    return { success: false, error: 'TARGET_OFFSCREEN: the drag source and drop target cannot be in the viewport together; move one closer or drag in steps.' };
  }
  const { a, b } = points;
  // Where the gesture may start: a pixel from the press point, inside the
  // pressed element. A widget that reads its direction from the element under
  // the pointer starts on the first move that leaves it, and the first step of
  // a drag usually does (a handle is smaller than a tenth of the drag). One
  // move inside the pressed element starts the gesture there, so the widget
  // reads the direction of the element it was pressed on. An element too small
  // to hold such a point has none: the gesture starts on the first step, as
  // it did before.
  const inside = a.inside;
  const urlBefore = await tabUrl(tabId);
  const prints = printRequestTracker(tabId);
  await clearSelection(tabId);
  let at = a;
  let pressed = false;
  let releasing = false;
  // Set once the page starts an HTML5 drag: from then on the gesture is drag events.
  let html5 = false;
  const drag = await interceptDrags(tabId, input.raw);
  const dragEvent = (type, p) => input.send('Input.dispatchDragEvent', { type, x: p.x, y: p.y, data: drag.data });
  // The main frame is watched from before the gesture and until the settle is
  // over: a navigation the drop started is seen, and no exit path leaves a
  // listener behind.
  const main = watchMainFrame(tabId);
  try {
    try {
      await withFrames(tabId, input.raw, async (keepFrames) => {
        await input.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y, buttons: 0 });
        pressed = await input.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', buttons: buttonMask('left'), clickCount: 1 });
        // The first move of the gesture stays on the pressed element.
        if (inside && !input.blocked) {
          at = inside;
          await input.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y, button: 'left', buttons: buttonMask('left') });
        }
        // The agent cursor (when shown) glides to the drop point. The glide is
        // cosmetic: the real moves go out without waiting for it.
        if (!input.blocked) await cursorTo(tabId, b.x, b.y, 'up');
        for (let i = 1; i <= DRAG_STEPS && !input.blocked; i++) {
          at = { x: Math.round(a.x + ((b.x - a.x) * i) / DRAG_STEPS), y: Math.round(a.y + ((b.y - a.y) * i) / DRAG_STEPS) };
          const sentAt = performance.now();
          if (html5) {
            await dragEvent('dragOver', at);
          } else {
            await input.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y, button: 'left', buttons: buttonMask('left') });
            if (drag.data) { html5 = true; await dragEvent('dragEnter', at); }
          }
          // A move that waits for a frame is a tab that stopped drawing its own:
          // a hidden one holds each move for the next frame (about a second), so
          // the frames have to come from the screencast from then on.
          if (performance.now() - sentAt > SLOW_MOVE_MS) await keepFrames();
        }
        at = b;
        // Chrome can hand the drag over after the last move's answer.
        if (!html5 && !input.blocked && await drag.started()) { html5 = true; await dragEvent('dragEnter', b); }
        releasing = true;
        if (html5) await dragEvent('drop', b);
        else await input.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 0, clickCount: 1 });
      });
    } catch (err) {
      // A failed drag must not leave the button down (or an HTML5 drag open): end it where the press is now.
      if (pressed && !releasing && err?.code !== 'TAB_WEDGED') {
        const end = html5
          ? input.send('Input.dispatchDragEvent', { type: 'cancel', x: at.x, y: at.y, data: drag.data })
          : input.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', buttons: 0, clickCount: 1 });
        await end.catch(() => {});
      }
      throw err;
    } finally {
      await drag.stop();
      if (!input.blocked) await releaseShield(tabId);
    }
    // The print the drag caused is read before the settle: a drag that prints and
    // then navigates would lose the request in the new document.
    await prints.take();
    const settled = await settle(tabId, urlBefore, null, await effectiveSettle(mode, activityContext, () => main.facts.started), () => main.facts.started);
    const printed = printRequestLine(await prints.take());
    const lines = [`dragged ${targetLabel(from)} → ${targetLabel(to)}`, ...(html5 ? ['html5: the page started a drag; dragenter, dragover and drop were sent'] : []), ...(printed ? [printed] : [])];
    return inputResult(lines, settled, { input: 'cdp', from: pointOf(a), to: pointOf(b), ...(html5 ? { html5: true } : {}) }, rebound, brief);
  } finally {
    main.stop();
  }
}

/**
 * browser_click: one trusted mouse path. The target is checked first (hidden,
 * disabled or covered: nothing is clicked, the error says why); a point target is
 * clicked as it is. `hover` moves only; `dragTo` drags to a second target.
 */
export async function handleClick(params, _sessionId, _agentName, signal, activityRecorder, activityContext) {
  const { tabId, target, button = 'left', count, modifiers = [], hover = false, dragTo } = params;
  // brief: the answer is the gesture line alone (spec 012, D2 / T7).
  const brief = params.brief === true;
  const mode = settleMode(params);
  const timings = params.timings === true ? {} : null;
  const measure = async (name, fn) => {
    if (!timings) return fn();
    const start = performance.now();
    try { return await fn(); } finally { timings[name] = performance.now() - start; }
  };
  const withTimings = (result) => timings ? { ...result, timings } : result;
  parseTarget(target);
  // Hover and drag are not probed by the safety check: their list is empty or absent.
  const expect = hover || dragTo != null ? null : expectedFingerprint(params.expectFingerprints);
  if (dragTo != null) parseTarget(dragTo);
  if (!BUTTONS.has(button)) throw new Error(`INVALID_ARGUMENT: unknown button ${button}`);
  const clickCount = countOf(count);
  const mods = modifiersOf(modifiers);
  if (hover && dragTo != null) throw new Error('INVALID_ARGUMENT: hover and dragTo cannot be combined');
  await measure('tab_lookup_ms', () => resolveTab(tabId));
  assertInputReady(tabId, signal);
  const input = inputSession(tabId, await requireSender(tabId, timings), signal, activityRecorder);
  try {
    if (hover) return withTimings(await measure('interaction_ms', () => hoverTo(tabId, input, target, mode, activityContext, brief)));
    if (dragTo != null) return withTimings(await measure('interaction_ms', () => dragBetween(tabId, input, target, dragTo, mode, activityContext, brief)));

    const urlBefore = await tabUrl(tabId);
    const aim = { target, expect };
    // The target resolution and the agent cursor's glide are two steps, and the
    // glide is cosmetic: the resolution is measured without it.
    const measured = await measure('target_resolution_ms', () => locatePointer(tabId, aim, 'click', clickCount));
    if (!measured.success) return withTimings(await refused(tabId, measured));
    const glided = await measure('cursor_glide_ms', () => glideTo(tabId, aim, 'click', measured));
    if (!glided.success) return withTimings(await refused(tabId, glided));
    // The place the press goes to: a target the page moved while the cursor
    // glided is measured again until it holds still, so the press does not go
    // to the place the target had (spec 012, US4 AS2).
    const loc = await measure('target_stability_ms', () => stablePoint(tabId, aim, 'click', measured, glided));
    if (!loc.success) return withTimings(await refused(tabId, loc));
    if (typeof loc.activityLabel === 'string') activityRecorder?.setTargetLabel?.(loc.activityLabel);
    if (typeof loc.activityElementId === 'string') activityRecorder?.setTargetElementId?.(loc.activityElementId);
    let after = {};
    // A link whose response is a file is a download, not a navigation: the response says which.
    const main = watchMainFrame(tabId);
    const prints = printRequestTracker(tabId);
    let settled;
    try {
      try {
        await measure('input_dispatch_ms', () => cdpClickAt(input.send, loc.x, loc.y, { button, clickCount, modifiers: mods }));
      } finally {
        if (!input.blocked) after = await releaseShield(tabId);
      }
      // The print the click caused is read before the settle: a click that prints
      // and then navigates would lose the request in the new document.
      await prints.take();
      // The settle a batch step really gets (FR-009): no settle for a step that
      // asked for none, except the batch's first step and a step that navigated.
      const effective = await effectiveSettle(mode, activityContext, () => main.facts.started);
      settled = await measure('settle_ms', () => settle(tabId, urlBefore, null, effective, () => main.facts.started));
      // The settle is over; what the navigation turned out to be is still worth
      // knowing: a link whose response is a file is a download, not a navigation.
      // That wait is not the settle, so it is not inside the settle's 300 ms ceiling.
      if (effective !== 'none' && !settled.navigated && !settled.dialog && main.facts.started) {
        await untilResponse(main.facts);
        // A navigation slower than the settle window has its response by now; the tab may show its URL.
        const now = main.facts.download ? null : await tabUrl(tabId);
        if (now && now !== urlBefore) settled = { ...settled, navigated: now };
      }
    } finally {
      main.stop();
    }
    const downloaded = main.facts.download ? [downloadLine(main.facts)] : [];
    // The page may have asked to print: the guard kept the native dialog off the tab, and the
    // request is read after the settle so a print scheduled a moment later is in the answer too.
    const printed = printRequestLine(await prints.take());
    // The target moved between its measurement and the press: the click went to something else.
    if (after.missed) return withTimings({ success: false, error: `${missedError(target, loc, after.missed, settled)}${printRequestNote(printed)}`, at: pointOf(loc) });
    // The page got no part of the click: something outside it took the input.
    if (after.pressSeen === false && !settled.navigated) {
      const { x, y } = pointOf(loc);
      return withTimings({ success: false, error: `${inputBlockedError(`the click at ${x},${y} on ${targetLabel(target)}`)}${printRequestNote(printed)}`, at: { x, y } });
    }
    return withTimings(inputResult([`clicked ${targetLabel(target)}${loc.onLabel ? ' via label' : ''}`, ...outsideLines(loc), ...downloaded, ...(printed ? [printed] : [])], settled, {
      input: 'cdp', at: pointOf(loc), ...(main.facts.download ? { download: { url: main.facts.url, filename: main.facts.filename } } : {}),
    }, reboundNotes(loc, [target]), brief));
  } finally {
    input.close();
  }
}

/**
 * browser_type: `target` is focused by a trusted click when it is not focused yet;
 * without one, the focused field takes the input (NO_FOCUS when none is a field).
 * `clear` selects all, `text` goes in with one insertText, `key` is one key, a combo, or
 * several in order (keyCombosOf), `submit` presses Enter last. A step the page never reached
 * (a dialog opened first) is not reported as done.
 */
export async function handleType(params, _sessionId, _agentName, signal, activityRecorder, activityContext) {
  const { tabId, target, text, key, clear = false, submit = false } = params;
  // brief: the answer is the gesture line alone (spec 012, D2 / T7).
  const brief = params.brief === true;
  if (target !== undefined) parseTarget(target);
  if (!text && key == null && !clear && !submit) throw new Error('INVALID_ARGUMENT: browser_type needs text, key, clear or submit');
  const combos = key == null ? null : keyCombosOf(key);
  const expect = expectedFingerprint(params.expectFingerprints);
  await resolveTab(tabId);
  assertInputReady(tabId, signal);
  const input = inputSession(tabId, await requireSender(tabId), signal, activityRecorder);
  const main = watchMainFrame(tabId);
  try {
    const urlBefore = await tabUrl(tabId);
    let loc;
    if (target !== undefined) {
      loc = await focusByClick(tabId, input, target, { edit: !!(text || clear), expect });
    } else {
      // Text and clear need a field to act on; a key alone may go to whatever has focus.
      loc = await locateTarget(tabId, { mode: text || clear ? 'focused' : 'active', expect });
      if (loc.error === 'NO_FOCUS') loc = { success: false, error: 'NO_FOCUS: no field has focus: pass target, or click the field first.' };
    }
    if (!loc.success) return refused(tabId, loc);
    if (typeof loc.activityLabel === 'string') activityRecorder?.setTargetLabel?.(loc.activityLabel);
    const where = target === undefined ? 'focused element' : targetLabel(target);
    const chars = text ? [...String(text)].length : 0;
    const lines = [];
    let typed = null;
    let after = {};
    try {
      if (clear && !input.blocked) await selectFocused(tabId);
      if (clear && !text && !input.blocked) { await cdpKeyPress(input.send, 'Backspace'); lines.push(`cleared ${where}`); }
      if (text && !input.blocked) { await input.send('Input.insertText', { text: String(text) }); typed = chars; lines.push(`typed ${chars} chars into ${where}`); }
      if (combos && !input.blocked) {
        // Each press waits for the one before; a dialog that a press opens ends the sequence.
        let sent = 0;
        for (const combo of combos) {
          if (input.blocked) break;
          await cdpKeyPress(input.send, combo.key, combo.mods);
          sent += 1;
        }
        lines.push(sent === combos.length ? `pressed ${key}` : `pressed ${sent} of ${combos.length} keys`);
      }
      if (submit && !input.blocked) { await cdpKeyPress(input.send, 'Enter'); lines.push('submitted with Enter'); }
    } finally {
      if (!input.blocked) after = await releaseShield(tabId, typed != null ? String(text) : null);
    }
    // The print the typing caused is read before the settle: an Enter that prints
    // and then submits would lose the request in the new document.
    const prints = printRequestTracker(tabId);
    await prints.take();
    const settled = combos || submit || input.blocked
      ? await settle(tabId, urlBefore, null, await effectiveSettle(settleMode(params), activityContext, () => main.facts.started), () => main.facts.started)
      : null;

    const value = after?.value ?? null;
    const shown = (v) => (after?.secret && (after?.hasValue || v) ? '••••' : v);
    // An empty secret field holds nothing to mask, so it reads "" (as browser_fill shows kept "").
    const outputValue = after?.secret ? (after?.hasValue ? '••••' : '') : value;
    // Read before the failure checks below: the read consumes the request, so a
    // failure that dropped it would lose the fact for good.
    const printed = printRequestLine(await prints.take());
    // The page got none of the input: a dialog of Chrome's own covers the tab.
    if (loc.clicked && after.pressSeen === false) {
      const { x, y } = pointOf(loc);
      return { success: false, error: `${inputBlockedError(`the click that focuses ${targetLabel(target)} at ${x},${y}`)}${printRequestNote(printed)}` };
    }
    if ((combos || submit) && after.keysSeen === false && !settled?.navigated) {
      return { success: false, error: `${inputBlockedError(`the keys (${[key, submit ? 'Enter' : null].filter(Boolean).join(' ')})`)}${printRequestNote(printed)}` };
    }
    // Text that left the field as it was went nowhere. Keys after it may change the value
    // themselves (Enter in a chat box clears it), so only text alone is judged.
    if (typed != null && !combos && !submit && after.changed === false && !after.holdsTyped) {
      const full = after.full ? `; the field is full: maxlength ${after.full}` : '';
      return { success: false, error: `VALUE_NOT_SET: typed ${typed} chars into ${where}, but its value did not change (kept "${shown(value ?? '')}"${full})${printRequestNote(printed)}` };
    }
    if (outputValue != null) lines.push(after.secret && after.hasValue ? 'value: ••••' : 'value: "' + outputValue + '"');
    // The focusing click went to something else (the field moved): the input followed the focus.
    if (after?.missed) lines.push(`warning: the click that focuses ${targetLabel(target)} landed on ${after.missed}; the input went where the focus is`);
    if (printed) lines.push(printed);
    return inputResult(lines, settled, {
      input: 'cdp',
      ...(typed != null ? { typed } : {}),
      ...(outputValue != null ? { value: outputValue } : {}),
    }, target === undefined ? [] : reboundNotes(loc, [target]), brief);
  } finally {
    main.stop();
    input.close();
  }
}
