// What decides spending asks for the password (NEXUS-07 §9, finding R10): a project's team, the presets teams are taken
// from, and one more correction cycle. Each confirmation is for the values shown.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { closeRigs, operationalRig, type Rig } from "./operational-rig.ts";
import type { OwnerAuth } from "../../src/auth/service.ts";
import { stepUpFor } from "../../src/auth/step-up.ts";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { OPERATIONAL_MARKER_KEY } from "../../src/ui/confine.ts";
import { DEMO_AGENTS, type DemoEnv } from "../../src/ui/demo-env.ts";
import { listPresets, readTeam, useStandInConnections } from "../../src/workspace/config.ts";
import { runHooks } from "../../src/workspace/limits.ts";
import { Scheduler } from "../../src/workspace/scheduler.ts";

afterEach(closeRigs);

const signedIn = async (): Promise<Rig> => { const r = await operationalRig(); await r.signIn(); return r; };
const sonnet = { providerId: "anthropic", connectionId: "anthropic-personal", modelId: "claude-sonnet", effort: "medium" };
const fable = { providerId: "anthropic", connectionId: "anthropic-personal", modelId: "claude-fable", effort: "high" };
const all = (c: typeof sonnet) => ({ architect: c, implementer: c, reviewer: c });
const refused = (r: { status: number; body: { error?: { code: string; action?: string } } }, action = "team.change") =>
  assert.deepEqual([r.status, r.body.error?.code, r.body.error?.action], [403, "STEP_UP_REQUIRED", action]);

test("which routes change what may be spent", () => {
  assert.deepEqual(stepUpFor("team", { projectId: "P-1" }), { action: "team.change", target: "P-1" });
  assert.deepEqual(stepUpFor("preset-apply", { projectId: "P-1", presetId: "preset-1" }), { action: "team.change", target: "P-1" });
  assert.deepEqual(stepUpFor("preset-save", { id: "preset-1" }), { action: "team.change", target: "preset-1" });
  assert.deepEqual(stepUpFor("preset-save", {}), { action: "team.change", target: null });
  assert.deepEqual(stepUpFor("project-create", { presetId: "preset-1" }), { action: "team.change", target: null });
  assert.equal(stepUpFor("project-create", { presetId: "" }), null);
  // Removing a preset changes no project's team and cannot be applied afterwards.
  assert.equal(stepUpFor("preset-remove", { id: "preset-1" }), null);
  assert.deepEqual(stepUpFor("decision", { requestId: "REQ-1", requestedDecision: "extend_correction_limit", verdict: "approve" }), { action: "correction.extend", target: "REQ-1" });
  // NEXUS-08 (owner: "require password confirmation for final assignment rejection"): refusing the extension rejects the
  // assignment, which is final, so it asks now. Until NEXUS-08 it was among the decisions that did not.
  assert.deepEqual(stepUpFor("decision", { requestId: "REQ-1", requestedDecision: "extend_correction_limit", verdict: "reject" }), { action: "assignment.reject", target: "REQ-1" });
  for (const body of [{ requestedDecision: "retry_step", verdict: "approve" }, { requestedDecision: "approve_requirements", verdict: "approve" }]) {
    assert.equal(stepUpFor("decision", { requestId: "REQ-1", ...body }), null, JSON.stringify(body));
  }
});

test("a role or a whole team changes only after the password, for exactly the models shown", async () => {
  const r = await signedIn();
  const projectId = (await r.post("project-create", { name: "Teams" })).body.result.projectId;
  const change = { projectId, role: "implementer", config: fable };
  const asked = await r.confirmed("team", change);
  assert.equal(readTeam(r.env.db, projectId).team.implementer.modelId, "claude-sonnet", "asking changes nothing");
  const words = asked.summary.join("\n");
  for (const wanted of [/project "Teams"/, /implementer: Claude Fable/, /paid credits/, /was .*Claude Sonnet/, /OpenAI|Anthropic/]) assert.match(words, wanted);
  refused(await r.post("team", { ...change, role: "reviewer" }, asked.header));
  refused(await r.post("team", { projectId, team: all(fable) }, (await r.confirmed("team", change)).header));
  assert.equal((await r.post("team", change, (await r.confirmed("team", change)).header)).status, 200);
  assert.equal(readTeam(r.env.db, projectId).team.implementer.modelId, "claude-fable");
});

test("a preset is saved, and applied, only after the password; one edited after its confirmation is not applied", async () => {
  const r = await signedIn();
  refused(await r.post("preset-save", { name: "Careful", team: all(sonnet) }));
  assert.equal(listPresets(r.env.db).length, 0);
  await r.perform("preset-save", { name: "Careful", team: all(sonnet) });
  const preset = listPresets(r.env.db)[0]!;
  const projectId = (await r.post("project-create", { name: "Presets" })).body.result.projectId;
  const apply = { projectId, presetId: preset.id };
  const stale = await r.confirmed("preset-apply", apply);
  assert.match(stale.summary.join("\n"), /preset "Careful" to project "Presets"/);
  assert.match(stale.summary.join("\n"), /reviewer: Claude Sonnet/);
  await r.perform("preset-save", { id: preset.id, name: "Careful", team: all(fable) });
  refused(await r.post("preset-apply", apply, stale.header));
  assert.equal(readTeam(r.env.db, projectId).presetName, null, "the project keeps its team");
  await r.perform("preset-apply", apply);
  assert.equal(readTeam(r.env.db, projectId).team.implementer.modelId, "claude-fable");
});

test("a connection changed after a team was confirmed on it makes the confirmation stale", async () => {
  const r = await signedIn();
  const projectId = (await r.post("project-create", { name: "Connections" })).body.result.projectId;
  const change = { projectId, team: all(sonnet) };
  const stale = await r.confirmed("team", change);
  await r.perform("connection-save", { id: "anthropic-personal", providerId: "anthropic", name: "Another account", method: "cli" });
  refused(await r.post("team", change, stale.header));
});

test("a new project given a preset's team asks for the password, bound to the preset as it is", async () => {
  const r = await signedIn();
  await r.perform("preset-save", { name: "Costly", team: all(fable) });
  const presetId = listPresets(r.env.db)[0]!.id;
  const create = { name: "From preset", presetId };
  const count = () => r.env.engine.registry.listProjects().length;
  const asked = await r.confirmed("project-create", create);
  assert.match(asked.summary.join("\n"), /From preset/);
  assert.match(asked.summary.join("\n"), /architect: Claude Fable/);
  await r.perform("preset-save", { id: presetId, name: "Costly", team: all(sonnet) });
  refused(await r.post("project-create", create, asked.header));
  assert.equal(count(), 0);
  await r.perform("project-create", create);
  assert.equal(count(), 1);
});

/** An operational installation whose reviewer never passes anything, so that the correction limit is reached. */
function failingReview(dir: string, auth: OwnerAuth): DemoEnv {
  const dbPath = join(dir, "nexus.db");
  const db = openDb(dbPath);
  db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(OPERATIONAL_MARKER_KEY, "{}");
  useStandInConnections(db);
  const engine = new Engine({ db, hooks: runHooks(db), authenticator: auth.authenticator, agents: [
    new SimulatedArchitect(DEMO_AGENTS.architect), new SimulatedImplementer(DEMO_AGENTS.implementer), new SimulatedReviewer(DEMO_AGENTS.reviewer, { verdicts: ["fail"] })] });
  return { engine, db, dbPath, scheduler: new Scheduler(engine), credential: "", seeded: true, startActivity: () => [], setDelay: () => {}, closeExecution: async () => {}, close: () => db.close() };
}

test("one more correction cycle is allowed only with the password, for that request and that limit", async () => {
  const r = await operationalRig({ env: failingReview });
  await r.signIn();
  const projectId = (await r.post("project-create", { name: "Corrections" })).body.result.projectId;
  r.env.db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(`exec_policy:${projectId}`, JSON.stringify({ maxCorrectionCycles: 2 }));
  const assignmentId = (await r.post("assignments", { projectId, title: "Never passes", requirements: "greet(name) returns a greeting." })).body.result.assignmentId;
  const at = { projectId, assignmentId };
  const binding = async () => {
    await r.post("run", at);
    return (await r.get(`/api/assignment?project=${projectId}&id=${assignmentId}`)).body.result as unknown as { panels: { control: { approval: { binding: Record<string, unknown> } } } };
  };
  await r.post("start", at);
  assert.equal((await r.post("decision", { ...(await binding()).panels.control.approval.binding, verdict: "approve" })).status, 200);
  const extension = (await binding()).panels.control.approval.binding;
  assert.equal(extension.requestedDecision, "extend_correction_limit");
  const limit = () => r.env.engine.get(projectId, assignmentId)!.maxCorrectionCycles;
  const before = limit()!;

  const body = { ...extension, verdict: "approve" };
  const asked = await r.confirmed("decision", body);
  assert.match(asked.summary.join("\n"), /one more correction cycle for "Never passes" in project "Corrections"/);
  assert.match(asked.summary.join("\n"), new RegExp(`from ${before} to ${before + 1}`));
  assert.equal(limit(), before, "asking extends nothing");
  // Saying it is another kind of decision gets past the question, and is refused by the record.
  assert.equal((await r.post("decision", { ...body, requestedDecision: "retry_step" })).body.error?.code, "DECISION_MISMATCH");
  assert.equal(limit(), before);
  assert.equal((await r.post("decision", body, asked.header)).status, 200);
  assert.equal(limit(), before + 1);
  const recorded = r.env.engine.approvals.decisionLog(projectId, assignmentId as string).filter((d) => d.outcome === "accepted").at(-1)!;
  assert.deepEqual([recorded.assurance, (recorded.principal as { stepUp: string }).stepUp], ["authenticated", "correction.extend"]);

  // The next time the limit is reached it is another request, and the confirmation of the first does not fit it.
  const next = (await binding()).panels.control.approval.binding;
  assert.notEqual(next.requestId, extension.requestId);
  refused(await r.post("decision", { ...next, verdict: "approve" }, asked.header), "correction.extend");
});
