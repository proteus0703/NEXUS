// The activity cards (NEXUS-04B §4), rendered into a fake DOM from the demonstration's own overview.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { byClass, byTag, installFakeDom, textOf, FakeElement } from "../../testkit/fakedom.ts";
import { activityRows, activitySummary } from "../../ui/public/activity.js";
import { renderRows, renderSummary } from "../../ui/public/activity-view.js";
import { buildOverview } from "../../src/ui/readmodel.ts";
import { cleanupScratch, demoEnv } from "./harness.ts";

installFakeDom();
after(cleanupScratch);

async function setup(gateOk = true) {
  const env = await demoEnv();
  const overview = buildOverview({ engine: env.engine, db: env.db, inFlight: new Set<string>(), confirmable: () => true, queued: () => [] });
  env.close();
  const calls: unknown[][] = [];
  const ui = {
    gateOk,
    open: (id: string) => calls.push(["open", id]),
    openDecision: (p: string, a: string) => calls.push(["decision", p, a]),
    control: (path: string, id: string) => calls.push(["control", path, id]),
    filter: (status: string) => calls.push(["filter", status]),
  };
  return { rows: activityRows(overview), summary: activitySummary(overview), ui, calls };
}
const named = (nodes: unknown, name: string): FakeElement => {
  const found = byTag(nodes, "button").find((b) => b.getAttribute("aria-label") === name);
  assert.ok(found, `button ${name}; have ${byTag(nodes, "button").map((b) => b.getAttribute("aria-label") ?? b.textContent).join(" | ")}`);
  return found;
};

test("every project has a card with the facts the owner asked for, and simulated figures say so", async () => {
  const { rows, ui } = await setup();
  const cards = byClass(renderRows(rows, ui), "project-card");
  assert.equal(cards.length, rows.length);
  assert.deepEqual(byTag(cards[0], "dt").map((t) => t.textContent), ["Current assignment", "Stage", "Active agents", "Agent time (simulated)",
    "Decisions waiting", "Corrections", "Runs used (simulated)", "Budget", "Last activity"]);
});

test("a card's buttons name their project and act on that project only", async () => {
  const { rows, ui, calls } = await setup();
  const nodes = renderRows(rows, ui);
  const running = rows.find((r) => r.actions.pause.shown && r.id !== rows[0]!.id)!;
  named(nodes, `Pause ${running.name}`).click();
  named(nodes, `Halt ${running.name}`).click();
  assert.deepEqual(calls, [["control", "/api/project-pause", running.id], ["control", "/api/project-halt", running.id]]);
  const waiting = rows.find((r) => r.decisions.length)!;
  calls.length = 0;
  named(nodes, `Open the decision for ${waiting.decisions[0]!.assignmentTitle} in ${waiting.name}`).click();
  assert.deepEqual(calls, [["decision", waiting.decisions[0]!.projectId, waiting.decisions[0]!.assignmentId]]);
  assert.ok(!byTag(nodes, "button").some((b) => /accept|approve|reject/i.test(b.textContent)), "nothing is decided from the overview");
});

test("with the gate closed no project control can be used", async () => {
  const { rows, ui, calls } = await setup(false);
  const controls = byClass(renderRows(rows, ui), "card-actions").flatMap((a) => byTag(a, "button")).filter((b) => b.textContent !== "Open decision");
  assert.ok(controls.length > 0);
  assert.ok(controls.every((b) => b.disabled));
  controls.forEach((b) => b.click());
  assert.deepEqual(calls, []);
});

test("summary figures that name a status filter the list, and an empty result says what to do", async () => {
  const { summary, ui, calls } = await setup();
  const figures = renderSummary(summary, ui);
  assert.match(textOf(figures), new RegExp(`${summary.agents} of ${summary.slots} agent slots in use`));
  byTag(figures, "button").find((b) => textOf(b).includes("paused"))!.click();
  assert.deepEqual(calls, [["filter", "paused"]]);
  assert.match(textOf(renderRows([], ui)), /Change the search or the status filter/);
});

test("projects that share a name still give every button a name of its own", async () => {
  const { rows, ui } = await setup();
  const twins = [rows[1]!, { ...rows[1]!, id: "DEMO-99" }];
  const names = byTag(renderRows(twins, ui), "button").map((b) => b.getAttribute("aria-label")).filter((n) => n !== null);
  assert.equal(new Set(names).size, names.length, names.join(" | "));
});
