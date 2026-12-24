// The dialog windows in a real headless browser, with real mouse and key input, against a real NEXUS: moving, sizing,
// maximising, what is remembered, the viewport's edges, the footer of a long form, a confirmation over a dialog, and a
// small touch screen. Disposable data, stand-in providers, no model. Skipped with no browser.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { findChrome } from "../../src/browser/chrome.ts";
import { OPERATIONAL_ROOT } from "../../src/ui/confine.ts";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { writePreferences } from "../../src/ui/preferences.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { cleanupScratch, raw, startHarness } from "./harness.ts";

const CHROME = findChrome();
const SKIP = CHROME === null ? "BLOCKED: no browser is set up for NEXUS (NEXUS_BROWSER_PATH); the personal Chrome is never used" : false;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
after(cleanupScratch);

type Rect = { x: number; y: number; w: number; h: number };

async function browser(url: string) {
  const profile = tempDir("wb-");
  const child = spawn(CHROME!, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile.dir}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "about:blank"], { stdio: "ignore" });
  const ended = new Promise<void>((done) => child.once("exit", () => done()));
  const active = join(profile.dir, "DevToolsActivePort");
  for (let i = 0; i < 200 && !(existsSync(active) && readFileSync(active, "utf8").includes("\n")); i++) await sleep(100);
  const port = readFileSync(active, "utf8").split("\n")[0];
  type Target = { type: string; webSocketDebuggerUrl: string };
  let target: Target | undefined;
  for (let i = 0; i < 100 && !target; i++) { target = ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Target[]).find((t) => t.type === "page"); if (!target) await sleep(100); }
  const socket = new WebSocket(target!.webSocketDebuggerUrl);
  await new Promise((r) => socket.addEventListener("open", r));
  let next = 0;
  /** What the browser answers a command with; only an evaluation's value is read. */
  type Reply = { result: { value?: unknown } };
  const waiting = new Map<number, (result: Reply) => void>();
  const refused: string[] = [];
  socket.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id) waiting.get(m.id)?.(m.result);
    // A style the page's policy refused, or an error of its scripts, would be said here.
    else if (m.method === "Runtime.exceptionThrown" || (m.method === "Log.entryAdded" && m.params.entry.level === "error" && /Content Security|Refused/i.test(m.params.entry.text))) refused.push(JSON.stringify(m.params).slice(0, 300));
  });
  const send = (method: string, params: object = {}) => new Promise<Reply>((r) => { const id = ++next; waiting.set(id, r); socket.send(JSON.stringify({ id, method, params })); });
  await send("Runtime.enable");
  await send("Log.enable");
  const run = async <T = unknown>(expression: string): Promise<T> => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value as T;
  const until = async (expression: string, what: string): Promise<void> => {
    for (let i = 0; i < 100; i++) { if (await run(`!!(${expression})`)) return; await sleep(100); }
    assert.fail(`${what}: ${await run("document.body.innerText.slice(0, 600)")}`);
  };
  const size = async (width: number, height: number, touch = false) => {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: touch });
    await send("Emulation.setTouchEmulationEnabled", { enabled: touch });
    await sleep(500);
  };
  const mouse = (type: string, x: number, y: number, clickCount = 1) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount });
  const drag = async (x: number, y: number, dx: number, dy: number) => {
    await mouse("mousePressed", x, y);
    for (let i = 1; i <= 4; i++) await mouse("mouseMoved", x + (dx * i) / 4, y + (dy * i) / 4);
    await mouse("mouseReleased", x + dx, y + dy);
    await sleep(300);
  };
  const press = async (x: number, y: number, count = 1) => { await mouse("mousePressed", x, y, count); await mouse("mouseReleased", x, y, count); };
  const rect = (selector: string): Promise<Rect> => run(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()`);
  const click = async (selector: string) => { await until(`document.querySelector(${JSON.stringify(selector)})`, selector); await run(`document.querySelector(${JSON.stringify(selector)}).click()`); await sleep(500); };
  const key = async (name: string, code: number) => { for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: name, code: name, windowsVirtualKeyCode: code }); await sleep(300); };
  await size(1366, 900);
  await send("Page.navigate", { url });
  await sleep(1500);
  return {
    run, until, size, drag, press, rect, click, key, refused,
    reload: async () => { await send("Page.reload"); await sleep(1500); },
    close: async () => {
      void send("Browser.close");
      await Promise.race([ended, sleep(5000)]);
      child.kill();
      await ended;
      socket.close();
      await sleep(500);
      profile.cleanup();
    },
  };
}
type Tab = Awaited<ReturnType<typeof browser>>;

/** A point of the title bar with nothing on it. */
const grip = async (tab: Tab, header: string): Promise<[number, number]> => { const h = await tab.rect(header); return [h.x + 30, h.y + h.h / 2]; };
const inside = (r: Rect, w: number, h: number): boolean => r.x >= 0 && r.y >= 0 && r.x + r.w <= w && r.y + r.h <= h;
const same = (a: Rect, b: Rect, what: string): void => { for (const k of ["x", "y", "w", "h"] as const) assert.ok(Math.abs(a[k] - b[k]) <= 1, `${what}: ${JSON.stringify(a)} is not ${JSON.stringify(b)}`); };

test("the dialogs of the workspace move, size, maximise, remember their place and stay on the screen", { skip: SKIP, timeout: 120_000 }, async () => {
  const nexus = await startHarness();
  const tab = await browser(nexus.server.openUrl);
  try {
    await tab.until(`document.querySelector("#nav-settings")`, "the page");
    await sleep(800);
    await tab.click("#nav-providers");
    assert.equal(await tab.run(`document.activeElement.id`), "sheet-close", "the keyboard starts where it did");
    const first = await tab.rect("#sheet");

    await tab.drag(...await grip(tab, "#sheet-header"), 90, 40);
    const moved = await tab.rect("#sheet");
    same(moved, { ...first, x: first.x + 90, y: first.y + 40 }, "moved by the title bar");

    await tab.drag(moved.x + moved.w - 5, moved.y + moved.h - 5, -100, -120);
    const smaller = await tab.rect("#sheet");
    same(smaller, { ...moved, w: moved.w - 100, h: moved.h - 120 }, "sized from a corner");
    await tab.drag(smaller.x + 2, smaller.y + smaller.h / 2, -40, 0);
    const wider = await tab.rect("#sheet");
    same(wider, { ...smaller, x: smaller.x - 40, w: smaller.w + 40 }, "sized from an edge");

    await tab.click("#sheet-max");
    same(await tab.rect("#sheet"), { x: 0, y: 0, w: 1366, h: 900 }, "maximised");
    assert.equal(await tab.run(`document.querySelector("#sheet-max").getAttribute("aria-label")`), "Restore");
    await tab.click("#sheet-max");
    same(await tab.rect("#sheet"), wider, "restored");
    const [x, y] = await grip(tab, "#sheet-header");
    await tab.press(x, y); await tab.press(x, y, 2); await sleep(300);
    same(await tab.rect("#sheet"), { x: 0, y: 0, w: 1366, h: 900 }, "maximised by a double click");
    const [mx, my] = await grip(tab, "#sheet-header");
    await tab.press(mx, my); await tab.press(mx, my, 2); await sleep(300);
    same(await tab.rect("#sheet"), wider, "restored by a double click");

    // Escape still closes, and each kind of dialog has its own place.
    await tab.key("Escape", 27);
    assert.equal(await tab.run(`document.querySelector("#sheet").open`), false);
    await tab.click("#nav-settings");
    assert.notDeepEqual(await tab.rect("#sheet"), wider);
    await tab.click("#sheet-close");
    await tab.reload();
    await tab.until(`document.querySelector("#nav-providers")`, "the page again");
    await sleep(800);
    await tab.click("#nav-providers");
    same(await tab.rect("#sheet"), wider, "remembered over a reload");

    await tab.size(700, 500);
    assert.ok(inside(await tab.rect("#sheet"), 700, 500), JSON.stringify(await tab.rect("#sheet")));
    await tab.size(1366, 900);
    same(await tab.rect("#sheet"), wider, "back where it was when there is room again");
    await tab.drag(...await grip(tab, "#sheet-header"), 3000, 3000);
    assert.ok(inside(await tab.rect("#sheet"), 1366, 900), "not dragged off the screen");
    await tab.click("#sheet-close");

    // A long form in a short window: the title bar and the buttons stay, and what is between them scrolls.
    await tab.click("#btn-new-project");
    const form = await tab.rect("#sheet");
    await tab.drag(form.x + form.w / 2, form.y + form.h - 2, 0, -380);
    const view = async () => {
      const [dialog, header, footer] = [await tab.rect("#sheet"), await tab.rect("#sheet-header"), await tab.rect("#sheet-body > .actions:last-child")];
      assert.ok(header.y >= dialog.y && footer.y + footer.h <= dialog.y + dialog.h + 1 && footer.y >= header.y + header.h, JSON.stringify({ dialog, header, footer }));
    };
    assert.ok(await tab.run(`(() => { const b = document.querySelector("#sheet-body"); return b.scrollHeight > b.clientHeight; })()`), "there is something to scroll");
    await view();
    await tab.run(`document.querySelector("#sheet-body").scrollTop = 10000`);
    await view();
    await tab.click("#sheet-close");

    await tab.click("#nav-settings");
    await tab.run(`[...document.querySelectorAll("#sheet-body button")].find((b) => b.textContent === "Reset window positions and sizes").click()`);
    await sleep(500);
    await tab.click("#sheet-close");
    await tab.click("#nav-providers");
    same(await tab.rect("#sheet"), first, "reset");
    await tab.click("#sheet-close");

    // The configuration box of this demonstration is a window too.
    await tab.click("#config-architect");
    const pop = await tab.rect("#pop-architect");
    await tab.drag(...await grip(tab, "#pop-architect-header"), 60, 30);
    const at = await tab.rect("#pop-architect");
    assert.ok(Math.abs(at.x - pop.x - 60) <= 1 || inside(at, 1366, 900), JSON.stringify({ pop, at }));
    assert.notDeepEqual(at, pop);
    await tab.click("#pop-architect-max");
    same(await tab.rect("#pop-architect"), { x: 0, y: 0, w: 1366, h: 900 }, "the box maximised");
    await tab.click("#pop-architect-max");
    await tab.click("#pop-architect-close");
    assert.equal(await tab.run(`document.querySelector("#pop-architect").hidden`), true);

    // A small touch screen: the dialog is the screen; nothing is moved, and Close is big enough to touch.
    for (const [w, h] of [[390, 780], [900, 700]] as const) {
      await tab.size(w, h, true);
      await tab.run(`document.querySelector("#nav-settings").click()`);
      await sleep(500);
      same(await tab.rect("#sheet"), { x: 0, y: 0, w, h }, `touch ${w}x${h}`);
      assert.equal(await tab.run(`getComputedStyle(document.querySelector("#sheet-max")).display`), "none");
      const close = await tab.rect("#sheet-close");
      assert.ok(close.w >= 44 && close.h >= 44 && inside(close, w, h), JSON.stringify(close));
      await tab.click("#sheet-close");
    }
    assert.deepEqual(tab.refused, [], "no refused style and no script error");
  } finally {
    await tab.close();
    await nexus.close();
  }
});

test("the sign-in and a confirmation over a dialog are windows too, and each closes only itself", { skip: SKIP, timeout: 120_000 }, async () => {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
  const auth = openOwnerAuth({ dir, kdf: { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 } });
  let env: ReturnType<typeof createOperationalEnv> | undefined, server: Awaited<ReturnType<typeof createUiServer>> | undefined, tab: Tab | undefined;
  try {
    env = createOperationalEnv({ dir, auth, delayMs: 0, execution: true });
    server = await createUiServer({ engine: env.engine, db: env.db, auth, port: 0, scheduler: env.scheduler, execution: env.execution, requireAccessKey: true });
    tab = await browser(server.openUrl);
    await tab.until(`document.querySelector("dialog.auth[open]")`, "the first-run screen");
    assert.equal(await tab.run(`document.activeElement.id`), "auth-field-0");
    assert.equal(await tab.run(`document.querySelector("dialog.auth .win-header [aria-label=Close]").hidden`), true);
    const before = await tab.rect("dialog.auth");
    await tab.drag(...await grip(tab, "dialog.auth .win-header"), 80, 30);
    same(await tab.rect("dialog.auth"), { ...before, x: before.x + 80, y: before.y + 30 }, "the sign-in moved");
    await tab.key("Escape", 27);
    assert.equal(await tab.run(`document.querySelector("dialog.auth").open`), true, "the way in does not close");
    const password = JSON.stringify(randomBytes(18).toString("base64url"));
    await tab.run(`(() => { for (const f of document.querySelectorAll("dialog.auth input[type=password]")) f.value = ${password}; document.querySelector("dialog.auth form").requestSubmit(); })()`);
    await tab.until(`!document.querySelector("dialog.auth").open && document.querySelector("#nav-settings")`, "signed in");
    await sleep(1200);
    if (await tab.run(`document.querySelector("#sheet").open`)) await tab.click("#sheet-close");

    // Real presses: a browser groups dialogs that no gesture of the owner opened, and one Escape would close them all.
    const tap = async (selector: string) => { const r = await tab!.rect(selector); await tab!.press(r.x + r.w / 2, r.y + r.h / 2); await sleep(500); };
    await tap("#nav-settings");
    const under = await tab.rect("#sheet");
    await tab.run(`(() => { const b = [...document.querySelectorAll("#sheet-body button")].find((b) => b.textContent === "Change password"); b.id = "under-test"; b.scrollIntoView({ block: "center" }); })()`);
    await tap("#under-test");
    await tab.until(`document.querySelector("dialog.auth[open]")`, "the password form over Settings");
    assert.equal(await tab.run(`document.querySelectorAll("dialog:modal").length`), 2);
    await tab.click("dialog.auth .win-max-button");
    same(await tab.rect("dialog.auth"), { x: 0, y: 0, w: 1366, h: 900 }, "the confirmation maximised");
    await tab.click("dialog.auth .win-max-button");
    await tab.key("Escape", 27);
    assert.deepEqual(await tab.run(`[document.querySelector("dialog.auth").open, document.querySelector("#sheet").open]`), [false, true], "only the one on top closed");
    same(await tab.rect("#sheet"), under, "what was under it did not move");
    assert.deepEqual(tab.refused, []);
  } finally {
    await tab?.close();
    await server?.close();
    await env?.closeExecution();
    env?.close();
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the corrective delta: footers, small screens, keyboard focus, and where the keyboard goes back to -------------------------

/** The words of the button rows that are held in view. */
const pinned = (tab: Tab): Promise<string[]> => tab.run(`[...document.querySelectorAll("#sheet-body .actions")].filter((a) => getComputedStyle(a).position === "sticky").map((a) => a.textContent)`);
/** Tabs through a dialog and names every control that the held footer covers when the keyboard is on it. */
async function hidden(tab: Tab, presses: number): Promise<string[]> {
  const covered: string[] = [];
  for (let i = 0; i < presses; i++) {
    await tab.key("Tab", 9);
    const found = await tab.run<string | null>(`(() => {
      const at = document.activeElement, foot = document.querySelector("#sheet-body > .dialog-footer");
      if (!at || !foot || foot.contains(at) || !document.querySelector("#sheet-body").contains(at)) return null;
      const a = at.getBoundingClientRect(), f = foot.getBoundingClientRect(), s = document.querySelector("#sheet-body").getBoundingClientRect();
      return a.bottom > f.top + 1 && a.top < f.bottom - 1 || a.bottom > s.bottom + 1 || a.top < s.top - 1
        ? (at.getAttribute("aria-label") || at.textContent || at.tagName) + " " + JSON.stringify([Math.round(a.top), Math.round(a.bottom), Math.round(f.top), Math.round(s.top)]) : null;
    })()`);
    if (found) covered.push(found);
  }
  return covered;
}

test("only a dialog's own navigation row is held in view, and the role box hands the keyboard back after it was moved", { skip: SKIP, timeout: 120_000 }, async () => {
  const nexus = await startHarness();
  const tab = await browser(nexus.server.openUrl);
  try {
    await tab.until(`document.querySelector("#nav-settings")`, "the page");
    await sleep(800);
    await tab.click("#btn-new-project");
    assert.deepEqual(await pinned(tab), ["Create projectCancel"]);
    await tab.click("#sheet-close");
    for (const [open, what] of [["#btn-project-settings", "Archive and the other section actions"], ["#nav-presets", "a preset's own actions"], ["#btn-pending", "a decision's own action"], ["#nav-settings", "a setting's own action"]] as const) {
      await tab.run(`document.querySelector("#sheet").open && document.querySelector("#sheet").close()`);
      await tab.click(open);
      assert.equal(await tab.run(`document.querySelector("#sheet").open`), true, open);
      assert.deepEqual(await pinned(tab), [], what);
    }
    await tab.click("#sheet-close");

    const chip = await tab.rect("#config-architect");
    const tap = async (selector: string) => { const r = await tab.rect(selector); await tab.press(r.x + r.w / 2, r.y + r.h / 2); await sleep(500); };
    const openBox = async () => { await tab.press(chip.x + chip.w / 2, chip.y + chip.h / 2); await sleep(500); assert.equal(await tab.run(`document.querySelector("#pop-architect").hidden`), false); };
    const back = async (how: string) => assert.equal(await tab.run(`document.querySelector("#pop-architect").hidden && document.activeElement.id`), "config-architect", how);
    await tab.size(1366, 620);
    await tab.run(`document.querySelector("#config-reviewer").click()`);
    await sleep(500);
    assert.ok(inside(await tab.rect("#pop-reviewer"), 1366, 620) && inside(await tab.rect("#pop-reviewer-close"), 1366, 620), JSON.stringify(await tab.rect("#pop-reviewer")));
    await tab.run(`document.querySelector("#pop-reviewer-close").click()`);
    await tab.size(1366, 900);
    await openBox();
    await tab.drag(...await grip(tab, "#pop-architect-header"), 70, 40);
    await tab.key("Escape", 27);
    await back("Escape after a move");
    await openBox();
    const box = await tab.rect("#pop-architect");
    await tab.drag(box.x + box.w - 5, box.y + box.h - 5, -30, -30);
    await tap("#pop-architect-close");
    await back("Close after a resize");
    await openBox();
    await tab.drag(...await grip(tab, "#pop-architect-header"), -20, 10);
    await tap("#pop-architect-max");
    await tab.key("Escape", 27);
    await back("Escape after maximise");
    assert.deepEqual(tab.refused, []);
  } finally {
    await tab.close();
    await nexus.close();
  }
});

test("small touch screens and wrapped footers: every dialog stays usable and the keyboard is never under the buttons", { skip: SKIP, timeout: 150_000 }, async () => {
  const nexus = await startHarness();
  const tab = await browser(nexus.server.openUrl);
  try {
    await tab.until(`document.querySelector("#nav-settings")`, "the page");
    await sleep(800);
    // A short window on a computer, then a phone with its keyboard up.
    for (const [w, h, touch] of [[1366, 420, false], [390, 420, true]] as const) {
      await tab.size(w, h, touch);
      await tab.run(`document.querySelector("#btn-new-project").click()`);
      await sleep(500);
      assert.deepEqual(await hidden(tab, 14), [], `new project at ${w}x${h}`);
      await tab.run(`document.querySelector("#sheet").close()`);
    }
    // The role box is not the whole screen: it fits it, and its title bar and Close stay while it scrolls.
    for (const [w, h] of [[390, 420], [740, 360]] as const) {
      await tab.size(w, h, true);
      await tab.run(`document.querySelector("#config-architect").click()`);
      await sleep(500);
      const box = await tab.rect("#pop-architect");
      assert.ok(inside(box, w, h), `${w}x${h} ${JSON.stringify(box)}`);
      await tab.run(`(() => { for (const e of [document.querySelector("#pop-architect"), document.querySelector("#pop-architect-body")]) e.scrollTop = 10000; })()`);
      const close = await tab.rect("#pop-architect-close");
      assert.ok(inside(close, w, h) && close.y >= box.y && close.w >= 44, `Close stays at ${w}x${h}: ${JSON.stringify({ box, close })}`);
      assert.ok(await tab.run(`(() => { const b = [...document.querySelectorAll("#pop-architect-body .actions button")].at(-1); b.scrollIntoView({ block: "nearest" }); const r = b.getBoundingClientRect(); return r.bottom <= innerHeight && r.top >= 0; })()`), "Cancel is reachable");
      await tab.run(`document.querySelector("#pop-architect-close").click()`);
    }
  } finally {
    await tab.close();
    await nexus.close();
  }
});

test("the setup wizard, its wrapped buttons and the sign-in screens on a phone; the role dialog gives the keyboard back", { skip: SKIP, timeout: 150_000 }, async () => {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
  const auth = openOwnerAuth({ dir, kdf: { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 } });
  let env: ReturnType<typeof createOperationalEnv> | undefined, server: Awaited<ReturnType<typeof createUiServer>> | undefined, tab: Tab | undefined;
  try {
    env = createOperationalEnv({ dir, auth, delayMs: 0, execution: true, providers: true,
      programs: { askProgram: async () => ({ code: 1, out: "" }), ollama: async () => { throw new Error("not running"); } } });
    server = await createUiServer({ engine: env.engine, db: env.db, auth, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
    tab = await browser(server.openUrl);
    await tab.until(`document.querySelector("dialog.auth[open]")`, "the first-run screen");
    for (const [w, h] of [[390, 420], [740, 360]] as const) {
      await tab.size(w, h, true);
      const box = await tab.rect("dialog.auth");
      assert.ok(inside(box, w, h), `sign-in at ${w}x${h}: ${JSON.stringify(box)}`);
      assert.ok(await tab.run(`(() => { const b = document.querySelector("dialog.auth .auth-actions button.primary"); b.scrollIntoView({ block: "nearest" }); const r = b.getBoundingClientRect(); return r.bottom <= innerHeight && r.top >= 0; })()`));
    }
    await tab.size(390, 420, true);
    const password = JSON.stringify(randomBytes(18).toString("base64url"));
    await tab.run(`(() => { for (const f of document.querySelectorAll("dialog.auth input[type=password]")) f.value = ${password}; document.querySelector("dialog.auth form").requestSubmit(); })()`);
    await tab.until(`document.querySelector("#sheet[open][data-sheet=setup-wizard] .dialog-footer")`, "the wizard");
    await sleep(800);
    const next = async () => { await tab!.run(`[...document.querySelectorAll("#sheet-body .dialog-footer button")].find((b) => b.textContent === "Continue").click()`); await sleep(600); };
    await next();
    const [foot, one] = [await tab.rect("#sheet-body .dialog-footer"), await tab.rect("#sheet-body .dialog-footer button")];
    assert.ok(foot.h > one.h * 1.8, `the footer's buttons wrap here: ${JSON.stringify({ foot, one })}`);
    assert.deepEqual(await pinned(tab), ["BackContinueSkip for nowAdd later"]);
    assert.deepEqual(await hidden(tab, 16), [], "wizard at 390x420");

    // Back on a computer: the role dialog, moved and sized, hands the keyboard back to its button.
    await tab.run(`document.querySelector("#sheet").close()`);
    await tab.size(1366, 900);
    env.engine.registry.registerProject({ id: "P-role", name: "Role", workspaceRoot: join(dir, "w") });
    await tab.reload();
    await tab.until(`document.querySelector("#config-architect")`, "the workspace");
    await sleep(1200);
    await tab.run(`document.querySelector("#sheet").open && document.querySelector("#sheet").close()`);
    const tap = async (selector: string) => { const r = await tab!.rect(selector); await tab!.press(r.x + r.w / 2, r.y + r.h / 2); await sleep(600); };
    for (const how of ["Escape", "Close"] as const) {
      await tap("#config-architect");
      assert.equal(await tab.run(`document.querySelector("#sheet").getAttribute("data-sheet")`), "role-config");
      await tab.drag(...await grip(tab, "#sheet-header"), 50, 30);
      const box = await tab.rect("#sheet");
      await tab.drag(box.x + box.w - 5, box.y + box.h - 5, -40, -40);
      if (how === "Escape") await tab.key("Escape", 27); else await tap("#sheet-close");
      await sleep(300);
      assert.equal(await tab.run(`!document.querySelector("#sheet").open && document.activeElement.id`), "config-architect", how);
    }
  } finally {
    await tab?.close();
    await server?.close();
    await env?.closeExecution();
    env?.close();
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the default team stage with saved roles awaiting consent: the keyboard is never under the wizard's own buttons", { skip: SKIP, timeout: 150_000 }, async () => {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
  const auth = openOwnerAuth({ dir, kdf: { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 } });
  let env: ReturnType<typeof createOperationalEnv> | undefined, server: Awaited<ReturnType<typeof createUiServer>> | undefined, tab: Tab | undefined;
  try {
    // A stand-in for the program's version question; no provider program is started and no model is called.
    env = createOperationalEnv({ dir, auth, delayMs: 0, execution: true, providers: true,
      programs: { askProgram: async (program) => (program === "claude" ? { code: 0, out: "2.1.354 (Claude Code)" } : { code: 1, out: "" }), ollama: async () => { throw new Error("not running"); } } });
    server = await createUiServer({ engine: env.engine, db: env.db, auth, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
    const secret = randomBytes(18).toString("base64url");
    const headers: Record<string, string> = { "content-type": "application/json", "x-nexus-ui-token": server.token };
    const post = async (path: string, body: unknown): Promise<{ token: string; id: string }> => {
      const r = await raw(server!.port, "POST", path, { headers, body: JSON.stringify(body) });
      assert.equal(r.status, 200, r.text);
      return (r.json as { result: { token: string; id: string } }).result;
    };
    headers["x-nexus-session"] = (await post("/api/auth/register", { password: secret })).token;
    await post("/api/onboarding-scan", {});
    const connect = async (name: string, nativeTools: string[]) => (await post("/api/provider-connection-save", { name, providerId: "claude-code", modelId: "claude-opus-5-6", effort: "automatic", tools: [], nativeTools, permissionMode: "dontAsk", acceptCharges: true })).id as string;
    const reader = await connect("Default reader", ["Read", "Glob", "Grep"]);
    const builder = await connect("Default builder", ["Read", "Glob", "Grep", "Edit", "Write"]);
    writePreferences(env.db, { defaultTeam: { architect: reader, implementer: builder, reviewer: reader }, onboarding: { status: "open", stage: 2, skipped: [] } });

    tab = await browser(server.openUrl);
    await tab.until(`document.querySelector("dialog.auth[open] input[type=password]")`, "the sign-in screen");
    await tab.run(`(() => { document.querySelector("dialog.auth input[type=password]").value = ${JSON.stringify(secret)}; document.querySelector("dialog.auth form").requestSubmit(); })()`);
    const consents = `[...document.querySelectorAll("#sheet-body .wizard-card button")].filter((b) => b.textContent === "Give consent")`;
    await tab.until(`document.querySelector("#sheet[open][data-sheet=setup-wizard]") && ${consents}.length === 2`, "the team stage with two connections awaiting consent");
    for (const [w, h, touch] of [[500, 520, false], [390, 780, true], [1366, 900, false]] as const) {
      await tab.size(w, h, touch);
      await tab.run(`(() => { document.querySelector("#sheet-body").scrollTop = 0; document.querySelector("#sheet-close").focus(); })()`);
      assert.deepEqual(await hidden(tab, 40), [], `team stage at ${w}x${h}`);
    }
    assert.deepEqual(tab.refused, []);
  } finally {
    await tab?.close();
    await server?.close();
    await env?.closeExecution();
    env?.close();
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
