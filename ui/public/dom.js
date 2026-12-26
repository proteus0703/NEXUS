// @ts-check
// Element building. Text only: strings become text nodes, never markup, because any of them may come from an agent.

import { formatTime, onlyNamed, shortDigest, isProduct } from "./view.js";
import { parseMarkdown } from "./markdown.js";
import { splitMatches } from "./search.js";

/** @typedef {import("./markdown.js").Inline} Inline */
/** @typedef {Node | string | null | false | undefined} Child */
/** @typedef {{ class?: string, text?: string, title?: string, type?: string, disabled?: boolean, hidden?: boolean, open?: boolean, id?: string, label?: string, onclick?: () => void, ontoggle?: (e: Event) => void }} Attrs */

/** @param {string} tag @param {Attrs | null} [attrs] @param {...Child} children @returns {HTMLElement} */
export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    if (attrs.class !== undefined) node.className = attrs.class;
    if (attrs.text !== undefined) node.textContent = attrs.text;
    if (attrs.title !== undefined) node.title = attrs.title;
    if (attrs.id !== undefined) node.id = attrs.id;
    if (attrs.label !== undefined) node.setAttribute("aria-label", attrs.label);
    if (attrs.type !== undefined) node.setAttribute("type", attrs.type);
    if (attrs.disabled !== undefined) /** @type {HTMLButtonElement} */ (node).disabled = attrs.disabled;
    if (attrs.hidden !== undefined) node.hidden = attrs.hidden;
    if (attrs.open !== undefined) /** @type {HTMLDetailsElement} */ (node).open = attrs.open;
    if (attrs.onclick) node.addEventListener("click", attrs.onclick);
    if (attrs.ontoggle) node.addEventListener("toggle", attrs.ontoggle);
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    node.append(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

/**
 * A disclosure that stays open across re-renders.
 * @param {Set<string>} open @param {string} id @param {string} summary @param {...Child} body
 */
export function details(open, id, summary, ...body) {
  return el("details", { open: open.has(id), ontoggle: (e) => {
    const d = /** @type {HTMLDetailsElement} */ (e.currentTarget);
    if (d.open) open.add(id); else open.delete(id);
  } }, el("summary", { text: summary }), ...body);
}

/** @param {string} title @param {...Child} body */
export const block = (title, ...body) => el("section", { class: "blk" }, el("h3", { text: title }), ...body);
/** @param {string} text */
export const empty = (text) => el("div", { class: "empty", text });
/** @param {string} text @param {string} [kind] */
export const tag = (text, kind = "") => el("span", { class: `tag ${kind}`.trim(), text });
/** @param {Array<[string, string | Node | null]>} pairs */
export function kv(pairs) {
  const dl = el("dl", { class: "kv" });
  for (const [k, v] of pairs) { if (v === null) continue; dl.append(el("dt", { text: k }), el("dd", null, v)); }
  return dl;
}
/** @param {string} text */
export const digest = (text) => el("span", { class: "digest", text: shortDigest(text), title: text });

/** Text with the searched-for parts marked. @param {string} text @param {string} [query] @returns {Node[]} */
export function marked(text, query = "") {
  return splitMatches(text, query).map((p) => (p.hit ? el("mark", { text: p.text }) : document.createTextNode(p.text)));
}

/** @param {Inline[]} runs @param {string} query @returns {Node[]} */
function inline(runs, query) {
  return runs.flatMap((r) => (r.type === "text" ? marked(r.text, query) : [el(r.type, null, ...marked(r.text, query))]));
}

/**
 * Conversation text as elements. With `copy`, each code block can be copied; with `query`, matches are marked.
 * @param {string} source @param {{ query?: string, copy?: (text: string, what: string) => void }} [opts] @returns {Node[]}
 */
export function markdownNodes(source, opts = {}) {
  const query = opts.query ?? "";
  const copy = opts.copy;
  return parseMarkdown(source).map((b) => {
    if (b.type === "code") {
      return el("figure", { class: "code" },
        b.lang || copy ? el("figcaption", null, el("span", { text: b.lang || "code" }),
          copy ? el("button", { type: "button", class: "quiet-button", text: "Copy", label: "Copy code", title: "Copy this code block", onclick: () => copy(b.text, "code") }) : null) : null,
        el("pre", null, el("code", null, ...marked(b.text, query))));
    }
    if ("items" in b) return el(b.type, null, ...b.items.map((i) => el("li", null, ...inline(i, query))));
    if (b.type === "h") return el(b.level <= 2 ? "h4" : "h5", null, ...inline(b.inline, query));
    return el(b.type === "quote" ? "blockquote" : "p", null, ...inline(b.inline, query));
  });
}

// ---- times ----------------------------------------------------------------------------------------------------------------
// The record is kept in UTC. Everything on screen is shown in one zone, the owner's choice or else this computer's, so that
// a conversation and Engineering Control never disagree about when something happened.

/** The chosen zone, or "" for this computer's own. */
let zone = "";
/** @type {Map<string, Intl.DateTimeFormat>} */
const formats = new Map();

/** A preference this computer does not know is treated as none. @param {unknown} preference "local", "" or an IANA zone name */
export function setTimeZone(preference) {
  zone = "";
  if (typeof preference !== "string" || preference === "" || preference === "local") return;
  try { formatFor(preference); zone = preference; } catch { /* not a zone known here */ }
}

export const effectiveTimeZone = () => zone || new Intl.DateTimeFormat().resolvedOptions().timeZone;

/** @param {string} name */
function formatFor(name) {
  let f = formats.get(name);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", { timeZone: name, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formats.set(name, f);
  }
  return f;
}

/** The wall clock in the zone and its distance from UTC in minutes, or null when the text is not a time. @param {string} iso */
function wall(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const p = Object.fromEntries(formatFor(effectiveTimeZone()).formatToParts(at).map((x) => [x.type, x.value]));
  const shown = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return { text: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`, offset: Math.round((shown - Math.floor(at.getTime() / 1000) * 1000) / 60_000) };
}

/** "2026-12-19 11:00:03" in the shown zone. @param {string | null | undefined} iso */
export function stamp(iso) {
  if (typeof iso !== "string" || iso === "") return "";
  return wall(iso)?.text ?? iso;
}

/** "11:00" @param {string} iso */
export const clock = (iso) => stamp(iso).slice(11, 16);

/** "UTC+01:00", as it was at that instant. @param {string} [iso] */
export function zoneName(iso = new Date().toISOString()) {
  const offset = wall(iso)?.offset ?? 0;
  if (offset === 0) return "UTC";
  const two = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `UTC${offset < 0 ? "-" : "+"}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
}

/** @param {string} [iso] */
export const zoneNote = (iso) => `Times are shown in ${effectiveTimeZone()} (${zoneName(iso)}). The record is kept in UTC.`;
/** The line technical views carry. */
export const zoneLine = () => el("p", { class: "quiet zone-note", text: zoneNote() });

/** A time of day, with the full date, zone and recorded UTC time on hover. @param {string} iso */
export function timeTag(iso) {
  if (!wall(iso)) return null;
  return el("time", { text: clock(iso), title: `${stamp(iso)} ${zoneName(iso)}, recorded ${formatTime(iso)} UTC` });
}

/**
 * Says which mode the page is in, once the server has said it. Operational is about the sign-in and the records: it does not
 * mean a live AI, and the words say so.
 * @param {boolean} operational @param {HTMLElement} badge @param {Element | null} owner the footer's line about who is signed in
 */
export function showMode(operational, badge, owner, live = false) {
  const real = live
    ? "In this project a role set to a real provider connection calls an AI model through the vendor's own program; its file and program actions are real. The other roles are simulated."
    : "No AI model is called, except for a role you set to a real provider connection. Where local execution is on, file, program and browser actions are real.";
  const product = operational && isProduct();
  badge.textContent = product ? (live ? "Real provider in this project" : "No provider chosen in this project") : `${operational ? "Operational" : "Demonstration"} \u00b7 ${live ? "real provider in this project" : "simulated AI"}`;
  badge.title = product
    ? (live ? "A role of this project with a provider connection calls an AI model through the vendor's own program; its file and program actions are real. A role with no connection is Not configured and runs nothing."
      : "No role of this project has a provider connection, so nothing can run in it. Configure each role with the button on its panel.")
    : operational
      ? `Operational mode: your own sign-in and separate records. Operational does not mean live. ${real}`
      : `Demonstration mode: a stand-in owner, so approvals authorise nothing real. ${real}`;
  // The footer says the same as the badge: it never calls a project with a real provider simulated.
  const foot = badge.ownerDocument?.getElementById?.("foot-agents");
  if (foot) foot.textContent = live ? "A REAL PROVIDER IS USED IN THIS PROJECT" : product ? "NO ROLE OF THIS PROJECT HAS A PROVIDER CONNECTION" : "SIMULATED AGENTS ONLY";
  badge.className = operational ? "mode-badge is-operational" : "mode-badge";
  badge.hidden = false;
  if (operational && owner) owner.textContent = "Operational mode: signed in as the owner";
}

/** @typedef {import("../../src/ui/model.js").FinishedWorkView} FinishedWorkView */
/** @typedef {import("../../src/ui/model.js").StopView} StopView */

/**
 * Why the work is not going on, and finished work that waits for the owner. The buttons only send the owner's choice: the
 * engine refuses what cannot be done.
 * @param {FinishedWorkView[] | undefined} finished @param {StopView[] | undefined} stops
 * @param {{ exclusive: boolean, finished?: (action: "take" | "run-again", runId: string) => void }} ui @returns {Node[]}
 */
export function notices(finished, stops, ui) {
  const kept = (finished ?? []).map((w) => el("div", { class: "notice" },
    el("h4", { text: "Finished work is waiting" }),
    el("p", { text: w.refused
      ? `The ${w.role}'s run ${w.runId} finished (${stamp(w.at)}${w.turns === null ? "" : `, ${w.turns} turn(s)`}) and NEXUS refused its answer: ${w.refused}. As NEXUS judges that same answer now, it would be accepted. Using it calls no model. Nothing is repeated until you choose.`
      : `The ${w.role}'s run ${w.runId} had finished when it was cut off (${stamp(w.at)}${w.turns === null ? "" : `, ${w.turns} turn(s)`}). What it used is counted once. Nothing is repeated until you choose.` }),
    w.cannot ? el("p", { class: "warn", text: w.cannot }) : null,
    el("div", { class: "actions" },
      el("button", { type: "button", class: "primary", text: "Use the finished work", disabled: w.cannot !== null || ui.exclusive, onclick: () => ui.finished?.("take", w.runId) }),
      el("button", { type: "button", text: "Allow running it again (may be charged again)", disabled: ui.exclusive || (w.cannot === null && (w.cannotRunAgain ?? null) !== null), onclick: () => ui.finished?.("run-again", w.runId) }))));
  const why = stops?.length ? [el("div", { class: "notice" }, el("h4", { text: "Why it is stopped" }),
    el("ul", null, ...stops.map((s) => el("li", null, el("span", { text: `${s.what}${s.at ? ` (${stamp(s.at)})` : ""} ` }), el("span", { class: "quiet", text: s.next })))))] : [];
  return [...kept, ...why];
}

// The keyboard across a redraw. A redraw replaces the controls, and a control that is disabled while its request is out
// cannot hold the keyboard; either way it would fall to the page, and a keyboard user would start again from the top.

/** What a control is called when it has to be found again: a list's button keeps its name when its value changes. @param {Element} e */
function controlName(e) {
  const label = e.getAttribute("aria-label") ?? "";
  if (e.className.split(" ").includes("picker-button")) return label.split(":")[0] ?? "";
  return label || (e.textContent ?? "").trim();
}

/** @type {WeakMap<object, string>} what the keyboard was on in a region that could not yet take it back */
const wanted = new WeakMap();

/**
 * Runs `draw`, which rebuilds what is in `box`, and puts the keyboard back on the control of the same name, now or at the
 * first later redraw where that one can take it. It is left where it is when it was moved elsewhere on purpose (the
 * password question is not that), and no guess is made when the name picks out none or several.
 * @param {HTMLElement} box @param {() => Element | null} active @param {() => void} draw
 */
export function redrawKeepingFocus(box, active, draw) {
  const onPage = (/** @type {Element | null} */ e) => !e || e.tagName === "BODY";
  const before = active();
  const inside = !!before && box.contains(before);
  if (!inside && !onPage(before) && !before?.closest?.("dialog.auth")) wanted.delete(box);
  const held = inside && before ? controlName(before) : wanted.get(box);
  draw();
  if (!held) return;
  wanted.set(box, held);
  const now = active();
  if (!onPage(now) && !box.contains(now)) return;
  const next = onlyNamed(/** @type {HTMLButtonElement[]} */ ([...box.querySelectorAll("button, summary, input, textarea")]), held, controlName);
  if (next && next.disabled) return;
  wanted.delete(box);
  next?.focus();
}

/**
 * redrawKeepingFocus, and the box stays scrolled where it was. Replacing what a scrolled box holds puts it back at its top, so a dialog
 * redrawn while the owner reads further down would jump away from under them.
 * @param {HTMLElement} box @param {() => Element | null} active @param {() => void} draw
 */
export function redrawKeepingPlace(box, active, draw) {
  const top = box.scrollTop;
  redrawKeepingFocus(box, active, draw);
  if (box.scrollTop !== top) box.scrollTop = top;
}
