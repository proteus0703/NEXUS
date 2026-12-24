// EXPERT mode panels, rendered into a fake DOM. Includes the regression test for D-UI-1: a panel must be re-rendered
// whenever anything it displays changes, not only when its own part of the model changes.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom, byClass, byTag, textOf } from "../../testkit/fakedom.ts";
import { expertData, renderExpert } from "../../ui/public/expert.js";
import { fingerprint } from "../../ui/public/view.js";
import { buildAssignmentModel } from "../../src/ui/readmodel.ts";
import type { AssignmentModel, PanelName } from "../../src/ui/model.ts";
import type { DemoEnv } from "../../src/ui/demo-env.ts";
import { cleanupScratch, demoEnv } from "./harness.ts";

installFakeDom();
after(cleanupScratch);

const PANELS: PanelName[] = ["architect", "implementer", "reviewer", "control"];
const model = (env: DemoEnv, id: string): AssignmentModel => buildAssignmentModel({ engine: env.engine, db: env.db, inFlight: new Set(), confirmable: () => true }, "DEMO-1", id)!;
const ui = () => ({ openDetails: new Set<string>(), exclusive: false, decide: () => {} });

function accept(env: DemoEnv, id: string): void {
  const req = env.engine.approvals.openRequest("DEMO-1", id)!;
  const binding = { requestId: req.id, projectId: "DEMO-1", assignmentId: id, requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision };
  const r = env.engine.approvals.submitDecision(env.credential, { ...binding, verdict: "approve" });
  if (r.outcome === "awaiting_confirmation") env.engine.approvals.confirmDecision(env.credential, { ...binding, token: r.confirmationToken });
}

test("D-UI-1: accepting the assignment re-renders the Implementer panel, which shows the new state", async () => {
  const env = await demoEnv();
  const before = model(env, "A-2");
  assert.match(textOf(renderExpert("implementer", before, ui())), /Awaiting owner approval/);
  accept(env, "A-2");
  const after = model(env, "A-2");
  assert.notEqual(fingerprint(expertData("implementer", after)), fingerprint(expertData("implementer", before)), "the panel must be considered changed");
  assert.match(textOf(renderExpert("implementer", after, ui())), /Accepted/);
  env.close();
});

test("expert panels keep the detail accepted in NEXUS-03B.1 and render agent text only as text", async () => {
  const env = await demoEnv();
  const m = model(env, "A-2");
  m.panels.reviewer.findings[0]!.description = "<img src=x onerror=alert(1)>";
  const text = PANELS.map((p) => textOf(renderExpert(p, m, ui()))).join("\n");
  for (const expected of ["Instructions to the implementer", "Requirements (snapshot", "Session transcript (simulated)", "Raw session output", "Verdicts", "Findings", "Verification history",
    "Candidates", "Sessions", "Assignment status", "Pending approval", "Requirement snapshot", "Activity and decisions", "Decision log", "Approval requests", "Workflow transitions", "Security events",
    "SYNTHETIC OWNER - demonstration only, not authentication", "Accept, step 1 of 2 (synthetic)", "<img src=x onerror=alert(1)>"]) assert.ok(text.includes(expected), expected);
  for (const p of PANELS) assert.equal(byTag(renderExpert(p, m, ui()), "img").length, 0);
  env.close();
});

test("agent summaries are shown as readable Markdown, not as raw source", async () => {
  const env = await demoEnv();
  const m = model(env, "A-2");
  m.panels.implementer.candidates[0]!.summary = "One function.\n\n\`\`\`ts\nreturn 0;\n\`\`\`";
  m.panels.architect.instructions!.summary = "Plan for **greeting**.";
  const implementer = renderExpert("implementer", m, ui());
  assert.equal(byClass(implementer, "code").length, 1, "the fenced block is a code figure");
  assert.doesNotMatch(textOf(byClass(implementer, "summary")), /\`\`\`/);
  assert.equal(byTag(renderExpert("architect", m, ui()), "strong").map((n) => textOf([n])).includes("greeting"), true);
  env.close();
});

test("a pending approval is at the top of the expert control panel; without one the assignment status is", async () => {
  const env = await demoEnv();
  const first = () => textOf([renderExpert("control", model(env, "A-2"), ui())[0]!]);
  assert.match(first(), /^Pending approval/);
  accept(env, "A-2");
  assert.match(first(), /^Assignment status/);
  env.close();
});

test("each run is listed with the configuration it started with", async () => {
  const env = await demoEnv();
  const shown = textOf(renderExpert("implementer", model(env, "A-2"), ui()));
  assert.match(shown, /Configuration of each run/);
  assert.match(shown, /Claude Sonnet, medium effort, Anthropic - Personal subscription/);
});

test("a run that is simply in flight is not reported as needing recovery", async () => {
  const env = await demoEnv();
  const m = model(env, "A-1");
  const core = m.panels.control.assignment;
  const shown = (running: boolean) => textOf(renderExpert("control", { ...m, panels: { ...m.panels, control: { ...m.panels.control, assignment: { ...core, running, unrecoveredRun: true } } } }, ui()));
  assert.doesNotMatch(shown(true), /use Recover/);
  assert.match(shown(false), /use Recover/);
});

test("a halted or paused project offers no decision that the broker would refuse", async () => {
  for (const suspend of ["haltProject", "pauseProject"] as const) {
    const env = await demoEnv();
    const before = model(env, "A-2").panels.control.controls;
    assert.deepEqual([before.approve, before.reject], [true, true]);
    if (suspend === "haltProject") env.engine.haltProject(env.credential, "DEMO-1", "stop");
    else env.engine.pauseProject(env.credential, "DEMO-1");
    const c = model(env, "A-2").panels.control;
    assert.deepEqual([c.controls.approve, c.controls.reject, c.controls.confirm], [false, false, false], suspend);
    assert.ok(c.approval, "the decision is still on record and still required");
  }
});

test("a project with no folder is said to have none, not given the record's stand-in path", async () => {
  const env = await demoEnv();
  const m = model(env, "A-2");
  // The plan's own line; the raw stored records further down the panel stay word for word.
  const shown = (root: string) => {
    m.panels.architect.instructions!.workspace = { root, allowedPaths: ["src/", "test/"] };
    return textOf(byClass(renderExpert("architect", m, ui()), "digest").filter((n) => n.textContent.includes("allowed:")));
  };
  // NEXUS-06 observed this path on screen in operational mode (actions.ts writes it for a project without a workspace).
  const none = shown("C:/synthetic/no-workspace/PRJ-1A2B");
  assert.doesNotMatch(none, /C:\/synthetic/);
  assert.match(none, /no workspace folder: this project has none on this computer.*src\/, test\//);
  assert.match(shown("D:/NEXUS/var/operational/execution/workspaces/PRJ-1"), /workspace D:\/NEXUS\/var\/operational\/execution\/workspaces\/PRJ-1 allowed: src\/, test\//);
  env.close();
});
