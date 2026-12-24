// Delta to the workflow corrections: W1 archiving ends what was remembered, W2 a refusal names its own remedy, W3 a start beside a stopped run
// that has not ended is not reported as started. And a rejection or an acknowledgement starts nothing. SYNTHETIC: no model is called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { AutoRecovery, driveMarks } from "../../src/workspace/auto-recovery.ts";
import { admit } from "../../src/workspace/limits.ts";
import { Scheduler } from "../../src/workspace/scheduler.ts";
import { setArchived } from "../../src/workspace/config.ts";
import { headline } from "../../ui/public/conversation.js";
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
  const project = async (): Promise<At & { id: string }> => {
    const projectId = (await done("project-create", { name: "p", requirements: "greet(name) returns a greeting that contains the name.", workspace: "new" })).projectId!;
    const id = (await done("provider-connection-save", { name: "s", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["list_files", "read_file", "write_file", "run_tests"] })).id!;
    await done("provider-check", { id });
    for (const role of ["architect", "implementer", "reviewer"]) await done("provider-role", { projectId, role, connectionId: id });
    const assignmentId = (await done("assignments", { projectId, title: "Greeting" })).assignmentId!;
    return { projectId, assignmentId, id };
  };
  const consent = (id: string) => done("provider-consent", { id });
  const decide = async (at: At, verdict: "approve" | "reject") => done("decision", { ...(await model(at)).panels!.control.approval.binding, verdict });
  const idle = async () => { await scheduler.idle(); };
  const held = async (at: At) => (await model(at)).panels!.control.assignment.held;
  return { dir, env, scheduler, close, done, request, model, runs, project, consent, decide, idle, held };
}
interface At { projectId: string; assignmentId: string }
interface Held { reason: string; retryable: boolean; fix: { open: string | null; how: string } | null }
interface Result { started?: boolean; waiting?: string; projectId?: string; assignmentId?: string; id?: string; panels?: { control: { approval: { binding: Record<string, unknown> }; assignment: { held: Held | null } } } }
interface Reply { result?: Result; error?: { code: string } }

/** A step held for want of consent, then its project archived. */
async function archivedWhileHeld() {
  const w = await start();
  const at = await w.project();
  await w.done("start", at);
  await w.done("run", { ...at, detach: true });
  await w.idle();
  await w.done("project-archive", { projectId: at.projectId, archived: true });
  return { w, at };
}

test("W1: archiving ends a remembered request; restoring and then consenting starts nothing until the owner asks again", async () => {
  const { w, at } = await archivedWhileHeld();
  assert.deepEqual(w.scheduler.held(), []);
  await w.done("project-archive", { projectId: at.projectId, archived: false });
  await w.consent(at.id);
  new AutoRecovery({ engine: w.env.engine, db: w.env.db, scheduler: w.scheduler }).sweep();
  await w.idle();
  assert.equal(w.runs(at).length, 0);
  await w.done("run", { ...at, detach: true });
  await w.idle();
  assert.equal(w.runs(at).length, 1, "explicit continuation runs it");
});

test("W1: the same after a restart", async () => {
  const { w: first, at } = await archivedWhileHeld();
  await first.close();
  const w = await start(first.dir);
  await w.done("project-archive", { projectId: at.projectId, archived: false });
  await w.consent(at.id);
  new AutoRecovery({ engine: w.env.engine, db: w.env.db, scheduler: w.scheduler }).sweep();
  await w.idle();
  assert.equal(w.runs(at).length, 0);
});

test("W1: a request still marked for a project archived by the earlier version ends when the project is restored", async () => {
  const first = await start();
  const at = await first.project();
  await first.done("start", at);
  await first.done("run", { ...at, detach: true });
  await first.idle();
  setArchived(first.env.db, at.projectId, true); // as that version left it: archived, the mark kept
  await first.close();
  const w = await start(first.dir);
  await w.done("project-archive", { projectId: at.projectId, archived: false });
  await w.consent(at.id);
  new AutoRecovery({ engine: w.env.engine, db: w.env.db, scheduler: w.scheduler }).sweep();
  await w.idle();
  assert.equal(w.runs(at).length, 0);
});

test("W2: a missing consent points at the role's consent, not at anything else", async () => {
  const w = await start();
  const at = await w.project();
  await w.done("start", at);
  const held = (await w.held(at))!;
  assert.equal(held.fix!.open, "consent");
  assert.match(held.fix!.how, /consent/i);
});

test("W2: each limit names the screen that holds it, and what needs only waiting names none", async () => {
  const w = await start();
  const at = await w.project();
  await w.consent(at.id);
  await w.done("start", at);
  const ask = () => admit(w.env.db, { ...at, role: "architect", step: "ARCHITECTURE_ASSESSMENT", viaConnection: true });
  const opens = () => { const r = ask(); assert.equal(r.ok, false); return r.ok ? undefined : r.fix?.open; };
  await w.done("project-settings", { projectId: at.projectId, maxRuns: 0 });
  assert.equal(opens(), "project");
  // Run units are counted only for a model charged by use: the architect's team connection is made one, so the budget can refuse.
  await w.done("connection-save", { id: "openai-personal", providerId: "openai", name: "OpenAI", method: "api-key" });
  await w.done("project-settings", { projectId: at.projectId, maxRuns: 100, budgetUnits: 0 });
  const spent = ask();
  assert.match(spent.ok ? "admitted" : spent.reason, /project budget of run units is used up/);
  assert.equal(opens(), "project");
  await w.done("project-settings", { projectId: at.projectId, budgetUnits: 25 });
  await w.done("limits", { maxRunsTotal: 0 });
  assert.equal(opens(), "limits");
});

// The stand-in as if it could also be billed to a key, so that using it for a role takes the owner's recorded choice. Nothing is charged.
for (const consented of [false, true]) {
  test(`W2.1: following the remedies clears the refusal when the charge decision is missing${consented ? "" : " and consent is too"}`, async () => {
    const w = await start();
    const service = w.env.providers!;
    const find = Object.getPrototypeOf(service).find.bind(service) as typeof service.find;
    service.find = (id) => { const found = find(id); return found && { ...found, connection: { ...found.connection, billingAllowed: ["local", "api-key"] } }; };
    const projectId = (await w.done("project-create", { name: "p", requirements: "greet(name) returns a greeting.", workspace: "new" })).projectId!;
    const id = (await w.done("provider-connection-save", { name: "s", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["list_files", "read_file"], acceptCharges: true })).id!;
    await w.done("provider-check", { id, acceptCharges: true });
    for (const role of ["architect", "implementer", "reviewer"]) await w.done("provider-role", { projectId, role, connectionId: id });
    const at = { projectId, assignmentId: (await w.done("assignments", { projectId, title: "Greeting" })).assignmentId! };
    await w.done("start", at);
    if (consented) await w.consent(id);
    service.setRole(projectId, "architect", id); // set without the choice, as after a change of how the connection pays
    assert.match((await w.held(at))!.reason, /no decision of yours is recorded/);

    const followed: string[] = [];
    for (let held = await w.held(at); held !== null && followed.length < 3; held = await w.held(at)) {
      const open = held.fix!.open!;
      followed.push(open);
      // What each button leads to: in Providers, assigning the connection to the role again; for consent, giving it.
      if (open === "consent") await w.consent(id);
      else await w.done("provider-role", { projectId, role: "architect", connectionId: id });
    }
    assert.equal(await w.held(at), null, followed.join(", "));
    assert.deepEqual(followed, consented ? ["connection"] : ["connection", "consent"]);
  });
}

test("W2: the status line offers the refusal's own remedy, and no role button for another one", async () => {
  const w = await start();
  const at = await w.project();
  await w.consent(at.id);
  await w.done("start", at);
  await w.done("project-settings", { projectId: at.projectId, maxRuns: 0 });
  const shown = headline(await w.model(at) as unknown as Parameters<typeof headline>[0]);
  assert.equal(shown.fix?.open, "project");
  assert.ok(shown.detail.includes(shown.fix!.how), shown.detail);
});

test("W3: a start asked for while a stopped run has not ended is reported as held, and runs once when it has", async () => {
  const w = await start();
  const at = await w.project();
  await w.consent(at.id);
  await w.done("start", at);
  w.env.engine.setTimeLimits(w.env.credential, at.projectId, { architect: 1_000 });
  // The first provider program does not report its end until it is released, as one that is slow to die.
  const supervisor = w.env.execution!.supervisor;
  const real = supervisor.start.bind(supervisor);
  let release!: () => void;
  const stuck = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  supervisor.start = (spec) => {
    const handle = real(spec);
    if (++calls > 1) return handle;
    const terminate = handle.terminate.bind(handle);
    const late = <T>(work: Promise<T>): Promise<T> => work.then(async (result) => { await stuck; return result; });
    return Object.assign(handle, { done: late(handle.done), terminate: (why: string) => late(terminate(why)) });
  };
  await w.done("run", { ...at, detach: true });
  await w.idle(); // the time limit stops the run; the program has not ended
  assert.equal(w.env.engine.get(at.projectId, at.assignmentId)!.state, "BLOCKED");
  await w.decide(at, "approve");
  await w.idle();
  const asked = await w.done("run", { ...at, detach: true });
  await w.idle();
  assert.equal(asked.started, false, "it does not report a start that has not happened");
  assert.match(asked.waiting!, /has not ended/);
  const held = (await w.held(at))!;
  assert.deepEqual([held.retryable, held.fix?.open ?? null], [true, null]);
  assert.equal(w.runs(at).length, 1, "nothing beside the stopped run");
  w.env.engine.setTimeLimits(w.env.credential, at.projectId, { architect: 600_000 });
  release();
  for (let i = 0; i < 2000 && w.runs(at).length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  await w.idle();
  assert.equal(w.runs(at).length, 2, "one more, when the stopped one has ended");
});

test("rejecting the plan starts nothing", async () => {
  const w = await start();
  const at = await w.project();
  await w.consent(at.id);
  await w.done("start", at);
  await w.done("run", { ...at, detach: true });
  await w.idle();
  const before = w.runs(at).length;
  await w.decide(at, "reject");
  await w.idle();
  assert.equal(w.runs(at).length, before);
  assert.deepEqual(w.scheduler.held(), []);
});


// G2.1: a consent given resumes what was held (workflow-corrections.test.ts); another or a changed connection does not.
for (const [change, apply] of [
  ["choosing another connection", async (w: Awaited<ReturnType<typeof start>>, at: At & { id: string }) => {
    const other = (await w.done("provider-connection-save", { name: "s2", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["list_files", "read_file"] })).id!;
    await w.done("provider-check", { id: other });
    await w.done("provider-role", { projectId: at.projectId, role: "architect", connectionId: other });
    return other;
  }],
  ["materially changing the connection", async (w: Awaited<ReturnType<typeof start>>, at: At & { id: string }) => {
    await w.done("provider-connection-save", { id: at.id, name: "s", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["list_files", "read_file"] });
    await w.done("provider-check", { id: at.id });
    return at.id;
  }],
] as const) {
  test(`G2.1: ${change} ends the remembered request: consent alone starts nothing until the owner continues`, async () => {
    const w = await start();
    const at = await w.project();
    await w.done("start", at);
    await w.done("run", { ...at, detach: true });
    await w.idle();
    assert.equal(w.runs(at).length, 0);
    const id = await apply(w, at);
    await w.consent(id);
    await w.idle();
    assert.equal(w.runs(at).length, 0, "nothing by itself");
    await w.done("project-continue", { projectId: at.projectId });
    await w.idle();
    assert.equal(w.runs(at).length, 1, "once the owner continues");
  });
}

test("G2.1: the guide says a connection change needs Continue, and a consent or limit does not", () => {
  const chapter = readFileSync(new URL("../../docs/user-guide/06-limits-stopping-recovery.md", import.meta.url), "utf8");
  const section = chapter.slice(chapter.indexOf("## When a step cannot start"), chapter.indexOf("## Interrupted runs"));
  assert.match(section, /chose another connection[^|]*changed one[^|]*\|[^\n]*\*\*dropped\*\*[^\n]*\*\*Continue\*\*/);
  assert.doesNotMatch(section, /change the connection, team or limit|change of a team/);
});
