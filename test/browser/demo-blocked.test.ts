// The demonstration (demo/local-execution.ts) needs a browser NEXUS may start. Without one it says it is blocked and does
// nothing: it does not fail halfway, and it does not remove what an earlier run left. With a browser it is not run here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

test("with no browser to start, the demonstration says it is blocked, before doing anything", { timeout: 90_000 }, () => {
  const root = join(import.meta.dirname, "..", "..");
  const earlier = join(root, "var", "exec-demo");
  const marker = join(earlier, "left-by-an-earlier-run.txt");
  const had = existsSync(earlier);
  mkdirSync(earlier, { recursive: true });
  writeFileSync(marker, "x");
  try {
    // A backend that names no browser: whatever this computer has, none is selected.
    const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--disable-sigusr1", join(root, "demo", "local-execution.ts")],
      { cwd: root, env: { ...process.env, NEXUS_BROWSER_BACKEND: "none-for-this-test" }, encoding: "utf8", timeout: 60_000, windowsHide: true });
    assert.equal(run.status, 2, run.stdout.slice(-2000) + run.stderr.slice(-2000));
    assert.match(run.stderr, /^BLOCKED: .*browser/);
    assert.match(run.stderr, /NEXUS_BROWSER_BACKEND/);
    assert.equal(run.stdout, "");
    assert.ok(existsSync(marker), "nothing is removed");
  } finally {
    rmSync(marker, { force: true });
    if (!had && existsSync(earlier) && readdirSync(earlier).length === 0) rmSync(earlier, { recursive: true });
  }
});
