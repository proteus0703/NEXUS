// NEXUS-08, review D (D-1, D-3): git ended by NEXUS itself, by the emergency halt, a time limit or NEXUS ending, leaves
// nothing that stops the next git operation, and a branch switch is on record from before git moves HEAD.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { findGit } from "../../src/execution/discovery.ts";
import { ProcessSupervisor, baseEnv, type ProcessHandle, type ProcessSpec } from "../../src/execution/process.ts";
import type { ExecutionSession, GitOp } from "../../src/execution/types.ts";
import { owner, setup, until } from "./helpers.ts";

const windows = process.platform === "win32" ? false : "Windows file sharing";

async function ok(session: ExecutionSession, op: GitOp): Promise<string> {
  const r = await session.git(op);
  assert.equal(r.outcome, "succeeded", `${op.op}: ${r.stderr}`);
  return r.stdout;
}

const said = (s: ReturnType<typeof setup>, kind: "cleanup" | "recovery"): string => s.host.records({ kind }).map((r) => r.summary).join("\n");

/** A repository with two branches whose many files differ; the workspace is on `x`. */
async function wide(many: number) {
  const s = setup();
  const ws = s.host.createWorkspace("P1", { "package.json": "{}" });
  const session = await s.host.openSession(owner());
  const all = (): void => { for (let i = 0; i < many; i++) writeFileSync(join(ws, `f${i}`), randomBytes(8192)); };
  all();
  await ok(session, { op: "init" });
  await ok(session, { op: "commit", message: "a" });
  await ok(session, { op: "branch-create", name: "x" });
  all();
  return { ...s, ws, session, all, gitDir: join(s.root, "git", "P1.git") };
}

for (const during of ["commit", "switch"] as const) {
  test(`a halt while git ${during} holds the index leaves no lock behind: the next run commits and switches`, { skip: windows, timeout: 300_000 }, async () => {
    // Enough that git is still writing when the halt has ended it: for a switch it writes the files, not only the index.
    const s = await wide(during === "switch" ? 4800 : 2000);
    if (during === "switch") await ok(s.session, { op: "commit", message: "b" });
    const lock = join(s.gitDir, "index.lock");
    let seen = false, over = false;
    const watch = (): void => {
      if (over) return;
      if (!seen && existsSync(lock)) { seen = true; void s.host.stop({ projectId: "P1" }, "halt"); }
      setImmediate(watch);
    };
    setImmediate(watch);
    const first = await s.session.git(during === "commit" ? { op: "commit", message: "b" } : { op: "switch", name: "x" });
    over = true;
    assert.equal(seen, true);
    assert.equal(first.outcome, "cancelled", "the halt fell while git was at work");
    assert.equal(existsSync(lock), false, "the lock of the git that was ended is gone");
    assert.match(said(s, "cleanup"), /lock.*index\.lock/);
    const next = await s.host.openSession(owner("P1", "implementer", "RUN-2"));
    next.writeFile("package.json", `{"private":true}`);
    await ok(next, { op: "commit", message: "later" });
    await ok(next, { op: "switch", name: "x" });
    await s.cleanup();
  });
}

/** A host whose next git step named `step` is reported as cut off, after `arrange` has put the repository in the state asked for. */
async function cutOff(step: string, arrange: (gitDir: string) => void) {
  let armed = false;
  let s!: ReturnType<typeof setup>;
  const supervisor = new (class extends ProcessSupervisor {
    override start(spec: ProcessSpec): ProcessHandle {
      const handle = super.start(spec);
      if (armed && spec.args.includes(step)) {
        armed = false;
        handle.done = handle.done.then(async (result) => {
          arrange(join(s.root, "git", "P1.git"));
          return { ...result, outcome: "cancelled" as const };
        });
      }
      return handle;
    }
  })();
  s = setup({ supervisor });
  const ws = s.host.createWorkspace("P1", { "a.txt": "one\n" });
  const session = await s.host.openSession(owner());
  await ok(session, { op: "init" });
  await ok(session, { op: "commit", message: "one" });
  session.writeFile("a.txt", "two\n");
  return { s, ws, session, arm: () => { armed = true; }, gitDir: join(s.root, "git", "P1.git") };
}

test("a lock that was there before NEXUS's git is left where it is", { skip: windows, timeout: 120_000 }, async () => {
  const c = await cutOff("commit", () => undefined);
  const lock = join(c.gitDir, "refs", "heads", "main.lock");
  writeFileSync(lock, "someone else's");
  c.arm();
  assert.equal((await c.session.git({ op: "commit", message: "two" })).outcome, "cancelled");
  assert.equal(readFileSync(lock, "utf8"), "someone else's");
  await c.s.cleanup();
});

test("a worktree git was still making when it was ended does not keep its name or its branch", { timeout: 120_000 }, async () => {
  const c = await cutOff("worktree", (gitDir) => writeFileSync(join(gitDir, "worktrees", "w1", "locked"), "initializing"));
  await ok(c.session, { op: "branch-create", name: "x" });
  c.arm();
  assert.equal((await c.session.git({ op: "worktree-add", name: "w1", branch: "x" })).outcome, "cancelled");
  assert.equal(existsSync(join(c.gitDir, "worktrees", "w1")), false);
  assert.match(said(c.s, "cleanup"), /worktree w1/);
  await ok(c.session, { op: "worktree-add", name: "w1", branch: "x" });
  await c.s.cleanup();
});

test("what somebody put into a worktree git did not finish is not removed: its folder is set aside", { timeout: 120_000 }, async () => {
  const c = await cutOff("worktree", (gitDir) => {
    writeFileSync(join(gitDir, "worktrees", "w1", "locked"), "initializing");
    writeFileSync(join(gitDir, "..", "..", "worktrees", "P1", "w1", "owners.txt"), "the only copy\n");
  });
  await ok(c.session, { op: "branch-create", name: "x" });
  c.arm();
  assert.equal((await c.session.git({ op: "worktree-add", name: "w1", branch: "x" })).outcome, "cancelled");
  const trees = join(c.s.root, "worktrees", "P1");
  const aside = readdirSync(trees).find((name) => name.startsWith("w1.unfinished-"));
  assert.ok(aside, readdirSync(trees).join(", "));
  assert.equal(readFileSync(join(trees, aside!, "owners.txt"), "utf8"), "the only copy\n");
  assert.equal(readFileSync(join(trees, aside!, "a.txt"), "utf8"), "one\n");
  assert.match(said(c.s, "cleanup"), /set aside as w1\.unfinished-/);
  await ok(c.session, { op: "worktree-add", name: "w1", branch: "x" }); // the name and the branch are free again
  await c.s.cleanup();
});

test("recovery leaves a lock made after the ended git could have made one", { skip: windows, timeout: 120_000 }, async () => {
  const c = await cutOff("commit", () => undefined);
  await ok(c.session, { op: "commit", message: "two" });
  await c.session.close();
  await c.s.host.close();
  orphan(c.s.root);
  const lock = join(c.gitDir, "index.lock");
  writeFileSync(lock, "a later git of someone else");
  const later = new Date(Date.now() + 3_600_000); // git is ended after its time limit of two minutes at the latest
  utimesSync(lock, later, later);
  const next = c.s.open();
  next.recover();
  assert.equal(readFileSync(lock, "utf8"), "a later git of someone else");
  await c.s.cleanup();
});

test("a lock another process holds open is left where it is, and that is said", { skip: windows, timeout: 120_000 }, async () => {
  let held: number | undefined;
  const c = await cutOff("commit", (gitDir) => { held = openSync(join(gitDir, "HEAD.lock"), "w"); });
  c.arm();
  assert.equal((await c.session.git({ op: "commit", message: "two" })).outcome, "cancelled");
  try {
    assert.equal(existsSync(join(c.gitDir, "HEAD.lock")), true);
    assert.match(said(c.s, "cleanup"), /was left: HEAD\.lock/);
  } finally { closeSync(held!); }
  await c.s.cleanup();
});

/** As a NEXUS that ended during a git process would leave its record: nobody finished it, and its host holds no lock. */
function orphan(root: string, instance = "HOST-gone"): void {
  const db = new DatabaseSync(join(root, "execution.db"));
  db.prepare("UPDATE records SET outcome='running', ended_at=NULL, instance=? WHERE rowid=(SELECT MAX(rowid) FROM records WHERE kind='process' AND summary LIKE 'git %')").run(instance);
  db.close();
}

test("recovery removes the locks left by the git of a NEXUS that ended", { skip: windows, timeout: 120_000 }, async () => {
  const c = await cutOff("commit", () => undefined);
  await ok(c.session, { op: "commit", message: "two" });
  await c.session.close();
  await c.s.host.close();
  orphan(c.s.root);
  for (const lock of ["index.lock", "HEAD.lock"]) writeFileSync(join(c.gitDir, lock), "");
  const next = c.s.open();
  next.recover();
  for (const lock of ["index.lock", "HEAD.lock"]) assert.equal(existsSync(join(c.gitDir, lock)), false, lock);
  assert.match(next.records({ kind: "cleanup" }).map((r) => r.summary).join("\n"), /index\.lock/);
  const session = await next.openSession(owner("P1", "implementer", "RUN-2"));
  session.writeFile("a.txt", "three\n");
  await ok(session, { op: "commit", message: "three" });
  await c.s.cleanup();
});

test("recovery leaves the locks alone while another NEXUS that is still running has a git process on the project", { skip: windows, timeout: 120_000 }, async () => {
  const c = await cutOff("commit", () => undefined);
  await ok(c.session, { op: "commit", message: "two" });
  orphan(c.s.root);
  const other = c.s.open(); // a second host, alive, with a git record of its own that nobody has finished
  const db = new DatabaseSync(join(c.s.root, "execution.db"));
  db.prepare(`INSERT INTO records(id, instance, project_id, assignment_id, run_id, role, kind, summary, outcome, started_at)
    SELECT 'REC-live', (SELECT instance FROM records WHERE kind='session' ORDER BY rowid DESC LIMIT 1), project_id, assignment_id, run_id, role, kind, summary, 'running', started_at
    FROM records WHERE kind='process' AND summary LIKE 'git %' ORDER BY rowid DESC LIMIT 1`).run();
  db.close();
  writeFileSync(join(c.gitDir, "index.lock"), "");
  other.recover();
  assert.equal(existsSync(join(c.gitDir, "index.lock")), true);
  await c.s.cleanup();
});

test("a switch is on record before git is asked to move HEAD", { timeout: 120_000 }, async () => {
  let before: string | undefined;
  let s!: ReturnType<typeof setup>;
  const supervisor = new (class extends ProcessSupervisor {
    override start(spec: ProcessSpec): ProcessHandle {
      if (spec.args.includes("switch")) {
        const last = s.host.records({ kind: "branch-switch" }).at(-1);
        before ??= last ? `${last.summary} => ${last.outcome}` : "no record";
      }
      return super.start(spec);
    }
  })();
  s = setup({ supervisor });
  s.host.createWorkspace("P1", { "a.txt": "one\n" });
  const session = await s.host.openSession(owner());
  await ok(session, { op: "init" });
  await ok(session, { op: "commit", message: "one" });
  await ok(session, { op: "branch-create", name: "x" });
  await ok(session, { op: "switch", name: "x" });
  assert.equal(before, "branch switch from main to x => running");
  assert.equal(s.host.records({ kind: "branch-switch" }).at(-1)!.outcome, "done");
  await s.cleanup();
});

const CRASH = join(dirname(fileURLToPath(import.meta.url)), "switch-crash-host.ts");

test("NEXUS ending after git moved HEAD and before the first file: the next commit does not put one branch's content on the other", { skip: windows, timeout: 300_000 }, async () => {
  const s = setup();
  await s.host.close(); // the root now belongs to the other process
  const child = new ProcessSupervisor().start({
    executable: process.execPath, args: ["--disable-warning=ExperimentalWarning", CRASH, s.root, findGit()!], cwd: s.dir, env: baseEnv(s.dir),
    owner: owner("TEST"), kind: "tool", timeoutMs: 240_000,
  });
  let gone = false;
  void child.done.then(() => { gone = true; });
  await until(() => gone || child.output().stdout.includes("SWITCHING"), 200_000);
  assert.equal(gone, false, child.output().stderr);
  const gitDir = join(s.root, "git", "P1.git");
  const head = (): string => { try { return readFileSync(join(gitDir, "HEAD"), "utf8").trim(); } catch { return ""; } };
  const deadline = Date.now() + 60_000;
  while (head() !== "ref: refs/heads/main" && Date.now() < deadline) await new Promise((r) => setImmediate(r));
  process.kill(child.pid, "SIGKILL"); // the test's own child, by its id
  await child.done;
  const ws = join(s.root, "workspaces", "P1");
  assert.equal(head(), "ref: refs/heads/main", "git had moved HEAD");
  assert.equal(readFileSync(join(ws, "f0"), "utf8"), "other\n", "and nothing had been written yet");

  const host = s.open();
  host.recover();
  assert.match(host.records({ kind: "recovery" }).map((r) => r.summary).join("\n"), /branch switch from other to main/);
  const main = (): string => readFileSync(join(gitDir, "refs", "heads", "main"), "utf8").trim();
  const tip = main();
  const session = await host.openSession(owner("P1", "implementer", "RUN-after"));
  writeFileSync(join(ws, "f1"), "other, edited\n");
  await ok(session, { op: "commit", message: "next work" });
  assert.equal(main(), tip, "nothing of the other branch went onto main");
  assert.equal(head(), "ref: refs/heads/other");
  assert.match(await ok(session, { op: "status" }), /^## other\n?$/);
  await s.cleanup();
});
