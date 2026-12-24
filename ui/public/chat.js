// @ts-check
// The three agent conversations in the page: unsent drafts, attached files, search, unread messages, copying and export.
// Everything here stays in this browser tab. Nothing is uploaded or stored, and no message reaches an agent.

import { ACCEPT, composerKey, createDrafts, draftKey, formatSize, submitDraft } from "./compose.js";
import { ROLE_NAME } from "./conversation.js";
import { el, stamp, zoneName } from "./dom.js";
import { exportConversation } from "./export.js";
import { renderThread } from "./normal.js";
import { countText, stepMatch } from "./search.js";
import { fingerprint, isProduct } from "./view.js";

/** @typedef {import("../../src/ui/model.js").Role} Role */
/** @typedef {import("./conversation.js").Item} Item */
/** @typedef {import("./conversation.js").Note} Note */
/** @typedef {import("./conversation.js").Status} Status */
/**
 * What this module needs from the page around it.
 * @typedef {{
 *   toast: (text: string, kind: "ok" | "bad") => void,
 *   rerender: () => void,
 *   review: () => void,
 *   visible: (role: Role) => boolean,
 *   selection: () => { projectId: string, assignmentId: string, projectName: string, assignmentTitle: string, ready: boolean, local?: boolean, live?: boolean, execution?: import("./export.js").Execution | null } | null,
 *   unread: (role: Role, count: number) => void,
 * }} Host
 */
/** @typedef {{ seen: Set<string> | null, expanded: Set<string>, query: string, open: boolean, index: number, held?: boolean }} Reading */

/** @type {Role[]} */
const ROLES = ["architect", "implementer", "reviewer"];
const MAX_ROWS = 8;
const THUMB = 44;
/** @type {Record<string, string>} */
const KIND = { markdown: "Markdown", text: "Text", source: "Source file", json: "JSON", pdf: "PDF", docx: "Word document", image: "Image" };

/** @param {Host} host */
export function createChat(host) {
  const drafts = createDrafts();
  /** Messages the owner typed, per assignment. @type {Map<string, Note[]>} */
  const notes = new Map();
  /** How each conversation is being read. @type {Map<string, Reading>} */
  const readings = new Map();
  /** What each panel is showing now. @type {Map<Role, { key: string, items: Item[], drawn: string }>} */
  const panels = new Map();

  /** @param {string} id @returns {HTMLElement} */
  function byId(id) {
    const e = document.getElementById(id);
    if (!e) throw new Error(`missing element #${id}`);
    return e;
  }
  /** @param {Role} role */
  const box = (role) => /** @type {HTMLTextAreaElement} */ (byId(`note-${role}`));
  /** @param {Role} role */
  const thread = (role) => byId(`thread-${role}`);
  /** @param {Role} role */
  const queryBox = (role) => /** @type {HTMLInputElement} */ (byId(`query-${role}`));

  /** @param {string} key @returns {Reading} */
  function reading(key) {
    let r = readings.get(key);
    if (!r) { r = { seen: null, expanded: new Set(), query: "", open: false, index: -1 }; readings.set(key, r); }
    return r;
  }
  /** The draft belonging to what is selected now, which may be ahead of what is drawn. @param {Role} role */
  function keyFor(role) {
    const s = host.selection();
    return s ? draftKey(s.projectId, s.assignmentId, role) : "";
  }

  /** @param {HTMLElement} e */
  const atEnd = (e) => e.scrollHeight - e.scrollTop - e.clientHeight < 40;
  /** @param {Role} role */
  const toEnd = (role) => { const t = thread(role); t.scrollTop = t.scrollHeight; };

  /** Which message's button the keyboard is on, so that a redraw can give it back. @param {HTMLElement} view */
  function focusedIn(view) {
    const f = document.activeElement;
    const message = f && view.contains(f) ? f.closest("[data-item]") : null;
    return f && message ? { item: message.getAttribute("data-item"), index: [...message.querySelectorAll("button")].indexOf(/** @type {HTMLButtonElement} */ (f)) } : null;
  }

  /** Grows the message box with its text, without any style attribute: by rows. @param {HTMLTextAreaElement} area */
  function fit(area) {
    area.rows = 1;
    while (area.rows < MAX_ROWS && area.scrollHeight > area.clientHeight + 1) area.rows++;
  }

  /** A taller composer shortens the conversation; a reader at its end stays there. @param {Role} role @param {() => void} change */
  function keepingEnd(role, change) {
    const followed = atEnd(thread(role));
    change();
    if (followed) toEnd(role);
  }

  /** Marks what is in view as read, and offers the way down with the number of new messages. @param {Role} role */
  function unread(role) {
    const panel = panels.get(role);
    const r = panel ? reading(panel.key) : null;
    const down = byId(`latest-${role}`);
    if (!panel || !r) { down.hidden = true; host.unread(role, 0); return; }
    const end = atEnd(thread(role));
    if (r.seen === null || (end && host.visible(role))) r.seen = new Set(panel.items.map((i) => i.key));
    const fresh = panel.items.filter((i) => !r.seen?.has(i.key)).length;
    down.hidden = end;
    down.textContent = fresh ? `${fresh} new` : "Latest";
    down.title = fresh ? "Go to the newest message" : "Go to the end of the conversation";
    down.className = fresh ? "latest has-new" : "latest";
    host.unread(role, fresh);
  }

  /** Highlights the current match and says where it is. @param {Role} role @param {boolean} bring whether to scroll to it */
  function matches(role, bring) {
    const panel = panels.get(role);
    if (!panel) return;
    const r = reading(panel.key);
    const found = [...thread(role).querySelectorAll("mark")];
    r.index = found.length === 0 ? -1 : r.index < 0 ? found.length - 1 : Math.min(r.index, found.length - 1);
    found.forEach((m, i) => m.classList.toggle("current", i === r.index));
    byId(`count-${role}`).textContent = countText(r.query, Math.max(r.index, 0), found.length);
    const current = found[r.index];
    if (bring && current) {
      // Scroll the conversation only: scrollIntoView would also move the page around it.
      const view = thread(role);
      view.scrollTop += current.getBoundingClientRect().top - view.getBoundingClientRect().top - view.clientHeight / 2;
    }
  }

  /** @param {Role} role */
  function drawAttachments(role) {
    keepingEnd(role, () => listAttachments(role));
  }

  /** @param {Role} role */
  function listAttachments(role) {
    const files = drafts.get(keyFor(role)).files;
    const list = byId(`attached-${role}`);
    list.hidden = files.length === 0;
    byId(`composer-note-${role}`).hidden = files.length === 0;
    list.replaceChildren(...files.map((f) => {
      let preview = el("span", { class: "thumb", text: KIND[f.kind] === "Image" ? "" : f.name.slice(f.name.lastIndexOf(".") + 1).toUpperCase() });
      if (f.kind === "image") {
        const canvas = /** @type {HTMLCanvasElement} */ (el("canvas", { class: "thumb", label: `Preview of ${f.name}` }));
        canvas.width = THUMB;
        canvas.height = THUMB;
        preview = canvas;
        // Decoded here, in the page, from the chosen file. An image that cannot be decoded just keeps an empty frame.
        createImageBitmap(/** @type {File} */ (f.file)).then((bitmap) => {
          const scale = Math.max(THUMB / bitmap.width, THUMB / bitmap.height);
          const w = bitmap.width * scale;
          const h = bitmap.height * scale;
          canvas.getContext("2d")?.drawImage(bitmap, (THUMB - w) / 2, (THUMB - h) / 2, w, h);
          bitmap.close();
        }).catch(() => {});
      }
      return el("li", null, preview,
        el("span", { class: "file-text" }, el("span", { class: "file-name", text: f.name, title: f.name }), el("span", { class: "quiet", text: `${KIND[f.kind]}, ${formatSize(f.size)}` })),
        el("button", { type: "button", class: "icon remove", text: "\u00d7", label: `Remove ${f.name}`, title: "Remove this file", onclick: () => { drafts.removeFile(keyFor(role), f.id); drawAttachments(role); box(role).focus(); } }));
    }));
  }

  /** Puts the selected conversation's draft into the message box. @param {Role} role */
  function loadDraft(role) {
    const area = box(role);
    const text = drafts.get(keyFor(role)).text;
    if (area.value !== text) area.value = text;
    keepingEnd(role, () => fit(area));
    drawAttachments(role);
  }

  /** @param {Role} role @param {FileList | null | undefined} list */
  function attach(role, list) {
    if (!list || list.length === 0 || !host.selection()) return;
    const { rejected } = drafts.addFiles(keyFor(role), [...list]);
    if (rejected.length) host.toast(rejected.map((r) => `${r.name}: ${r.reason}`).join(" "), "bad");
    drawAttachments(role);
  }

  /** @param {Role} role */
  function send(role) {
    const s = host.selection();
    if (!s) return;
    const sent = submitDraft(drafts, keyFor(role), s.ready);
    if (!sent.ok) { if (sent.reason) host.toast(sent.reason, "bad"); return; }
    const at = `${s.projectId}/${s.assignmentId}`;
    notes.set(at, [...(notes.get(at) ?? []), { role, at: new Date().toISOString(), text: sent.text, files: sent.files }]);
    loadDraft(role);
    host.rerender();
    toEnd(role);
    unread(role);
  }

  /** @param {Role} role */
  function openSearch(role) {
    const panel = panels.get(role);
    if (!panel) return;
    reading(panel.key).open = true;
    byId(`findbar-${role}`).hidden = false;
    byId(`find-${role}`).setAttribute("aria-expanded", "true");
    queryBox(role).focus();
    queryBox(role).select();
  }

  /** @param {Role} role */
  function closeSearch(role) {
    const panel = panels.get(role);
    byId(`findbar-${role}`).hidden = true;
    byId(`find-${role}`).setAttribute("aria-expanded", "false");
    queryBox(role).value = "";
    byId(`count-${role}`).textContent = "";
    if (panel) Object.assign(reading(panel.key), { open: false, query: "", index: -1 });
    host.rerender();
    byId(`find-${role}`).focus();
  }

  /** @param {Role} role @param {-1 | 1} by */
  function step(role, by) {
    const panel = panels.get(role);
    if (!panel) return;
    const r = reading(panel.key);
    r.index = stepMatch(r.index, thread(role).querySelectorAll("mark").length, by);
    matches(role, true);
  }

  /** @param {string} text @param {string} what */
  function copy(text, what) {
    const done = () => host.toast(`Copied the ${what}.`, "ok");
    const refused = () => host.toast("The browser did not allow copying. Select the text and copy it yourself.", "bad");
    if (!navigator.clipboard) { refused(); return; }
    navigator.clipboard.writeText(text).then(done, refused);
  }

  /** Saves the conversation as a file on this computer. @param {Role} role @param {"md" | "txt"} format */
  function save(role, format) {
    const s = host.selection();
    const panel = panels.get(role);
    if (!s || !panel || !s.ready) { host.toast("There is no conversation to export yet.", "bad"); return; }
    const out = exportConversation({ projectName: s.projectName, assignmentTitle: s.assignmentTitle, role, items: panel.items, format, local: s.local === true, live: s.live === true, product: isProduct(), execution: s.execution ?? null, when: (iso) => `${stamp(iso)} ${zoneName(iso)}` });
    const url = URL.createObjectURL(new Blob([out.text], { type: out.type }));
    const link = el("a");
    link.setAttribute("href", url);
    link.setAttribute("download", out.name);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    host.toast(`Exported ${out.name}.`, "ok");
  }

  /**
   * Draws one agent's conversation, keeping the reader's place unless they were at its end.
   * @param {Role} role @param {{ key: string, items: Item[], status: Status, empty: string }} shown
   */
  function render(role, { key, items, status, empty }) {
    const before = panels.get(role);
    const switched = before?.key !== key;
    const r = reading(key);
    const drawn = fingerprint([key, items, status, empty, r.query, [...r.expanded]]);
    if (before?.drawn !== drawn) {
      const view = thread(role);
      // Opening or closing a long message leaves the reader where they are.
      const follow = !r.held && (switched || (atEnd(view) && r.query === ""));
      r.held = false;
      const top = view.scrollTop;
      const focused = focusedIn(view);
      view.replaceChildren(...renderThread(items, status, empty, {
        query: r.query,
        expanded: r.expanded,
        toggle: (id) => { if (r.expanded.has(id)) r.expanded.delete(id); else r.expanded.add(id); r.held = true; host.rerender(); },
        copy,
        review: host.review,
      }));
      view.scrollTop = follow ? view.scrollHeight : top;
      if (focused) [...view.children].find((c) => c.getAttribute("data-item") === focused.item)?.querySelectorAll("button")[focused.index]?.focus({ preventScroll: true });
      panels.set(role, { key, items, drawn });
      if (switched) {
        byId(`findbar-${role}`).hidden = !r.open;
        byId(`find-${role}`).setAttribute("aria-expanded", String(r.open));
        queryBox(role).value = r.query;
        byId(`count-${role}`).textContent = "";
      }
      if (r.query !== "") matches(role, false);
    }
    unread(role);
  }

  /** No assignment: nothing to read, and nothing to mark as new. @param {Role} role */
  function blank(role) {
    panels.delete(role);
    byId(`findbar-${role}`).hidden = true;
    unread(role);
  }

  function wire() {
    for (const role of ROLES) {
      const area = box(role);
      area.title = `Enter sends, Shift+Enter starts a new line. Nothing is delivered to the ${ROLE_NAME[role].toLowerCase()}.`;
      area.addEventListener("input", () => { drafts.setText(keyFor(role), area.value); keepingEnd(role, () => fit(area)); });
      area.addEventListener("keydown", (e) => {
        if (composerKey(e) !== "send") return;
        e.preventDefault();
        send(role);
      });
      byId(`send-${role}`).addEventListener("click", () => send(role));

      const picker = /** @type {HTMLInputElement} */ (byId(`file-${role}`));
      picker.setAttribute("accept", ACCEPT);
      byId(`attach-${role}`).addEventListener("click", () => picker.click());
      picker.addEventListener("change", () => { attach(role, picker.files); picker.value = ""; });

      const panel = byId(`p-${role}`);
      panel.addEventListener("dragover", (e) => {
        if (!e.dataTransfer?.types.includes("Files") || byId("grid").getAttribute("data-mode") !== "normal") return;
        e.preventDefault();
        panel.classList.add("is-dropping");
      });
      panel.addEventListener("dragleave", (e) => { if (!(e.relatedTarget instanceof Node) || !panel.contains(e.relatedTarget)) panel.classList.remove("is-dropping"); });
      panel.addEventListener("drop", (e) => {
        panel.classList.remove("is-dropping");
        if (!e.dataTransfer?.files.length) return;
        e.preventDefault();
        if (byId("grid").getAttribute("data-mode") === "normal") attach(role, e.dataTransfer.files);
      });
      // The usual find shortcut searches this conversation while the focus is in its panel; elsewhere it is the browser's.
      panel.addEventListener("keydown", (e) => {
        if (e.key.toLowerCase() !== "f" || !(e.ctrlKey || e.metaKey) || e.altKey || byId("grid").getAttribute("data-mode") !== "normal") return;
        e.preventDefault();
        openSearch(role);
      });

      byId(`find-${role}`).addEventListener("click", () => { if (byId(`findbar-${role}`).hidden) openSearch(role); else closeSearch(role); });
      queryBox(role).addEventListener("input", () => {
        const shown = panels.get(role);
        if (!shown) return;
        Object.assign(reading(shown.key), { query: queryBox(role).value, index: -1 });
        host.rerender();
        matches(role, true);
      });
      queryBox(role).addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); step(role, e.shiftKey ? -1 : 1); } else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeSearch(role); }
      });
      byId(`find-prev-${role}`).addEventListener("click", () => step(role, -1));
      byId(`find-next-${role}`).addEventListener("click", () => step(role, 1));
      byId(`find-close-${role}`).addEventListener("click", () => closeSearch(role));

      thread(role).addEventListener("scroll", () => unread(role), { passive: true });
      byId(`latest-${role}`).addEventListener("click", () => { toEnd(role); unread(role); });
      byId(`export-${role}-md`).addEventListener("click", () => save(role, "md"));
      byId(`export-${role}-txt`).addEventListener("click", () => save(role, "txt"));
    }
    // A file dropped anywhere else must not make the browser open it in place of the workspace, which would lose drafts.
    for (const type of /** @type {const} */ (["dragover", "drop"])) {
      addEventListener(type, (e) => { if (e.dataTransfer?.types.includes("Files")) e.preventDefault(); });
    }
  }

  return {
    wire,
    render,
    blank,
    /** Call when the selected project or assignment changes, so each box shows that conversation's draft. */
    selectionChanged() {
      const s = host.selection();
      for (const role of ROLES) {
        // Something typed before the project had any assignment belongs to its first one.
        if (s && s.assignmentId !== "") drafts.move(draftKey(s.projectId, "", role), draftKey(s.projectId, s.assignmentId, role));
        loadDraft(role);
      }
    },
    /** @param {string} assignment `project/assignment` @returns {Note[]} */
    notes: (assignment) => notes.get(assignment) ?? [],
    /** Call when the same record must be written differently (another time zone): the next render draws it again. */
    redraw() { for (const panel of panels.values()) panel.drawn = ""; },
    /** Call when a panel may have come into view. */
    looked() { for (const role of ROLES) unread(role); },
  };
}
