// AR-F1: starting one assignment and continuing a project apply the same checks. The real operational server and its action routes; the synthetic
// provider as only tests can have it. No model is called.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { closeRigs, operationalRig } from "../auth/operational-rig.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { STANDIN_EXAMPLE } from "../../src/runner/service.ts";

afterEach(closeRigs);
const AGENTS = { architect: "arch-sim", implementer: "impl-sim", reviewer: "rev-sim" };

async function world() {
  const r = await operationalRig({ env: (dir, auth) => createOperationalEnv({ dir, auth, delayMs: 0, execution: true, providers: true, syntheticForTests: true }) });
  await r.signIn();
  const post = async (route: string, body: unknown) => {
    const a = await r.post(route, body);
    return a.body.error?.code === "STEP_UP_REQUIRED" ? r.post(route, body, await r.confirmRefused(a)) : a;
  };
  const done = async (route: string, body: unknown) => {
    const a = await post(route, body);
    assert.equal(a.status, 200, `${route}: ${JSON.stringify(a.body)}`);
    return a.body.result;
  };
  const connection = (await done("provider-connection-save", { name: "A", providerId: "nexus-standin", modelId: "synthetic-model-2", tools: ["list_files", "read_file", "write_file", "run_tests"] })).id as string;
  await done("provider-check", { id: connection });
  await done("provider-consent", { id: connection, days: 1 });
  const project = async (name: string, configured = true): Promise<string> => {
    const { projectId } = await done("project-create", { name, requirements: STANDIN_EXAMPLE.requirements.join("\n"), workspace: "new" });
    if (configured) for (const role of ["architect", "implementer", "reviewer"]) await done("provider-role", { projectId, role, connectionId: connection });
    return projectId;
  };
  const engine = r.env.engine;
  const create = async (projectId: string): Promise<string> => (await done("assignments", { projectId, title: "new", requirements: "greet(name) returns a greeting." })).assignmentId;
  /** As a version before assignment requirements made it: the project's requirements alone. */
  const legacy = (projectId: string): string => engine.createAssignment(projectId, { title: "from before", agents: AGENTS }).id;
  const state = (projectId: string, id: string) => engine.get(projectId, id)!.state;
  return { post, done, project, create, legacy, state, engine };
}

test("continuing a project starts what is eligible and leaves an assignment without its own requirements unstarted", async () => {
  const w = await world();
  const projectId = await w.project("mixed");
  const old = w.legacy(projectId);
  const fresh = await w.create(projectId);
  const alone = await w.post("start", { projectId, assignmentId: old });
  assert.equal(alone.body.error?.code, "REQUIREMENTS_REQUIRED");

  const result = await w.done("project-continue", { projectId }) as unknown as { started: string[]; notStarted: Array<{ assignmentId: string; reason: string }> };
  assert.deepEqual(result.started, [fresh]);
  assert.deepEqual(result.notStarted.map((n) => n.assignmentId), [old]);
  assert.equal(result.notStarted[0]!.reason, alone.body.error!.message, "said as the single start says it");
  assert.notEqual(w.state(projectId, fresh), "ASSIGNED");
  assert.equal(w.state(projectId, old), "ASSIGNED");
  assert.equal(w.engine.history(projectId, old)!.runs.length, 0);

  // With nothing eligible left, the refusal is the answer.
  const other = await w.project("legacy only");
  const only = w.legacy(other);
  assert.equal((await w.post("project-continue", { projectId: other })).body.error?.code, "REQUIREMENTS_REQUIRED");
  assert.equal(w.state(other, only), "ASSIGNED");
});

test("continuing a project does not start an assignment while a role has no provider connection", async () => {
  const w = await world();
  const projectId = await w.project("unready", false);
  const id = await w.create(projectId);
  assert.equal((await w.post("start", { projectId, assignmentId: id })).body.error?.code, "ROLE_NOT_CONFIGURED");
  assert.equal((await w.post("project-continue", { projectId })).body.error?.code, "ROLE_NOT_CONFIGURED");
  assert.equal(w.state(projectId, id), "ASSIGNED");
});

test("an assignment started before, on the project's requirements alone, is still continued", async () => {
  const w = await world();
  const projectId = await w.project("historical");
  const id = w.legacy(projectId);
  w.engine.start(projectId, id);
  assert.deepEqual((await w.done("project-continue", { projectId }) as unknown as { started: string[] }).started, [id]);
});
