// The whole path with real local tools: the workflow engine, deterministic fixtures (no model), real files, real tests in
// the permission model, a real loopback server and a real headless Chrome.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { ExecutionService, GREETING_REQUIREMENTS } from "../../src/execution/service.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { findChrome } from "../../src/browser/chrome.ts";
import { answer } from "../../testkit/rig.ts";
import { SyntheticAuthenticator, SYNTHETIC_OWNER } from "../../testkit/synthetic.ts";
import { AGENTS } from "../../testkit/world.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { baseEnv } from "../../src/execution/process.ts";

const skip = findChrome() === null ? "BLOCKED: no browser is set up for NEXUS" : false;

function world() {
  const t = tempDir("service-");
  const db = openDb(join(t.dir, "nexus.db"));
  const service = new ExecutionService({ db, root: join(t.dir, "exec") });
  const engine = new Engine({
    db, authenticator: new SyntheticAuthenticator(),
    agents: service.route([new SimulatedArchitect(AGENTS.architect), new SimulatedImplementer(AGENTS.implementer), new SimulatedReviewer(AGENTS.reviewer)]),
  });
  /** A project whose three roles use the deterministic adapter in a workspace of its own. */
  const project = (id: string) => {
    const root = service.createDemoWorkspace(id);
    engine.registerProject({ id, name: id, workspaceRoot: root, config: { runTimeoutMs: 120_000 } });
    engine.freezeRequirements(id, GREETING_REQUIREMENTS);
    const assignment = engine.createAssignment(id, { title: "Greeting page", agents: AGENTS }).id;
    return { id, root, assignment };
  };
  const cleanup = () => runAll(() => service.close(), () => db.close(), t.cleanup);
  return { dir: t.dir, db, service, engine, project, cleanup };
}

/** Why an assignment is not where it should be: its block reason, what each run said, and what was refused or failed. */
function why(w: ReturnType<typeof world>, p: { id: string; assignment: string }): string {
  const a = w.engine.get(p.id, p.assignment)!;
  return JSON.stringify({
    project: p.id, state: a.state, blockReason: a.blockReason,
    runs: w.engine.history(p.id, p.assignment)!.runs.map((r) => [r.step, r.status, r.error]),
    records: w.service.host.records({ projectId: p.id }).filter((r) => !["done", "succeeded", "closed", "running"].includes(r.outcome)).map((r) => [r.kind, r.outcome, r.summary]),
  });
}

async function toAcceptance(w: ReturnType<typeof world>, p: { id: string; assignment: string }) {
  w.engine.start(p.id, p.assignment);
  await w.engine.runToWait(p.id, p.assignment);
  answer(w.engine, p.id, p.assignment);
  return w.engine.runToWait(p.id, p.assignment);
}

test("a real defect is built, found in the browser, corrected, verified and put to the owner", { skip, timeout: 180_000 }, async () => {
  const w = world();
  const p = w.project("P1");
  const a = await toAcceptance(w, p);
  assert.equal(a.state, "AWAITING_OWNER_APPROVAL", JSON.stringify(w.engine.history(p.id, p.assignment)!.runs.map((r) => [r.step, r.status, r.error])));

  const h = w.engine.history(p.id, p.assignment)!;
  assert.deepEqual(h.runs.map((r) => r.step), ["ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT", "CORRECTION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT"]);
  assert.equal(h.findings.length, 2, "the blank-name defect, found by the Reviewer and judged by the Architect");
  assert.deepEqual(h.findings[0]!.requirementIds, ["R-2"]);
  assert.match(h.findings[0]!.description, /Hello, {2,}!|Hello,\s+!/, "the finding quotes what the page really showed");
  assert.match(readFileSync(join(p.root, "src", "greet.js"), "utf8"), /trim\(\)/);

  const shots = w.service.host.evidence(p.id).filter((e) => e.kind === "screenshot");
  assert.ok(shots.length >= 5, `screenshots kept, got ${shots.length}`);
  const png = w.service.host.readEvidence(p.id, shots[0]!.id).data;
  assert.deepEqual([...png.subarray(1, 4)], [...Buffer.from("PNG")]);
  assert.equal(w.service.supervisor.list().length, 0, "no process or browser is left");
  assert.ok(w.service.host.records({ projectId: p.id, kind: "process" }).length >= 6, "tests, servers and git really ran");

  // Only the owner accepts.
  answer(w.engine, p.id, p.assignment);
  assert.equal(w.engine.get(p.id, p.assignment)!.state, "ACCEPTED");
  await w.cleanup();
});

test("two projects run at the same time in separate workspaces with separate evidence", { skip, timeout: 240_000 }, async () => {
  const w = world();
  const [one, two] = [w.project("P1"), w.project("P2")];
  const [a, b] = await Promise.all([toAcceptance(w, one), toAcceptance(w, two)]);
  assert.equal(a.state, "AWAITING_OWNER_APPROVAL", why(w, one));
  assert.equal(b.state, "AWAITING_OWNER_APPROVAL", why(w, two));
  for (const p of [one, two]) {
    const records = w.service.host.records({ projectId: p.id });
    assert.ok(records.length > 0 && records.every((r) => r.projectId === p.id));
    assert.ok(w.service.host.evidence(p.id).every((e) => e.file.startsWith(`evidence/${p.id}/`)));
  }
  assert.equal(w.service.supervisor.list().length, 0);
  await w.cleanup();
});

test("a halt while the fixture is at work ends its processes and browser, and leaves nothing behind", { skip, timeout: 120_000 }, async () => {
  const w = world();
  const p = w.project("P1");
  w.engine.start(p.id, p.assignment);
  await w.engine.runToWait(p.id, p.assignment);
  answer(w.engine, p.id, p.assignment);
  const step = w.engine.step(p.id, p.assignment);
  for (let i = 0; i < 1000 && !w.service.supervisor.list().some((x) => x.kind === "browser"); i++) await new Promise((r) => setTimeout(r, 20));
  const pids = w.service.supervisor.list().map((x) => x.pid);
  assert.ok(pids.length > 0, "something was running when the halt came");
  w.engine.halt(SYNTHETIC_OWNER, "stop everything");
  const out = await step;
  assert.equal(out.discarded, true);
  await w.service.idle();
  assert.equal(w.service.supervisor.list().length, 0);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), `process ${pid} is gone`);
  assert.equal(w.service.host.activeSessions().length, 0);
  await w.cleanup();
});

test("a role set to the simulator does nothing on this computer; a project that is not the test application is not faked", { skip, timeout: 60_000 }, async () => {
  const w = world();
  const p = w.project("P1");
  w.service.setRole(p.id, "architect", { adapter: "simulated" });
  w.engine.start(p.id, p.assignment);
  await w.engine.runToWait(p.id, p.assignment);
  assert.equal(w.service.host.records({ projectId: p.id, kind: "session" }).length, 0, "no session was opened");

  const root = w.service.createDemoWorkspace("P2");
  w.engine.registerProject({ id: "P2", name: "something else", workspaceRoot: root });
  w.engine.freezeRequirements("P2", [{ id: "R-1", text: "The program sorts a list." }]);
  const other = w.engine.createAssignment("P2", { title: "Sorting", agents: AGENTS }).id;
  w.engine.start("P2", other);
  const blocked = await w.engine.runToWait("P2", other);
  assert.equal(blocked.state, "BLOCKED");
  assert.match(w.engine.history("P2", other)!.runs[0]!.error ?? "", /only the built-in greeting application/);
  await w.cleanup();
});

test("only the adapters that really work can be selected", () => {
  const w = world();
  w.project("P1");
  for (const adapter of ["claude-code", "codex-cli", "ollama", "nonsense"]) {
    assert.throws(() => w.service.setRole("P1", "implementer", { adapter }), { code: "COMMAND_REFUSED" }, adapter);
  }
  assert.throws(() => w.service.setRole("P1", "implementer", { environment: "wsl2" }), { code: "COMMAND_REFUSED" });
  assert.equal(w.service.roleSettings("P1", "implementer").adapter, "fixture");
  assert.ok(existsSync(join(w.service.host.workspaceOf("P1")!, "package.json")));
  return w.cleanup();
});

test("execution settings cannot be changed under a run that is using them", async () => {
  const w = world();
  const p = w.project("P1");
  const session = await w.service.host.openSession({ projectId: p.id, assignmentId: p.assignment, runId: "RUN-held", role: "implementer" });
  assert.throws(() => w.service.setRole(p.id, "implementer", { browser: false }), { code: "RUN_IN_FLIGHT" });
  assert.equal(w.service.host.permissions(p.id).implementer.browser, true);
  await session.close();
  w.service.setRole(p.id, "implementer", { browser: false });
  assert.equal(w.service.host.permissions(p.id).implementer.browser, false);
  await w.cleanup();
});

test("closing the service ends its processes even when closing the host fails", { timeout: 60_000 }, async () => {
  const w = world();
  const env = baseEnv(w.dir);
  const running = w.service.supervisor.start({
    executable: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: w.dir, env,
    owner: { projectId: "P1", assignmentId: "A-1", runId: "R-1", role: "implementer" }, kind: "tool", timeoutMs: 30_000,
  });
  const close = w.service.host.close.bind(w.service.host);
  w.service.host.close = () => Promise.reject(new Error("the record could not be closed"));
  try {
    await assert.rejects(w.service.close(), /record could not be closed/);
    assert.deepEqual(w.service.supervisor.list(), [], "the process was ended all the same");
  } finally {
    w.service.host.close = close;
    await running.terminate("test over");
    await w.cleanup();
  }
});
