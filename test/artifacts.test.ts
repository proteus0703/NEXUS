// Generated verification files (from NEXUS-L02): what NEXUS may remove, and what it must leave. Temporary folders only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { artifactFolder, declaredOutputs, removeArtifacts, snapshotFolders, verificationArtifacts } from "../src/runner/artifacts.ts";
import { tempDir } from "../testkit/tmp.ts";

const made: Array<() => void> = [];
after(() => made.forEach((c) => c()));
const folder = () => { const t = tempDir("art-"); made.push(t.cleanup); return t.dir; };
const put = (root: string, path: string, text = path) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); };
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

test("an artifact folder is a plain folder inside the project, never the project, git or a way out of it", () => {
  assert.equal(artifactFolder("var\\jobhost\\"), "var/jobhost");
  assert.equal(artifactFolder(" coverage/ "), "coverage");
  for (const bad of ["", ".", "/", "..", "var/../src", "../x", "C:\\temp", "/etc", ".git", "var/.git/x", "a/*", 7]) assert.throws(() => artifactFolder(bad), JSON.stringify(bad));
});

test("new files of a run in an allowed folder are removed, with their digests, and the folders the run made", () => {
  const root = folder();
  put(root, "src/a.js");
  const before = snapshotFolders(root, ["var/jobhost"]);
  put(root, "var/jobhost/abc/jobhost.exe", "binary");
  const done = removeArtifacts(root, ["var/jobhost/abc/jobhost.exe"].map((path) => ({ path })), { folders: ["var/jobhost"], before });
  assert.deepEqual(done.removed, [{ path: "var/jobhost/abc/jobhost.exe", sha256: sha("binary"), bytes: 6 }]);
  assert.deepEqual(done.kept, []);
  assert.equal(existsSync(join(root, "var")), false, "what was not there before the run is not there after");
  assert.equal(readFileSync(join(root, "src/a.js"), "utf8"), "src/a.js");
});

test("what was there before, lies elsewhere, has changed since or is reached through a link is left", () => {
  const root = folder(), elsewhere = folder();
  put(root, "var/keep.txt");
  const before = snapshotFolders(root, ["var"]);
  put(root, "var/keep.txt", "changed");
  put(root, "src/new.js");
  put(root, "var/moved.bin", "now");
  put(elsewhere, "precious.txt");
  symlinkSync(elsewhere, join(root, "var", "link"), "junction");
  const done = removeArtifacts(root, [
    { path: "var/keep.txt" }, { path: "src/new.js" }, { path: "var/moved.bin", sha256: sha("then") },
    { path: "var/link/precious.txt" }, { path: "var/../src/new.js" }, { path: "var/gone.bin" },
  ], { folders: ["var"], before });
  assert.deepEqual(done.removed, []);
  assert.equal(done.kept.length, 6);
  assert.ok(done.kept.every((k) => k.why.length > 0));
  assert.ok(existsSync(join(elsewhere, "precious.txt")));
  assert.equal(readFileSync(join(root, "var/keep.txt"), "utf8"), "changed");
});

test("a command shows it wrote a file by redirecting into it or naming it as output; mentioning it shows nothing", () => {
  const root = folder();
  assert.deepEqual(declaredOutputs(`node x.js > var/a.log 2>&1; build --out var/b.bin && gen --output="var/c d.txt" | tee -a var/e.log >> ${join(root, "var", "f.log")}`, root), ["var/a.log", "var/b.bin", "var/c d.txt", "var/e.log", "var/f.log"]);
  for (const only of ["cat var/a.log", "ls -o var/a.log", "node --test var/a.test.js", "echo 'x > var/a.log'", "cd var && node x > a.log", "node x > ../out.log", "rm var/a.log"]) assert.deepEqual(declaredOutputs(only, root), [], only);
});

test("only what a command said it wrote, in an allowed folder, outside the plan and not written by a file tool, counts as generated", () => {
  const o = { folders: ["var"], allowed: (p: string) => p.startsWith("src/"), declared: new Set(["var/x.exe", "var/note.md", "other/y", "src/a.js"]), written: new Set(["var/note.md"]) };
  assert.deepEqual(verificationArtifacts(["src/a.js", "var/x.exe", "var/note.md", "other/y", "var/unsaid"], o), ["var/x.exe"]);
  assert.deepEqual(verificationArtifacts(["var/x.exe"], { ...o, folders: [] }), [], "no folder is allowed by default");
});

test("a parent folder swapped for a link between the check and the deletion deletes nothing", () => {
  const root = folder(), elsewhere = folder();
  put(root, "var/sub/a.bin", "same");
  put(elsewhere, "a.bin", "same");
  let swapped = true;
  const done = removeArtifacts(root, [{ path: "var/sub/a.bin" }], {
    beforeDelete: () => {
      // Where the operating system refuses to move a folder with an open file, there is nothing to swap.
      try { renameSync(join(root, "var", "sub"), join(root, "var", "moved")); symlinkSync(elsewhere, join(root, "var", "sub"), "junction"); } catch { swapped = false; }
    },
  });
  assert.ok(existsSync(join(elsewhere, "a.bin")), "a file outside the project is not touched");
  if (swapped) { assert.deepEqual(done.removed, []); assert.match(done.kept[0]!.why, /changed while/); }
  else assert.equal(done.removed.length, 1);
});

test("another file put in its place between the check and the deletion is left", () => {
  const root = folder();
  put(root, "var/a.bin", "same");
  const done = removeArtifacts(root, [{ path: "var/a.bin" }], { beforeDelete: () => { renameSync(join(root, "var", "a.bin"), join(root, "var", "old.bin")); put(root, "var/a.bin", "same"); } });
  assert.deepEqual(done.removed, []);
  assert.match(done.kept[0]!.why, /changed while/);
  assert.ok(existsSync(join(root, "var", "a.bin")));
});
