// @ts-check
// Searching the conversation on screen. Pure: it only says which parts of a text match and which match comes next.

/** @typedef {{ text: string, hit: boolean }} Part */

/** The query is plain text, matched without regard to case. @param {string} text @param {string} query @returns {Part[]} */
export function splitMatches(text, query) {
  const wanted = query.toLowerCase();
  const lower = text.toLowerCase();
  // Lower-casing can change the length of a few characters; positions would then not line up, so leave such text unmarked.
  if (wanted === "" || lower.length !== text.length) return [{ text, hit: false }];
  /** @type {Part[]} */
  const parts = [];
  let from = 0;
  for (let at = lower.indexOf(wanted); at >= 0; at = lower.indexOf(wanted, from)) {
    if (at > from) parts.push({ text: text.slice(from, at), hit: false });
    parts.push({ text: text.slice(at, at + wanted.length), hit: true });
    from = at + wanted.length;
  }
  if (from < text.length || parts.length === 0) parts.push({ text: text.slice(from), hit: false });
  return parts;
}

/** The match reached from this one, wrapping at either end. @param {number} index @param {number} total @param {-1 | 0 | 1} by */
export function stepMatch(index, total, by) {
  if (total <= 0) return 0;
  return (((Math.min(index, total - 1) + by) % total) + total) % total;
}

/** @param {string} query @param {number} index @param {number} total */
export function countText(query, index, total) {
  if (query === "") return "";
  return total === 0 ? "No matches" : `${index + 1} of ${total}`;
}
