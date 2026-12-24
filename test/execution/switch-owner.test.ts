// NEXUS-09 (D-9): what somebody else does in the workspace while a branch switch is being written is never written over or
// removed. Each case makes its change after the switch has been planned, which is when the files are being written.
import { test } from "node:test";
import assert from "node:assert/strict";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fileHashesAsync, PartlyWritten, planChanges, type Changes } from "../../src/execution/workspace.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { owner, setup } from "./helpers.ts";

const BASE: Record<string, string> = { "a.txt": "a of main", "b.txt": "b of main", "gone.txt": "only on main", "dir/c.txt": "c of main" };
const NEXT: Record<string, string> = { "a.txt": "a of other", "b.txt": "b of other", "dir/c.txt": "c of other", "new.txt": "only on other" };

const keptFiles = (dir: string, name = ".switch-kept"): string[] => (existsSync(join(dir, name))
  ? readdirSync(join(dir, name), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)) : []);

/** A workspace holding BASE and the plan that turns it into NEXT, ready to be written. */
async function planned() {
  const t = tempDir("switch-owner-");
  const to = join(t.dir, "workspace"), from = join(t.dir, "branch");
  const put = (root: string, rel: string, text: string): void => { mkdirSync(join(root, rel, ".."), { recursive: true }); writeFileSync(join(root, rel), text); };
  for (const [rel, text] of Object.entries(BASE)) put(to, rel, text);
  for (const [rel, text] of Object.entries(NEXT)) put(from, rel, text);
  const before = await fileHashesAsync(to);
  const changes = await planChanges(before, from, to);
  assert.deepEqual(changes.conflicts, []);
  return {
    to, changes,
    save: (rel: string, text: string): void => put(to, rel, text),
    read: (rel: string): string | null => (existsSync(join(to, rel)) ? readFileSync(join(to, rel), "utf8") : null),
    /** Every file of the workspace with its text. */
    all: (): Record<string, string> => Object.fromEntries((readdirSync(to, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile()).map((e) => {
        const path = join(e.parentPath, e.name);
        return [path.slice(to.length + 1).replaceAll("\\", "/"), readFileSync(path, "utf8")] as const;
      }).sort(([a], [b]) => a.localeCompare(b))),
    cleanup: t.cleanup,
    /** The texts of the files kept beside the workspace. */
    kept: (): string[] => keptFiles(t.dir).map((path) => readFileSync(path, "utf8")),
    keptPath: (text: string): string => keptFiles(t.dir).find((path) => readFileSync(path, "utf8") === text)!,
  };
}

const sorted = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));

/** Writes the plan and returns what it refused with. */
function refused(changes: Changes, onFile?: (rel: string) => void): PartlyWritten {
  let failure: unknown;
  try { changes.apply(onFile); } catch (e) { failure = e; }
  assert.ok(failure instanceof PartlyWritten, "the switch must be refused");
  return failure;
}

const cases: Array<{ name: string; act(t: Awaited<ReturnType<typeof planned>>): void; expect: Record<string, string> }> = [
  { name: "a file the switch rewrites was modified", act: (t) => t.save("b.txt", "the owner's b"), expect: { ...BASE, "b.txt": "the owner's b" } },
  { name: "a file the switch removes was modified", act: (t) => t.save("gone.txt", "the owner's work"), expect: { ...BASE, "gone.txt": "the owner's work" } },
  { name: "a file was created where the switch creates one", act: (t) => t.save("new.txt", "the owner's new"), expect: { ...BASE, "new.txt": "the owner's new" } },
  { name: "a file the switch rewrites was deleted", act: (t) => rmSync(join(t.to, "b.txt")), expect: { "a.txt": "a of main", "gone.txt": "only on main", "dir/c.txt": "c of main" } },
  {
    name: "a file the switch rewrites was renamed", act: (t) => renameSync(join(t.to, "b.txt"), join(t.to, "b-kept.txt")),
    expect: { "a.txt": "a of main", "b-kept.txt": "b of main", "gone.txt": "only on main", "dir/c.txt": "c of main" },
  },
  {
    name: "a file the switch rewrites was replaced by a folder", act: (t) => { rmSync(join(t.to, "b.txt")); t.save("b.txt/mine.txt", "inside"); },
    expect: { "a.txt": "a of main", "b.txt/mine.txt": "inside", "gone.txt": "only on main", "dir/c.txt": "c of main" },
  },
];

for (const c of cases) {
  test(`D-9: ${c.name} during the switch: it is kept, and nothing is switched`, async () => {
    const t = await planned();
    try {
      c.act(t);
      const failure = refused(t.changes);
      assert.equal(failure.code, "ECHANGED");
      assert.deepEqual(failure.left, []);
      assert.ok(failure.changed.length > 0, "the changed file is named");
      assert.deepEqual(t.all(), sorted(c.expect), "the other files are as before, and no helper file is left");
    } finally { t.cleanup(); }
  });
}

test("D-9: a file saved again after the switch had written it is left as saved when the switch is taken back, and named", async () => {
  const t = await planned();
  try {
    const order: string[] = [];
    let first = "";
    const failure = refused(t.changes, (rel) => {
      order.push(rel);
      if (order.length === 1) first = rel;
      // As the second file comes, the owner saves the first one again and also the second, which stops the switch.
      if (order.length === 2) { t.save(first, "saved after NEXUS wrote it"); t.save(rel, "saved before NEXUS reached it"); }
    });
    assert.equal(failure.code, "ECHANGED");
    assert.equal(t.read(first), "saved after NEXUS wrote it");
    assert.equal(t.read(order[1]!), "saved before NEXUS reached it");
    assert.ok(failure.left.includes(first), "a file that could not be put back is named");
  } finally { t.cleanup(); }
});

test("D-9: an undisturbed switch writes exactly the other branch and leaves no helper file", async () => {
  const t = await planned();
  try {
    t.changes.apply();
    assert.deepEqual(t.all(), sorted(NEXT));
  } finally { t.cleanup(); }
});

// NEXUS-09C: found by the independent reviewer. A program that had the file open before the switch wrote through its
// handle after NEXUS had replaced the file, and the write went with the old copy while the switch was reported as done.
for (const flags of ["r+", "a", "r"]) {
  test(`D-9: a file a program holds open (${flags}) is not replaced, and what it writes afterwards is in the workspace`, { skip: process.platform !== "win32" && "open handles cannot be seen on this system" }, async () => {
    const t = await planned();
    const handle = openSync(join(t.to, "a.txt"), flags);
    let open = true;
    try {
      const failure = refused(t.changes);
      assert.equal(failure.code, "EBUSY");
      assert.deepEqual(failure.changed, ["a.txt"]);
      assert.deepEqual(failure.left, []);
      if (flags !== "r") writeSync(handle, "owner-edit");
      closeSync(handle);
      open = false;
      if (flags !== "r") assert.match(t.read("a.txt")!, /owner-edit/, "the write is in the workspace's file");
      assert.deepEqual(Object.keys(t.all()), Object.keys(sorted(BASE)), "nothing else changed and no helper file is left");
      for (const rel of ["b.txt", "gone.txt", "dir/c.txt"]) assert.equal(t.read(rel), BASE[rel]);
    } finally { if (open) closeSync(handle); t.cleanup(); }
  });
}

test("D-9: what a switch replaces or removes is kept outside the workspace, never deleted", async () => {
  const t = await planned();
  try {
    t.changes.apply();
    assert.deepEqual(t.all(), sorted(NEXT));
    assert.deepEqual(t.kept().sort(), ["a of main", "b of main", "c of main", "only on main"]);
  } finally { t.cleanup(); }
});

test("D-9: a late write that reaches a replaced file stops the switch and comes back to the workspace", async () => {
  const t = await planned();
  try {
    const order: string[] = [];
    let written = "";
    const failure = refused(t.changes, (rel) => {
      order.push(rel);
      // As a later file comes, something NEXUS could not see writes into an old file that was already replaced.
      if (order.length !== 3) return;
      written = order[1]!;
      writeFileSync(t.keptPath(BASE[written]!), "a late write");
    });
    assert.equal(failure.code, "ECHANGED");
    assert.ok(failure.changed.includes(written), "the file is named");
    assert.equal(t.read(written), "a late write", "the latest content is what the workspace gets back");
    for (const [rel, text] of Object.entries(BASE)) if (rel !== written) assert.equal(t.read(rel), text);
  } finally { t.cleanup(); }
});

test("D-9: a save made while the session's switch is being written survives, and the switch is not reported as done", { timeout: 300_000 }, async () => {
  const s = setup();
  try {
    const ws = s.host.createWorkspace("P1", { "package.json": "{}" });
    const session = await s.host.openSession(owner());
    const MANY = 600;
    const all = (text: string): void => { for (let i = 0; i < MANY; i++) writeFileSync(join(ws, `f${i}`), text); };
    const ok = async (op: Parameters<typeof session.git>[0]): Promise<void> => { const r = await session.git(op); assert.equal(r.outcome, "succeeded", r.stderr); };
    all("main\n");
    await ok({ op: "init" });
    await ok({ op: "commit", message: "main" });
    await ok({ op: "branch-create", name: "other" });
    await ok({ op: "switch", name: "other" });
    all("other\n");
    await ok({ op: "commit", message: "other" });

    let saved = "", over = false;
    const names = Array.from({ length: MANY }, (_, i) => `f${i}`);
    const read = (name: string): string => { try { return readFileSync(join(ws, name), "utf8"); } catch { return ""; } };
    const watch = (): void => {
      if (over || saved) return;
      if (names.some((n, i) => i % 40 === 0 && read(n) === "main\n")) {
        saved = names.find((n) => read(n) === "other\n") ?? "";
        if (saved) writeFileSync(join(ws, saved), "the owner's save\n");
      }
      if (!saved) setImmediate(watch);
    };
    setImmediate(watch);
    await assert.rejects(session.git({ op: "switch", name: "main" }), /changed while|could not be carried over/);
    over = true;
    assert.notEqual(saved, "", "the save was made while the switch was writing");
    assert.equal(read(saved), "the owner's save\n");
    assert.equal(names.filter((n) => n !== saved && read(n) !== "other\n").length, 0, "every other file is as before the switch");
    assert.deepEqual(readdirSync(ws).filter((n) => n.includes(".nexus-switch-")), []);
  } finally { await s.cleanup(); }
});

// NEXUS-09C.2: found by the independent reviewer. The folder for kept copies failed during a switch: a file stayed under
// its temporary name and the switch reported nothing left.
const unusable = (t: Awaited<ReturnType<typeof planned>>): void => {
  const keep = join(t.to, "..", ".switch-kept");
  rmSync(keep, { recursive: true, force: true });
  writeFileSync(keep, "retention unavailable");
};
const helpers = (files: Record<string, string>): string[] => Object.keys(files).filter((name) => name.includes(".nexus-switch-"));

test("D-9: kept copies cannot be stored from the first file: nothing is displaced", async () => {
  const t = await planned();
  try {
    const failure = refused(t.changes, () => unusable(t));
    assert.deepEqual([failure.left, t.all()], [[], sorted(BASE)]);
  } finally { t.cleanup(); }
});

test("D-9: kept copies cannot be stored from before the switch begins: nothing is touched", async () => {
  const t = await planned();
  try {
    unusable(t);
    const failure = refused(t.changes);
    assert.equal(failure.code, "EKEPTAWAY");
    assert.deepEqual([failure.left, t.all()], [[], sorted(BASE)]);
  } finally { t.cleanup(); }
});

// Storage that stops working after each step in turn, and stays away while the switch is taken back.
for (const step of [2, 3]) {
  test(`D-9: kept copies can no longer be stored at file ${step}: every file not as before is named, and nothing is lost`, async () => {
    const t = await planned();
    try {
      let n = 0;
      // The folder is taken away, with what it holds set aside where the test can still read it.
      const failure = refused(t.changes, () => {
        if (++n !== step) return;
        renameSync(join(t.to, "..", ".switch-kept"), join(t.to, "..", "away"));
        unusable(t);
      });
      const now = t.all();
      assert.deepEqual(helpers(now), [], "no file is left under a temporary name");
      for (const [rel, text] of Object.entries(BASE)) if (now[rel] !== text) assert.ok(failure.left.includes(rel), `${rel} is not as before and is named`);
      if (now["new.txt"] !== undefined) assert.ok(failure.left.includes("new.txt"));
      assert.ok(failure.left.length > 0 || Object.keys(BASE).every((rel) => now[rel] === BASE[rel]));
      const held = keptFiles(join(t.to, ".."), "away").map((path) => readFileSync(path, "utf8"));
      for (const text of Object.values(BASE)) assert.ok(Object.values(now).includes(text) || held.includes(text), `${text} still exists`);
    } finally { t.cleanup(); }
  });
}
