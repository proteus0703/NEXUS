// What makes a folder acceptable as a workspace, and how its content is listed, digested and copied.
import { test } from "node:test";
import assert from "node:assert/strict";
import { closeSync, constants, existsSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { copyTree, copyTreeAsync, digestTree, digestTreeAsync, fileHashesAsync, inspectTree, inspectTreeAsync, listTree, PartlyWritten, planChanges } from "../../src/execution/workspace.ts";
import { tempDir } from "../../testkit/tmp.ts";

const limits = { maxFiles: 50, maxBytes: 10_000, maxDepth: 8 };

function setup() {
  const t = tempDir("ws-");
  const root = join(t.dir, "ws");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "a.txt"), "A");
  writeFileSync(join(root, "src", "b.js"), "B");
  mkdirSync(join(t.dir, "outside"));
  writeFileSync(join(t.dir, "outside", "o.txt"), "outside");
  return { dir: t.dir, root, cleanup: t.cleanup };
}
const problems = (root: string): string => inspectTree(root, limits).join("\n");

test("a plain folder has no problems", () => {
  const s = setup();
  assert.deepEqual(inspectTree(s.root, limits), []);
  s.cleanup();
});

test("a missing folder, a file, and a folder that is itself a junction are not workspaces", () => {
  const s = setup();
  assert.match(problems(join(s.dir, "nothing")), /not a real folder/);
  assert.match(problems(join(s.root, "a.txt")), /not a real folder/);
  symlinkSync(s.root, join(s.dir, "alias"), "junction");
  assert.match(problems(join(s.dir, "alias")), /not a real folder/);
  s.cleanup();
});

test("a junction at any depth is a problem, and its target is not walked", () => {
  const s = setup();
  symlinkSync(join(s.dir, "outside"), join(s.root, "src", "j"), "junction");
  assert.match(problems(s.root), /link.*src\/j/);
  assert.doesNotMatch(problems(s.root), /o\.txt/);
  s.cleanup();
});

test("a file with a second hard link is a problem", () => {
  const s = setup();
  linkSync(join(s.dir, "outside", "o.txt"), join(s.root, "src", "h.txt"));
  assert.match(problems(s.root), /hard link.*src\/h\.txt/);
  s.cleanup();
});

test("a .git entry at any depth, folder or file or short name, is a problem", () => {
  for (const [name, isDir] of [[".git", true], [".GIT", false], ["git~1", true], ["GIT~2", false]] as const) {
    const s = setup();
    const p = join(s.root, "src", name);
    if (isDir) mkdirSync(p); else writeFileSync(p, "gitdir: elsewhere");
    assert.match(problems(s.root), /git/i, name);
    s.cleanup();
  }
});

test("the number of files, the total size and the depth are bounded", () => {
  const s = setup();
  for (let i = 0; i < 60; i++) writeFileSync(join(s.root, `f${i}`), "");
  assert.match(problems(s.root), /more than 50 entries/);
  s.cleanup();
  const b = setup();
  writeFileSync(join(b.root, "big"), "x".repeat(20_000));
  assert.match(problems(b.root), /more than 10000 bytes/);
  b.cleanup();
  const d = setup();
  mkdirSync(join(d.root, ..."123456789".split("")), { recursive: true });
  assert.match(problems(d.root), /deeper than 8/);
  d.cleanup();
});

test("the digest follows content and names, not times, and never follows a link", () => {
  const s = setup();
  const first = digestTree(s.root);
  assert.match(first, /^[0-9a-f]{64}$/);
  writeFileSync(join(s.root, "a.txt"), "A");
  assert.equal(digestTree(s.root), first, "rewriting the same content changes nothing");
  writeFileSync(join(s.root, "a.txt"), "A2");
  const changed = digestTree(s.root);
  assert.notEqual(changed, first);
  mkdirSync(join(s.root, "empty"));
  assert.notEqual(digestTree(s.root), changed, "a new empty folder is a change");
  rmSync(join(s.root, "empty"), { recursive: true });
  symlinkSync(join(s.dir, "outside"), join(s.root, "j"), "junction");
  const withLink = digestTree(s.root);
  writeFileSync(join(s.dir, "outside", "o.txt"), "changed outside");
  assert.equal(digestTree(s.root), withLink);
  s.cleanup();
});

test("listing gives the files only, with forward slashes, sorted, and skips links", () => {
  const s = setup();
  symlinkSync(join(s.dir, "outside"), join(s.root, "j"), "junction");
  mkdirSync(join(s.root, "empty"));
  assert.deepEqual(listTree(s.root), ["a.txt", "src/b.js"]);
  s.cleanup();
});

test("a copy has the same digest and no shared files; a tree with a link is not copied", () => {
  const s = setup();
  const to = join(s.dir, "copy");
  copyTree(s.root, to);
  assert.equal(digestTree(to), digestTree(s.root));
  writeFileSync(join(to, "a.txt"), "only the copy");
  assert.equal(readFileSync(join(s.root, "a.txt"), "utf8"), "A");
  symlinkSync(join(s.dir, "outside"), join(s.root, "j"), "junction");
  assert.throws(() => copyTree(s.root, join(s.dir, "copy2")), { code: "WORKSPACE_REFUSED" });
  assert.equal(existsSync(join(s.dir, "copy2", "j", "o.txt")), false);
  s.cleanup();
});

// The forms that read off the event loop must give what the forms that read in one piece give: a review's fingerprint is
// taken with one and could be compared with the other.
test("off the event loop, the inspection, the fingerprint, the hashes and the copy come out the same", async () => {
  const s = setup();
  // More than are read or asked about at once, at several depths, with sizes around the read buffer and names that sort
  // between a folder and its contents.
  for (const folder of ["src/deep/er", "src-2", "z"]) {
    mkdirSync(join(s.root, folder), { recursive: true });
    for (let i = 0; i < 23; i++) writeFileSync(join(s.root, folder, `f${i}`), `${folder} ${i}`);
  }
  writeFileSync(join(s.root, "src", "large"), Buffer.alloc((1 << 20) * 2 + 5, 7));
  writeFileSync(join(s.root, "src", "empty"), "");
  const wide = { maxFiles: 500, maxBytes: 8 << 20, maxDepth: 8 };
  assert.equal(await digestTreeAsync(s.root), digestTree(s.root));
  assert.deepEqual(await inspectTreeAsync(s.root, wide), []);
  for (const tight of [limits, { ...wide, maxBytes: 100 }, { ...wide, maxDepth: 1 }]) {
    assert.deepEqual(await inspectTreeAsync(s.root, tight), inspectTree(s.root, tight));
  }
  const hashes = await fileHashesAsync(s.root);
  assert.deepEqual([...hashes.keys()].sort(), listTree(s.root));
  assert.equal(hashes.get("src/b.js"), createHash("sha256").update("B").digest("hex"));
  const to = join(s.dir, "copy");
  await copyTreeAsync(s.root, to);
  assert.equal(digestTree(to), digestTree(s.root));
  symlinkSync(join(s.dir, "outside"), join(s.root, "zz"), "junction");
  await assert.rejects(copyTreeAsync(s.root, join(s.dir, "copy2")), { code: "WORKSPACE_REFUSED" });
  assert.equal(existsSync(join(s.dir, "copy2", "zz", "o.txt")), false);
  assert.equal(await digestTreeAsync(s.root), digestTree(s.root), "a link is fingerprinted alike too");
  await assert.rejects(digestTreeAsync(s.root, AbortSignal.abort()), { name: "AbortError" });
  s.cleanup();
});

// Review A recheck, A-F6: writing a change out could stop partway, on a file another program holds.
test("changes that cannot all be written are taken back, removed, added and replaced files and folders alike", { skip: process.platform !== "win32" && "Windows file sharing" }, async () => {
  const t = tempDir("ws-");
  try {
    const from = join(t.dir, "from"), to = join(t.dir, "to");
    const put = (root: string, rel: string, text: string): void => { mkdirSync(join(root, rel, ".."), { recursive: true }); writeFileSync(join(root, rel), text); };
    put(to, "d/inside.txt", "was in a folder");
    put(to, "gone/removed.txt", "was to be removed");
    put(to, "z.txt", "was z");
    const before = await fileHashesAsync(to);
    put(from, "d", "now a file");
    put(from, "added/new.txt", "now added");
    put(from, "z.txt", "now z");
    const changes = await planChanges(before, from, to);
    assert.deepEqual(changes.conflicts, []);
    const held = openSync(join(to, "z.txt"), constants.O_RDONLY | 0x10000000); // readable, not writable, meanwhile
    try {
      assert.throws(() => changes.apply(), (e) => e instanceof PartlyWritten && e.code === "EBUSY" && e.left.length === 0);
    } finally { closeSync(held); }
    assert.deepEqual(await fileHashesAsync(to), before);
    assert.equal(existsSync(join(to, "added", "new.txt")), false);
  } finally { t.cleanup(); }
});
