// The corrections owed after Q8: an approval dispatches the next step, once; a step that is not admitted says why and goes on when the reason is
// removed, never past a pause or a halt, and after a restart too. SYNTHETIC: a demonstration's owner and stand-ins; no model is called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { AutoRecovery, driveMarks } from "../../src/workspace/auto-recovery.ts";
import { Scheduler } from "../../src/workspace/scheduler.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
after(async () => {
  for (const close of closers.splice(0)) await close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await cleanupScratch();
});

async function start(dir = scratchDir()) {
  dirs.push(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const scheduler = new Scheduler(env.engine, driveMarks(env.db));
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  let open = true;
  const close = async () => { if (!open) return; open = false; scheduler.close(); await scheduler.idle(); await server.close(); await env.closeExecution(); env.close(); };
  closers.push(close);
  const request = async (method: string, path: string, body?: unknown) => {
    const r = await raw(server.port, method, path, { headers: { "content-type": "application/json", "x-nexus-ui-token": server.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, json: r.json as Reply };
  };
  const done = async (route: string, body: unknown) => {
    const r = await request("POST", `/api/${route}`, body);
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.json)}`);
    return r.json.result!;
  };
  const model = async (at: At) => (await request("GET", `/api/assignment?project=${at.projectId}&id=${at.assignmentId}`)).json.result!;
  const runs = (at: At) => env.engine.history(at.projectId, at.assignmentId)!.runs;
  const state = (at: At) => env.engine.get(at.projectId, at.assignmentId)!.state;
  /** A project whose three roles are on a stand-in connection that has no consent yet. */
  const project = async (tools: string[] = ["list_files", "read_file", "write_file", "run_tests"]): Promise<At & { id: string }> => {
    const projectId = (await done("project-create", { name: "p", requirements: "greet(name) returns a greeting that contains the name.\nA blank name, including one of only spaces, is answered with 'Please enter a name.'\nThe automated tests pass.", workspace: "new" })).projectId!;
    const id = (await done("provider-connection-save", { name: "s", providerId: "nexus-standin", modelId: "synthetic-model-1", tools })).id!;
    await done("provider-check", { id });
    for (const role of ["architect", "implementer", "reviewer"]) await done("provider-role", { projectId, role, connectionId: id });
    const assignmentId = (await done("assignments", { projectId, title: "Greeting" })).assignmentId!;
    return { projectId, assignmentId, id };
  };
  const consent = (id: string) => done("provider-consent", { id });
  const approve = async (at: At) => {
    const { binding } = (await model(at)).panels!.control.approval;
    return done("decision", { ...binding, verdict: "approve" });
  };
  const idle = async () => { await scheduler.idle(); };
  return { dir, env, scheduler, close, done, request, model, runs, state, project, consent, approve, idle };
}
interface At { projectId: string; assignmentId: string }
interface Result { started?: boolean; waiting?: string; projectId?: string; assignmentId?: string; id?: string; panels?: { control: { approval: { binding: Record<string, unknown> }; assignment: { held: { reason: string; retryable: boolean } | null } } } }
interface Reply { result?: Result; error?: { code: string } }

test("a step that is not admitted says why, runs nothing, and runs once by itself when the consent is given", async () => {
  const w = await start();
  const at = await w.project();
  await w.done("start", at);
  const asked = await w.done("run", { ...at, detach: true });
  assert.equal(asked.started, false, "it does not report a start that is refused");
  assert.match(asked.waiting!, /consent|approv/i);
  await w.idle();
  assert.equal(w.runs(at).length, 0);
  assert.match(w.scheduler.held()[0]!.reason, /consent|approv/i);

  await w.consent(at.id);
  await w.idle();
  assert.equal(w.runs(at).length, 1, "the planning run, once");
  assert.equal(w.state(at), "REQUIREMENTS_APPROVAL");
});

test("approving the plan runs the implementation and the review by itself, once each, and stops at the owner's acceptance", async () => {
  const w = await start();
  const at = await w.project();
  await w.consent(at.id);
  await w.done("start", at);
  await w.done("run", { ...at, detach: true });
  await w.idle();
  await w.approve(at);
  // Continue pressed on top of it starts nothing more.
  const again = await w.request("POST", "/api/run", { ...at, detach: true });
  assert.ok(again.status === 200 || again.json.error!.code === "RUN_IN_FLIGHT" || again.json.error!.code === "ILLEGAL_TRANSITION", JSON.stringify(again.json));
  await w.idle();
  assert.equal(w.state(at), "AWAITING_OWNER_APPROVAL");
  assert.deepEqual(w.runs(at).map((r) => r.step), // The stand-in's scripted fault: the correction and the second review follow by themselves as well.
    ["ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT", "CORRECTION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT"]);
});

test("approving a retry runs the step again by itself, once", async () => {
  const w = await start();
  const at = await w.project(["list_files", "read_file"]); // the implementation asks for a tool it is not given, and is blocked
  await w.consent(at.id);
  await w.done("start", at);
  await w.done("run", { ...at, detach: true });
  await w.idle();
  await w.approve(at);
  await w.idle();
  assert.equal(w.state(at), "BLOCKED");
  const before = w.runs(at).length;
  await w.approve(at);
  await w.idle();
  assert.equal(w.runs(at).length, before + 1, "one more attempt, not two");
});

for (const [stop, lift] of [["pause", "resume"], ["project-pause", "project-resume"], ["halt", "clear-halt"]] as const) {
  test(`${stop}: a held step is not run by giving the consent, nor by lifting the stop`, async () => {
    const w = await start();
    const at = await w.project();
    await w.done("start", at);
    await w.done("run", { ...at, detach: true });
    await w.idle();
    await w.done(stop, stop === "halt" ? { reason: "test" } : at);
    await w.consent(at.id);
    await w.idle();
    assert.equal(w.runs(at).length, 0, "not while stopped");
    await w.done(lift, at);
    await w.consent(at.id);
    await w.idle();
    assert.equal(w.runs(at).length, 0, "lifting a stop starts nothing");
  });
}

test("after a restart the reason is still shown, and the step the owner asked for runs once when the consent is given", async () => {
  const first = await start();
  const at = await first.project();
  await first.done("start", at);
  await first.done("run", { ...at, detach: true });
  await first.idle();
  await first.close();

  const w = await start(first.dir);
  const model = await w.model(at);
  assert.match(model.panels!.control.assignment.held!.reason, /consent|approv/i);
  assert.equal(model.panels!.control.assignment.held!.retryable, false);
  await w.consent(at.id);
  await w.idle();
  const recovery = new AutoRecovery({ engine: w.env.engine, db: w.env.db, scheduler: w.scheduler });
  recovery.sweep();
  recovery.sweep();
  await w.idle();
  assert.equal(w.runs(at).length, 1);
  assert.equal((await w.model(at)).panels!.control.assignment.held, null);
});
