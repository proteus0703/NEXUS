// The New assignment form and View / edit assignment, used in the page itself against a real operational server, and what the server refuses without
// them. The fake DOM has no layout: this shows what the presses and the typing do, not how it looks. No provider is called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { OPERATIONAL_ROOT } from "../../src/ui/confine.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { assignmentText } from "../../src/requirements.ts";
import { bringToDecision, decisionCard } from "../../ui/public/view.js";
import { byTag, textOf, FakeElement } from "../../testkit/fakedom.ts";
import { PASSWORD } from "../auth/operational-rig.ts";
import { raw } from "./harness.ts";
import { installPage } from "./page-harness.ts";

let close = async (): Promise<void> => {};
after(async () => { await close(); });

const TEXT = "Add a CSV export.\nOne row for each contact.\n\nAcceptance: the tests cover an empty list.";

test("an assignment is created with multiline requirements, viewed, revised, and never started without them", async () => {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
  const auth = openOwnerAuth({ dir, kdf: { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 } });
  const env = createOperationalEnv({ dir, auth, delayMs: 0, execution: true, providers: true });
  env.providers!.discover = async () => [];
  const server = await createUiServer({ engine: env.engine, db: env.db, auth, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  close = async () => { await server.close(); await env.closeExecution(); env.close(); auth.close(); rmSync(dir, { recursive: true, force: true }); };

  let session = "";
  const api = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const headers = { "x-nexus-ui-token": server.token, ...init.headers, ...(session ? { "x-nexus-session": session } : {}) };
    return raw(server.port, init.method ?? "GET", path, { headers, ...(init.body === undefined ? {} : { body: init.body }) });
  };
  const send = async (route: string, body: unknown) => {
    const r = await api(`/api/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: r.json as { result: Record<string, string>; error?: { code: string; message: string } } };
  };
  session = (await send("auth/register", { password: PASSWORD })).body.result.token!;

  // The first project made is the one the page shows.
  const projectId = (await send("project-create", { name: "Contacts", requirements: "No data leaves the computer.", workspace: "new" })).body.result.projectId!;
  // A project given no requirements has none: nothing is made up from its name.
  const bare = (await send("project-create", { name: "Bare", requirements: "", workspace: "new" })).body.result.projectId!;
  assert.equal(env.engine.registry.latestSnapshot(bare), null);
  for (const id of [bare, projectId]) {
    const refused = await send("assignments", { projectId: id, title: "CSV export" });
    assert.deepEqual([refused.status, refused.body.error?.code], [400, "INVALID_INPUT"]);
    assert.equal(env.engine.listAssignments(id).length, 0);
  }
  // An assignment from before this version has the project's requirements alone: it does not start until its own are given.
  const agents = { architect: "arch-sim", implementer: "impl-sim", reviewer: "rev-sim" };
  const old = env.engine.createAssignment(projectId, { title: "from before", agents });
  const start = await send("start", { projectId, assignmentId: old.id });
  assert.deepEqual([start.status >= 400, start.body.error?.code], [true, "REQUIREMENTS_REQUIRED"]);
  assert.equal(env.engine.get(projectId, old.id)!.state, "ASSIGNED");

  const realTimeout = setTimeout;
  const pause = () => new Promise((r) => realTimeout(r, 20));
  const html = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "index.html"), "utf8");
  const page = installPage(html, server.token, async (path, init) => {
    const r = await api(path, init);
    return { status: r.status, ok: r.status < 400, headers: { get: () => null }, json: async () => r.json, text: async () => JSON.stringify(r.json) };
  });
  // The project on screen is the first: Contacts.
  const $ = (id: string): FakeElement => page.get(id)!;
  const until = async (ok: () => boolean, what: string) => {
    for (let i = 0; i < 500; i += 1) { if (ok()) return; await pause(); }
    assert.fail(`${what}; sheet: "${$("sheet-title").textContent}" ${textOf($("sheet-body")).slice(0, 400)}`);
  };
  await import("../../ui/public/app.js");
  await until(() => !$("config-reviewer").hidden && textOf($("config-reviewer")) !== "", "the page is drawn");

  const button = (name: string): FakeElement => byTag($("sheet-body"), "button").find((b) => b.textContent === name)!;
  const boxes = () => [...byTag($("sheet-body"), "input"), ...byTag($("sheet-body"), "textarea")];
  const type = (box: FakeElement, value: string) => { box.value = value; box.dispatch("input"); };

  $("btn-new").click();
  assert.equal($("sheet").getAttribute("data-sheet"), "new-assignment");
  assert.deepEqual([byTag($("sheet-body"), "input").length, byTag($("sheet-body"), "textarea").length], [1, 1]);
  assert.match(textOf($("sheet-body")), /Assignment title[\s\S]*Requirements and instructions/);
  button("Cancel").click();
  assert.equal($("sheet").open, false);
  assert.equal(env.engine.listAssignments(projectId).length, 1, "Cancel makes nothing");

  $("btn-new").click();
  const [title, requirements] = boxes() as [FakeElement, FakeElement];
  type(title, "CSV export");
  button("Create assignment").click();
  await until(() => /say what this assignment requires/i.test(textOf($("sheet-body"))), "the refusal is shown in the form");
  type(requirements, TEXT);
  button("Create assignment").click();
  await until(() => !$("sheet").open, "the form closes");
  const made = env.engine.listAssignments(projectId).find((a) => a.title === "CSV export")!;
  const held = () => env.engine.registry.getSnapshot(projectId, env.engine.get(projectId, made.id)!.snapshotId)!;
  assert.equal(assignmentText(held().requirements), TEXT);
  assert.equal(held().requirements[0]!.text, "No data leaves the computer.");

  await until(() => textOf($("decision")) !== "" || textOf($("assignment-title") ?? new FakeElement("p")) !== undefined, "the new assignment is chosen");
  await pause();
  $("btn-view-assignment").click();
  await until(() => $("sheet").open && $("sheet").getAttribute("data-sheet") === "assignment", "View / edit opens");
  const [name, text] = boxes() as [FakeElement, FakeElement];
  assert.deepEqual([name.value, text.value], ["CSV export", TEXT]);
  assert.match(textOf($("sheet-body")), /Project requirements[\s\S]*No data leaves the computer\.[\s\S]*Revision history[\s\S]*Revision 1 \(current\)/);
  type(text, `${TEXT}\n\nIt is UTF-8.`);
  button("Save").click();
  await until(() => !$("sheet").open, "saved");
  assert.equal(held().requirements.at(-1)!.text, "It is UTF-8.");

  const record = (await api(`/api/assignment-requirements?project=${projectId}&id=${made.id}`)).json as { result: { revisions: Array<{ current: boolean; requirements: string }> } };
  assert.deepEqual(record.result.revisions.map((v) => [v.current, v.requirements]), [[false, TEXT], [true, `${TEXT}\n\nIt is UTF-8.`]], "the earlier revision is kept");
});

test("Review decision reveals the question of the panel as it is drawn, and answers nothing", () => {
  const card = { querySelector: () => null };
  const found: string[] = [];
  const find = (id: string) => ({ querySelector: (selector: string) => { found.push(`${id} ${selector}`); return card; } });
  assert.equal(decisionCard(find as never, false), card);
  assert.equal(decisionCard(find as never, true), card);
  assert.deepEqual(found, ["decision .decision", "panel-control .approval"]);

  const done: string[] = [];
  const thing = (name: string) => ({ focus: () => done.push(`focus ${name}`), scrollIntoView: (o: { block: string }) => done.push(`scroll ${name} ${o.block}`), tabIndex: 0 });
  const approve = thing("approve");
  bringToDecision({ ...thing("card"), querySelectorAll: () => [approve] } as never, thing("title") as never);
  assert.deepEqual(done, ["scroll card nearest", "focus title", "scroll approve nearest"]);
});
