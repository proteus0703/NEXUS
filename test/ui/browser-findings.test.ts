// What qualifying NEXUS's own pages in the managed browser found (NEXUS-08, stream browser, phase 2). These tests hold the
// cause of each finding; how the pages look was checked in the real browser. SYNTHETIC agents and owner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter, AgentResponse } from "../../src/agents.ts";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { buildConfig, projectSummaries } from "../../src/ui/projects.ts";
import { answer } from "../../testkit/rig.ts";
import { SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { installFakeDom, textOf } from "../../testkit/fakedom.ts";
import { AGENTS, fixedClock, REQS } from "../../testkit/world.ts";

installFakeDom();
const { redrawKeepingFocus, redrawKeepingPlace } = await import("../../ui/public/dom.js");
const { presetsSheet } = await import("../../ui/public/sheets.js");

const page = (name: string): string => readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", name), "utf8").replaceAll("\r\n", "\n");
/** The rules of one selector, outside any @media block and inside the one given. */
function rules(css: string, media: string | null): string {
  const blocks = new Map<string | null, string>([[null, ""]]);
  let at: string | null = null;
  let depth = 0;
  for (const line of css.split(/\r?\n/)) {
    if (depth === 0 && line.startsWith("@media")) {
      depth = (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
      at = depth > 0 ? line.slice(0, line.indexOf("{")).trim() : null; // a block written on one line is closed by it
      continue;
    }
    if (at !== null) {
      depth += (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
      if (depth === 0) { at = null; continue; }
    }
    blocks.set(at, `${blocks.get(at) ?? ""}${line}\n`);
  }
  return blocks.get(media) ?? "";
}
const css = page("style.css");

// ---- the configuration box -----------------------------------------------------------------------------------------------

test("a configuration box longer than the room beside its chip stays on screen and scrolls", () => {
  // Seen: the reviewer's box began 89 px above a 1366x860 window, and at 720 px its provider and connection could not be reached.
  const base = rules(css, null);
  const box = /^\.config-pop \{[^}]*\}/m.exec(base)?.[0] ?? "";
  assert.match(box, /max-height: calc\(100vh - \d+px\)/);
  // It scrolls under its title bar, so that Close stays (the dialog corrective delta).
  assert.match(box, /overflow: hidden/);
  assert.match(base, /\.config-pop \.config-body \{[^}]*flex: 1; min-height: 0; overflow: auto; \}/);
  assert.match(box, /position-try-fallbacks: --within-window/);
  assert.match(base, /@position-try --within-window \{ top: \d+px; bottom: \d+px; align-self: start; \}/, "no taller than what is in it");
  // The browser takes the other position only if the box, margins included, fits there; else it stays where it overflows.
  const reserve = Number(/max-height: calc\(100vh - (\d+)px\)/.exec(box)?.[1]);
  const margin = Number(/margin: (\d+)px 0;/.exec(box)?.[1]);
  const [top, bottom] = [...(/@position-try --within-window \{ top: (\d+)px; bottom: (\d+)px;/.exec(base) ?? [])].slice(1).map(Number);
  assert.ok(reserve >= top! + bottom! + 2 * margin, `${reserve}px kept free, ${top! + bottom! + 2 * margin}px needed`);
});

// ---- the keyboard after a redraw ------------------------------------------------------------------------------------------

interface Fake { className: string; textContent: string; disabled: boolean; label: string | null; getAttribute(n: string): string | null; focus(): void; tagName: string }
function world() {
  let active: Fake | null = null;
  const body = { tagName: "BODY" } as Fake;
  const make = (textContent: string, more: Partial<Fake> = {}): Fake => {
    const e: Fake = { tagName: "BUTTON", className: "", textContent, disabled: false, label: null, getAttribute: (n) => (n === "aria-label" ? e.label : null), focus: () => { if (!e.disabled) active = e; }, ...more };
    return e;
  };
  let children: Fake[] = [];
  const box = { contains: (e: unknown) => children.includes(e as Fake), querySelectorAll: () => children };
  return {
    box, make,
    active: () => active ?? body,
    focus: (e: Fake | null) => { active = e; },
    /** What a redraw does in a browser: the old controls are gone, and the keyboard with them. */
    draw: (next: Fake[]) => () => { if (active && children.includes(active)) active = null; children = next; },
    put: (next: Fake[]) => { children = next; },
  };
}
const list = (w: ReturnType<typeof world>, value: string) => w.make(value, { className: "picker-button", label: `Reviewer model: ${value}` });

test("the keyboard stays on a list's button when the choice made with it redraws the page", () => {
  const w = world();
  const old = [list(w, "Claude Opus"), w.make("Cancel")];
  w.put(old);
  w.focus(old[0]!);
  const next = [list(w, "GPT compact"), w.make("Cancel")];
  redrawKeepingFocus(w.box as never, w.active as never, w.draw(next));
  assert.equal(w.active(), next[0]);
});

test("a control that is disabled while its request is out gets the keyboard back when it can take it", () => {
  const w = world();
  const old = [w.make("Reject")];
  w.put(old);
  w.focus(old[0]!);
  const busy = [w.make("Reject", { disabled: true })];
  redrawKeepingFocus(w.box as never, w.active as never, w.draw(busy));
  const after = [w.make("Reject")];
  redrawKeepingFocus(w.box as never, w.active as never, w.draw(after));
  assert.equal(w.active(), after[0]);
});

test("the keyboard is not taken from wherever it was moved to, nor given to a guess", () => {
  const w = world();
  const old = [w.make("Run the check")];
  w.put(old);
  w.focus(old[0]!);
  redrawKeepingFocus(w.box as never, w.active as never, w.draw([w.make("Run the check", { disabled: true })]));
  const elsewhere = w.make("Emergency halt all");
  w.focus(elsewhere);
  redrawKeepingFocus(w.box as never, w.active as never, w.draw([w.make("Run the check")]));
  assert.equal(w.active(), elsewhere);
  w.focus(null);
  const unrelated = [w.make("Run the check")];
  redrawKeepingFocus(w.box as never, w.active as never, w.draw(unrelated));
  assert.notEqual(w.active(), unrelated[0], "what was wanted once is forgotten when the keyboard has been elsewhere");

  const two = [w.make("Remove")];
  w.put(two);
  w.focus(two[0]!);
  redrawKeepingFocus(w.box as never, w.active as never, w.draw([w.make("Remove"), w.make("Remove")]));
  assert.equal(w.active().tagName, "BODY");
});

test("every part of the page that is redrawn keeps the keyboard this way, and closing the configuration box returns it to its chip", () => {
  const app = page("app.js");
  const part = (from: string, to: string) => app.slice(app.indexOf(from), app.indexOf(to));
  assert.match(part("function renderRegion(", "const ui = {"), /redrawKeepingFocus\(/);
  assert.match(part("function drawConfig()", "function renderPopAccess()"), /redrawKeepingFocus\(/);
  // The dialog is redrawn by redrawKeepingPlace, which is redrawKeepingFocus and the scroll position kept (provider dialog scroll regression).
  assert.match(part("function renderSheet()", "function openNewProject()"), /redrawKeepingPlace\(byId\("sheet-body"\)/);
  assert.match(String(redrawKeepingPlace), /redrawKeepingFocus\(box, active, draw\)/);
  assert.match(part("function closeConfig()", "function drawConfig()"), /config-\$\{[^}]+\}`\)\.focus\(\)/);
});

test("Escape closes the project list that lies over a narrow page, and leaves the keyboard on its button", () => {
  const app = page("app.js");
  const escape = app.slice(app.indexOf('if (e.key !== "Escape" || document.querySelector('));
  assert.match(escape.slice(0, escape.indexOf("\n  });")), /data-peek[\s\S]*peek\(false\)[\s\S]*button\("btn-nav"\)\.focus\(\)/);
});

// ---- narrow screens ------------------------------------------------------------------------------------------------------

test("messages that go away by themselves do not take the pointer from what is under them", () => {
  assert.match(rules(css, null), /^#toasts \{[^}]*pointer-events: none/m);
});

test("on a narrow screen the workflow stages take a row of their own, and a long digest wraps", () => {
  assert.match(rules(css, "@media (max-width: 900px)"), /#expert-bar \.strip \{[^}]*flex-basis: 100%/);
  assert.match(rules(css, null), /^\.approval li \{[^}]*overflow-wrap: anywhere/m);
});

test("on the smallest phones the four panel names are set to fit", () => {
  assert.match(rules(css, "@media (max-width: 360px)"), /#tabs button \{[^}]*font-size: 12px[^}]*padding-inline: 1px/);
});

// ---- provider, connection, model and effort ------------------------------------------------------------------------------

test("a preset's summary names each role's connection, beside provider, model and effort", () => {
  const db = openDb(":memory:");
  const config = buildConfig(db);
  const connection = config.connections.find((c) => c.status === "connected") ?? { id: "C-1", providerId: "openai", name: "Work account" };
  const role = { providerId: connection.providerId, connectionId: "C-1", modelId: config.providers.find((p) => p.id === connection.providerId)!.models[0]!.id, effort: null };
  const shown = { ...config, connections: [{ ...connection, id: "C-1", name: "Work account" }], presets: [{ id: "T-1", name: "Team", team: { architect: role, implementer: role, reviewer: role }, problems: [] }] };
  const sheet = presetsSheet({ config: shown, draft: {}, projectId: null, overview: { projects: [] }, post: async () => undefined, show: () => {}, redraw: () => {} } as never);
  assert.match(textOf(sheet.body), /on Work account \(/);
  db.close();
});

test("a project's settings name the provider beside model, effort and connection", () => {
  const sheets = page("sheets.js");
  const settings = sheets.slice(sheets.indexOf("export function projectSheet("), sheets.indexOf("workspaceSettings(ui, p.id)"));
  assert.match(settings, /providerName/);
});

// ---- work that waits for the owner ---------------------------------------------------------------------------------------

test("a project whose finished work waits for the owner's choice is shown as waiting, not idle", async () => {
  const real = new SimulatedImplementer(AGENTS.implementer);
  let release!: () => void;
  let begun!: () => void;
  const started = new Promise<void>((r) => { begun = r; });
  const held: AgentAdapter = {
    agentId: AGENTS.implementer, role: "implementer", kind: "simulated",
    run: async (req) => {
      const response: AgentResponse = await real.run(req);
      req.context.record?.completed(response);
      begun();
      await new Promise<void>((r) => { release = r; });
      return response;
    },
  };
  const db = openDb(":memory:");
  const build = () => new Engine({ db, authenticator: new SyntheticAuthenticator(), now: fixedClock(), agents: [new SimulatedArchitect(AGENTS.architect, {}), held, new SimulatedReviewer(AGENTS.reviewer, {})] });
  const first = build();
  first.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1" });
  first.freezeRequirements("P-1", REQS);
  const id = first.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  first.start("P-1", id);
  await first.runToWait("P-1", id);
  answer(first, "P-1", id);
  const running = first.step("P-1", id);
  await started;
  first.shutDown();
  release();
  await running;

  const next = build();
  next.recover();
  answer(next, "P-1", id);
  assert.equal(next.approvals.openRequest("P-1", id), null, "no question is open: the choice is made on the assignment itself");
  assert.equal(next.completedWork("P-1", id).length, 1);
  const [project] = projectSummaries({ engine: next, db, inFlight: new Set(), queued: () => [] }).projects;
  assert.equal(project!.status, "waiting");
  db.close();
});

// ---- the setup guide's buttons --------------------------------------------------------------------------------------------

test("the setup guide's buttons stay in the dialog however long a section is", () => {
  // Seen: on the first visit at 1366x860, the dialog every new owner sees first, Back, Next, Check again and Done were half cut off.
  // They are now held by the rule every marked footer shares (the dialog corrective delta).
  assert.match(css, /#sheet-body > \.dialog-footer \{[^}]*position: sticky[^}]*background: var\(--surface\)/);
  // What the keyboard scrolls to is not left under them, however many rows they take.
  assert.match(css, /#sheet-body \{ scroll-padding-bottom: var\(--win-foot, 0px\); \}/);
});

// Provider dialog scroll regression: replacing what a scrolled box holds puts a browser's box back at its top.
test("a dialog redrawn where it stands stays scrolled where it was, and the keyboard stays on its control", () => {
  const w = world();
  const old = [w.make("Refresh"), w.make("Save the connection")];
  w.put(old);
  w.focus(old[1]!);
  const box = Object.assign(w.box, { scrollTop: 640 });
  const next = [w.make("Refresh"), w.make("Save the connection")];
  // What a browser does: with its contents replaced, the box is at its top again.
  redrawKeepingPlace(box as never, w.active as never, () => { w.draw(next)(); box.scrollTop = 0; });
  assert.equal(box.scrollTop, 640);
  assert.equal(w.active(), next[1]);
  box.scrollTop = 0;
  redrawKeepingPlace(box as never, w.active as never, w.draw([w.make("Refresh")]));
  assert.equal(box.scrollTop, 0, "a box at its top stays there");
});
