/**
 * The direction of a drag: where its gesture may start.
 *
 * A widget that reads its direction from the element under the pointer (a
 * resize handle reads its axis on mouseover, and only while it is not
 * resizing yet) starts its gesture on the first move that leaves the pressed
 * element. The mouse widget waits for the pointer to travel a pixel before it
 * starts, and the first step of a drag usually leaves the pressed element: a
 * handle is smaller than a tenth of the drag. The widget then reads the
 * direction of a neighbour, and only one axis follows the pointer.
 *
 * This module measures a drag's target and, with it, the point inside the
 * element where the gesture may start: a pixel from the press point. One move
 * there starts the gesture while the pointer is still on the element it was
 * pressed on, so the widget reads that element's direction. An element too
 * small to hold such a point has none, and its gesture starts on the first
 * step, as it did before.
 */
import { execDom } from './page-exec.js';
import { targetAim, wordTargetRefMiss } from './trusted-input.js';

/**
 * Page-side: where a target is now, and where a drag may start on it.
 *
 * `t` is the parsed target and `fb` the snapshot's fallback descriptor for a
 * ref. The point is the target's centre, or the point of a point target. The
 * inside point is a pixel away from it and strictly inside the element's own
 * rectangle: the drag's first move goes there, so the gesture starts on the
 * pressed element. An element too small to hold such a point gets none, and
 * the gesture starts on the first step, as it did before.
 */
function pageMeasure(t, fb) {
  const D = globalThis.__bcDom;
  if (!D || !D.resolveTarget) return { __needDom: true };
  const r = D.resolveTarget(t, fb);
  if (r.error) return { error: r.error };
  const el = r.el;
  // The centre of the element is in viewport coordinates, its rectangle in the
  // element's own frame: their difference is the frame's offset.
  const c = el ? D.centerOf(el) : null;
  const p = r.point ? { x: r.point.x, y: r.point.y } : c;
  if (!p) return { error: 'NOT_FOUND: the target names no element' };
  const rect = c ? {
    left: c.rect.left + (c.x - (c.rect.left + c.rect.width / 2)),
    top: c.rect.top + (c.y - (c.rect.top + c.rect.height / 2)),
    width: c.rect.width,
    height: c.rect.height,
  } : null;
  let inside = null;
  if (rect) {
    const right = rect.left + rect.width;
    const bottom = rect.top + rect.height;
    if (p.x >= rect.left && p.x < right && p.y >= rect.top && p.y < bottom) {
      // A pixel away from the press point, in the first direction that stays
      // inside the element; two pixels for an element too narrow for one.
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
        const x = p.x + dx;
        const y = p.y + dy;
        if (x >= rect.left && x < right && y >= rect.top && y < bottom
          && x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight) {
          inside = { x, y };
          break;
        }
      }
    }
  }
  return {
    x: p.x,
    y: p.y,
    inView: p.x >= 0 && p.y >= 0 && p.x <= window.innerWidth && p.y <= window.innerHeight,
    inside,
  };
}

/**
 * Where a target's centre is right now, as measured by the page, and whether
 * that point is inside the viewport. Measures only: use it after the last
 * scroll. `inside` is the point a drag may start on: a pixel from the press
 * point and strictly inside the element, or null when the element is too
 * small to hold one.
 */
export async function measureTarget(tabId, target) {
  const { parsed, fb } = targetAim(tabId, target);
  const m = await execDom(tabId, pageMeasure, [parsed, fb]);
  return wordTargetRefMiss(tabId, parsed, m);
}
