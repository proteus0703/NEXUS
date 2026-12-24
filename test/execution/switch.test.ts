// NEXUS-08: a branch switch is written into the workspace a little at a time, so that NEXUS goes on answering, the
// emergency halt with it; and what the recheck of A-F6b found left over (F6b-1 to F6b-5).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { ProcessSupervisor, type ProcessHandle, type ProcessSpec } from "../../src/execution/process.ts";
import type { ExecutionSession, GitOp } from "../../src/execution/types.ts";
import { fileHashesAsync, PartlyWritten, planChanges } from "../../src/execution/workspace.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { owner, setup, until } from "./helpers.ts";

const windows = process.platform === "win32" ? false : "Windows file sharing";
/** UV_FS_O_EXLOCK: with read-only access, others may read the file meanwhile but not write it (Windows). */
const HELD = constants.O_RDONLY | 0x10000000;

async function ok(session: ExecutionSession, op: GitOp): Promise<string> {
  const r = await session.git(op);
  assert.equal(r.outcome, "succeeded", `${op.op}: ${r.stderr}`);
  return r.stdout;
}

function trees() {
  const t = tempDir("switch-");
  const from = join(t.dir, "from"), to = join(t.dir, "to");
  mkdirSync(from);
  mkdirSync(to);
  const put = (root: string, rel: string, text: string): void => { mkdirSync(join(root, rel, ".."), { recursive: true }); writeFileSync(join(root, rel), text); };
  return { dir: t.dir, from, to, put, cleanup: t.cleanup };
}

/** Plans from `to` to `from`, holds `held` in `to` against writing, and applies: all must be as it was. */
async function takenBack(t: ReturnType<typeof trees>, before: Map<string, string>, held: string): Promise<void> {
  const changes = await planChanges(before, t.from, t.to);
  assert.deepEqual(changes.conflicts, []);
  const fd = openSync(join(t.to, held), HELD);
  try { assert.throws(() => changes.apply(), (e) => e instanceof PartlyWritten && e.left.length === 0); }
  finally { closeSync(fd); }
  assert.deepEqual(await fileHashesAsync(t.to), before);
}

test("F6b-1: a file that was to become a folder is a file again when the switch is taken back", { skip: windows }, async () => {
  const t = trees();
  try {
    t.put(t.to, "d", "a file");
    t.put(t.to, "z.txt", "was z");
    const before = await fileHashesAsync(t.to);
    t.put(t.from, "d/x.txt", "in a folder");
    t.put(t.from, "z.txt", "now z");
    await takenBack(t, before, "z.txt");
    assert.equal(lstatSync(join(t.to, "d")).isFile(), true);
  } finally { t.cleanup(); }
});

test("F6b-2: folders made for a switch that is taken back are taken away again, and folders that were there stay", { skip: windows }, async () => {
  const t = trees();
  try {
    mkdirSync(join(t.to, "kept", "empty"), { recursive: true });
    t.put(t.to, "gone/deeper/removed.txt", "removed");
    mkdirSync(join(t.to, "gives-way", "empty-inside"), { recursive: true });
    t.put(t.to, "z.txt", "was z");
    const before = await fileHashesAsync(t.to);
    t.put(t.from, "a/new/deep/f.txt", "new");
    t.put(t.from, "kept/empty/f.txt", "new");
    t.put(t.from, "gives-way", "a file now");
    t.put(t.from, "z.txt", "now z");
    await takenBack(t, before, "z.txt");
    assert.equal(existsSync(join(t.to, "a")), false);
    assert.equal(lstatSync(join(t.to, "kept", "empty")).isDirectory(), true);
    assert.equal(lstatSync(join(t.to, "gives-way", "empty-inside")).isDirectory(), true);
  } finally { t.cleanup(); }
});

// A write refused as "busy" or "not permitted" usually did not open the file; a lock on part of a file lets it be opened,
// cut short and then refused. Arranged here by having the copy do exactly that.
test("F6b-3: a file a failed write had already changed is put back, though the failure reads as if it was never opened", async (context) => {
  const t = trees();
  try {
    t.put(t.to, "b.txt", "was b");
    const before = await fileHashesAsync(t.to);
    t.put(t.from, "b.txt", "now b, and longer");
    const changes = await planChanges(before, t.from, t.to);
    context.mock.method(fs, "copyFileSync", (_from: string, target: string) => {
      writeFileSync(target, "half");
      throw Object.assign(new Error("locked"), { code: "EBUSY" });
    });
    syncBuiltinESMExports();
    try { assert.throws(() => changes.apply(), (e) => e instanceof PartlyWritten && e.code === "EBUSY" && e.left.length === 0); }
    finally { context.mock.restoreAll(); syncBuiltinESMExports(); }
    assert.equal(readFileSync(join(t.to, "b.txt"), "utf8"), "was b");
  } finally { t.cleanup(); }
});

const MANY = 1500;
/** A project on `main` whose branch `other` differs from it in every one of many files. */
async function wide(options: Parameters<typeof setup>[0] = {}) {
  const s = setup(options);
  const ws = s.host.createWorkspace("P1", { "package.json": `{"type":"module"}` });
  const session = await s.host.openSession(owner());
  const name = (i: number): string => join(ws, `f${String(i).padStart(4, "0")}`);
  const all = (text: string): void => { for (let i = 0; i < MANY; i++) writeFileSync(name(i), text); };
  all("main\n");
  await ok(session, { op: "init" });
  await ok(session, { op: "commit", message: "main" });
  await ok(session, { op: "branch-create", name: "other" });
  await ok(session, { op: "switch", name: "other" });
  all("other\n");
  await ok(session, { op: "commit", message: "other" });
  /** Some files, and not all, are main's: the switch to it is being written. */
  const partly = (): boolean => {
    const first = readFileSync(name(0), "utf8"), last = readFileSync(name(MANY - 1), "utf8");
    return first !== last;
  };
  return { ...s, ws, session, name, partly };
}
/** Looks on every turn of the event loop until `work` has settled, and does `then` once, the first time `seen` is true. */
async function meanwhile<T>(work: Promise<T>, seen: () => boolean, then: () => void): Promise<{ hit: boolean; outcome: PromiseSettledResult<T> }> {
  let hit = false, over = false;
  const look = (): void => {
    if (over) return;
    if (!hit && seen()) { hit = true; then(); }
    setImmediate(look);
  };
  setImmediate(look);
  const [outcome] = await Promise.allSettled([work]);
  over = true;
  return { hit, outcome: outcome! };
}

test("a switch of many files is written without stopping NEXUS, and until it is written nothing else of NEXUS's writes the workspace", { timeout: 300_000 }, async () => {
  const s = await wide();
  const second = await s.host.openSession(owner("P1", "implementer", "RUN-second"));
  let refusedWrite: unknown, refusedDelete: unknown, fingerprint: Promise<Map<string, string>> | undefined;
  const { hit, outcome } = await meanwhile(s.session.git({ op: "switch", name: "main" }), s.partly, () => {
    try { second.writeFile("f0000", "during"); } catch (e) { refusedWrite = e; }
    try { second.deleteFile("f0001"); } catch (e) { refusedDelete = e; }
    fingerprint = s.host.workspaceFiles("P1");
  });
  assert.equal(hit, true, "the loop turned while the files were written");
  assert.equal(outcome.status, "fulfilled", String((outcome as PromiseRejectedResult).reason));
  for (const refused of [refusedWrite, refusedDelete]) assert.match((refused as Error | undefined)?.message ?? "", /being switched to another branch/);
  const read = await fingerprint!;
  assert.equal(new Set([...read].filter(([file]) => file.startsWith("f")).map(([, hash]) => hash)).size, 1, "NEXUS read it as one branch, not a mix");
  second.writeFile("f0000", "after");
  await s.cleanup();
});

test("a halt is taken while a switch is being written, and the switch is still written to its end", { timeout: 300_000 }, async () => {
  const s = await wide();
  let stopping: Promise<number> | undefined;
  const { hit } = await meanwhile(s.session.git({ op: "switch", name: "main" }), s.partly, () => { stopping = s.host.stop({ projectId: "P1" }, "halt"); });
  assert.equal(hit, true);
  await stopping;
  for (const i of [0, MANY - 1]) assert.equal(readFileSync(s.name(i), "utf8"), "main\n");
  assert.equal(readFileSync(join(s.root, "git", "P1.git", "HEAD"), "utf8").trim(), "ref: refs/heads/main");
  await s.cleanup();
});

test("F6b-4: the switch is on record from before the first file is written until it is done, and one NEXUS never finished is said at recovery", { timeout: 300_000 }, async () => {
  const s = await wide();
  let during: Array<{ summary: string; outcome: string }> = [];
  await meanwhile(s.session.git({ op: "switch", name: "main" }), s.partly, () => { during = s.host.records({ kind: "branch-switch" }); });
  assert.equal(during.at(-1)?.outcome, "running");
  assert.match(during.at(-1)!.summary, /from other to main/);
  assert.equal(s.host.records({ kind: "branch-switch" }).at(-1)!.outcome, "done");
  // As a NEXUS that ended in the middle would leave it: a record nobody finished, of a host that no longer holds its lock.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(s.root, "execution.db"));
  db.prepare("UPDATE records SET outcome='running', ended_at=NULL, instance='HOST-gone' WHERE kind='branch-switch'").run();
  db.close();
  const next = s.open();
  next.recover();
  const said = next.records({ kind: "recovery" }).map((r) => r.summary).join("\n");
  assert.match(said, /ended while a branch switch from other to main was being written.*git status/);
  await s.cleanup();
});

// The halt is real; that it falls just after git moved HEAD is arranged by reporting git's own end as cut off.
for (const cutOff of ["cancelled", "timeout"] as const) {
  test(`F6b-5: git had moved when the switch ended as ${cutOff}: the repository goes back to the branch the workspace shows`, { timeout: 120_000 }, async () => {
    let armed = false;
    let s!: ReturnType<typeof setup>;
    const supervisor = new (class extends ProcessSupervisor {
      override start(spec: ProcessSpec): ProcessHandle {
        const handle = super.start(spec);
        if (armed && spec.args.includes("switch")) {
          armed = false;
          handle.done = handle.done.then(async (result) => {
            if (cutOff === "cancelled") void s.host.stop({ projectId: "P1" }, "halt");
            return { ...result, outcome: cutOff };
          });
        }
        return handle;
      }
    })();
    s = setup({ supervisor });
    const ws = s.host.createWorkspace("P1", { "a.txt": "on main\n" });
    const session = await s.host.openSession(owner());
    await ok(session, { op: "init" });
    await ok(session, { op: "commit", message: "main" });
    await ok(session, { op: "branch-create", name: "x" });
    await ok(session, { op: "switch", name: "x" });
    session.writeFile("a.txt", "on x\n");
    await ok(session, { op: "commit", message: "x" });
    armed = true;
    const result = await session.git({ op: "switch", name: "main" });
    assert.equal(result.outcome, cutOff);
    assert.equal(readFileSync(join(s.root, "git", "P1.git", "HEAD"), "utf8").trim(), "ref: refs/heads/x");
    assert.equal(readFileSync(join(ws, "a.txt"), "utf8"), "on x\n");
    assert.match(s.host.records({ kind: "cleanup" }).map((r) => r.summary).join("\n"), /cut off after git had switched.*switched back/);
    await s.cleanup();
  });
}
