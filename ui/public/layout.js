// @ts-check
// Panel split arithmetic. Pure. A split is a whole percentage; the stylesheet has one rule per value, because the content
// security policy and the project's guards rule out inline styles.

const MIN = 25;
const MAX = 75;
const EVEN = 50;
const STEP = 2;

/** @param {number} n */
export function clampSplit(n) {
  return Number.isFinite(n) ? Math.min(MAX, Math.max(MIN, Math.round(n))) : EVEN;
}

/** @param {number} position pointer coordinate @param {number} start grid edge @param {number} size grid length */
export function splitAt(position, start, size) {
  return size > 0 ? clampSplit(((position - start) / size) * 100) : EVEN;
}

/**
 * The new split for a key press on a splitter, or null when the key means nothing to it. A divider of columns answers to
 * left and right, a divider of rows to up and down; without an axis, to all four.
 * @param {number} current @param {string} key @param {"col" | "row"} [axis]
 */
export function splitByKey(current, key, axis) {
  if (axis === "col" && (key === "ArrowUp" || key === "ArrowDown")) return null;
  if (axis === "row" && (key === "ArrowLeft" || key === "ArrowRight")) return null;
  if (key === "ArrowLeft" || key === "ArrowUp") return clampSplit(current - STEP);
  if (key === "ArrowRight" || key === "ArrowDown") return clampSplit(current + STEP);
  if (key === "Home") return MIN;
  if (key === "End") return MAX;
  if (key === "Enter") return EVEN;
  return null;
}
