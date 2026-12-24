// Path and identifier validation of the execution layer. Pure checks plus a few real directories and junctions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { relPath, safeId, resolveInside, isWithin } from "../../src/execution/paths.ts";
import { tempDir } from "../../testkit/tmp.ts";

test("ordinary relative paths are accepted and normalised to forward slashes", () => {
  assert.equal(relPath("a.txt"), "a.txt");
  assert.equal(relPath("src\\lib/a.test.ts"), "src/lib/a.test.ts");
  assert.equal(relPath(".gitignore"), ".gitignore");
  assert.equal(relPath(".github/x~y.md"), ".github/x~y.md");
  assert.equal(relPath("console.log.txt"), "console.log.txt");
});

test("anything that could name something outside the root, or something else than it says, is refused", () => {
  const bad = [
    "", "/a", "\\a", "C:\\a", "c:a", "\\\\server\\share\\a", "//server/a", "\\\\?\\C:\\a",
    "..", "../a", "a/../../b", "a/..", ".", "a/./b", "a//b", "a/",
    "a.txt:stream", "a::$DATA", "a.txt.", "a.txt ", "dir./a", "dir /a", "...",
    "PROGRA~1/x", "LONGFI~1.TXT", "a/GIT~1/config",
    "CON", "nul.txt", "a/PRN", "com1", "LPT9.log", "aux .txt", "CONIN$",
    "a\0b", "a\nb", "a\u007fb", "a\tb",
    ".git", ".git/config", "a/.GIT/x", "a/.Git",
    "a*b", "a?b", "a|b", "a<b", "a>b", 'a"b',
    "x".repeat(300), `${"d/".repeat(600)}f`,
  ];
  for (const p of bad) assert.throws(() => relPath(p), { code: "PATH_REFUSED" }, JSON.stringify(p));
  for (const p of [undefined, null, 7, {}]) assert.throws(() => relPath(p), { code: "PATH_REFUSED" });
});

test("identifiers used as folder names are limited to a plain alphabet", () => {
  for (const id of ["P-1a2b", "DEMO-2", "RUN-0f3", "a_b"]) assert.equal(safeId(id, "id"), id);
  for (const id of ["", "a/b", "..", "a.b", "-x", "con", "NUL", "a b", "x".repeat(65), 5]) {
    assert.throws(() => safeId(id, "id"), { code: "PATH_REFUSED" }, JSON.stringify(id));
  }
});

test("isWithin means strictly inside, and is not fooled by a shared prefix", () => {
  const base = join("E:\\", "r", "alpha");
  assert.equal(isWithin(base, join(base, "a")), true);
  assert.equal(isWithin(base, base), false);
  assert.equal(isWithin(base, `${base}2`), false);
  assert.equal(isWithin(base, join(base, "..", "beta")), false);
});

test("resolveInside refuses to pass through a junction, whether it points outside or inside", () => {
  const t = tempDir("paths-");
  try {
    const root = join(t.dir, "root");
    mkdirSync(join(root, "real"), { recursive: true });
    mkdirSync(join(t.dir, "outside"));
    writeFileSync(join(t.dir, "outside", "s.txt"), "s");
    symlinkSync(join(t.dir, "outside"), join(root, "out"), "junction");
    symlinkSync(join(root, "real"), join(root, "in"), "junction");
    assert.equal(resolveInside(root, "real/new/file.txt"), join(root, "real", "new", "file.txt"));
    for (const p of ["out/s.txt", "out", "in/x", "out/new/file"]) {
      assert.throws(() => resolveInside(root, p), { code: "PATH_REFUSED" }, p);
    }
  } finally { t.cleanup(); }
});

test("resolveInside refuses a root that is itself a junction and a file used as a folder", () => {
  const t = tempDir("paths-");
  try {
    mkdirSync(join(t.dir, "real"));
    writeFileSync(join(t.dir, "real", "f"), "f");
    symlinkSync(join(t.dir, "real"), join(t.dir, "alias"), "junction");
    assert.throws(() => resolveInside(join(t.dir, "alias"), "a"), { code: "PATH_REFUSED" });
    assert.throws(() => resolveInside(join(t.dir, "real"), "f/child"), { code: "PATH_REFUSED" });
  } finally { t.cleanup(); }
});
