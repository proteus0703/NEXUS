// The shared window behaviour of NEXUS's dialogs: where a window may go, what moves and sizes it, maximise and restore,
// what is remembered, and small touch screens. No layout here: the real page is checked in a browser (window-browser.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { clampRect, moveRect, resizeRect } from "../../ui/public/window-geometry.js";
import { manageWindow, type Layout } from "../../ui/public/windows.js";
import { openDb } from "../../src/db.ts";
import { readPreferences, writePreferences as savePreferences } from "../../src/ui/preferences.ts";

const VP = { w: 1000, h: 700 };

test("a window is kept wholly inside the viewport, and no smaller than can be used", () => {
  assert.deepEqual(clampRect({ x: 100, y: 50, w: 500, h: 400 }, VP), { x: 100, y: 50, w: 500, h: 400 });
  assert.deepEqual(clampRect({ x: -40, y: 900, w: 500, h: 400 }, VP), { x: 0, y: 300, w: 500, h: 400 });
  assert.deepEqual(clampRect({ x: 5, y: 5, w: 5000, h: 10 }, VP), { x: 0, y: 5, w: 1000, h: 220 });
  assert.deepEqual(clampRect({ x: 50, y: 50, w: 500, h: 400 }, { w: 300, h: 200 }), { x: 0, y: 0, w: 300, h: 200 });
});

test("moving and resizing from each edge and corner stop at the viewport and at the smallest size", () => {
  const r = { x: 200, y: 100, w: 500, h: 400 };
  assert.deepEqual(moveRect(r, 1000, -1000, VP), { x: 500, y: 0, w: 500, h: 400 });
  assert.deepEqual(resizeRect(r, "e", 1000, 50, VP), { x: 200, y: 100, w: 800, h: 400 });
  assert.deepEqual(resizeRect(r, "w", -1000, 0, VP), { x: 0, y: 100, w: 700, h: 400 });
  assert.deepEqual(resizeRect(r, "w", 1000, 0, VP), { x: 380, y: 100, w: 320, h: 400 });
  assert.deepEqual(resizeRect(r, "n", 0, -40, VP), { x: 200, y: 60, w: 500, h: 440 });
  assert.deepEqual(resizeRect(r, "se", 20, 30, VP), { x: 200, y: 100, w: 520, h: 430 });
  assert.deepEqual(resizeRect(r, "nw", 1000, 1000, VP), { x: 380, y: 280, w: 320, h: 220 });
});

type Ev = Record<string, unknown>;
function element() {
  const on = new Map<string, Array<(e: Ev) => void>>();
  const classes = new Set<string>();
  const props = new Map<string, string>();
  const el = {
    children: [] as Array<{ attributes: Map<string, string> }>, attributes: new Map<string, string>(), hidden: false, className: "", title: "",
    classList: { toggle: (n: string, yes: boolean) => { if (yes) classes.add(n); else classes.delete(n); } },
    style: { setProperty: (k: string, v: string) => props.set(k, v), removeProperty: (k: string) => props.delete(k) },
    rect: { left: 200, top: 100, width: 500, height: 400 },
    getBoundingClientRect() { return this.rect; },
    append(...n: Array<{ attributes: Map<string, string> }>) { this.children.push(...n); },
    setAttribute(k: string, v: string) { this.attributes.set(k, v); },
    addEventListener(t: string, f: (e: Ev) => void) { on.set(t, [...(on.get(t) ?? []), f]); },
    fire(t: string, e: Ev = {}) { for (const f of on.get(t) ?? []) f({ button: 0, pointerId: 1, target: { closest: () => null }, currentTarget: el, preventDefault: () => {}, ...e }); },
    classes, props,
  };
  return el;
}

function managed(saved: Record<string, Layout> = {}) {
  const box = element(), header = element(), maxButton = element();
  const listeners: Array<() => void> = [];
  const small = { matches: false, addEventListener: (_: string, f: () => void) => listeners.push(f) };
  const view = { innerWidth: 1000, innerHeight: 700, addEventListener: (_: string, f: () => void) => listeners.push(f), matchMedia: () => small, document: { createElement: () => element() } };
  let type = "providers";
  const win = manageWindow(box as never, { header: header as never, maxButton: maxButton as never, type: () => type, load: (t: string) => saved[t], save: (t: string, l: Layout) => { saved[t] = l; }, view: view as never });
  const drag = (on: ReturnType<typeof element>, dx: number, dy: number) => { on.fire("pointerdown", { clientX: 10, clientY: 10 }); on.fire("pointermove", { clientX: 10 + dx, clientY: 10 + dy }); on.fire("pointerup"); };
  const edge = (name: string) => box.children.find((c) => c.attributes.get("data-edge") === name) as ReturnType<typeof element>;
  return { box, header, maxButton, saved, win, view, small, drag, edge, changed: () => listeners.forEach((f) => f()), as: (t: string) => { type = t; win.apply(); } };
}

test("the title bar moves a window and the edges and corners size it, remembered by the kind of dialog", () => {
  const m = managed();
  m.win.apply();
  assert.deepEqual([...m.box.classes], [], "nothing is placed until the owner places it");
  m.drag(m.header, 30, 20);
  assert.deepEqual(m.saved.providers, { x: 230, y: 120, w: 500, h: 400, max: false });
  assert.ok(m.box.classes.has("win-placed"));
  assert.equal(m.box.props.get("--win-x"), "230px");
  assert.equal(m.box.children.length, 8, "four edges and four corners");
  m.drag(m.edge("se"), 40, 10);
  assert.deepEqual(m.saved.providers, { x: 200, y: 100, w: 540, h: 410, max: false });
  m.as("settings");
  assert.deepEqual([...m.box.classes], [], "another kind of dialog has its own place");
  m.as("providers");
  assert.ok(m.box.classes.has("win-placed"));
});

test("a click, or a press on a control of the title bar, moves nothing", () => {
  const m = managed();
  m.drag(m.header, 2, 1);
  m.header.fire("pointerdown", { clientX: 10, clientY: 10, target: { closest: () => ({}) } });
  m.header.fire("pointermove", { clientX: 200, clientY: 200 });
  m.header.fire("pointerup");
  assert.deepEqual(m.saved, {});
});

test("maximise by the button or a double click, and restore to where it was", () => {
  const m = managed({ providers: { x: 40, y: 30, w: 600, h: 500, max: false } });
  m.win.apply();
  m.maxButton.fire("click");
  assert.ok(m.box.classes.has("win-max") && !m.box.classes.has("win-placed"));
  assert.equal(m.maxButton.attributes.get("aria-label"), "Restore");
  m.drag(m.header, 50, 50);
  assert.equal(m.saved.providers!.x, 40, "a maximised window is not dragged");
  m.header.fire("dblclick");
  assert.deepEqual(m.saved.providers, { x: 40, y: 30, w: 600, h: 500, max: false });
  assert.equal(m.box.props.get("--win-w"), "600px");
  assert.equal(m.maxButton.attributes.get("aria-label"), "Maximise");
});

test("a smaller viewport draws the window inside it without forgetting where it was", () => {
  const m = managed({ providers: { x: 500, y: 300, w: 480, h: 380, max: false } });
  m.view.innerWidth = 600; m.view.innerHeight = 400;
  m.changed();
  assert.deepEqual(["x", "y", "w", "h"].map((k) => m.box.props.get(`--win-${k}`)), ["120px", "20px", "480px", "380px"]);
  m.view.innerWidth = 1600; m.view.innerHeight = 900;
  m.changed();
  assert.equal(m.box.props.get("--win-x"), "500px");
});

test("on a small touch screen the window fits the screen and is neither moved nor maximised", () => {
  const m = managed({ providers: { x: 40, y: 30, w: 600, h: 500, max: true } });
  m.small.matches = true;
  m.changed();
  assert.deepEqual([...m.box.classes], []);
  assert.equal(m.maxButton.hidden, true);
  m.drag(m.header, 50, 50);
  m.header.fire("dblclick");
  assert.deepEqual(m.saved.providers, { x: 40, y: 30, w: 600, h: 500, max: true });
});

test("window layouts are presentation preferences: plain names and whole numbers only, and they can be cleared", () => {
  const db = openDb(":memory:");
  const layout = { providers: { x: 1, y: 2, w: 600, h: 400, max: false }, "auth-confirm": { max: true } };
  savePreferences(db, { windows: layout });
  assert.deepEqual(readPreferences(db).windows, layout);
  for (const bad of [{ a: { x: 1 } }, { a: { x: 1.5, y: 0, w: 1, h: 1 } }, { a: { x: -1, y: 0, w: 1, h: 1 } }, { "Bad Name": { max: true } }, { a: { max: true, other: 1 } }, { a: 3 }, []]) {
    assert.throws(() => savePreferences(db, { windows: bad }), /windows/, JSON.stringify(bad));
  }
  savePreferences(db, { windows: {} });
  assert.deepEqual(readPreferences(db).windows, {});
});
