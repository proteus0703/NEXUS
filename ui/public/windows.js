// @ts-check
// The window behaviour every dialog of NEXUS shares: moved by its title bar, sized from its edges and corners, maximised
// and restored, and kept inside the viewport. It changes where a dialog is and nothing else: whether it is modal, what
// closes it and what it asks are the dialog's own. Where a window was left is kept by the caller, per kind of dialog.

import { clampRect, moveRect, resizeRect } from "./window-geometry.js";

/** @typedef {import("./window-geometry.js").Rect} Rect */
/** @typedef {{ x?: number, y?: number, w?: number, h?: number, max?: boolean }} Layout */
/**
 * @typedef {{ innerWidth: number, innerHeight: number, document: Document, addEventListener(type: string, listener: () => void): void,
 *   matchMedia(query: string): { matches: boolean, addEventListener(type: string, listener: () => void): void } }} View
 */

/** A small or small touch screen: a dialog fits the screen there, and is neither moved nor sized (style.css). */
export const SMALL_SCREEN = "(max-width: 600px), (pointer: coarse) and (max-width: 1024px)";
const EDGES = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
/** A press that moves less than this is a click. */
const SLACK = 4;

/**
 * @param {HTMLElement} box the dialog
 * @param {{ header: HTMLElement, maxButton: HTMLElement, type: () => string, load: (type: string) => Layout | undefined,
 *   save: (type: string, layout: Layout) => void, view?: View }} opts
 * @returns {{ apply: () => void }} apply: call it when the dialog is opened, shows another kind of content, or its layout changed
 */
export function manageWindow(box, opts) {
  const view = opts.view ?? /** @type {View} */ (/** @type {unknown} */ (globalThis));
  // A page without layout (the tests' stand-in document) keeps its dialogs as they are.
  if (!box.style || typeof view.matchMedia !== "function") return { apply: () => {} };
  const small = view.matchMedia(SMALL_SCREEN);
  const viewport = () => ({ w: view.innerWidth, h: view.innerHeight });

  /** A custom property the stylesheet reads. @param {string} k @param {number | null} value pixels, or none */
  const set = (k, value) => {
    if (value === null) box.style.removeProperty(`--win-${k}`);
    else box.style.setProperty(`--win-${k}`, `${value}px`);
  };
  /** @param {Rect | null} rect null: where the stylesheet puts it */
  const place = (rect) => {
    box.classList.toggle("win-placed", rect !== null);
    for (const k of /** @type {const} */ (["x", "y", "w", "h"])) set(k, rect ? rect[k] : null);
  };
  const apply = () => {
    const layout = small.matches ? undefined : opts.load(opts.type());
    const max = layout?.max === true;
    box.classList.toggle("win-max", max);
    const { x, y, w, h } = layout ?? {};
    place(!max && x !== undefined && y !== undefined && w !== undefined && h !== undefined ? clampRect({ x, y, w, h }, viewport()) : null);
    opts.maxButton.hidden = small.matches;
    opts.maxButton.setAttribute("aria-label", max ? "Restore" : "Maximise");
    opts.maxButton.setAttribute("title", max ? "Restore" : "Maximise");
    opts.maxButton.setAttribute("data-max", String(max));
  };
  const toggle = () => {
    if (small.matches) return;
    const layout = opts.load(opts.type());
    opts.save(opts.type(), { ...layout, max: layout?.max !== true });
    apply();
  };

  /** Dragging from one element: the title bar, or an edge. @param {HTMLElement} handle @param {string | null} edge */
  const drag = (handle, edge) => {
    /** @type {{ x: number, y: number, rect: Rect, to: Rect | null } | null} */
    let held = null;
    handle.addEventListener("pointerdown", (e) => {
      const target = /** @type {Element | null} */ (e.target);
      if (e.button !== 0 || (edge === null && target?.closest("button, input, select, textarea, a, summary"))) return;
      // The press is the window's: it takes the keyboard from nothing, so that closing can still give it back to what
      // opened the dialog, and it starts no text selection. A double click on the title bar is still heard.
      e.preventDefault();
      if (small.matches || opts.load(opts.type())?.max === true) return;
      const r = box.getBoundingClientRect();
      held = { x: e.clientX, y: e.clientY, rect: { x: r.left, y: r.top, w: r.width, h: r.height }, to: null };
      handle.setPointerCapture?.(e.pointerId);
    });
    handle.addEventListener("pointermove", (e) => {
      if (!held) return;
      const dx = e.clientX - held.x, dy = e.clientY - held.y;
      if (!held.to && Math.hypot(dx, dy) < SLACK) return;
      held.to = edge === null ? moveRect(held.rect, dx, dy, viewport()) : resizeRect(held.rect, edge, dx, dy, viewport());
      place(held.to);
    });
    const release = () => {
      const to = held?.to;
      held = null;
      if (to) { opts.save(opts.type(), { ...to, max: false }); apply(); }
    };
    handle.addEventListener("pointerup", release);
    handle.addEventListener("pointercancel", release);
  };

  // A held footer covers the foot of what scrolls under it. Its height is measured as the keyboard moves on, because its
  // buttons wrap differently at every width; the stylesheet keeps that much clear of what gets the keyboard.
  box.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    // The dialog's own footer, a child of its body: a row nested in one of its sections covers nothing.
    const foot = /** @type {HTMLElement | null} */ (box.querySelector(":scope > * > .dialog-footer, .auth-actions"));
    set("foot", foot ? foot.offsetHeight + 4 : null);
  }, true);

  drag(opts.header, null);
  opts.header.addEventListener("dblclick", (e) => {
    if (!(/** @type {Element | null} */ (e.target))?.closest("button, input, select, textarea, a, summary")) toggle();
  });
  opts.maxButton.addEventListener("click", toggle);
  for (const edge of EDGES) {
    const handle = view.document.createElement("div");
    handle.className = `win-edge win-edge-${edge}`;
    handle.setAttribute("data-edge", edge);
    handle.setAttribute("aria-hidden", "true");
    box.append(handle);
    drag(handle, edge);
  }
  // The browser, the screen or the display changed: what was kept is drawn again inside what there is now.
  view.addEventListener("resize", apply);
  small.addEventListener("change", apply);
  return { apply };
}
