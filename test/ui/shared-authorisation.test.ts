// B-F3.1: taking back one connection's authorisation ends the requests to run of the projects that use it, and of no other.
// The real operational server and its action routes; the synthetic provider as only tests can have it. No model is called.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { closeRigs, operationalRig, type Rig } from "../auth/operational-rig.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { STANDIN_EXAMPLE } from "../../src/runner/service.ts";
import { driveMarks, AutoRecovery, RETRY_DELAYS_MS } from "../../src/workspace/auto-recovery.ts";
import { intentNow } from "../../src/workspace/scheduler.ts";

afterEach(closeRigs);
const ROLES = ["architect", "implementer", "reviewer"] as const;
const NAMES = ["whole", "later", "apart"] as const;
type Name = (typeof NAMES)[number];

async function world() {
  const r = await operationalRig({ env: (dir, auth) => createOperationalEnv({ dir, auth, delayMs: 0, execution: true, providers: true, syntheticForTests: true }) });
  await r.signIn();
  const done = async (route: string, body: unknown): Promise<Record<string, string>> => {
    let a = await r.post(route, body);
    if (a.body.error?.code === "STEP_UP_REQUIRED") a = await r.post(route, body, await r.confirmRefused(a));
    assert.equal(a.status, 200, `${route}: ${JSON.stringify(a.body)}`);
    return a.body.result as unknown as Record<string, string>;
  };
  const connect = async (name: string): Promise<string> =>
    (await done("provider-connection-save", { name, providerId: "nexus-standin", modelId: "synthetic-model-2", tools: ["list_files", "read_file", "write_file", "run_tests"] })).id!;
  const [a, b] = [await connect("A"), await connect("B")];
  const consent = async (id: string) => { await done("provider-check", { id }); await done("provider-consent", { id, days: 1 }); };
  await consent(a); await consent(b);
  // "later" meets A only at its review, a step it has not reached; "apart" never does.
  const uses: Record<Name, string[]> = { whole: [a, a, a], later: [b, b, a], apart: [b, b, b] };
  const projects = {} as Record<Name, string>;
  for (const name of NAMES) {
    projects[name] = (await done("project-create", { name, requirements: STANDIN_EXAMPLE.requirements.join("\n"), workspace: "new" })).projectId!;
    for (const [i, role] of ROLES.entries()) await done("provider-role", { projectId: projects[name], role, connectionId: uses[name][i] });
  }
  const { engine, db, scheduler } = r.env;
  const started = async (name: Name, title: string): Promise<string> => {
    const { assignmentId } = await done("assignments", { projectId: projects[name], title, requirements: "greet(name) returns a greeting." });
    await done("start", { projectId: projects[name], assignmentId });
    return assignmentId!;
  };
  const runs = (name: Name, id: string): number => engine.history(projects[name], id)!.runs.length;
  return { r, done, a, b, consent, projects, engine, db, scheduler, started, runs };
}
type World = Awaited<ReturnType<typeof world>>;

/** One assignment of each project in each of the three ways a request to run is remembered. */
async function asked(w: World) {
  const work = [] as Array<{ name: Name; kind: "queued" | "carried on" | "blocked"; id: string }>;
  const supervisor = w.r.env.execution!.supervisor;
  // NEXUS's own process limit: a program that could not be started, which is what recovery may try again (START_REFUSED).
  const busy = (name: Name): void => {
    for (let i = 0; i < 8; i++) {
      supervisor.start({ executable: process.execPath, args: ["-e", "setTimeout(() => {}, 120000)"], cwd: w.r.dir, env: { SystemRoot: process.env.SystemRoot ?? "" },
        owner: { projectId: w.projects[name], assignmentId: "A-other", runId: `RUN-other-${name}`, role: "implementer" }, kind: "server", timeoutMs: 120_000 });
    }
  };
  for (const name of NAMES) {
    const id = await w.started(name, "blocked");
    busy(name);
    await w.done("run", { projectId: w.projects[name], assignmentId: id });
    assert.equal(w.engine.get(w.projects[name], id)!.state, "BLOCKED");
    assert.match(w.engine.history(w.projects[name], id)!.runs.at(-1)!.error ?? "", /START_REFUSED/);
    await supervisor.terminate({ runId: `RUN-other-${name}` });
    work.push({ name, kind: "blocked", id });
  }
  for (const name of NAMES) {
    const id = await w.started(name, "carried on");
    driveMarks(w.db).set(w.projects[name], id, intentNow(w.engine, w.projects[name], id, false)); // as left by a restart between steps
    work.push({ name, kind: "carried on", id });
  }
  const providers = w.r.env.providers!;
  const heldBack = providers.heldBack;
  providers.heldBack = () => true; // a money limit held by another run: retryable, so the request waits in the queue
  for (const name of NAMES) {
    const id = await w.started(name, "queued");
    await w.done("run", { projectId: w.projects[name], assignmentId: id, detach: true });
    await w.scheduler.idle();
    work.push({ name, kind: "queued", id });
  }
  assert.equal(w.scheduler.queued().length, 3);
  return { work, release: () => { providers.heldBack = heldBack; } };
}

async function recover(w: World): Promise<void> {
  let clock = Date.now();
  const recovery = new AutoRecovery({ engine: w.engine, db: w.db, scheduler: w.scheduler, now: () => clock });
  for (let i = 0; i < 3; i++) { recovery.sweep(); await w.scheduler.idle(); clock += RETRY_DELAYS_MS[0]!; }
}

/** Connection A saved again over itself: with another model it is a different configuration; renamed only, it is the same one. */
const save = (w: World, more: { name?: string; modelId?: string } = {}) =>
  w.done("provider-connection-save", { id: w.a, name: "A", providerId: "nexus-standin", modelId: "synthetic-model-2", tools: ["list_files", "read_file", "write_file", "run_tests"], ...more });
const whole = (w: World) => ({ projectId: w.projects.whole });
const approvalOf = (w: World) => w.r.env.providers!.store.approvals(w.a).find((x) => !x.revoked)!.id;
// What the owner does, what must end with it, and how the owner puts things right afterwards.
const ACTIONS: Array<{ what: string; ends: Name[]; /** Queued work whose next step needs the connection: admission refuses it while consent is missing. */ refused?: string[]; act: (w: World) => Promise<unknown>; undo: (w: World) => Promise<unknown> }> = [
  { what: "consent withdrawal", ends: ["whole", "later"], act: (w) => w.done("provider-consent-withdraw", { id: w.a }), undo: (w) => w.consent(w.a) },
  { what: "approval revocation", ends: ["whole", "later"], act: (w) => w.done("provider-approval-revoke", { id: w.a, approvalId: approvalOf(w) }), undo: (w) => w.consent(w.a) },
  {
    what: "connection removal", ends: ["whole", "later"], act: (w) => w.done("provider-connection-remove", { id: w.a }),
    undo: async (w) => { for (const name of ["whole", "later"] as const) for (const role of ROLES) await w.done("provider-role", { projectId: w.projects[name], role, connectionId: w.b }); },
  },
  { what: "a material change to the connection", ends: ["whole", "later"], act: (w) => save(w, { modelId: "synthetic-model-1" }), undo: (w) => w.consent(w.a) },
  { what: "a material change undone before consenting", ends: ["whole", "later"], act: async (w) => { await save(w, { modelId: "synthetic-model-1" }); await save(w); }, undo: (w) => w.consent(w.a) },
  // Saving takes the approvals back whatever changed; with the configuration as it was, the requests stay.
  { what: "a new name alone for the connection", ends: [], act: (w) => save(w, { name: "A renamed" }), undo: (w) => w.consent(w.a) },
  { what: "emergency halt", ends: ["whole", "later", "apart"], act: (w) => w.done("halt", { reason: "stop" }), undo: (w) => w.done("clear-halt", {}) },
  { what: "pause all", ends: ["whole", "later", "apart"], act: (w) => w.done("pause-all", {}), undo: (w) => w.done("resume-all", {}) },
  { what: "project pause", ends: ["whole"], act: (w) => w.done("project-pause", whole(w)), undo: (w) => w.done("project-resume", whole(w)) },
  { what: "project halt", ends: ["whole"], act: (w) => w.done("project-halt", { ...whole(w), reason: "stop" }), undo: (w) => w.done("project-clear-halt", whole(w)) },
];

for (const { what, ends, act, undo } of ACTIONS) {
  test(`${what} ends the requests of ${ends.join(", ") || "no project"}${ends.length ? " and of no other project" : ""}`, { timeout: 180_000 }, async () => {
    const w = await world();
    const { work, release } = await asked(w);
    const before = new Map(work.map((x) => [x.id + x.name, w.runs(x.name, x.id)]));
    await act(w);
    await w.scheduler.idle();
    if (ends.length) assert.deepEqual(w.scheduler.queued().map((q) => q.projectId), NAMES.filter((n) => !ends.includes(n)).map((n) => w.projects[n]), "what is still queued");
    release();
    await undo(w);
    w.scheduler.reconsider();
    await w.scheduler.idle();
    await recover(w);
    for (const x of work) {
      const ran = w.runs(x.name, x.id) - before.get(x.id + x.name)!;
      if (ends.includes(x.name)) assert.equal(ran, 0, `${x.name}, ${x.kind}: nothing is started again by itself`);
      else {
        assert.equal(ran, 1, `${x.name}, ${x.kind}: it goes on`);
        assert.equal(w.engine.get(w.projects[x.name], x.id)!.state, "REQUIREMENTS_APPROVAL", `${x.name}, ${x.kind}: up to the next owner decision`);
      }
    }
  });
}
