// The repository holds the whole product: a file that exists only on this computer is missing from every other copy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("no source file is kept out of the repository by an ignore rule", { skip: !existsSync(join(ROOT, ".git")) && "not a git checkout" }, () => {
  const listed = spawnSync("git", ["ls-files", "--others", "--ignored", "--exclude-standard", "--", "src", "test", "testkit", "ui", "native", "demo", "tools"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout.trim(), "");
});
