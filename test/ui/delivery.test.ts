// The Delivery section and project isolation in Engineering Control. SYNTHETIC: a demonstration's owner and stand-ins; no model is called,
// and nothing is opened on this computer: what would be opened is only noted.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { driveMarks } from "../../src/workspace/auto-recovery.ts";
import { Scheduler } from "../../src/workspace/scheduler.ts";
import { controlData } from "../../ui/public/normal.js";
import type { AssignmentModel, Overview } from "../../src/ui/model.ts";
import { delivery } from "../../testkit/builders.ts";
import { buildAssignmentModel } from "../../src/ui/readmodel.ts";
import { deliveryCard } from "../../ui/public/delivery.js";
import { activityFeed, conversationFor, workSummary } from "../../ui/public/conversation.js";
import { installFakeDom } from "../../testkit/fakedom.ts";
import { SimulatedArchitect } from "../../src/simulated.ts";
import type { AgentRequest } from "../../src/agents.ts";
import { answer, rig } from "../../testkit/rig.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
after(async () => {
  for (const close of closers.splice(0)) await close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await cleanupScratch();
});

interface At { projectId: string; assignmentId: string }
async function start() {
  const dir = scratchDir();
  dirs.push(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const scheduler = new Scheduler(env.engine, driveMarks(env.db));
  const opened: string[] = [];
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true, openOnHost: (path) => { opened.push(path); } });
  closers.push(async () => { scheduler.close(); await scheduler.idle(); await server.close(); await env.closeExecution(); env.close(); });
  const request = async (method: string, path: string, body?: unknown) => {
    const r = await raw(server.port, method, path, { headers: { "content-type": "application/json", "x-nexus-ui-token": server.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, json: r.json as { result?: Record<string, unknown>; error?: { code: string } } };
  };
  const done = async (route: string, body: unknown): Promise<Record<string, unknown>> => {
    const r = await request("POST", `/api/${route}`, body);
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.json)}`);
    return r.json.result!;
  };
  const model = async (at: At) => (await request("GET", `/api/assignment?project=${at.projectId}&id=${at.assignmentId}`)).json.result as unknown as AssignmentModel;
  const overview = async () => (await request("GET", "/api/overview")).json.result as unknown as Overview;
  const deliveryOf = async (at: At) => (await model(at)).panels.control.delivery;
  const project = async (name: string): Promise<At & { connection: string }> => {
    const projectId = (await done("project-create", { name, requirements: "greet(name) returns a greeting that contains the name.\nA blank name, including one of only spaces, is answered with 'Please enter a name.'\nThe automated tests pass.", workspace: "new" })).projectId as string;
    const connection = (await done("provider-connection-save", { name: `s ${name}`, providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["list_files", "read_file", "write_file", "run_tests"] })).id as string;
    await done("provider-check", { id: connection });
    await done("provider-consent", { id: connection });
    for (const role of ["architect", "implementer", "reviewer"]) await done("provider-role", { projectId, role, connectionId: connection });
    const assignmentId = (await done("assignments", { projectId, title: `Greeting ${name}` })).assignmentId as string;
    return { projectId, assignmentId, connection };
  };
  const decide = async (at: At) => { await done("decision", { ...(await model(at)).panels.control.approval!.binding, verdict: "approve" }); await scheduler.idle(); };
  /** To the point where the owner is asked to accept. */
  const built = async (name: string) => {
    const at = await project(name);
    await done("start", at);
    await done("run", { ...at, detach: true });
    await scheduler.idle();
    await decide(at);
    assert.equal(env.engine.get(at.projectId, at.assignmentId)!.state, "AWAITING_OWNER_APPROVAL", env.engine.get(at.projectId, at.assignmentId)!.blockReason ?? "");
    return at;
  };
  const accept = async (at: At) => { await decide(at); await done("confirm", { ...(await model(at)).panels.control.approval!.binding }); };
  const open = (at: At, what: string) => request("POST", "/api/delivery-open", { projectId: at.projectId, assignmentId: at.assignmentId, what });
  const root = (at: At) => env.engine.registry.getProject(at.projectId)!.workspaceRoot;
  /** The recorded report of the assignment, changed: for what the stand-in does not itself produce. */
  const reword = (at: At, change: (report: Record<string, unknown>) => void) => {
    // The record is append-only for NEXUS; the test writes what an earlier version, or another application type, would have left.
    for (const t of env.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='candidates'").all() as Array<{ name: string }>) env.db.exec(`DROP TRIGGER ${t.name}`);
    const rows = env.db.prepare("SELECT id, report_json FROM candidates WHERE project_id=? AND assignment_id=?").all(at.projectId, at.assignmentId) as Array<{ id: string; report_json: string }>;
    for (const row of rows) {
      const report = JSON.parse(row.report_json) as Record<string, unknown>;
      change(report);
      env.db.prepare("UPDATE candidates SET report_json=? WHERE project_id=? AND id=?").run(JSON.stringify(report), at.projectId, row.id);
    }
  };
  return { env, done, request, model, overview, deliveryOf, project, built, decide, accept, open, opened, root, reword };
}

test("a completed assignment's delivery: its instructions as the Architect verified them, its files, and what was checked", async () => {
  const w = await start();
  const at = await w.project("a");
  assert.equal(await w.deliveryOf(at), null, "nothing is delivered before there is finished work");
  const built = await w.built("b");
  assert.equal((await w.deliveryOf(built))!.final, false);
  await w.accept(built);
  const d = (await w.deliveryOf(built))!;
  assert.equal(d.final, true);
  assert.ok(d.acceptedAt);
  assert.equal(d.folder, w.root(built));
  assert.equal(d.instructions!.kind, "library");
  assert.ok(d.instructions!.launch.length && d.instructions!.use.length && d.instructions!.prerequisites.length);
  assert.match(d.note, /verified by the Architect/);
  assert.deepEqual(d.files.find((f) => f.path === "src/greet.js"), { path: "src/greet.js", description: "written through NEXUS's write_file", there: true, changedBy: null });
  assert.equal(d.verification.length, 3);
  assert.ok(d.verification.every((v) => v.result === "met" && v.text !== ""));
  assert.equal(d.review, "pass");
  assert.ok(d.limitations.some((l) => /synthetic provider/.test(l)));
  assert.equal(d.application, null, "a library has nothing to open");
});

test("work accepted without delivery instructions is shown with that said, and nothing made up", async () => {
  const w = await start();
  const at = await w.built("old");
  await w.accept(at);
  w.reword(at, (r) => { delete r.delivery; });
  const d = (await w.deliveryOf(at))!;
  assert.equal(d.instructions, null);
  assert.match(d.note, /no delivery instructions were recorded/i);
  assert.ok(d.files.length >= 2);
  assert.equal(d.application, null);
  assert.equal(w.env.engine.get(at.projectId, at.assignmentId)!.state, "ACCEPTED", "it is not reopened");
});

test("opening: the folder and an .html entry file, in this assignment's workspace only, and never a command", async () => {
  const w = await start();
  const at = await w.built("web");
  await w.accept(at);
  assert.equal((await w.open(at, "folder")).status, 200);
  assert.deepEqual(w.opened.splice(0), [w.root(at)]);
  assert.equal((await w.open(at, "application")).json.error!.code, "DELIVERY_NOT_OPENABLE");
  writeFileSync(join(w.root(at), "index.html"), "<!doctype html>");
  w.reword(at, (r) => { r.delivery = delivery({ kind: "website", entry: "index.html" }); });
  assert.equal((await w.deliveryOf(at))!.application, "index.html");
  assert.equal((await w.open(at, "application")).status, 200);
  assert.equal(w.opened.length, 1);
  assert.match(w.opened.splice(0)[0]!, /index\.html$/);
  for (const entry of ["src/greet.js", "../outside.html", "missing.html", "C:/Windows/win.ini"]) {
    w.reword(at, (r) => { r.delivery = delivery({ kind: "website", entry }); });
    assert.equal((await w.deliveryOf(at))!.application, null, entry);
    assert.equal((await w.open(at, "application")).status, 409, entry);
  }
  assert.equal((await w.open(at, "launch")).status, 400);
  assert.deepEqual(w.opened, []);
  const other = await w.project("unbuilt");
  assert.equal((await w.open(other, "folder")).json.error!.code, "DELIVERY_NOT_OPENABLE");
});

test("Engineering Control shows the selected project's decisions and completed assignments only; the global listing keeps them all and names them", async () => {
  const w = await start();
  const first = await w.built("one");
  await w.accept(first);
  const second = await w.built("two"); // waits for acceptance
  const third = await w.project("three");
  const sibling = { ...third, assignmentId: (await w.done("assignments", { projectId: third.projectId, title: "Second greeting" })).assignmentId as string };
  await w.done("start", sibling);
  await w.done("run", { ...sibling, detach: true });
  await new Promise((r) => setTimeout(r, 50));
  await w.env.scheduler.idle();
  const shown = async (at: At) => controlData(await w.model(at), await w.overview());
  for (let i = 0; i < 100 && !(await w.overview()).pending.some((p) => p.assignmentId === sibling.assignmentId && p.projectId === sibling.projectId); i++) await new Promise((r) => setTimeout(r, 50));
  const o = await w.overview();
  const mine = o.pending.filter((p) => [first, second, third].some((x) => x.projectId === p.projectId));
  assert.equal(mine.length, 2, "both projects' decisions are in the global listing");
  assert.ok(mine.every((p) => p.projectName && p.assignmentTitle));
  assert.deepEqual((await shown(second)).completed, [], "another project's completed work is not listed");
  assert.deepEqual((await shown(first)).others, []);
  assert.deepEqual((await shown(first)).completed.map((c) => c.id), [first.assignmentId]);
  assert.deepEqual((await shown(third)).others.map((p) => p.assignmentId), [sibling.assignmentId], "another assignment of the same project is");
  assert.deepEqual((await shown(sibling)).others, []);
  // A project with a decision waiting cannot be archived, so none is ever out of sight. A completed one can: it keeps its own record.
  assert.equal((await w.request("POST", "/api/project-archive", { projectId: third.projectId, archived: true })).json.error!.code, "DECISIONS_PENDING");
  await w.done("project-archive", { projectId: first.projectId, archived: true });
  assert.deepEqual((await shown(first)).completed.map((c) => c.id), [first.assignmentId]);
  assert.ok((await shown(first)).delivery!.final, "its delivery stays with it");
  assert.deepEqual((await shown(second)).completed, []);
});

/** The Delivery section's words, as the page would build them. */
function cardText(view: unknown): string {
  installFakeDom();
  return (deliveryCard(view as never, { openDetails: new Set<string>() }) as unknown as { textContent: string }).textContent;
}

test("an address that cannot be used is said to be so and never offered; a blank one is simply absent", async () => {
  const w = await start();
  const at = await w.built("addr");
  await w.accept(at);
  for (const address of ["https://example.com/app", "javascript:alert(1)", "http://127.0.0.1:99999/"]) {
    w.reword(at, (r) => { r.delivery = delivery({ address }); });
    const d = (await w.deliveryOf(at))!;
    assert.equal(d.instructions!.address, undefined, address);
    assert.equal(d.unusableAddress, address);
    const text = cardText(d);
    assert.ok(text.includes(address) && /no link is offered/.test(text), address);
  }
  w.reword(at, (r) => { r.delivery = delivery({ address: "http://127.0.0.1:3000/", entry: "" }); });
  const good = (await w.deliveryOf(at))!;
  assert.equal(good.instructions!.address, "http://127.0.0.1:3000/");
  assert.equal(good.unusableAddress, null);
  w.reword(at, (r) => { r.delivery = delivery({ address: "", entry: "  " }); });
  const blank = (await w.deliveryOf(at))!;
  assert.ok(blank.instructions, "the instructions are not lost over an empty field");
  assert.ok(!("address" in blank.instructions) && !("entry" in blank.instructions));
  assert.equal(blank.unusableAddress, null);
  assert.equal(blank.application, null);
});

test("what was verified is dated, and a later assignment's changes to the folder are said", async () => {
  const w = await start();
  const first = await w.built("shared");
  await w.accept(first);
  const before = (await w.deliveryOf(first))!;
  assert.ok(before.asOf);
  assert.deepEqual(before.changedSince, []);
  assert.match(cardText(before), /work as it was on/i);
  const second = { ...first, assignmentId: (await w.done("assignments", { projectId: first.projectId, title: "A later change" })).assignmentId as string };
  await w.done("start", second);
  await w.done("run", { ...second, detach: true });
  await new Promise((r) => setTimeout(r, 50));
  await w.env.scheduler.idle();
  for (let i = 0; i < 100 && !(await w.model(second)).panels.control.approval; i++) await new Promise((r) => setTimeout(r, 50));
  await w.decide(second);
  const after = (await w.deliveryOf(first))!;
  assert.deepEqual(after.changedSince, ["A later change"]);
  assert.equal(after.files.find((f) => f.path === "src/greet.js")!.changedBy, "A later change");
  assert.match(cardText(after), /changed since by: A later change/i);
  assert.deepEqual((await w.deliveryOf(second))!.changedSince, [], "the later one is not told of the earlier");
});

test("Normal mode says why the delivery instructions were rejected, as the Architect's, and does not call the requirements unmet", async () => {
  const real = new SimulatedArchitect("real");
  let n = 0;
  const why = "the start step names a file that does not exist";
  const r = rig({ arch: { override: (q: AgentRequest) => (q.step === "ARCHITECT_ASSESSMENT" && n++ === 0 ? real.run(q).then((x) => {
    const doc = structuredClone(x.output) as Record<string, unknown>;
    doc.overall = "fail";
    doc.delivery = { result: "unmet", cause: "implementation", evidence: [{ kind: "note", ref: why }] };
    return { ...x, output: doc };
  }) : undefined) } });
  const id = r.create().id;
  r.engine.start(r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  answer(r.engine, r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  const m = buildAssignmentModel({ engine: r.engine, db: r.db, inFlight: new Set<string>(), confirmable: () => true }, r.projectId, id)!;
  const assessment = conversationFor("architect", m, []).find((i) => i.kind === "agent" && i.text.includes(why))!;
  assert.ok(assessment, "the Architect's message gives the reason");
  assert.match(assessment.text, /All requirements are met/);
  assert.match(assessment.text, /delivery instructions are not right/i);
  const handover = conversationFor("implementer", m, []).find((i) => i.kind === "handover" && /correct/i.test(i.title))!;
  assert.equal(handover.from, "architect");
  assert.match(handover.text, new RegExp(why));
  const lines = activityFeed(m).map((x) => x.text);
  assert.ok(lines.some((t) => /rejected the delivery instructions/i.test(t)), lines.join(" | "));
  assert.ok(!lines.some((t) => /requirements that are not met/i.test(t)));
  assert.deepEqual(m.panels.reviewer.findings, [], "the Architect's reasons are not shown as the Reviewer's findings");
  assert.equal(workSummary(m).find((x) => x.label === "Verification")!.value, "4 of 4 requirements met".replace("4 of 4", `${r.snapshot!.requirements.length} of ${r.snapshot!.requirements.length}`));
});
