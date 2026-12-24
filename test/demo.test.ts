import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { runScenarios } from "../demo/scenarios.ts";
import { tempDir } from "../testkit/tmp.ts";

test("the demonstration runs all nine scenarios and each one verifies its own claims", async () => {
  const t = tempDir("demo");
  const results = await runScenarios(t.dir);
  assert.deepEqual(results.map((r) => r.id), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const r of results) {
    assert.equal(r.error, undefined, `scenario ${r.id}: ${r.error}`);
    assert.ok(r.checks.length >= 3, `scenario ${r.id} verifies several observable facts`);
    assert.ok(r.checks.every((c) => c.ok), `scenario ${r.id}: ${r.checks.filter((c) => !c.ok).map((c) => c.what).join("; ")}`);
  }
  t.cleanup();
});

test("npm run demo exits 0, labels itself simulated, and states what it does not prove", () => {
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "demo/run-demo.ts"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /SIMULATED/);
  assert.match(r.stdout, /SYNTHETIC OWNER/);
  assert.match(r.stdout, /not authentication|NOT authentication/i);
  assert.match(r.stdout, /9 of 9 scenarios passed/);
  assert.doesNotMatch(r.stdout, /N\d\d.*(complete|done)/i, "no requirement is claimed as complete");
  assert.doesNotMatch(r.stdout, /NEXUS-\d|\b[NLR]\d{1,2}\b/, "no number from an internal record is printed (review E, E-10)");
});
