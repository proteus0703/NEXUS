// Requirement A through the server's own routes: creating a project in a new or an existing folder of the owner's, an optional blueprint
// folder, Browse, what is remembered across a restart, and what is refused. Disposable folders; the demonstration environment; no provider.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { UiActions, type Body, type RouteName } from "../../src/ui/actions.ts";
import { stepUpFor } from "../../src/auth/step-up.ts";
import { AGENTS } from "../../testkit/world.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

const dirs = new Set<string>();
after(async () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); await cleanupScratch(); });

function everything(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const visit = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name), rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) { found.set(`${rel}/`, "folder"); visit(full, `${rel}/`); }
      else found.set(rel, `${readFileSync(full).toString("hex")} @${statSync(full).mtimeMs}`);
    }
  };
  visit(root, "");
  return found;
}

interface Project { id: string; name: string; workspaceRoot: string; blueprint?: { path: string; problem: string | null; delivery?: { included: number; omitted: number; complete: boolean; statement: string } | null } | null; assignments: unknown[] }
interface Local { project: { workspace: string | null; location: string | null; selected: boolean; problem: string | null } | null }

/** The owner's folders, apart from NEXUS: an existing codebase with a repository, and a folder of documents. */
function owned() {
  const home = scratchDir();
  dirs.add(home);
  const codebase = join(home, "Projects", "address-book");
  mkdirSync(join(codebase, "src"), { recursive: true });
  mkdirSync(join(codebase, ".git"), { recursive: true });
  writeFileSync(join(codebase, "README.md"), "# Address book\n");
  writeFileSync(join(codebase, "src", "main.js"), "console.log('hello');\n");
  writeFileSync(join(codebase, ".git", "HEAD"), "ref: refs/heads/main\n");
  const docs = join(home, "Documents", "blueprint");
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, "requirements.md"), "# Requirements\n");
  return { home, codebase, docs };
}

async function started(dir = scratchDir()) {
  dirs.add(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
  const post = (route: string, body: unknown) => raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) });
  const done = async (route: string, body: unknown) => {
    const r = await post(route, body);
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.json)}`);
    return (r.json as { result: Record<string, unknown> }).result;
  };
  const refused = async (route: string, body: unknown) => {
    const r = await post(route, body);
    assert.notEqual(r.status, 200, `${route} was not refused`);
    return (r.json as { error: { code: string; message: string } }).error;
  };
  const projects = async () => ((await raw(server.port, "GET", "/api/overview", { headers })).json as { result: { projects: Project[] } }).result.projects;
  const project = async (id: string) => (await projects()).find((p) => p.id === id)!;
  const local = async (id: string) => ((await raw(server.port, "GET", `/api/execution?project=${id}`, { headers })).json as { result: Local }).result.project!;
  return { dir, env, post, done, refused, projects, project, local, close: async () => { await server.close(); await env.closeExecution(); env.close(); } };
}
const same = (a: string | null | undefined, b: string): boolean => (a ?? "").toLowerCase() === b.toLowerCase();

test("a project is opened in an existing folder of the owner's, with a blueprint folder: used where it is, shown by its path, and nothing starts", async () => {
  const o = owned();
  const w = await started();
  try {
    const before = everything(o.codebase), documents = everything(o.docs);
    const others = await w.projects();
    // The password is asked as for any project that is given a folder to work in: once, and not again for the path or the blueprint.
    const body = { name: "Address book", requirements: "It lists people.", workspace: "path", path: o.codebase, blueprint: o.docs };
    assert.deepEqual(stepUpFor("project-create", body), stepUpFor("project-create", { name: "x", workspace: "new" }));
    assert.equal(stepUpFor("host-folders", { path: o.home }), null);
    assert.equal(stepUpFor("project-blueprint", { projectId: "P-1", path: o.docs }), null);
    const id = String((await w.done("project-create", body)).projectId);
    const p = await w.project(id);
    assert.ok(same(p.workspaceRoot, o.codebase), "the project's folder is the owner's folder itself");
    assert.ok(same(p.blueprint?.path, o.docs));
    assert.equal(p.blueprint?.problem, null);
    const l = await w.local(id);
    assert.equal(l.selected, true);
    assert.ok(same(l.location, o.codebase));
    assert.ok(same(l.workspace, o.codebase), "it is shown by its full path");
    assert.equal(l.problem, null);
    // Nothing was copied, moved, initialised, overwritten or restructured; and nothing was started by choosing.
    assert.deepEqual(everything(o.codebase), before);
    assert.deepEqual(everything(o.docs), documents);
    assert.deepEqual(p.assignments, [], "no assignment was made");
    assert.deepEqual(w.env.providers!.store.runs({ projectId: id }), [], "and nothing ran");
    assert.equal(existsSync(join(w.dir, "exec", "workspaces", id)), false, "no folder of NEXUS's own was made for it");
    // The projects that were there are as they were.
    for (const was of others) assert.deepEqual(await w.project(was.id), was);
  } finally { await w.close(); }
});

test("a new project is made in a new folder where the owner says, or in NEXUS's own workspace folder as before", async () => {
  const o = owned();
  const w = await started();
  try {
    const target = join(o.home, "Projects", "new-app");
    const id = String((await w.done("project-create", { name: "New app", workspace: "path", path: target, createFolder: true })).projectId);
    assert.ok(same((await w.project(id)).workspaceRoot, target));
    assert.deepEqual(readdirSync(target), [], "one new folder, and nothing put in it");
    assert.equal((await w.local(id)).selected, true);
    // A folder that is already there is not taken for a new one, and its parent has to be there.
    let e = await w.refused("project-create", { name: "Again", workspace: "path", path: o.codebase, createFolder: true });
    assert.equal(e.code, "FOLDER_EXISTS");
    assert.match(e.message, /is already there\. To work in it, choose "Open an existing project folder"\./);
    e = await w.refused("project-create", { name: "Nowhere", workspace: "path", path: join(o.home, "missing", "deeper", "app"), createFolder: true });
    assert.equal(e.code, "FOLDER_MISSING");
    assert.equal(existsSync(join(o.home, "missing")), false, "no folders are made on the way");
    // The managed workspace, unchanged: NEXUS's own folder, with its starting files.
    const managed = String((await w.done("project-create", { name: "Managed", workspace: "new" })).projectId);
    const root = (await w.project(managed)).workspaceRoot;
    assert.ok(same(root, join(w.dir, "exec", "workspaces", managed)));
    assert.ok(readdirSync(root).length > 0);
    const l = await w.local(managed);
    assert.equal(l.selected, false);
    assert.equal(l.workspace, `workspaces/${managed}`);
    // And none at all, as before.
    const none = String((await w.done("project-create", { name: "No folder" })).projectId);
    assert.equal((await w.local(none)).location, null);
  } finally { await w.close(); }
});

test("a path that cannot be used is refused in plain words, before anything is made: no project, no folder, no other folder in its place", async () => {
  const o = owned();
  const w = await started();
  try {
    const count = (await w.projects()).length;
    const before = everything(o.home);
    const cases: Array<[Record<string, unknown>, string, RegExp]> = [
      [{ workspace: "path", path: join(o.home, "Projects", "gone") }, "FOLDER_MISSING", /There is no folder at .*gone\. It may have been moved, renamed or deleted\./],
      [{ workspace: "path", path: join(o.codebase, "README.md") }, "NOT_A_FOLDER", /is a file, not a folder/],
      [{ workspace: "path", path: "address-book" }, "PATH_INVALID", /is not a full path/],
      [{ workspace: "path", path: "" }, "INVALID_INPUT", /./],
      [{ workspace: "path", path: join(w.dir, "exec") }, "WORKSPACE_REFUSED", /where NEXUS keeps its own records/],
      [{ workspace: "path", path: o.codebase, blueprint: join(o.home, "Documents", "none") }, "FOLDER_MISSING", /The blueprint folder cannot be used\. There is no folder at/],
      [{ workspace: "new", blueprint: join(o.docs, "requirements.md") }, "NOT_A_FOLDER", /The blueprint folder cannot be used\./],
      [{ workspace: "new", path: o.codebase }, "INVALID_INPUT", /a path is given only with a folder of your own/],
    ];
    if (process.platform === "win32") {
      const free = "ZYXWVUTSRQ".split("").find((letter) => !existsSync(`${letter}:\\`));
      if (free) cases.push([{ workspace: "path", path: `${free}:\\Projects\\app` }, "DRIVE_UNAVAILABLE", new RegExp(`Drive ${free}: is not available on this computer right now`)]);
    }
    for (const [body, code, words] of cases) {
      const e = await w.refused("project-create", { name: "Refused", ...body });
      assert.equal(e.code, code, JSON.stringify(body));
      assert.match(e.message, words);
    }
    assert.equal((await w.projects()).length, count, "no project was made");
    assert.deepEqual(everything(o.home), before, "nothing of the owner's was touched");
    assert.deepEqual(readdirSync(join(w.dir, "exec", "workspaces")).filter((n) => n.startsWith("P-")), [], "and no workspace was made to stand in");
    assert.deepEqual(w.env.execution!.host.claimedProjects().filter((p) => p.startsWith("P-")), [], "no claim is left behind");
    // The folder can then be used: nothing of the refusals is in the way.
    await w.done("project-create", { name: "Now", workspace: "path", path: o.codebase });
  } finally { await w.close(); }
});

test("the project folder and the blueprint folder are remembered across a restart; a folder that is gone is said to be gone and nothing takes its place", async () => {
  const o = owned();
  const w1 = await started();
  const id = String((await w1.done("project-create", { name: "Kept", workspace: "path", path: o.codebase, blueprint: o.docs })).projectId);
  const kept = await w1.project(id);
  await w1.close();

  const w2 = await started(w1.dir);
  try {
    assert.deepEqual(await w2.project(id), kept, "the same project, folder and blueprint after a restart");
    let l = await w2.local(id);
    assert.equal(l.selected, true);
    assert.ok(same(l.location, o.codebase));
    // Both folders go (a drive taken out would do the same).
    renameSync(o.codebase, `${o.codebase}-away`);
    renameSync(o.docs, `${o.docs}-away`);
    l = await w2.local(id);
    assert.ok(same(l.location, o.codebase), "the record still names the folder the owner chose");
    assert.match(l.problem ?? "", /There is no folder at .*address-book\. It may have been moved, renamed or deleted\./);
    const p = await w2.project(id);
    assert.ok(same(p.workspaceRoot, o.codebase));
    assert.ok(same(p.blueprint?.path, o.docs));
    assert.match(p.blueprint?.problem ?? "", /There is no folder at .*blueprint\./);
    assert.equal(existsSync(o.codebase), false, "nothing was made where it was");
    assert.equal(existsSync(join(w2.dir, "exec", "workspaces", id)), false, "and nothing of NEXUS's own stands in");
    renameSync(`${o.codebase}-away`, o.codebase);
    renameSync(`${o.docs}-away`, o.docs);
    assert.equal((await w2.local(id)).problem, null);
    assert.equal((await w2.project(id)).blueprint?.problem, null);
  } finally { await w2.close(); }
});

test("the folder of a project is not changed while a run is under way, nor once work was planned against it; taking it away leaves it as it is", async () => {
  const o = owned();
  const w = await started();
  try {
    const other = join(o.home, "Projects", "other");
    mkdirSync(other);
    const id = String((await w.done("project-create", { name: "Fixed", workspace: "path", path: o.codebase })).projectId);
    const before = everything(o.codebase);
    // During a run: neither taken away nor given another, and the blueprint stays as it is.
    const session = await w.env.execution!.host.openSession({ projectId: id, assignmentId: "A-1", runId: "RUN-open", role: "architect" });
    assert.equal((await w.refused("execution-workspace", { projectId: id, action: "remove" })).code, "RUN_IN_FLIGHT");
    assert.equal((await w.refused("execution-workspace", { projectId: id, action: "select", path: other })).code, "RUN_IN_FLIGHT");
    assert.equal((await w.refused("project-blueprint", { projectId: id, action: "set", path: o.docs })).code, "RUN_IN_FLIGHT");
    await session.close();
    assert.ok(same((await w.project(id)).workspaceRoot, o.codebase));
    // Between runs, with nothing planned yet, the owner may take it away and choose another; the folder left is untouched.
    await w.done("execution-workspace", { projectId: id, action: "remove" });
    assert.deepEqual(new Map([...everything(o.codebase)].filter(([path]) => !path.startsWith(".nexus/"))), before, "taking it away deletes nothing of the owner's");
    assert.equal((await w.local(id)).location, null);
    await w.done("execution-workspace", { projectId: id, action: "select", path: other });
    assert.ok(same((await w.project(id)).workspaceRoot, other));
    await w.done("execution-workspace", { projectId: id, action: "remove" });
    await w.done("execution-workspace", { projectId: id, action: "select", path: o.codebase });
    // Once work has begun, its runs stay with the folder they were planned against.
    const a = w.env.engine.createAssignment(id, { title: "work", agents: AGENTS });
    w.env.engine.start(id, a.id);
    await w.env.engine.runToWait(id, a.id);
    assert.notEqual(w.env.engine.get(id, a.id)!.state, "ASSIGNED");
    await w.done("execution-workspace", { projectId: id, action: "remove" });
    const e = await w.refused("execution-workspace", { projectId: id, action: "select", path: other });
    assert.equal(e.code, "WORKSPACE_IN_USE");
    assert.ok(same((await w.project(id)).workspaceRoot, o.codebase), "the project's record keeps the folder its work was planned against");
    await w.done("execution-workspace", { projectId: id, action: "select", path: o.codebase });
    assert.ok(same((await w.local(id)).location, o.codebase));
  } finally { await w.close(); }
});

test("the blueprint folder is set, changed and removed in the project's settings, and Browse lists the folders of the computer NEXUS runs on", async () => {
  const o = owned();
  const w = await started();
  try {
    const id = String((await w.done("project-create", { name: "Docs", workspace: "path", path: o.codebase })).projectId);
    assert.equal((await w.project(id)).blueprint, null);
    assert.ok(same(String((await w.done("project-blueprint", { projectId: id, action: "set", path: o.docs })).blueprint), o.docs));
    assert.ok(same((await w.project(id)).blueprint?.path, o.docs));
    const e = await w.refused("project-blueprint", { projectId: id, action: "set", path: join(o.home, "nope") });
    assert.equal(e.code, "FOLDER_MISSING");
    assert.ok(same((await w.project(id)).blueprint?.path, o.docs), "a refused change leaves the choice as it was");
    assert.equal((await w.refused("project-blueprint", { projectId: id, action: "set", path: join(w.dir, "exec") })).code, "PATH_INVALID");
    assert.equal((await w.done("project-blueprint", { projectId: id, action: "remove" })).blueprint, null);
    assert.equal((await w.project(id)).blueprint, null);
    assert.deepEqual(readdirSync(o.docs), ["requirements.md"], "the documents are as they were");
    // Browse: asked of the server, answered with the names of folders only.
    const listing = (await w.done("host-folders", { path: join(o.home, "Projects") })).listing as { path: string; parent: string; folders: string[]; drives: string[]; problem: string | null };
    assert.deepEqual(listing.folders, ["address-book"]);
    assert.ok(same(listing.parent, o.home));
    assert.ok(listing.drives.length > 0);
    const inside = (await w.done("host-folders", { path: o.codebase })).listing as { folders: string[] };
    assert.deepEqual(inside.folders, [".git", "src"], "no file is listed");
    const bad = (await w.done("host-folders", { path: join(o.home, "nope") })).listing as { folders: string[]; problem: string | null };
    assert.match(bad.problem ?? "", /There is no folder at/);
    assert.deepEqual(bad.folders, []);
  } finally { await w.close(); }
});

// ---- Requirement A corrections (Astra A1 to A4) and the owner's dispositions D1 to D4 -------------------------------------------

interface Delivery { included: Array<{ path: string; bytes: number }>; omitted: Array<{ path: string; why: string }>; complete: boolean; enumerationComplete: boolean; statement: string; limits: { maxEntries: number } }

// A1: a folder a role may write and a folder of protected documents are never the same files, whichever way round and whoever's they are.
test("A1: a project folder and a blueprint folder never overlap: equal, nested either way, in one project or across projects, at creation, selection and change", async () => {
  const o = owned();
  const w = await started();
  try {
    mkdirSync(join(o.codebase, "docs"));
    mkdirSync(join(o.docs, "inner"));
    const before = everything(o.home);
    const count = (await w.projects()).length;
    const overlap = async (route: string, body: Record<string, unknown>) => {
      const e = await w.refused(route, body);
      assert.equal(e.code, "FOLDERS_OVERLAP", `${route} ${JSON.stringify(body)}: ${e.message}`);
      assert.match(e.message, /is, holds or is inside the (project|blueprint) folder/);
      assert.deepEqual(everything(o.home), before, "a refused request leaves every folder as it was");
    };
    // At creation, within the one project: the same folder, the blueprint inside the project folder, the project folder inside the blueprint.
    await overlap("project-create", { name: "Same", workspace: "path", path: o.codebase, blueprint: o.codebase });
    await overlap("project-create", { name: "Inside", workspace: "path", path: o.codebase, blueprint: join(o.codebase, "docs") });
    await overlap("project-create", { name: "Holds", workspace: "path", path: join(o.docs, "inner"), blueprint: o.docs });
    await overlap("project-create", { name: "Above", workspace: "path", path: join(o.home, "Projects"), blueprint: o.codebase });
    // A new folder that would lie inside the blueprint is not made.
    await overlap("project-create", { name: "New inside", workspace: "path", path: join(o.docs, "new-app"), createFolder: true, blueprint: o.docs });
    assert.equal(existsSync(join(o.docs, "new-app")), false);
    assert.equal((await w.projects()).length, count, "no project was made");

    // Across projects. One project works in the codebase and has the documents as its blueprint.
    const one = String((await w.done("project-create", { name: "One", workspace: "path", path: o.codebase, blueprint: o.docs })).projectId);
    for (const blueprint of [o.codebase, join(o.codebase, "src"), join(o.home, "Projects"), o.home]) await overlap("project-create", { name: "Two", workspace: "new", blueprint });
    for (const path of [o.docs, join(o.docs, "inner"), join(o.home, "Documents")]) await overlap("project-create", { name: "Two", workspace: "path", path });
    await overlap("project-create", { name: "Two", workspace: "path", path: join(o.docs, "another-new"), createFolder: true });
    assert.equal(existsSync(join(o.docs, "another-new")), false);
    assert.equal((await w.projects()).length, count + 1);

    // At workspace selection, for a project that has no folder yet.
    const two = String((await w.done("project-create", { name: "Two" })).projectId);
    for (const path of [o.docs, join(o.docs, "inner"), join(o.home, "Documents")]) await overlap("execution-workspace", { projectId: two, action: "select", path });
    await overlap("execution-workspace", { projectId: two, action: "select", path: join(o.docs, "made-here"), createFolder: true });
    assert.equal((await w.local(two)).location, null, "nothing was registered");
    // At a change of blueprint: its own project's folder, another project's, and folders above and below them.
    for (const path of [o.codebase, join(o.codebase, "docs"), join(o.home, "Projects"), o.home]) {
      await overlap("project-blueprint", { projectId: one, action: "set", path });
      await overlap("project-blueprint", { projectId: two, action: "set", path });
    }
    assert.ok(same((await w.project(one)).blueprint?.path, o.docs), "the blueprint it had is the blueprint it has");
    assert.equal((await w.project(two)).blueprint, null);
    // Folders that do not overlap are taken as before, and two projects may read the same blueprint.
    const apart = join(o.home, "Elsewhere");
    mkdirSync(apart);
    await w.done("execution-workspace", { projectId: two, action: "select", path: apart });
    await w.done("project-blueprint", { projectId: two, action: "set", path: o.docs });
    // A folder that lost its workspace but had work planned against it is still a project folder for this purpose.
    assert.ok(same((await w.project(two)).workspaceRoot, apart));
  } finally { await w.close(); }
});

// A2: the text is judged as it was typed. Nothing is resolved against the folder NEXUS runs in, and nothing is made before every check has passed.
test("A2: a new folder is made only at a full path, exactly where it was named; a relative, drive-relative or roundabout path makes nothing anywhere", async () => {
  const o = owned();
  const w = await started();
  try {
    const first = String((await w.done("project-create", { name: "First", workspace: "path", path: o.codebase })).projectId);
    const before = everything(o.home);
    const here = readdirSync(process.cwd()).sort();
    const count = (await w.projects()).length;
    const drive = process.cwd().slice(0, 2);
    const typed = ["a2-new-app", ".\\a2-new-app", "..\\a2-new-app", `${drive}a2-new-app`, "\\a2-new-app", "/a2-new-app", // Written out, not joined: joining would tidy the roundabout parts away before NEXUS ever saw them.
      `${o.home}\\Projects\\..\\a2-new-app`, `${o.home}\\Projects\\.\\a2-new-app`,
      join(o.home, "Projects", "a2-new-app."), `${o.home}\\Projects\\a2 \\inner`, join(o.home, "Projects", "a2?new"), "\\\\server\\share\\a2-new-app", `${drive}\\`, "", "   "];
    for (const path of typed) {
      for (const [route, body] of [["project-create", { name: "Typed", workspace: "path", path, createFolder: true }], ["execution-workspace", { projectId: first, action: "select", path, createFolder: true }]] as const) {
        const e = await w.refused(route, body);
        assert.ok(["PATH_INVALID", "INVALID_INPUT", "RUN_IN_FLIGHT", "WORKSPACE_REFUSED"].includes(e.code), `${route} "${path}": ${e.code} ${e.message}`);
        if (route === "project-create") assert.ok(["PATH_INVALID", "INVALID_INPUT"].includes(e.code), `"${path}": ${e.code} ${e.message}`);
      }
    }
    assert.deepEqual(readdirSync(process.cwd()).sort(), here, "nothing was made in the folder NEXUS runs in");
    assert.equal(existsSync(join(o.home, "a2-new-app")), false, "nor where a .. would have led");
    assert.equal(existsSync(`${drive}\\a2-new-app`), false, "nor at the root of the drive");
    assert.deepEqual(everything(o.home), before);
    // A full path whose place is not allowed is refused before the folder is made: inside another project's folder, among NEXUS's records.
    for (const path of [join(o.codebase, "a2-inside"), join(w.dir, "a2-records"), join(w.dir, "exec", "a2-records")]) {
      const e = await w.refused("project-create", { name: "Placed", workspace: "path", path, createFolder: true });
      assert.equal(e.code, "WORKSPACE_REFUSED", e.message);
      assert.equal(existsSync(path), false, `${path} was not made`);
    }
    assert.equal((await w.projects()).length, count);
    // The path that is named, and that the password dialog shows, is the path that is made and registered.
    const target = join(o.home, "Projects", "a2-made");
    const id = String((await w.done("project-create", { name: "Made", workspace: "path", path: target, createFolder: true })).projectId);
    assert.ok(same((await w.project(id)).workspaceRoot, target));
    assert.ok(same((await w.local(id)).location, target));
    assert.deepEqual(readdirSync(target), []);
    const after = everything(o.home);
    after.delete("Projects/a2-made/");
    assert.deepEqual(after, before, "one folder was made, at that path, and nothing else changed");
  } finally { await w.close(); }
});

// A3: the boundary is the folder NEXUS keeps its records in (here the environment's own folder), not only the execution folder inside it.
test("A3: no project or blueprint folder is among NEXUS's records: the records folder itself, anything inside it, anything that holds it", async () => {
  const o = owned();
  const w = await started();
  try {
    // A folder beside the execution folder, inside the records folder: where the databases and the provider record are kept.
    const beside = join(w.dir, "a3-beside");
    mkdirSync(join(beside, "deeper"), { recursive: true });
    writeFileSync(join(beside, "notes.md"), "x");
    const count = (await w.projects()).length;
    const kept = [w.dir, beside, join(beside, "deeper"), join(w.dir, "exec"), join(w.dir, "exec", "workspaces"), join(w.dir, ".."), join(w.dir, "..", "..")];
    for (const path of kept) {
      let e = await w.refused("project-create", { name: "Kept", workspace: "path", path });
      assert.equal(e.code, "WORKSPACE_REFUSED", `${path}: ${e.message}`);
      assert.match(e.message, /is, holds or is inside the folder where NEXUS keeps its own records|one of NEXUS's own workspace folders/);
      e = await w.refused("project-create", { name: "Kept", workspace: "new", blueprint: path });
      assert.equal(e.code, "PATH_INVALID", `blueprint ${path}: ${e.message}`);
      assert.match(e.message, /The blueprint folder cannot be used\. .* is, holds or is inside the folder where NEXUS keeps its own records/);
    }
    assert.equal((await w.projects()).length, count);
    const id = String((await w.done("project-create", { name: "Apart", workspace: "path", path: o.codebase })).projectId);
    for (const path of kept) assert.equal((await w.refused("project-blueprint", { projectId: id, action: "set", path })).code, "PATH_INVALID", path);
    assert.equal((await w.project(id)).blueprint, null);
    const none = String((await w.done("project-create", { name: "Later" })).projectId);
    for (const path of [w.dir, beside]) assert.equal((await w.refused("execution-workspace", { projectId: none, action: "select", path })).code, "WORKSPACE_REFUSED");
    assert.equal(existsSync(join(beside, "notes.md")), true);
    // The exception that was there stays: NEXUS's own workspaces, made by NEXUS or chosen from its list by name.
    const managed = String((await w.done("project-create", { name: "Managed", workspace: "new" })).projectId);
    assert.ok(same((await w.project(managed)).workspaceRoot, join(w.dir, "exec", "workspaces", managed)));
    mkdirSync(join(w.dir, "exec", "workspaces", "a3-listed"));
    const listed = String((await w.done("project-create", { name: "Listed", workspace: "folder:a3-listed" })).projectId);
    assert.ok(same((await w.project(listed)).workspaceRoot, join(w.dir, "exec", "workspaces", "a3-listed")));
    await w.done("execution-workspace", { projectId: none, action: "create" });
  } finally { await w.close(); }
});

// A4: taking the blueprint away is its own request. Nothing else, and nothing that fails, ever takes it away.
test("A4: an empty, missing or unusable replacement leaves the blueprint folder as it is; only an explicit removal removes it", async () => {
  const o = owned();
  const w = await started();
  try {
    const id = String((await w.done("project-create", { name: "Docs", workspace: "path", path: o.codebase, blueprint: o.docs })).projectId);
    const bodies: Array<Record<string, unknown>> = [
      { path: "" }, { path: o.docs }, {}, { action: "set" }, { action: "set", path: "" }, { action: "set", path: "   " }, { action: "set", path: null }, { action: "set", path: 7 },
      { action: "set", path: join(o.home, "nope") }, { action: "set", path: "docs" }, { action: "set", path: join(o.docs, "requirements.md") }, { action: "set", path: o.codebase },
      { action: "remove", path: "" }, { action: "remove", path: o.docs }, { action: "clear" }, { action: "" },
    ];
    for (const body of bodies) {
      const e = await w.refused("project-blueprint", { projectId: id, ...body });
      assert.ok(["INVALID_INPUT", "PATH_INVALID", "FOLDER_MISSING", "NOT_A_FOLDER", "FOLDERS_OVERLAP"].includes(e.code), `${JSON.stringify(body)}: ${e.code}`);
      const p = await w.project(id);
      assert.ok(same(p.blueprint?.path, o.docs), `${JSON.stringify(body)} left the blueprint folder as it was`);
    }
    assert.match((await w.refused("project-blueprint", { projectId: id, action: "set", path: "" })).message, /the one this project has was left as it is/);
    // A change to another folder that can be used replaces it; the explicit removal removes it.
    const other = join(o.home, "Documents", "second");
    mkdirSync(other);
    writeFileSync(join(other, "plan.md"), "# Plan\n");
    assert.ok(same(String((await w.done("project-blueprint", { projectId: id, action: "set", path: other })).blueprint), other));
    assert.equal((await w.done("project-blueprint", { projectId: id, action: "remove" })).blueprint, null);
    assert.equal((await w.project(id)).blueprint, null);
    assert.deepEqual(readdirSync(o.docs), ["requirements.md"]);
    // At creation an empty blueprint means none; anything else has to be a folder.
    assert.equal((await w.refused("project-create", { name: "Bad", workspace: "new", blueprint: 7 })).code, "INVALID_INPUT");
    assert.equal((await w.refused("project-create", { name: "Bad", workspace: "new", blueprint: "   " })).code, "PATH_INVALID");
  } finally { await w.close(); }
});

// D3: the owner sees what of the blueprint is handed over and what is not, and a part is never called the whole.
test("D3: the owner is shown which blueprint documents are handed over, which are not and under what limits; a partial delivery is called partial", async () => {
  const o = owned();
  const w = await started();
  try {
    const id = String((await w.done("project-create", { name: "Docs", workspace: "path", path: o.codebase })).projectId);
    // Whole: one small text document.
    let set = await w.done("project-blueprint", { projectId: id, action: "set", path: o.docs });
    let d = set.delivery as Delivery;
    assert.equal(d.complete, true);
    assert.equal(d.enumerationComplete, true);
    assert.match(d.statement, /^Complete: all 1 document\(s\) in the folder are handed to the Architect and the Reviewer\.$/);
    assert.deepEqual(d.included, [{ path: "requirements.md", bytes: 15 }]);
    assert.equal((await w.project(id)).blueprint?.problem, null);
    // Partial: a drawing, a document past the size limit.
    writeFileSync(join(o.docs, "drawing.pdf"), Buffer.from([37, 80, 68, 70, 0]));
    writeFileSync(join(o.docs, "specification.md"), "x".repeat(70 * 1024));
    set = await w.done("project-blueprint", { projectId: id, action: "set", path: o.docs });
    d = set.delivery as Delivery;
    assert.equal(d.complete, false);
    assert.match(d.statement, /^PARTIAL: 1 document\(s\) are handed over and 2 entries are not\. The Architect and the Reviewer do not get the whole blueprint\.$/);
    assert.deepEqual(d.omitted.map((x) => x.path), ["drawing.pdf", "specification.md"]);
    assert.match(d.omitted[1]!.why, /larger than 65536 bytes/);
    const shown = { delivery: (await w.project(id)).blueprint!.delivery! };
    assert.deepEqual([shown.delivery.included, shown.delivery.omitted, shown.delivery.complete], [1, 2, false], "the list of projects says the same");
    assert.doesNotMatch(shown.delivery.statement, /Complete/);
    const again = (await w.done("blueprint-summary", { projectId: id })).delivery as Delivery;
    assert.deepEqual(again.omitted, d.omitted);
    // Incomplete enumeration: more entries than are listed. What was not reached is said to be missing, not passed over.
    for (let i = 0; i < 405; i++) writeFileSync(join(o.docs, `note-${String(i).padStart(3, "0")}.txt`), "n");
    d = (await w.done("blueprint-summary", { projectId: id })).delivery as Delivery;
    assert.equal(d.enumerationComplete, false);
    assert.equal(d.complete, false);
    assert.match(d.statement, /PARTIAL: .* NEXUS also did not list everything in the folder, so more is missing than is named/);
    assert.match(d.omitted.at(-1)!.why, /the folder holds more than 400 entries/);
    assert.equal(d.limits.maxEntries, 400);
    // No password or approval is asked for any of it.
    assert.equal(stepUpFor("blueprint-summary", { projectId: id }), null);
    assert.equal(stepUpFor("project-blueprint", { projectId: id, action: "set", path: o.docs }), null);
    // A project without a blueprint folder has no summary to show.
    assert.equal((await w.done("project-blueprint", { projectId: id, action: "remove" })).delivery, null);
    assert.equal((await w.done("blueprint-summary", { projectId: id })).delivery, null);
  } finally { await w.close(); }
});

// A1.1: a registration looks a folder over off the event loop. Nothing that associates a folder may slip into that gap.
test("A1.1: a folder association asked for while a registration is under way is judged after it: nothing overlaps and no folder is left behind", async () => {
  const o = owned();
  const w = await started();
  try {
    const actions = new UiActions(w.env.engine, w.env.db, w.env.credential, w.env.scheduler!, w.env.execution, w.env.providers);
    const host = w.env.execution!.host;
    const real = host.registerSelectedWorkspace.bind(host);
    /** Runs `first` up to its folder inspection, asks for `second` while it is held there, then lets both end. */
    const during = async (first: [RouteName, Body], second: [RouteName, Body]) => {
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>((r) => { release = r; }), reached = new Promise<void>((r) => { entered = r; });
      let held = false;
      host.registerSelectedWorkspace = async (...args) => { if (!held) { held = true; entered(); await gate; } return real(...args); };
      const a = actions.handle(...first);
      await reached;
      const b = actions.handle(...second);
      b.catch(() => {});
      await new Promise((r) => setImmediate(r));
      release();
      const results = await Promise.allSettled([a, b]);
      host.registerSelectedWorkspace = real;
      return results;
    };
    const refused = (r: PromiseSettledResult<unknown>, code: string) => {
      assert.equal(r.status, "rejected", `not refused: ${JSON.stringify(r)}`);
      assert.equal((r as PromiseRejectedResult).reason.code, code, String((r as PromiseRejectedResult).reason.message));
    };
    const two = String((await w.done("project-create", { name: "Two" })).projectId);

    // A blueprint set to the folder that is being registered as a project folder.
    let [a, b] = await during(["project-create", { name: "One", workspace: "path", path: o.codebase }], ["project-blueprint", { projectId: two, action: "set", path: join(o.codebase, "src") }]);
    assert.equal(a!.status, "fulfilled");
    refused(b!, "FOLDERS_OVERLAP");
    assert.equal((await w.project(two)).blueprint, null);

    // A new folder inside the blueprint of a project that is still being made is not made.
    const third = join(o.home, "Third");
    mkdirSync(third);
    const inside = join(o.docs, "made-here");
    [a, b] = await during(["project-create", { name: "Three", workspace: "path", path: third, blueprint: o.docs }], ["execution-workspace", { projectId: two, action: "select", path: inside, createFolder: true }]);
    assert.equal(a!.status, "fulfilled");
    refused(b!, "FOLDERS_OVERLAP");
    assert.equal(existsSync(inside), false, "no directory was made");
    assert.equal((await w.local(two)).location, null);

    // Two registrations of overlapping project folders: the second is refused, and makes nothing.
    const fourth = join(o.home, "Fourth");
    mkdirSync(fourth);
    const count = (await w.projects()).length;
    [a, b] = await during(["project-create", { name: "Four", workspace: "path", path: fourth }], ["project-create", { name: "Five", workspace: "path", path: join(fourth, "sub"), createFolder: true }]);
    assert.equal(a!.status, "fulfilled");
    refused(b!, "WORKSPACE_REFUSED");
    assert.equal(existsSync(join(fourth, "sub")), false);
    assert.equal((await w.projects()).length, count + 1);

    // A refused operation does not hold up the next one.
    await w.done("project-blueprint", { projectId: two, action: "set", path: o.docs });
  } finally { await w.close(); }
});

// D3.1: a folder NEXUS passes over is a part of the blueprint that is not handed over.
test("D3.1: excluded directories of a blueprint folder are named as left out, unopened, and the delivery is never called complete", async () => {
  const o = owned();
  const w = await started();
  try {
    for (const name of [".git", "node_modules"]) { mkdirSync(join(o.docs, name)); writeFileSync(join(o.docs, name, "inside.md"), "not for the roles"); }
    writeFileSync(join(o.docs, "venv"), "a file of an excluded name is not a directory");
    const id = String((await w.done("project-create", { name: "Docs", workspace: "path", path: o.codebase })).projectId);
    const d = (await w.done("project-blueprint", { projectId: id, action: "set", path: o.docs })).delivery as Delivery;
    assert.deepEqual(d.omitted.map((x) => x.path), [".git/", "node_modules/", "venv"]);
    assert.match(d.omitted[0]!.why, /NEXUS does not open it/);
    assert.equal(d.complete, false);
    assert.equal(d.enumerationComplete, false, "what an excluded directory holds was not listed");
    assert.match(d.statement, /^PARTIAL: 1 document\(s\) are handed over and 3 entries are not; NEXUS also did not list everything in the folder/);
    assert.doesNotMatch(JSON.stringify(d), /inside\.md|not for the roles/);
    assert.equal((await w.project(id)).blueprint!.delivery!.complete, false);
  } finally { await w.close(); }
});
