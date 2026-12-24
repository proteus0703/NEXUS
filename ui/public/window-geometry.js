// @ts-check
// Where a dialog window may be: moved and sized by numbers, and always wholly inside the viewport.

/** @typedef {{ x: number, y: number, w: number, h: number }} Rect */
/** @typedef {{ w: number, h: number }} Viewport */

/** The smallest a window can be made and still be used. A smaller viewport makes it smaller. */
export const MIN = { w: 320, h: 220 };

const between = (/** @type {number} */ v, /** @type {number} */ low, /** @type {number} */ high) => Math.round(Math.min(Math.max(v, low), high));

/** @param {Rect} r @param {Viewport} vp @returns {Rect} */
export function clampRect(r, vp) {
  const w = between(r.w, Math.min(MIN.w, vp.w), vp.w);
  const h = between(r.h, Math.min(MIN.h, vp.h), vp.h);
  return { x: between(r.x, 0, vp.w - w), y: between(r.y, 0, vp.h - h), w, h };
}

/** @param {Rect} r @param {number} dx @param {number} dy @param {Viewport} vp @returns {Rect} */
export const moveRect = (r, dx, dy, vp) => clampRect({ x: r.x + dx, y: r.y + dy, w: r.w, h: r.h }, vp);

/**
 * Drags one edge or corner ("n", "se", ...). The opposite side stays where it is.
 * @param {Rect} r @param {string} edge @param {number} dx @param {number} dy @param {Viewport} vp @returns {Rect}
 */
export function resizeRect(r, edge, dx, dy, vp) {
  const least = { w: Math.min(MIN.w, vp.w), h: Math.min(MIN.h, vp.h) };
  let left = r.x, top = r.y, right = r.x + r.w, bottom = r.y + r.h;
  if (edge.includes("w")) left = Math.min(Math.max(left + dx, 0), right - least.w);
  if (edge.includes("e")) right = Math.max(Math.min(right + dx, vp.w), left + least.w);
  if (edge.includes("n")) top = Math.min(Math.max(top + dy, 0), bottom - least.h);
  if (edge.includes("s")) bottom = Math.max(Math.min(bottom + dy, vp.h), top + least.h);
  return clampRect({ x: left, y: top, w: right - left, h: bottom - top }, vp);
}
