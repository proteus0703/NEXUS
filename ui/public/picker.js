// @ts-check
// The one dropdown of the workspace. It is drawn in the page, so every state (closed, open, hovered, focused, selected,
// disabled) has the workspace's own colours; a browser's native option list does not reliably follow them.

import { el } from "./dom.js";

/** @typedef {{ value: string, label: string, note?: string, disabled?: boolean }} Option */

/** Every open list's closer, so that opening one closes the others and a click elsewhere closes all. @type {Set<() => void>} */
const openOnes = new Set();
export function closePickers() {
  for (const close of [...openOnes]) close();
}

/** @param {HTMLElement | undefined} node */
function focus(node) {
  if (node && typeof node.focus === "function") node.focus();
}

/**
 * @param {{ label: string, options: Option[], value: string, disabled?: boolean, placeholder?: string, onPick: (value: string) => void }} spec
 * @returns {HTMLElement}
 */
export function picker(spec) {
  const current = spec.options.find((o) => o.value === spec.value);
  const shown = current?.label ?? spec.placeholder ?? "Choose";
  const button = el("button", { type: "button", class: "picker-button", text: shown, disabled: spec.disabled === true, label: `${spec.label}: ${shown}`, title: shown }); // a long name is cut short on screen
  button.setAttribute("aria-haspopup", "listbox");
  button.setAttribute("aria-expanded", "false");
  const list = el("ul", { class: "picker-list", hidden: true, label: spec.label });
  list.setAttribute("role", "listbox");

  const close = () => {
    list.hidden = true;
    button.setAttribute("aria-expanded", "false");
    openOnes.delete(close);
  };
  const items = spec.options.map((o) => {
    const item = el("li", { class: `picker-option${o.disabled ? " is-disabled" : ""}` },
      el("span", { class: "picker-label", text: o.label }),
      o.note ? el("span", { class: "picker-note", text: o.note }) : null);
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", String(o.value === spec.value));
    item.setAttribute("aria-disabled", String(o.disabled === true));
    item.setAttribute("tabindex", "-1");
    return item;
  });
  const open = () => {
    if (spec.disabled) return;
    closePickers();
    list.hidden = false;
    button.setAttribute("aria-expanded", "true");
    openOnes.add(close);
    const at = spec.options.findIndex((o) => o.value === spec.value);
    focus(items[at < 0 ? 0 : at]);
  };
  const choose = (/** @type {Option} */ o) => {
    if (o.disabled) return;
    close();
    focus(button);
    if (o.value !== spec.value) spec.onPick(o.value);
  };

  button.addEventListener("click", () => { if (list.hidden) open(); else close(); });
  button.addEventListener("keydown", (e) => {
    const key = /** @type {KeyboardEvent} */ (e).key;
    if (key === "ArrowDown" || key === "ArrowUp") { e.preventDefault(); open(); }
  });
  items.forEach((item, i) => {
    const option = /** @type {Option} */ (spec.options[i]);
    item.addEventListener("click", () => choose(option));
    item.addEventListener("keydown", (e) => {
      const key = /** @type {KeyboardEvent} */ (e).key;
      if (key === "Enter" || key === " ") { e.preventDefault(); choose(option); }
      else if (key === "Escape") { e.preventDefault(); e.stopPropagation?.(); close(); focus(button); }
      else if (key === "ArrowDown") { e.preventDefault(); focus(items[Math.min(items.length - 1, i + 1)]); }
      else if (key === "ArrowUp") { e.preventDefault(); focus(items[Math.max(0, i - 1)]); }
      else if (key === "Tab") close();
    });
  });
  list.append(...items);
  return el("div", { class: "picker" }, button, list);
}
