// NEXUS-09C: cleanup of disposable folders where removing a read-only file is refused, as the independent reviewer saw
// with git's objects. The refusal is simulated; the files are real.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, lstatSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeFolder } from "../src/cleanup.ts";
import { removeDisposable, tempDir } from "../testkit/tmp.ts";

/** Refuses, as a restricted account does, while any of `files` that is still there is read-only. */
const refusing = (files: string[]) => (dir: string, attempts?: number): void => {
  for (const path of files) {
    const found = lstatSync(path, { throwIfNoEntry: false });
    if (found && (found.mode & 0o200) === 0) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM", path });
  }
  removeFolder(dir, attempts);
};

test("read-only files that block a disposable folder's removal are made writable and removed", () => {
  const t = tempDir("cleanup-ro-");
  const files = ["a", "b"].map((name) => join(t.dir, name));
  for (const file of files) { writeFileSync(file, "x"); chmodSync(file, 0o400); }
  removeDisposable(t.dir, refusing(files));
  assert.equal(existsSync(t.dir), false);
});

test("a read-only file with a second name outside the folder is left as it is, and the refusal is thrown", () => {
  const t = tempDir("cleanup-link-");
  const outside = tempDir("cleanup-outside-");
  const file = join(outside.dir, "kept"), link = join(t.dir, "name");
  try {
    writeFileSync(file, "x");
    linkSync(file, link);
    chmodSync(file, 0o400);
    assert.throws(() => removeDisposable(t.dir, refusing([link])), /EPERM/);
    assert.equal(lstatSync(file).mode & 0o200, 0, "still read-only");
  } finally {
    chmodSync(file, 0o600);
    rmSync(link, { force: true });
    t.cleanup(); outside.cleanup();
  }
});

test("any other failure is thrown as it is", () => {
  const t = tempDir("cleanup-other-");
  try {
    assert.throws(() => removeDisposable(t.dir, () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); }), /EIO/);
  } finally { t.cleanup(); }
});
