// NEXUS-06, Stream G item E: the guided setup screen and the settings it is reopened from. It reports what the server
// detected and what to do about it. It never says a capability works unless the server says "ready", and it changes nothing.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { installFakeDom, byClass, byTag, textOf } from "../../testkit/fakedom.ts";
import { setupState, setupSheet, settingsSheet, matchingZones, SHEETS } from "../../ui/public/sheets.js";
import { setTimeZone } from "../../ui/public/dom.js";

installFakeDom();
after(() => setTimeZone("local"));

const item = (label: string, state: string, action?: string) => ({ label, state, detail: `${label} detail`, ...(action ? { action } : {}) });
const report = {
  mode: "demonstration",
  sections: [
    { id: "environment", title: "Environment", items: [item("Node.js", "ready")] },
    { id: "isolation", title: "Isolation", items: [item("Job limits", "unverified"), item("WSL2", "approval-required", "Approve the proposal first."), item("VM", "not-built"), item("Live agents", "unavailable"), item("Limits", "ready")] },
  ],
};
function ui(draft: Record<string, unknown> = {}, setup: unknown = report) {
  const calls: unknown[][] = [];
  return {
    draft, calls, setup, preferences: { mode: "normal", col: 62, row: 45, max: null, sidebar: "open", timeZone: "local" },
    redraw: () => { calls.push(["redraw"]); }, show: (name: string) => { calls.push(["show", name]); }, close: () => { calls.push(["close"]); },
    save: (patch: unknown) => { calls.push(["save", patch]); }, checkSetup: () => { calls.push(["check"]); },
    post: async () => { calls.push(["post"]); return undefined; },
  };
}
const buttons = (nodes: unknown) => byTag(nodes, "button");
const click = (nodes: unknown, name: string) => {
  const found = buttons(nodes).find((b) => (b.getAttribute("aria-label") ?? b.textContent).startsWith(name));
  assert.ok(found, `button ${name}; have ${buttons(nodes).map((b) => b.textContent).join(" | ")}`);
  found.click();
};

test("each state has its own words and mark, and only the server's 'ready' reads as ready", () => {
  assert.deepEqual(["ready", "unavailable", "unverified", "approval-required", "not-built", "simulated", "blocked"].map((s) => setupState(s).word),
    ["Ready", "Unavailable", "Not verified", "Needs your approval", "Not built", "Simulated", "Blocked"]);
  for (const other of ["READY", "operational", "ok", "", undefined]) {
    assert.equal(setupState(other as string).word, "Not verified", String(other));
    assert.doesNotMatch(setupState(other as string).cls, /ready/);
  }
  const css = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "style.css"), "utf8");
  for (const s of ["ready", "unavailable", "unverified", "approval-required", "not-built", "simulated", "blocked"]) assert.ok(css.includes(`.${setupState(s).cls}::before`), `a mark for ${s}`);
});

const only = (id: string, items: unknown[] = [item("Thing", "unavailable")]) => ({ mode: "demonstration", sections: [{ id, title: id, items }] });

test("what is not ready says what still works, and what is ready does not", () => {
  const items = [{ ...item("Browser", "unavailable", "Add one."), usable: "Everything but the browser check." }, item("Node.js", "ready")];
  const shown = byClass(setupSheet(ui({}, only("browser", items)) as never).body, "setup-item").map(textOf);
  assert.match(shown[0]!, /Still usable: Everything but the browser check\./);
  assert.doesNotMatch(shown[1]!, /Still usable/);
});

test("a section that leads somewhere offers to open it, remembers that the guide was left, and does nothing else", () => {
  const overview = { projects: [], pending: [], limits: { maxAgentSlots: 3 } };
  const open = (id: string, name: string) => {
    const u = Object.assign(ui({}, only(id)), { overview, projectId: "P" });
    u.show = (to: string, draft?: unknown) => { u.calls.push(["show", to, draft]); };
    const sheet = setupSheet(u as never);
    assert.deepEqual(u.calls, [], `drawing ${id} only reads`);
    for (const b of buttons(sheet.body).map((x) => x.textContent)) assert.doesNotMatch(b, /install|approve|enable|create|switch on/i);
    click(sheet.body, name);
    return u.calls;
  };
  const left = ["save", { setupDismissed: true }];
  assert.deepEqual(open("project", "New project"), [left, ["show", "new-project", { name: "", requirements: "", presetId: "" }]]);
  assert.deepEqual(open("team", "Open team presets"), [left, ["show", "presets", undefined]]);
  assert.deepEqual(open("providers", "Open providers"), [left, ["show", "providers", undefined]]);
  assert.deepEqual(open("limits", "Open limits"), [left, ["show", "limits", { maxAgentSlots: 3, projectId: "P" }]]);
  assert.deepEqual(open("approvals", "Open approvals"), [left, ["show", "inbox", undefined]]);
  const plain = buttons(setupSheet(ui({}, only("browser")) as never).body).map((b) => b.textContent);
  assert.deepEqual(plain.filter((t) => /^(New project|Open )/.test(t)), [], "nothing to open for a browser");
});

test("the first project and waiting decisions are counted from what the server lists", () => {
  const text = (id: string, projects: unknown[], pending: unknown[]) => textOf(setupSheet(Object.assign(ui({}, only(id)), { overview: { projects, pending, limits: {} } }) as never).body);
  assert.match(text("project", [], []), /You have no project yet\./);
  assert.match(text("project", [{ archived: true }], []), /You have no project yet\./);
  assert.match(text("project", [{ archived: false }, { archived: false }], []), /You have 2 projects\./);
  assert.match(text("approvals", [], []), /Nothing is waiting for your decision\./);
  assert.match(text("approvals", [], [{}]), /1 decision is waiting for you\./);
});

test("the guide says when the computer was looked at, so that checking again is not mistaken for looking again", () => {
  assert.match(textOf(setupSheet(ui() as never).body), /looked at when NEXUS started.*[Rr]estart NEXUS/s);
});

test("the guide shows one section at a time, says what mode this is, what to do, and offers nothing that acts", () => {
  const first = setupSheet(ui() as never);
  assert.equal(first.title, "Setup guide");
  assert.match(textOf(first.body), /Demonstration mode/);
  assert.match(textOf(first.body), /installs nothing and changes nothing/);
  assert.match(textOf(first.body), /Node\.js detail/);
  assert.doesNotMatch(textOf(first.body), /WSL2 detail/);
  const steps = byClass(first.body, "setup-step").map((b) => b.textContent);
  assert.match(steps[0]!, /Environment.*Ready/);
  assert.match(steps[1]!, /Isolation.*1 of 5 ready/);

  const u = ui({ step: 1 });
  const second = setupSheet(u as never);
  assert.match(textOf(second.body), /What to do: Approve the proposal first\./);
  const words = byClass(second.body, "setup-item").map((i) => byClass(i, "xs")[0]!.textContent);
  assert.deepEqual(words, ["Not verified", "Needs your approval", "Not built", "Unavailable", "Ready"]);
  for (const name of buttons(second.body).map((b) => b.textContent)) assert.doesNotMatch(name, /install|approve|enable|create|switch on/i);
  assert.deepEqual(u.calls, []);
});

test("back and next move between sections; checking again only asks; done closes", () => {
  const u = ui({});
  click(setupSheet(u as never).body, "Next");
  assert.equal(u.draft.step, 1);
  click(setupSheet(u as never).body, "Back");
  assert.equal(u.draft.step, 0);
  click(setupSheet(u as never).body, "Check again");
  click(setupSheet(u as never).body, "Done");
  assert.deepEqual(u.calls.filter((c) => c[0] !== "redraw"), [["check"], ["close"]]);
  assert.match(textOf(setupSheet(u as never).body), /open this again from Settings/);
});

test("operational is said only when the server says so, and an absent report says nothing is known", () => {
  assert.match(textOf(setupSheet(ui({}, { ...report, mode: "operational" }) as never).body), /Operational mode/);
  assert.match(textOf(setupSheet(ui({}, { ...report, mode: "anything" }) as never).body), /Demonstration mode/);
  assert.match(textOf(setupSheet(ui({}, null) as never).body), /not available/);
  assert.equal(SHEETS.setup, setupSheet);
  assert.equal(SHEETS.settings, settingsSheet);
});

test("settings choose the time zone, reset the panels and reopen the guide when there is one", () => {
  setTimeZone("Europe/Paris");
  const u = ui();
  const sheet = settingsSheet(u as never);
  assert.match(textOf(sheet.body), /Europe\/Paris \(UTC/);
  assert.match(textOf(sheet.body), /62.*45/);
  click(sheet.body, "Use UTC");
  click(sheet.body, "Use this computer");
  click(sheet.body, "Reset panel sizes");
  click(sheet.body, "Open setup guide");
  assert.deepEqual(u.calls.filter((c) => c[0] !== "redraw"), [["save", { timeZone: "UTC" }], ["save", { timeZone: "local" }], ["save", { col: 50, row: 50, max: null }], ["show", "setup"]]);
  assert.equal(buttons(settingsSheet(ui({}, null) as never).body).some((b) => b.textContent === "Open setup guide"), false, "no guide, no entry");
});

test("a time zone is found by typing part of its name", () => {
  assert.ok(matchingZones("paris").includes("Europe/Paris"));
  assert.ok(matchingZones("new york").includes("America/New_York"));
  assert.ok(matchingZones("a").length <= 8);
  assert.deepEqual(matchingZones("  "), []);
  assert.deepEqual(matchingZones("zzzz"), []);
});
