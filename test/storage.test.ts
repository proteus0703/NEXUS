// Project storage: what NEXUS makes for a project in a folder the owner selected stays inside that folder, is not mistaken for the
// application's source, is delivered and purged without touching anything else. SYNTHETIC programs only; no provider is started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import type { NativeLauncher, NativeProcess } from "../src/adapters/claude-code/native-adapter.ts";
import { ExecutionHost } from "../src/execution/host.ts";
import { launchInProject } from "../src/runner/native-launcher.ts";
import { claimDelivery, claimStorage, MARKER_FILE } from "../src/execution/owned.ts";
import { Ledger } from "../src/execution/ledger.ts";
import { completeName, excludeFromGit, deliveryNotes, publish, purge, purgePlan, storageReport } from "../src/runner/storage.ts";
import { createDemoEnv } from "../src/ui/demo-env.ts";
import { createUiServer } from "../src/ui/server.ts";
import { tempDir } from "../testkit/tmp.ts";
import { cleanupScratch, raw, scratchDir } from "./ui/harness.ts";

const dirs: string[] = [];
after(async () => { for (const l of ledgers) l.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); await cleanupScratch(); });

const put = (root: string, path: string, text = path): void => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};
/** A record of which folders NEXUS made, as the execution host keeps it. */
const records = () => { const d = scratchDir(); dirs.push(d); mkdirSync(d, { recursive: true }); const ledger = new Ledger(join(d, "x.db"), "test", () => new Date()); ledgers.push(ledger); return ledger; };
const ledgers: Ledger[] = [];
/** Holds `path` open in another process without sharing its deletion; the returned call lets it go. */
async function hold(path: string): Promise<() => Promise<void>> {
  const child = spawn("powershell.exe", ["-NoProfile", "-Command", `$f = [IO.File]::Open('${path}', 'Open', 'Read', 'None'); 'held'; [Console]::In.ReadLine() | Out-Null`], { stdio: ["pipe", "pipe", "ignore"] });
  await new Promise((done) => child.stdout.once("data", done));
  return () => new Promise((done) => { child.once("exit", () => done()); child.stdin.end("\n"); });
}
const own = (name = "app"): string => { const home = scratchDir(); dirs.push(home); const root = join(home, name); mkdirSync(root, { recursive: true }); return root; };

test("a selected folder: storage and the delivery folder at its top are not the work, and the same names deeper down are", async () => {
  const t = tempDir("store-");
  const host = new ExecutionHost({ root: join(t.dir, "exec") });
  try {
    const root = own();
    put(root, "src/a.js");
    put(root, "src/.nexus/kept.js");
    await host.registerSelectedWorkspace("P1", root);
    const before = await host.workspaceFiles("P1");
    assert.equal(host.prepareStorage("P1")!.toLowerCase(), join(root, ".nexus").toLowerCase());
    host.claimDelivery("P1", "App_Complete");
    put(root, ".nexus/temp/R/x.tmp");
    put(root, "App_Complete/a.js");
    assert.deepEqual([...await host.workspaceFiles("P1")], [...before]);
    assert.deepEqual([...before.keys()].sort(), ["src/.nexus/kept.js", "src/a.js"]);
    put(root, "Other_Complete/a.js");
    assert.ok((await host.workspaceFiles("P1")).has("Other_Complete/a.js"), "only the reserved name is passed over");
  } finally { await host.close(); t.cleanup(); }
});

test("a run's folder, the Reviewer's copy among them, is made inside the project, and a missing project folder is not made again", async () => {
  const t = tempDir("store-");
  const host = new ExecutionHost({ root: join(t.dir, "exec") });
  try {
    const root = own();
    put(root, "src/a.js");
    await host.registerSelectedWorkspace("P1", root);
    const session = await host.openSession({ projectId: "P1", assignmentId: "A-1", runId: "RUN-1", role: "reviewer" });
    assert.equal(session.root.toLowerCase(), join(root, ".nexus", "runs", "RUN-1", "snapshot").toLowerCase());
    assert.equal(readFileSync(join(session.root, "src", "a.js"), "utf8"), "src/a.js");
    assert.equal(existsSync(join(session.root, ".nexus")), false, "the copy does not copy itself");
    assert.equal(existsSync(join(t.dir, "exec", "runs", "RUN-1")), false);
    await session.close();
    assert.equal(existsSync(join(root, ".nexus", "runs", "RUN-1")), false);
    assert.equal(readFileSync(join(root, ".nexus", ".gitignore"), "utf8"), "*\n");
    renameSync(root, `${root}-gone`);
    await assert.rejects(host.openSession({ projectId: "P1", assignmentId: "A-1", runId: "RUN-2", role: "reviewer" }));
    assert.equal(existsSync(root), false);
    assert.throws(() => host.prepareStorage("P1"), /There is no folder/);
  } finally { await host.close(); t.cleanup(); }
});

test("a provider's program is given temporary and cache folders inside its project, two projects apart, and its sign-in variables are untouched", async () => {
  const seen: Array<Record<string, string>> = [];
  const program: NativeLauncher = { launch: (spec): NativeProcess => { seen.push(spec.env); put(spec.env.TEMP!, "scratch.txt"); return { lines: (async function* () {})(), exited: Promise.resolve({ code: 0, errors: "", cleanup: "confirmed" as const, cleanupNote: "", signal: null }), kill: async () => {} }; } };
  const spec = { executable: "claude" as const, args: [], cwd: "", input: "", timeoutMs: 1000, signal: new AbortController().signal, env: { Temp: "C:\\Windows\\Temp", tmp: "C:\\Windows\\Temp", USERPROFILE: "C:\\Users\\someone", PATH: "p" } };
  const [one, two] = [own("one"), own("two")];
  const ledger = records();
  for (const [root, run] of [[one, "RUN-1"], [two, "RUN-2"]] as const) await launchInProject(program, () => claimStorage(ledger, root), run).launch({ ...spec, cwd: root }).exited;
  for (const [i, root] of [one, two].entries()) {
    const env = seen[i]!;
    for (const name of ["TEMP", "TMP", "TMPDIR", "CLAUDE_CODE_TMPDIR", "npm_config_cache", "PIP_CACHE_DIR"]) assert.ok(env[name]!.startsWith(join(root, ".nexus")), `${name}: ${env[name]}`);
    assert.deepEqual([env.Temp, env.tmp, env.USERPROFILE, env.PATH, env.CLAUDE_CONFIG_DIR, env.CODEX_HOME], [undefined, undefined, "C:\\Users\\someone", "p", undefined, undefined]);
    await new Promise((done) => setImmediate(done));
    assert.equal(existsSync(env.TEMP!), false, "the run's temporary folder goes once its programs are gone");
  }
  assert.throws(() => launchInProject(program, () => claimStorage(ledger, join(one, "missing")), "RUN-3").launch({ ...spec, cwd: one }), /STORAGE|There is no folder/);
  assert.equal(seen.length, 2, "nothing was started elsewhere");
});

test("delivery copies the verified files, never over anything NEXUS did not write, and takes back only its own", async () => {
  const root = own();
  put(root, "src/a.js", "one");
  put(root, "readme.md", "about");
  const hash = async (text: string) => (await import("node:crypto")).createHash("sha256").update(text).digest("hex");
  const first = new Map([["src/a.js", await hash("one")], ["readme.md", await hash("about")]]);
  const dest = join(root, "App_Complete");
  const ledger = records();
  const claim = () => claimDelivery(ledger, root, "App_Complete");
  claim();
  put(dest, "owners.txt", "mine");
  assert.deepEqual(await publish(root, "App_Complete", first, {}, claim), { extras: ["owners.txt"] });
  assert.equal(readFileSync(join(dest, "src", "a.js"), "utf8"), "one");
  // The next version: one file changed, one gone. The one the owner edited in the delivery stops everything.
  put(root, "src/a.js", "two");
  put(root, "new.js", "new");
  const second = new Map([["src/a.js", await hash("two")], ["new.js", await hash("new")]]);
  const written = Object.fromEntries([...first].map(([path, h]) => [path, [h]]));
  put(dest, "src/a.js", "edited by the owner");
  await assert.rejects(publish(root, "App_Complete", second, written, claim), /left as it is.*src\/a\.js/);
  assert.equal(existsSync(join(dest, "new.js")), false, "nothing was written");
  put(dest, "src/a.js", "one");
  await publish(root, "App_Complete", second, written, claim);
  assert.deepEqual([readFileSync(join(dest, "src", "a.js"), "utf8"), existsSync(join(dest, "readme.md")), readFileSync(join(dest, "owners.txt"), "utf8")], ["two", false, "mine"]);
  await assert.rejects(publish(root, "App_Complete", new Map([["src/a.js", await hash("something else")]]), {}, claim), /left as it is/);
  assert.equal(completeName('My: app. '), "My- app_Complete");
});

test("purge removes NEXUS's own disposable folders only, leftovers included, says what became of each, and follows no link out", async () => {
  const root = own();
  const elsewhere = own("elsewhere");
  put(elsewhere, "precious.txt");
  const storage = claimStorage(records(), root);
  for (const path of ["src/a.js", "App_Complete/a.js", ".nexus/temp/R/x", ".nexus/cache/npm/y", ".nexus/runs/R/z", ".nexus/removing/R.0a1b2c3d4e5f/w", ".nexus/kept-note"]) put(root, path);
  symlinkSync(elsewhere, join(root, ".nexus", "temp", "link"), "junction");
  const names = [".nexus/temp", ".nexus/cache", ".nexus/runs", ".nexus/removing"];
  const plan = await purgePlan(storage);
  assert.deepEqual(plan.map((f) => f.path), names);
  assert.ok(plan.every((f) => f.bytes > 0));
  // A file that is open cannot be deleted on Windows: what stays is said, and only what went is counted.
  const held = process.platform === "win32" ? await hold(join(root, ".nexus", "cache", "npm", "y")) : null;
  const first = await purge(storage);
  if (held !== null) {
    assert.deepEqual([first.kept.map((k) => k.path), first.removed.map((r) => r.path)], [[".nexus/cache"], [".nexus/temp", ".nexus/runs", ".nexus/removing"]]);
    assert.match(first.kept[0]!.why, /could not be removed|still there/);
    assert.equal(first.reclaimed, plan.reduce((n, f) => n + f.bytes, 0) - first.kept[0]!.bytes);
    await held();
    assert.deepEqual((await purge(storage)).removed.map((r) => r.path), [".nexus/cache"]);
  } else assert.deepEqual(first.removed.map((r) => r.path), names);
  assert.deepEqual(await purge(storage), { removed: [], kept: [], reclaimed: 0 });
  assert.deepEqual(await purgePlan(null), []);
  for (const path of ["src/a.js", "App_Complete/a.js", ".nexus/kept-note", ".nexus/" + MARKER_FILE]) assert.ok(existsSync(join(root, path)), path);
  assert.ok(existsSync(join(elsewhere, "precious.txt")));
});

test("a folder is NEXUS's by the record and its marker, never by its name", async () => {
  const root = own();
  const ledger = records();
  put(root, ".nexus/.gitignore", "*\n");
  put(root, ".nexus/temp/theirs.txt");
  assert.equal(claimStorage(ledger, root), join(root, ".nexus-work"));
  assert.equal(claimStorage(ledger, root), join(root, ".nexus-work"), "the same one again");
  // A copy of the marker somewhere else, or one that was changed, proves nothing.
  writeFileSync(join(root, ".nexus-work", MARKER_FILE), "something else\n");
  assert.equal(claimStorage(ledger, root), join(root, ".nexus-work-2"));
  put(root, ".nexus-work-3/x");
  rmSync(join(root, ".nexus-work-2"), { recursive: true });
  put(root, ".nexus-work-2/x");
  assert.throws(() => claimStorage(ledger, root), /none of them made by NEXUS\. Rename or move one/);
  assert.deepEqual(readdirSync(join(root, ".nexus")).sort(), [".gitignore", "temp"]);
  put(root, "App_Complete/theirs");
  assert.throws(() => claimDelivery(ledger, root, "App_Complete"), /NEXUS did not make it/);
});

test("the delivery and storage folders stay out of git status, by the repository's own exclude file alone", () => {
  const root = own();
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, "no-such-config"), GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { env, encoding: "utf8" });
  git("init", "-q");
  put(root, "src/a.js");
  git("add", "src/a.js");
  const name = "My [app] #1_Complete";
  const ledger = records();
  claimStorage(ledger, root);
  claimDelivery(ledger, root, name);
  put(root, `${name}/a.js`);
  put(root, "other/b.js");
  excludeFromGit(root, name);
  excludeFromGit(root, name);
  assert.deepEqual(git("status", "--porcelain", "--untracked-files=all").trim().split("\n").sort(), ["?? other/b.js", "A  src/a.js"]);
  assert.equal(readFileSync(join(root, ".git", "info", "exclude"), "utf8").split("\n").filter((l) => l.endsWith("_Complete/")).length, 1);
  assert.equal(existsSync(join(root, ".gitignore")), false, "nothing tracked was added or changed");
});

test("a delivery says what it leaves out and what still points into storage that Purge removes", async () => {
  const root = own();
  put(root, "src/a.js", "require('../.nexus/cache/npm/x')");
  put(root, "docs.md", "the .nexus folder is NEXUS's");
  put(root, "node_modules/dep/index.js");
  const notes = await deliveryNotes(root, new Map([["src/a.js", ""], ["docs.md", ""]]), join(root, ".nexus"));
  assert.match(notes[0]!, /Not included: node_modules/);
  assert.match(notes[1]!, /disposable folders, which Purge removes: src\/a\.js\.$/);
  assert.match(notes[2]!, /not installed or run/);
});

test("a Reviewer's copy inside the project does not find the project's repository", async () => {
  const t = tempDir("store-");
  const host = new ExecutionHost({ root: join(t.dir, "exec") });
  try {
    const root = own();
    put(root, ".git/HEAD", "ref: refs/heads/main\n");
    put(root, "show.test.cjs", "require('node:test').test('ceiling', () => console.log('CEILING=' + process.env.GIT_CEILING_DIRECTORIES));\n");
    await host.registerSelectedWorkspace("P1", root);
    const session = await host.openSession({ projectId: "P1", assignmentId: "A-1", runId: "RUN-1", role: "reviewer" });
    assert.equal(existsSync(join(session.root, ".git")), false);
    const r = await session.run({ tool: "node-test", files: ["show.test.cjs"] });
    assert.ok(r.stdout.toLowerCase().includes(`ceiling=${join(session.root, "..").toLowerCase()}`), r.stdout + r.stderr);
    await session.close();
  } finally { await host.close(); t.cleanup(); }
});

test("the report measures what it can, says what is an estimate or unavailable, and says so when the folder is gone", async () => {
  const root = own();
  const storage = claimStorage(records(), root);
  put(root, "src/a.js", "12345");
  put(root, "App_Complete/a.js", "12345");
  put(root, ".nexus/cache/y", "123");
  const home = own("home");
  const report = await storageReport(root, "App_Complete", storage, null, home);
  assert.deepEqual([report.total.bytes, report.completed.bytes, report.temporary.bytes, report.reclaimable.bytes, report.total.basis], [13 + readFileSync(join(storage, MARKER_FILE)).length + 2, 5, 3, 3, "measured"]);
  assert.ok(report.providers.every((p) => p.bytes === null && p.basis === "unavailable"));
  put(home, `.claude/projects/${root.replace(/[^A-Za-z0-9]/g, "-")}/s.jsonl`, "1234567");
  assert.deepEqual((await storageReport(root, "App_Complete", storage, null, home)).providers[0]!.basis, "estimate");
  const gone = await storageReport(join(root, "missing"), "App_Complete", storage, null, home);
  assert.deepEqual([gone.total.bytes, gone.total.basis, gone.freeBytes], [null, "unavailable", null]);
});

test("through the server: a new folder reserves its delivery folder, an owner's folder of that name is left alone, and unfinished work is neither delivered nor purged", async () => {
  const dir = scratchDir();
  dirs.push(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  const post = (route: string, body: unknown) => raw(server.port, "POST", `/api/${route}`, { headers: { "content-type": "application/json", "x-nexus-ui-token": server.token }, body: JSON.stringify(body) });
  const done = async (route: string, body: unknown) => { const r = await post(route, body); assert.equal(r.status, 200, JSON.stringify(r.json)); return (r.json as { result: Record<string, unknown> }).result; };
  try {
    const root = own("Address book");
    put(root, "src/a.js");
    const id = String((await done("project-create", { name: "Address book", workspace: "path", path: root })).projectId);
    put(root, "Address book_Complete/x");
    // Made by the owner after the project was, it is theirs: part of the work, and never written to.
    assert.deepEqual([...(await env.execution!.host.workspaceFiles(id)).keys()].sort(), ["Address book_Complete/x", "src/a.js"]);
    const theirs = await env.execution!.deliver(id, "Address book", { assignmentId: "A-1", candidateId: "c1", unchanged: () => true });
    assert.match(theirs!.problem!, /NEXUS did not make it/);
    rmSync(join(root, "Address book_Complete"), { recursive: true });
    env.execution!.host.prepareStorage(id);
    put(root, ".nexus/cache/y", "123");
    const shown = await done("project-storage", { projectId: id }) as { storage: { folder: string; temporary: { bytes: number } }; projects: unknown[]; purge: unknown; allProjects: { bytes: number } };
    assert.equal(shown.storage.temporary.bytes, 3);
    assert.ok(shown.allProjects.bytes > 0);
    assert.equal(shown.purge, null, "nothing is finished, so nothing is offered");
    assert.equal((await post("project-purge", { projectId: id, files: [{ path: ".nexus/cache", bytes: 3 }] })).status !== 200, true);
    assert.ok(existsSync(join(root, ".nexus", "cache", "y")));

    const taken = own("Taken");
    put(taken, "Taken_Complete/theirs.txt");
    const other = String((await done("project-create", { name: "Taken", workspace: "path", path: taken })).projectId);
    assert.ok((await env.execution!.host.workspaceFiles(other)).has("Taken_Complete/theirs.txt"), "it stays part of the work");
    const delivery = await env.execution!.deliver(other, "Taken", { assignmentId: "A-1", candidateId: "c1", unchanged: () => true });
    assert.equal(delivery!.state, "failed");
    assert.match(delivery!.problem!, /NEXUS did not make it/);
    const stale = await env.execution!.deliver(id, "Address book", { assignmentId: "A-1", candidateId: "c1", unchanged: () => false });
    assert.match(stale!.problem!, /no longer holds what was verified/);
    const good = await env.execution!.deliver(id, "Address book", { assignmentId: "A-1", candidateId: "c1", unchanged: () => true });
    assert.deepEqual([good!.state, good!.extras], ["complete", []]);
    assert.equal(readFileSync(join(root, "Address book_Complete", "src", "a.js"), "utf8"), "src/a.js");
  } finally { await server.close(); await env.closeExecution(); env.close(); }
});
