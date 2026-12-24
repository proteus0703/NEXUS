// The container backend as NEXUS offers it (NEXUS-07): listed with the others, built, and off.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Isolation, defaultBackends } from "../../../src/isolation/manager.ts";
import { ProcessSupervisor } from "../../../src/execution/process.ts";

test("the built container backend is the one listed, and without activation it is only awaiting approval", async () => {
  // A test run never carries an activation into a test (testkit/watchdog.ts).
  assert.equal(process.env.NEXUS_CONTAINER_BACKEND, undefined);
  assert.equal(process.env.NEXUS_CONTAINER_CONFIG, undefined);
  const isolation = new Isolation(new ProcessSupervisor(), defaultBackends());
  await isolation.prepare();
  const report = isolation.reports().find((r) => r.id === "container")!;
  assert.equal(report.state, "approval-required", report.detail);
  assert.equal(report.verified, false);
  assert.match(report.detail, /wslc is never started/);
});
