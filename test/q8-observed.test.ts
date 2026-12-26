// Q8, as observed: the schema NEXUS gave a live Implementer offered `findingResponses` on an initial implementation, the answer carried an empty
// list, and NEXUS refused it. The schema no longer offers the field there, an empty list is accepted, entries are refused as before, and the
// refused run can be used without running the Implementer again. SYNTHETIC agents and owner; no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentAdapter, AgentRequest, AgentResponse } from "../src/agents.ts";
import { documentSchemaForTask, documentSchemaNamed, jsonSchemaFor } from "../src/adapters/claude-code/envelope.ts";
import { openDb } from "../src/db.ts";
import { Engine, type EngineHooks } from "../src/engine.ts";
import { providerTask } from "../src/runner/task.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { answer } from "../testkit/rig.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../testkit/synthetic.ts";
import { AGENTS, fixedClock, REQS } from "../testkit/world.ts";

const ENTRY = [{ findingId: "F-1", response: "fixed", rationale: "nothing was asked" }];
const REFUSED = "UNEXPECTED_FIELD@findingResponses: finding responses belong to corrections only";

/** An assignment run up to and including its first implementation, whose report has the given `findingResponses` (undefined: no such field). */
async function implemented(responses: unknown, hooks: EngineHooks = {}) {
  const db = openDb(":memory:");
  const real = new SimulatedImplementer(AGENTS.implementer);
  const seen: AgentRequest[] = [];
  const implementer: AgentAdapter = {
    agentId: AGENTS.implementer, role: "implementer", kind: "simulated",
    run: async (req): Promise<AgentResponse> => {
      seen.push(req);
      const r = await real.run(req);
      const output = r.output as Record<string, unknown>;
      if (responses === undefined) delete output.findingResponses; else output.findingResponses = responses;
      return { ...r, changed: ["src/index.html"] };
    },
  };
  const engine = new Engine({ db, hooks, authenticator: new SyntheticAuthenticator(), now: fixedClock(),
    agents: [new SimulatedArchitect(AGENTS.architect, {}), implementer, new SimulatedReviewer(AGENTS.reviewer, {})] });
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1", config: { maxStepAttempts: 1 } });
  engine.freezeRequirements("P-1", REQS);
  const id = engine.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  engine.start("P-1", id);
  await engine.runToWait("P-1", id);
  answer(engine, "P-1", id); // the plan
  const state = (await engine.step("P-1", id)).assignment.state;
  const run = engine.history("P-1", id)!.runs.filter((r) => r.step === "IMPLEMENTATION").at(-1)!;
  return { db, engine, id, state, run, seen };
}

test("Q8: an initial implementation report without findingResponses, or with an empty one, is accepted; one with entries is refused", async () => {
  for (const responses of [undefined, []]) {
    const r = await implemented(responses);
    assert.deepEqual([r.state, r.run.status], ["VERIFICATION_BRIEFING", "completed"], JSON.stringify(responses));
    const { report_json } = r.db.prepare("SELECT report_json FROM candidates").get() as { report_json: string };
    assert.deepEqual((JSON.parse(report_json) as { findingResponses?: unknown }).findingResponses, responses, "kept as it was reported");
  }
  const r = await implemented(ENTRY);
  assert.deepEqual([r.state, r.run.status, r.run.error], ["BLOCKED", "invalid", REFUSED]);
});

test("Q8: the initial implementation is asked for without findingResponses; a correction is asked for as before", async () => {
  const [req] = (await implemented(undefined)).seen;
  const properties = (schema: unknown): string[] => Object.keys((schema as { properties: Record<string, unknown> }).properties);
  const whole = documentSchemaNamed("nexus.implementation-report/1")!;
  const initial = documentSchemaForTask(providerTask(req!, true))!;
  assert.deepEqual(properties(initial), properties(whole).filter((p) => p !== "findingResponses"));
  const correction = providerTask({ ...req!, step: "CORRECTION", input: { ...req!.input, blockingFindings: [] } } as unknown as AgentRequest, true);
  // A new assignment's report also owes delivery instructions; nothing else of the document differs.
  // A correction may change no file (the delivery instructions alone), so its list of changes has no minimum.
  const all = (whole as unknown as { properties: Record<string, object> }).properties;
  assert.deepEqual(documentSchemaForTask(correction), { ...whole, properties: { ...all, changes: { ...all.changes, minItems: 0 } }, required: [...(whole.required as string[]), "delivery"] });
  // The plans that name a role and a step say the same.
  const output = (schema: unknown): unknown => (schema as { properties: { output: unknown } }).properties.output;
  assert.equal(properties(output(jsonSchemaFor("implementer", "IMPLEMENTATION"))).includes("findingResponses"), false);
  assert.equal(properties(output(jsonSchemaFor("implementer", "CORRECTION"))).includes("findingResponses"), true);
});

test("Q8: the refused run is offered and used without running the Implementer, and its execution record is as it was", async () => {
  const r = await implemented(ENTRY, { leftAsItWas: () => true });
  // The record as it stood in Q8: refused for the field alone, its answer carrying an empty list.
  const stored = (r.db.prepare("SELECT output_json o FROM agent_runs WHERE id=?").get(r.run.id) as { o: string }).o;
  r.db.prepare("UPDATE agent_runs SET output_json=? WHERE id=?").run(stored.replace(JSON.stringify(ENTRY), "[]"), r.run.id);
  const record = () => r.db.prepare("SELECT input_json, output_json, turns, started_at, ended_at FROM agent_runs WHERE id=?").get(r.run.id);
  const before = record();
  assert.match((before as { output_json: string }).output_json, /"findingResponses":\[\]/);
  const transitions = r.engine.history("P-1", r.id)!.transitions;

  assert.deepEqual(r.engine.completedWork("P-1", r.id).map((w) => [w.runId, w.usable, w.refused]), [[r.run.id, true, REFUSED]]);
  // While the assignment is blocked it cannot be taken. Approving the retry starts nothing: the waiting work holds the step.
  assert.throws(() => r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, r.run.id), /resume it to IMPLEMENTATION first/);
  answer(r.engine, "P-1", r.id);
  const waiting = await r.engine.step("P-1", r.id);
  assert.equal(waiting.ran, false);
  assert.match(waiting.deferred?.reason ?? "", /^COMPLETED_WORK_WAITING/);

  assert.equal(r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, r.run.id).state, "VERIFICATION_BRIEFING");
  assert.equal(r.seen.length, 1, "the Implementer was not run again");
  assert.deepEqual(record(), before, "what was sent, what came back and when are unchanged");
  const noted = JSON.parse((r.db.prepare("SELECT value v FROM meta WHERE key=?").get(`run_rejudged:${r.run.id}`) as { v: string }).v) as { refused: string };
  assert.equal(noted.refused, REFUSED, "what it was refused for stays on record");
  assert.deepEqual(r.engine.history("P-1", r.id)!.transitions.slice(0, transitions.length), transitions);
});
