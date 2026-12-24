/**
 * Real input: mouse and key events sent by the browser itself, so a page sees what it would see from a person.
 *
 * A click goes to a position, and a page can change between being asked where something is and being clicked there. So the
 * element is waited for until it holds still, and while the click is made the page's window is watched: a press that lands
 * anywhere else is stopped before it has an effect, and the click is tried again. This makes a click reliable on a page that
 * is merely changing. It is not a security boundary: the page runs these checks, and could defeat them.
 */
import { NexusError } from "../errors.ts";

export interface Tab {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  evaluate(expression: string): Promise<unknown>;
}

const MAX_TYPED = 10_000;
const KEYS = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
} as const;

/** Runs `body` in the page with `el` set to the first match; `body` returns a value or { refused }. */
async function onElement<T>(tab: Tab, selector: string, body: string): Promise<T> {
  const result = await tab.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { refused: "nothing matches" };
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    ${body} })()`);
  const refused = (result as { refused?: string } | null | undefined)?.refused;
  if (refused) throw new NexusError("BROWSER_FAILED", `${selector}: ${refused}`);
  return result as T;
}

/** How long a click waits for an element to be there, keep still and be uncovered. */
const SETTLE_MS = 2000;
const RETRY_AFTER_MS = 50;

/**
 * Where to click, asked of the page. Two animation frames apart (or 100 ms, for a page that draws none) the element must be
 * at the same place; `anyway` accepts one that is not. Only when the answer is to click is the watch set up.
 */
const aim = (selector: string, anyway: boolean): string => `new Promise((done, failed) => {
  const find = () => document.querySelector(${JSON.stringify(selector)});
  const el = find();
  if (!el) return done({ refused: "nothing matches" });
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const place = () => { const b = el.getClientRects()[0]; return b ? [b.left, b.top, b.width, b.height] : null; };
  const first = place();
  let looked = false;
  const look = () => {
    if (looked) return;
    looked = true;
    try {
      const now = place();
      if (!el.isConnected) return done({ refused: "the page replaced it" });
      if (!now || now[2] === 0 || now[3] === 0 || getComputedStyle(el).visibility !== "visible") return done({ refused: "it is not visible" });
      const moving = !first || now.some((n, i) => n !== first[i]);
      const x = now[0] + now[2] / 2, y = now[1] + now[3] / 2;
      const under = () => { let hit = document.elementFromPoint(x, y); while (hit && hit !== el) hit = hit.parentNode || hit.host; return hit === el; };
      if (!under()) return done({ refused: "it is covered by another element or outside the view" });
      if (moving && !${anyway}) return done({ moving: true });
      const name = Symbol.for("nexus.click");
      window[name]?.end();
      // The first press decides where the click has landed.
      const types = ["pointerdown", "mousedown", "pointerup", "mouseup", "click"];
      let landed = null;
      const watch = (event) => {
        if (landed === null && (event.type === "pointerdown" || event.type === "mousedown")) landed = event.composedPath().includes(el) ? "here" : "elsewhere";
        if (landed === "elsewhere") { event.preventDefault(); event.stopImmediatePropagation(); }
      };
      for (const type of types) window.addEventListener(type, watch, true);
      window[name] = { end: () => {
        for (const type of types) window.removeEventListener(type, watch, true);
        delete window[name];
        // Nothing heard, as for a disabled control: it counts as made if the element is still what is there.
        return landed ?? (under() ? "here" : "unheard");
      } };
      done({ x, y });
    } catch (e) { failed(e); }
  };
  requestAnimationFrame(() => requestAnimationFrame(look));
  setTimeout(look, 100);
})`;

/** What the watch saw, and its end. A page that is no longer there took the click with it. */
const SAW = `window[Symbol.for("nexus.click")]?.end() ?? "gone"`;

type Aim = { x: number; y: number } | { refused: string } | { moving: true };

export async function click(tab: Tab, selector: string, settleMs = SETTLE_MS): Promise<void> {
  const deadline = Date.now() + Math.min(settleMs, SETTLE_MS);
  const refuse = (why: string): never => { throw new NexusError("BROWSER_FAILED", `${selector}: ${why}`); };
  for (;;) {
    const late = Date.now() >= deadline;
    const at = await tab.evaluate(aim(selector, late)) as Aim;
    if ("x" in at) {
      const { x, y } = at;
      let saw: unknown;
      try {
        await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await tab.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
        await tab.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
      } finally {
        saw = await tab.evaluate(SAW).catch(() => "gone");
      }
      if (saw === "unheard") refuse("the page gave no sign that the click reached it, and it is no longer where it was clicked");
      if (saw !== "elsewhere") return;
      if (late) refuse("it moved away every time it was about to be clicked");
    } else if (late) {
      refuse("refused" in at ? at.refused : "it kept moving");
    }
    await new Promise((r) => setTimeout(r, RETRY_AFTER_MS));
  }
}

export async function press(tab: Tab, key: keyof typeof KEYS): Promise<void> {
  const spec: { key: string; code: string; windowsVirtualKeyCode: number; text?: string } | undefined = KEYS[key];
  if (!spec) throw new NexusError("BROWSER_FAILED", `unsupported key ${String(key)}`);
  await tab.send("Input.dispatchKeyEvent", { type: spec.text ? "keyDown" : "rawKeyDown", ...spec });
  await tab.send("Input.dispatchKeyEvent", { type: "keyUp", key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.windowsVirtualKeyCode });
}

export async function type(tab: Tab, selector: string, text: string): Promise<void> {
  if (text.length > MAX_TYPED) throw new NexusError("BROWSER_FAILED", `more than ${MAX_TYPED} characters cannot be typed at once`);
  await onElement(tab, selector, `
    const textual = el instanceof HTMLTextAreaElement
      || (el instanceof HTMLInputElement && !["button", "submit", "reset", "checkbox", "radio", "file", "image", "range", "color", "hidden"].includes(el.type));
    if (!el.isContentEditable && !(textual && !el.disabled && !el.readOnly)) return { refused: "it is not a field that can be typed into" };
    el.focus();
    if (document.activeElement !== el) return { refused: "it cannot take the focus" };
    if (el.isContentEditable) getSelection().selectAllChildren(el); else el.select();
    window[Symbol.for("nexus.typing")] = el;
    return {};`);
  // The old value is selected, so the first key replaces it.
  if (text === "") return press(tab, "Delete");
  for (const char of text.replace(/\r\n/g, "\n")) {
    if (char === "\n") { await press(tab, "Enter"); continue; }
    await tab.send("Input.dispatchKeyEvent", { type: "keyDown", key: char, text: char, unmodifiedText: char });
    await tab.send("Input.dispatchKeyEvent", { type: "keyUp", key: char });
  }
  // Keys go to whatever has the focus: a field drawn anew while it was typed into did not get the text. After Enter the
  // field may well be gone because the form was sent, so nothing is concluded then.
  if (/[\r\n]/.test(text)) return;
  const kept = await tab.evaluate(`(() => { const name = Symbol.for("nexus.typing"); const el = window[name]; delete window[name]; return el ? el.isConnected : true; })()`);
  if (kept === false) throw new NexusError("BROWSER_FAILED", `${selector}: the page replaced the field while it was being typed into`);
}
