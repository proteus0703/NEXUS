// NEXUS-06: the execution resource limits in the Limits dialog. Two levels, the value in force, friendly units, and a
// plain statement of who enforces what. The server checks every value; the page only converts units and names the range.
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom, byClass, byTag, textOf, FakeElement } from "../../testkit/fakedom.ts";
import { LIMIT_FIELDS, limitsToSend, showLimit } from "../../ui/public/execution.js";
import { limitsSheet } from "../../ui/public/sheets.js";
import { DEFAULT_LIMITS, LIMIT_RANGES } from "../../src/isolation/limits.ts";
import { BROWSER_PROCESSES } from "../../src/browser/chrome.ts";

installFakeDom();

const ranges = LIMIT_RANGES;

test("every limit the server knows has a name and a unit a person reads", () => {
  assert.deepEqual(LIMIT_FIELDS.map((f) => f.key).sort(), Object.keys(DEFAULT_LIMITS).sort());
  assert.deepEqual([showLimit("durationMs", 600_000), showLimit("outputBytes", 16 * 1024 * 1024), showLimit("memoryMb", 1024), showLimit("durationMs", 1500), showLimit("diskMb", undefined)], ["600", "16", "1024", "1.5", ""]);
});

test("what is typed goes back in the server's units, blanks are left unset, and clearing everything sends nothing", () => {
  assert.deepEqual(limitsToSend({ durationMs: "90", outputBytes: "2", memoryMb: " 512 ", cpuPercent: "" }, {}, ranges), { limits: { durationMs: 90_000, outputBytes: 2 * 1024 * 1024, memoryMb: 512 } });
  assert.deepEqual(limitsToSend({ memoryMb: "" }, { memoryMb: 512 }, ranges), { limits: {} });
  // A value the friendly unit cannot write exactly is kept as it was while its text is left alone.
  assert.deepEqual(limitsToSend({ outputBytes: showLimit("outputBytes", 1500) }, { outputBytes: 1500 }, ranges), { limits: { outputBytes: 1500 } });
});

test("a value outside its range, or not a number, is refused by name in the unit on screen; nothing is dropped quietly", () => {
  const problem = (typed: Record<string, string>) => (limitsToSend(typed, {}, ranges) as { problem: string }).problem;
  assert.equal(problem({ memoryMb: "10" }), "Memory must be from 64 to 65536 MB.");
  assert.equal(problem({ durationMs: "90000" }), "Time per program must be from 0.1 to 86400 seconds.");
  assert.equal(problem({ processes: "2.5" }), "Processes at once must be a whole number from 1 to 512.");
  assert.equal(problem({ cpuPercent: "half" }), "Processor share must be from 1 to 100 %.");
});

const report = (set: Record<string, number>, effective: Record<string, number> = {}) => ({ set, effective: { ...DEFAULT_LIMITS, ...effective }, ranges });
function sheetUi(resources: unknown, draft: Record<string, unknown> = {}) {
  const calls: unknown[][] = [];
  return {
    calls, draft, resources, refusal: "",
    overview: { limits: { maxActiveProjects: 1, maxAgentSlots: 1, providerSlots: 1, maxRunsTotal: 1, budgetUnits: 1 } },
    saveResources: (projectId: string | null, limits: unknown) => { calls.push(["save", projectId, limits]); },
    post: async () => undefined, close: () => {}, redraw: () => { calls.push(["redraw"]); },
  };
}
const inputs = (body: unknown) => byTag(body as never, "input").filter((i) => /for (all projects|Greeting)/.test(i.getAttribute("aria-label") ?? ""));
const named = (body: unknown, label: string) => inputs(body).find((i) => i.getAttribute("aria-label") === label)!;
const press = (body: unknown, label: string) => byTag(body as never, "button").find((b) => b.textContent === label)!.click();
const type = (box: FakeElement, value: string) => { box.value = value; box.dispatch("input"); };

test("with local execution off the section is not there; while it is being read the dialog says so", () => {
  assert.doesNotMatch(textOf(limitsSheet(sheetUi(null) as never).body), /resource limits/i);
  assert.match(textOf(limitsSheet(sheetUi(undefined) as never).body), /resource limits.*Checking this computer/i);
});

test("both levels and the value in force are shown, with who enforces what", () => {
  const resources = { projectId: "P", name: "Greeting app", global: report({ memoryMb: 2048 }, { memoryMb: 2048 }), project: report({ memoryMb: 512, durationMs: 30_000 }, { memoryMb: 512, durationMs: 30_000 }) };
  const sheet = limitsSheet(sheetUi(resources) as never);
  const words = textOf(sheet.body);
  assert.match(words, /memory, processor share and process count are enforced by Windows/i);
  assert.match(words, /NEXUS itself/);
  assert.match(words, /stricter/);
  assert.equal(inputs(sheet.body).length, 2 * LIMIT_FIELDS.length);
  assert.equal(named(sheet.body, "Memory for all projects, MB").value, "2048");
  assert.equal(named(sheet.body, "Memory for Greeting app, MB").value, "512");
  assert.equal(named(sheet.body, "Time per program for all projects, seconds").value, "");
  assert.equal(named(sheet.body, "Time per program for Greeting app, seconds").value, "30");
  const inForce = byClass(sheet.body, "limit-force").map((e) => e.textContent);
  assert.ok(inForce.includes("512 MB") && inForce.includes("30 seconds"), inForce.join());
  // Closed until asked for, so that the dialog stays short.
  assert.ok(!(byTag(sheet.body, "details")[0] as unknown as { open?: boolean }).open);
});

test("what is said of the browser's limits is what is done to it", () => {
  const resources = { projectId: "P", name: "Greeting app", global: report({}), project: report({}) };
  const words = textOf(limitsSheet(sheetUi(resources) as never).body);
  assert.doesNotMatch(words, /browser NEXUS drives is under no memory, processor or process limit\./);
  assert.match(words, new RegExp(`On Windows, the browser NEXUS drives .*same memory and processor limits.*at least ${BROWSER_PROCESSES}.*not started`));
  assert.match(words, /Elsewhere it is under no memory, processor or process limit/);
});

test("saving one level sends all of that level's settings and no other's; a bad value is said, not sent", () => {
  const resources = { projectId: "P", name: "Greeting app", global: report({ memoryMb: 2048 }), project: report({ durationMs: 30_000 }) };
  const ui = sheetUi(resources);
  const body = limitsSheet(ui as never).body;
  type(named(body, "Processes at once for Greeting app"), "8");
  press(body, "Save for Greeting app");
  assert.deepEqual(ui.calls.at(-1), ["save", "P", { durationMs: 30_000, processes: 8 }]);
  press(body, "Save for all projects");
  assert.deepEqual(ui.calls.at(-1), ["save", null, { memoryMb: 2048 }]);
  type(named(body, "Memory for all projects, MB"), "1");
  const sent = ui.calls.filter((c) => c[0] === "save").length;
  press(body, "Save for all projects");
  assert.equal(ui.calls.filter((c) => c[0] === "save").length, sent);
  assert.match(textOf(limitsSheet(ui as never).body), /Memory must be from 64 to 65536 MB/);
});

test("with no project chosen only the installation's level is offered", () => {
  const sheet = limitsSheet(sheetUi({ projectId: null, name: "", global: report({}), project: null }) as never);
  assert.equal(byTag(sheet.body, "input").filter((i) => /for all projects/.test(i.getAttribute("aria-label") ?? "")).length, LIMIT_FIELDS.length);
  assert.equal(byTag(sheet.body, "button").filter((b) => b.textContent.startsWith("Save for")).length, 1);
});
