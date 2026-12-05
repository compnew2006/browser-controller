/**
 * The place an input goes to: the target's place, once it holds still.
 *
 * The place is measured before the agent cursor's glide and again after it. Two
 * places that differ mean the page moved the target in between — a widget that
 * slides open under the pointer — and an input at the first place would land on
 * whatever took it. A target that moved is therefore measured again until it
 * holds still, and the input goes to the place it held (spec 012, US4 AS2).
 *
 * The rule and the wait it needs live here; the measurement itself is the
 * caller's, so this module never talks to a page.
 */
import { sleep } from './timing.js';

/** After a scroll or while it animates, how long a target may take to hold still, and how often it is measured until then. */
const STILL_BUDGET_MS = 1_000;
const STILL_POLL_MS = 50;

/** Two places closer than this are the same place. */
const STILL_PX = 1;

/**
 * One frame: the shortest gap two measurements can have and still tell a target
 * that moved from one that did not.
 */
const SAMPLE_MS = 16;

/**
 * The scroll that brought a target into view ran the page's scroll handlers, which can move
 * it (a menu that follows the scroll animates to its new place), and a running animation or
 * transition moves it (a dialog that grows into place). Measure it again until two
 * measurements agree, so the input goes where it is, not where it was. Past the budget the
 * last measurement stands; a failed one (the target went or got covered) is the answer.
 */
export async function untilStill(measure, first) {
  let last = first;
  const deadline = Date.now() + STILL_BUDGET_MS;
  while (Date.now() < deadline) {
    await sleep(STILL_POLL_MS);
    const now = await measure();
    if (!now?.success) return now;
    const still = Math.abs(now.x - last.x) < STILL_PX && Math.abs(now.y - last.y) < STILL_PX;
    last = first.via === 'fallback' ? { ...now, via: 'fallback' } : now;
    if (still) break;
  }
  return last;
}

/**
 * The place the input goes to: the target's place, once it holds still.
 *
 * `prev` is the place measured before the cursor's glide and `loc` the one measured
 * after it. They differ when the page moved the target in between, and then the
 * target is measured again until it holds still.
 *
 * The glide is not always there to separate the two measurements: the cursor
 * does not glide on the first action of a page, on a target it already stands
 * on, or where motion is off (a hidden tab, reduced motion). Then the second
 * measurement comes after one frame instead.
 *
 * With no agent cursor at all there is one place only, and it comes back
 * unchanged: the path of a caller who turns the agent cursor off does not change
 * (US4 AS3).
 */
export async function stablePlace(measure, prev, loc, { cursorOn = false, sampleMs = SAMPLE_MS } = {}) {
  if (!loc?.success || !prev?.success) return loc;
  // A glide happened: its own time separated the two measurements. The glide's
  // duration is on the first measurement; the one after the glide is a 'track'
  // measurement, which never carries one.
  if (prev.cursorMs > 0) return settled(measure, prev, loc);
  // The cursor is off: the path is the caller's own business (US4 AS3).
  if (!cursorOn) return loc;
  // The cursor is on but it did not glide: measure again after a frame.
  await sleep(sampleMs);
  const again = await measure();
  if (!again?.success) return again;
  return settled(measure, loc, again);
}

/** Two places that differ mean the page moved the target: measure it until it holds still. */
async function settled(measure, prev, loc) {
  // The same place twice means the target held still while the cursor glided.
  if (Math.abs(loc.x - prev.x) < STILL_PX && Math.abs(loc.y - prev.y) < STILL_PX) return loc;
  const place = await untilStill(measure, loc);
  // The first measurement re-found a stale ref; the later ones read the re-bound registry entry.
  return prev.via === 'fallback' ? { ...place, via: 'fallback' } : place;
}
