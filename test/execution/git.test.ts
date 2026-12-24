// Git operations NEXUS performs for a run, with a real git on a disposable repository under var/test. No remote exists.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { findGit } from "../../src/execution/discovery.ts";
import { ProcessSupervisor, type ProcessHandle, type ProcessSpec } from "../../src/execution/process.ts";
import type { ExecutionSession, GitOp } from "../../src/execution/types.ts";
import { Isolation } from "../../src/isolation/manager.ts";
import { owner, setup } from "./helpers.ts";

const FILES = { "package.json": `{"type":"module"}`, "a.txt": "one\n" };

async function project(options: Parameters<typeof setup>[0] = {}) {
  const s = setup(options);
  const ws = s.host.createWorkspace("P1", FILES);
  const session = await s.host.openSession(owner());
  return { ...s, ws, session };
}
async function ok(session: ExecutionSession, op: GitOp): Promise<string> {
  const r = await session.git(op);
  assert.equal(r.outcome, "succeeded", `${op.op}: ${r.stderr}`);
  return r.stdout;
}

test("git is found on the PATH by absolute folder only", () => {
  const found = findGit();
  assert.ok(found && isAbsolute(found) && existsSync(found));
  assert.equal(findGit(""), null);
  assert.equal(findGit(["relative", "."].join(";")), null);
});

test("init, commit, status, log and diff work on a git folder outside the workspace", async () => {
  const s = await project();
  const before = await s.session.git({ op: "status" });
  assert.equal(before.outcome, "failed", "nothing is discovered: not the NEXUS repository above, nothing else");
  assert.match(before.stderr, /not a git repository/);
  await ok(s.session, { op: "init" });
  const message = "first $(whoami) & echo \"x\"\n\n--amend";
  await ok(s.session, { op: "commit", message });
  assert.equal(existsSync(join(s.ws, ".git")), false);
  assert.ok(existsSync(join(s.root, "git", "P1.git", "HEAD")));
  const log = await ok(s.session, { op: "log" });
  assert.match(log, /NEXUS Local <nexus-local@invalid>/);
  assert.match(log, /first \$\(whoami\) & echo "x"/);
  assert.equal(log.trim().split("\n").length, 1);
  s.session.writeFile("a.txt", "two\n");
  s.session.writeFile("b.txt", "new\n");
  const status = await ok(s.session, { op: "status" });
  assert.match(status, /## main/);
  assert.match(status, / M a\.txt/);
  assert.match(status, /\?\? b\.txt/);
  assert.match(await ok(s.session, { op: "diff" }), /-one\n\+two/);
  const diff = s.session.evidence().filter((e) => e.kind === "diff");
  assert.equal(diff.length, 1);
  assert.match(s.host.readEvidence("P1", diff[0]!.id).data.toString(), /\+two/);
  const nothing = await s.session.git({ op: "commit", message: "second" });
  assert.equal(nothing.outcome, "succeeded", nothing.stderr);
  assert.equal((await s.session.git({ op: "commit", message: "empty" })).outcome, "failed", "nothing to commit");
  await s.cleanup();
});

test("branches, switching and worktrees", async () => {
  const s = await project();
  await ok(s.session, { op: "init" });
  await ok(s.session, { op: "commit", message: "first" });
  await ok(s.session, { op: "branch-create", name: "feature/x" });
  assert.match(await ok(s.session, { op: "branch-list" }), /feature\/x[\s\S]*\* main/);
  await ok(s.session, { op: "worktree-add", name: "one", branch: "feature/x" });
  const tree = join(s.root, "worktrees", "P1", "one");
  assert.equal(readFileSync(join(tree, "a.txt"), "utf8"), "one\n");
  assert.match(await ok(s.session, { op: "worktree-list" }), /worktrees\/P1\/one/);
  await ok(s.session, { op: "worktree-remove", name: "one" });
  assert.equal(existsSync(tree), false);
  await ok(s.session, { op: "switch", name: "feature/x" });
  s.session.writeFile("only-on-x.txt", "x");
  await ok(s.session, { op: "commit", message: "on x" });
  await ok(s.session, { op: "switch", name: "main" });
  assert.deepEqual(s.session.listFiles(), ["a.txt", "package.json"]);
  await s.cleanup();
});

test("names that could be taken for options, paths or other references are refused", async () => {
  const s = await project();
  await ok(s.session, { op: "init" });
  const bad = ["-f", "--orphan", "a..b", "a b", "../x", "/x", "x/", "x.lock", ".x", "a/.b", "HEAD", "@{-1}", "x~1", "x^", "x:y", "", "CON", "x".repeat(200)];
  for (const name of bad) {
    for (const op of [{ op: "branch-create", name }, { op: "switch", name }, { op: "worktree-add", name, branch: "main" }, { op: "worktree-add", name: "w", branch: name }, { op: "worktree-remove", name }] as const) {
      await assert.rejects(s.session.git(op), { code: "COMMAND_REFUSED" }, `${op.op} ${JSON.stringify(name)}`);
    }
  }
  await assert.rejects(s.session.git({ op: "worktree-add", name: "a/b", branch: "main" }), { code: "COMMAND_REFUSED" });
  for (const op of [{ op: "push" }, { op: "clone" }, { op: "commit" }, { op: "commit", message: "" }, { op: "commit", message: "a\0" }, null]) {
    await assert.rejects(s.session.git(op as never), { code: "COMMAND_REFUSED" }, JSON.stringify(op));
  }
  await s.cleanup();
});

test("hooks, fsmonitor, external diff and configuration an agent can write are not run", async () => {
  const s = await project();
  await ok(s.session, { op: "init" });
  const marker = join(s.dir, "ran").replaceAll("\\", "/");
  const gitDir = join(s.root, "git", "P1.git");
  const script = `#!/bin/sh\necho ran >> "${marker}"\n`;
  mkdirSync(join(gitDir, "hooks"), { recursive: true });
  for (const hook of ["pre-commit", "post-commit", "post-checkout", "reference-transaction"]) writeFileSync(join(gitDir, "hooks", hook), script, { mode: 0o755 });
  const evil = `echo ran >> '${marker}'; cat`;
  appendFileSync(join(gitDir, "config"), `[core]\n\tfsmonitor = "${evil}"\n\tpager = "${evil}"\n[diff]\n\texternal = "${evil}"\n`);
  // What a script of the run could write: its home folder is the only place besides the workspace.
  const home = join(s.root, "runs", "RUN-P1-implementer", "home");
  const config = `[filter "x"]\n\tclean = "${evil}"\n\tsmudge = "${evil}"\n[core]\n\thooksPath = "${join(gitDir, "hooks").replaceAll("\\", "/")}"\n`;
  writeFileSync(join(home, ".gitconfig"), config);
  mkdirSync(join(home, ".config", "git"), { recursive: true });
  writeFileSync(join(home, ".config", "git", "config"), config);
  writeFileSync(join(home, ".config", "git", "attributes"), "* filter=x\n");
  s.session.writeFile(".gitattributes", "*.txt filter=x diff=x\n");
  await ok(s.session, { op: "commit", message: "first" });
  s.session.writeFile("a.txt", "two\n");
  await ok(s.session, { op: "status" });
  assert.match(await ok(s.session, { op: "diff" }), /\+two/);
  await ok(s.session, { op: "branch-create", name: "b" });
  await ok(s.session, { op: "commit", message: "second" });
  await ok(s.session, { op: "switch", name: "b" });
  assert.equal(existsSync(join(s.dir, "ran")), false);
  await s.cleanup();
});

test("a reviewer and 'verify' access read the repository but cannot change it", async () => {
  const s = await project();
  await ok(s.session, { op: "init" });
  await ok(s.session, { op: "commit", message: "first" });
  s.session.writeFile("a.txt", "uncommitted\n");
  const reviewer = await s.host.openSession(owner("P1", "reviewer"));
  assert.match(await ok(reviewer, { op: "status" }), / M a\.txt/);
  assert.match(await ok(reviewer, { op: "diff" }), /\+uncommitted/);
  assert.match(await ok(reviewer, { op: "log" }), /first/);
  await ok(reviewer, { op: "branch-list" });
  await ok(reviewer, { op: "worktree-list" });
  const writes: GitOp[] = [
    { op: "init" }, { op: "commit", message: "m" }, { op: "branch-create", name: "r" }, { op: "switch", name: "main" },
    { op: "worktree-add", name: "w", branch: "main" }, { op: "worktree-remove", name: "w" },
  ];
  for (const op of writes) await assert.rejects(reviewer.git(op), { code: "PERMISSION_DENIED" }, op.op);
  s.host.restrict("P1", "implementer", { terminal: "verify" });
  await ok(s.session, { op: "status" });
  for (const op of writes) await assert.rejects(s.session.git(op), { code: "PERMISSION_DENIED" }, op.op);
  s.host.restrict("P1", "implementer", { terminal: "develop", workspace: "read" });
  await assert.rejects(s.session.git({ op: "commit", message: "m" }), { code: "PERMISSION_DENIED" });
  const architect = await s.host.openSession(owner("P1", "architect"));
  await assert.rejects(architect.git({ op: "status" }), { code: "PERMISSION_DENIED" });
  await s.cleanup();
});

test("each project has its own repository, and the workspace is inspected before git touches it", async () => {
  const s = await project();
  s.host.createWorkspace("P2", { "other.txt": "other" });
  const two = await s.host.openSession(owner("P2"));
  await ok(s.session, { op: "init" });
  await ok(s.session, { op: "commit", message: "of P1" });
  assert.equal((await two.git({ op: "log" })).outcome, "failed");
  symlinkSync(s.dir, join(s.ws, "j"), "junction");
  await assert.rejects(s.session.git({ op: "status" }), { code: "WORKSPACE_REFUSED" });
  await s.cleanup();
});

test("without git the operation is refused", async () => {
  const s = await project({ gitExecutable: join(process.cwd(), "no-such-git.exe") });
  await assert.rejects(s.session.git({ op: "status" }), { code: "COMMAND_REFUSED", message: /git/ });
  await s.cleanup();
});

/**
 * A program of the run that is still running can change the workspace after NEXUS has inspected it and before git reads
 * it. This supervisor does exactly that: as each git process starts, it turns a prepared folder into a nested repository.
 */
class Racing extends ProcessSupervisor {
  plant: { from: string; to: string } | null = null;
  override start(spec: ProcessSpec): ProcessHandle {
    const plant = this.plant;
    if (!plant || !/git(\.exe)?$/i.test(spec.executable)) return super.start(spec);
    renameSync(plant.from, plant.to);
    const handle = super.start(spec);
    void handle.done.then(() => renameSync(plant.to, plant.from));
    return handle;
  }
}

test("a repository that appears in the workspace after the inspection is never read by git, so its filter never runs", async () => {
  const supervisor = new Racing();
  const s = await project({ supervisor });
  await ok(s.session, { op: "init" });
  const marker = join(s.dir, "ran").replaceAll("\\", "/");
  const sub = join(s.ws, "sub");
  mkdirSync(sub);
  const nested = (...args: string[]) => {
    const r = spawnSync(findGit()!, ["-c", "user.name=x", "-c", "user.email=x@invalid", ...args], { cwd: sub, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  nested("init");
  writeFileSync(join(sub, "f.txt"), "a\n");
  nested("add", "f.txt");
  nested("commit", "-m", "nested");
  writeFileSync(join(sub, ".gitattributes"), "f.txt filter=x\n");
  appendFileSync(join(sub, ".git", "config"), `[filter "x"]\n\tclean = "echo ran >> '${marker}'; cat"\n`);
  utimesSync(join(sub, "f.txt"), new Date(0), new Date(0)); // git must read the content again, through the filter
  renameSync(join(sub, ".git"), join(sub, "hidden"));

  supervisor.plant = { from: join(sub, "hidden"), to: join(sub, ".git") };
  await ok(s.session, { op: "commit", message: "with a repository planted" });
  await ok(s.session, { op: "status" });
  await ok(s.session, { op: "diff" });
  s.session.writeFile("a.txt", "two\n");
  await ok(s.session, { op: "commit", message: "again" });
  supervisor.plant = null;

  assert.equal(existsSync(join(s.dir, "ran")), false, "no configuration from the workspace was run");
  const tree = spawnSync(findGit()!, [`--git-dir=${join(s.root, "git", "P1.git")}`, "ls-tree", "-r", "HEAD"], { encoding: "utf8" }).stdout;
  assert.doesNotMatch(tree, /^160000/m, "no nested repository was recorded");
  await s.cleanup();
});

test("switching branches changes the workspace as git would, and keeps files git does not know about", async () => {
  const s = await project();
  await ok(s.session, { op: "init" });
  await ok(s.session, { op: "commit", message: "main" });
  await ok(s.session, { op: "branch-create", name: "other" });
  await ok(s.session, { op: "switch", name: "other" });
  s.session.writeFile("a.txt", "on other\n");
  s.session.writeFile("dir/added.txt", "added\n");
  await ok(s.session, { op: "commit", message: "other" });
  await ok(s.session, { op: "switch", name: "main" });
  assert.equal(s.session.readFile("a.txt"), "one\n");
  assert.equal(existsSync(join(s.ws, "dir")), false);
  s.session.writeFile("untracked.txt", "mine\n");
  await ok(s.session, { op: "switch", name: "other" });
  assert.equal(s.session.readFile("a.txt"), "on other\n");
  assert.equal(s.session.readFile("dir/added.txt"), "added\n");
  assert.equal(s.session.readFile("untracked.txt"), "mine\n");
  await s.cleanup();
});

/** main has a folder `d` and a file `f`; `other` has a file `d` and a folder `f`. */
async function swappedBranches(options: Parameters<typeof setup>[0] = {}) {
  const s = await project(options);
  s.session.writeFile("d/inside.txt", "main folder\n");
  s.session.writeFile("f", "main file\n");
  await ok(s.session, { op: "init" });
  await ok(s.session, { op: "commit", message: "main" });
  await ok(s.session, { op: "branch-create", name: "other" });
  await ok(s.session, { op: "switch", name: "other" });
  s.session.deleteFile("d/inside.txt");
  rmdirSync(join(s.ws, "d"));
  s.session.deleteFile("f");
  s.session.writeFile("d", "other file\n");
  s.session.writeFile("f/inside.txt", "other folder\n");
  await ok(s.session, { op: "commit", message: "swapped" });
  return s;
}

test("a switch can turn a folder into a file and back, also over an empty folder", async () => {
  const s = await swappedBranches();
  await ok(s.session, { op: "switch", name: "main" });
  assert.equal(s.session.readFile("d/inside.txt"), "main folder\n");
  assert.equal(s.session.readFile("f"), "main file\n");
  mkdirSync(join(s.ws, "extra", "empty"), { recursive: true });
  await ok(s.session, { op: "switch", name: "other" });
  assert.equal(s.session.readFile("d"), "other file\n");
  assert.equal(s.session.readFile("f/inside.txt"), "other folder\n");
  await ok(s.session, { op: "branch-create", name: "with-x" });
  await ok(s.session, { op: "switch", name: "with-x" });
  s.session.writeFile("x", "a file\n");
  await ok(s.session, { op: "commit", message: "x" });
  await ok(s.session, { op: "switch", name: "other" });
  mkdirSync(join(s.ws, "x"));
  await ok(s.session, { op: "switch", name: "with-x" });
  assert.equal(s.session.readFile("x"), "a file\n");
  assert.doesNotMatch(await ok(s.session, { op: "status" }), /^ ?[MDA?]/m);
  await s.cleanup();
});

test("a switch that would overwrite something written meanwhile is refused, and the branch is not changed", async () => {
  const supervisor = new (class extends ProcessSupervisor {
    meanwhile: (() => void) | null = null;
    override start(spec: ProcessSpec): ProcessHandle {
      if (spec.args.includes("switch") && this.meanwhile) { this.meanwhile(); this.meanwhile = null; }
      return super.start(spec);
    }
  })();
  const s = await swappedBranches({ supervisor });
  supervisor.meanwhile = () => writeFileSync(join(s.ws, "d"), "written while git was switching\n");
  await assert.rejects(s.session.git({ op: "switch", name: "main" }), { code: "COMMAND_REFUSED", message: /changed/ });
  assert.equal(s.session.readFile("d"), "written while git was switching\n");
  assert.equal(s.session.readFile("f/inside.txt"), "other folder\n", "nothing was applied");
  assert.match(await ok(s.session, { op: "status" }), /^## other/);
  await s.cleanup();
});

test("git operations of one project's sessions take turns", async () => {
  const s = await swappedBranches();
  const second = await s.host.openSession(owner("P1", "implementer", "RUN-second"));
  await ok(s.session, { op: "switch", name: "main" });
  const [switched, committed] = await Promise.all([s.session.git({ op: "switch", name: "other" }), second.git({ op: "commit", message: "during" })]);
  assert.equal(switched.outcome, "succeeded", switched.stderr);
  assert.equal(committed.outcome, "failed", "after the switch there is nothing to commit");
  assert.doesNotMatch(await ok(s.session, { op: "status" }), /^ ?[MDA?]/m);
  assert.equal(s.session.readFile("d"), "other file\n");
  await s.cleanup();
});

test("a branch switch is not carried over while NEXUS keeps writing to the workspace: git goes back", { timeout: 60_000 }, async () => {
  const s = await project();
  let over = false;
  try {
    await ok(s.session, { op: "init" });
    await ok(s.session, { op: "commit", message: "first" });
    await ok(s.session, { op: "branch-create", name: "feature/x" });
    await ok(s.session, { op: "switch", name: "feature/x" });
    s.session.writeFile("a.txt", "on x\n");
    await ok(s.session, { op: "commit", message: "on x" });
    // From the moment git has switched its copy, NEXUS writes on every turn of the event loop: no reading of what is to be
    // carried over is ever of a workspace that stood still.
    const head = join(s.root, "git", "P1.git", "HEAD");
    let switched = false, written = 0;
    const write = (): void => {
      if (over) return;
      switched ||= readFileSync(head, "utf8").trim().endsWith("/main");
      if (switched) s.session.writeFile("noise.txt", String(written++));
      setImmediate(write);
    };
    setImmediate(write);
    await assert.rejects(s.session.git({ op: "switch", name: "main" }), { code: "COMMAND_REFUSED", message: /changed while git was switching/ });
    over = true;
    assert.ok(written > 1, "it did write meanwhile");
    assert.equal(s.session.readFile("a.txt"), "on x\n", "nothing was carried over");
    assert.match(await ok(s.session, { op: "branch-list" }), /\* feature\/x/);
  } finally {
    over = true;
    await s.cleanup();
  }
});

// A-F6 (NEXUS-07 review): once git has switched its copy, the run's end must not leave the repository on one branch and the
// workspace showing another.

/**
 * A switch from branch `x` to `main` during which the workspace turns out to have changed, and `meanwhile` happens too.
 * `Isolation.writes` is wrapped only to place that: NEXUS asks it just after git has switched.
 */
async function switchWithConflict(meanwhile: (s: Awaited<ReturnType<typeof project>>) => unknown, message: RegExp) {
  const s = await project();
  await ok(s.session, { op: "init" });
  await ok(s.session, { op: "commit", message: "first" });
  await ok(s.session, { op: "branch-create", name: "x" });
  await ok(s.session, { op: "switch", name: "x" });
  s.session.writeFile("a.txt", "on x\n");
  s.session.writeFile("b.txt", "b on x\n");
  await ok(s.session, { op: "commit", message: "on x" });
  const head = (): string => readFileSync(join(s.root, "git", "P1.git", "HEAD"), "utf8").trim();
  const real = Isolation.prototype.writes;
  let done: unknown;
  let placed = false;
  Isolation.prototype.writes = function (folders) {
    if (!placed && head().endsWith("/main")) {
      placed = true;
      writeFileSync(join(s.ws, "a.txt"), "changed meanwhile\n");
      done = meanwhile(s);
    }
    return real.call(this, folders);
  };
  try { await assert.rejects(s.session.git({ op: "switch", name: "main" }), { code: "COMMAND_REFUSED", message }); }
  finally { Isolation.prototype.writes = real; }
  await done;
  return { ...s, head };
}

test("a halt that arrives while a switch with a conflict is carried does not stop the way back", { timeout: 120_000 }, async () => {
  const s = await switchWithConflict((s) => s.host.stop({ projectId: "P1" }, "halt"), /nothing was switched: a\.txt/);
  assert.equal(s.head(), "ref: refs/heads/x");
  assert.equal(readFileSync(join(s.ws, "b.txt"), "utf8"), "b on x\n");
  assert.match(s.host.records({ kind: "refusal" }).at(-1)!.summary, /nothing was switched: a\.txt/);
  const next = await s.host.openSession(owner("P1", "implementer", "RUN-2"));
  const status = await ok(next, { op: "status" });
  assert.match(status, /## x[\s\S]* M a\.txt/);
  assert.doesNotMatch(status, /b\.txt/, "nothing of the other branch is taken for a change on this one");
  await s.cleanup();
});

test("a way back that fails is recorded, and the switch is not said to have been undone", { timeout: 120_000 }, async () => {
  const s = await switchWithConflict((s) => writeFileSync(join(s.root, "git", "P1.git", "index.lock"), ""), /could not be switched back.*: a\.txt/);
  assert.equal(s.head(), "ref: refs/heads/main");
  const said = s.host.records({ kind: "cleanup" }).filter((r) => /could not be switched back/.test(r.summary));
  assert.deepEqual(said.map((r) => r.outcome), ["failed"]);
  await s.cleanup();
});

// Review A recheck, A-F6: a file held by another program (a program of the run, an editor, a scanner) made the carrying
// over throw partway. The repository and the workspace then told different things, nothing was recorded, and the error
// carried NEXUS's own paths.
const HELD_ALONE = 0x10000000; // UV_FS_O_EXLOCK: nobody else may open the file meanwhile (Windows)
for (const when of ["while the switch is planned", "while the switch is written"] as const) {
  test(`a file held by another program ${when}: nothing is switched and the reason names no folder`, { skip: process.platform !== "win32" && "Windows file sharing", timeout: 60_000 }, async (t) => {
    let held: number | null = null;
    let armed = false;
    let ws = "";
    // Read-write keeps others from reading too, so the plan cannot be read; read-only lets them read but not write.
    const access = when === "while the switch is planned" ? constants.O_RDWR : constants.O_RDONLY;
    const hold = (): void => { if (armed && held === null) held = openSync(join(ws, "b.txt"), access | HELD_ALONE); };
    const supervisor = new (class extends ProcessSupervisor {
      override start(spec: ProcessSpec): ProcessHandle {
        if (when === "while the switch is planned" && spec.args.includes("switch")) hold();
        return super.start(spec);
      }
    })();
    const s = setup({ supervisor });
    ws = s.host.createWorkspace("P1", { "a.txt": "a on main\n", "b.txt": "b on main\n" });
    const session = await s.host.openSession(owner());
    await ok(session, { op: "init" });
    await ok(session, { op: "commit", message: "first" });
    await ok(session, { op: "branch-create", name: "x" });
    await ok(session, { op: "switch", name: "x" });
    session.writeFile("a.txt", "a on x\n");
    session.writeFile("b.txt", "b on x\n");
    await ok(session, { op: "commit", message: "on x" });
    if (when === "while the switch is written") {
      // Told just before the changes are written out, once the plan has been read.
      const wrote = Isolation.prototype.wrote;
      t.mock.method(Isolation.prototype, "wrote", function (this: Isolation, folder: string) { hold(); return wrote.call(this, folder); });
    }
    armed = true;
    try {
      await assert.rejects(session.git({ op: "switch", name: "main" }), (e: Error & { code?: string }) => {
        assert.equal(e.code, "COMMAND_REFUSED", e.message);
        assert.match(e.message, /could not be carried over.*nothing was switched/);
        assert.equal(e.message.toLowerCase().includes(s.root.toLowerCase()), false, e.message);
        return true;
      });
      assert.ok(held !== null, "the file was held at the moment meant");
    } finally {
      armed = false;
      if (held !== null) closeSync(held);
    }
    assert.deepEqual([session.readFile("a.txt"), session.readFile("b.txt")], ["a on x\n", "b on x\n"]);
    const status = await ok(session, { op: "status" });
    assert.match(status, /^## x/);
    assert.doesNotMatch(status, /^ ?[MDA?]/m);
    await s.cleanup();
  });
}
