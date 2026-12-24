// SYNTHETIC: what the product relies on from the runner. Taking an approval back stops a run in flight, and looking at
// readiness does not make the record grow. The provider is NEXUS's own stand-in program; no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CONNECTION, nexusWorld, P } from "../../testkit/provider/world.ts";
import { answer, SYNTHETIC_OWNER } from "../../testkit/rig.ts";

test("taking back the last approval stops a run in flight, and the record says why", async () => {
  const w = await nexusWorld();
  try {
    const first = await w.approve();
    const second = await w.approve();
    const a = w.create();
    w.engine.start(P, a.id);
    await w.engine.runToWait(P, a.id);
    answer(w.engine, P, a.id);
    w.scenarios.implementer = "hang";
    const step = w.engine.step(P, a.id);
    await w.providerRunning();
    const run = w.store.runs().at(-1)!;

    // Another approval of the same configuration still holds, so the run goes on.
    w.connections.revoke(SYNTHETIC_OWNER, CONNECTION, first, "one of two");
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(w.store.run(run.runId)!.status, "running");

    w.connections.revoke(SYNTHETIC_OWNER, CONNECTION, second, "changed my mind");
    const result = await step;
    assert.equal(result.assignment.state, "BLOCKED", result.assignment.blockReason ?? "");
    const after = w.store.run(run.runId)!;
    assert.deepEqual([after.status, after.code], ["cancelled", "APPROVAL_REVOKED"]);
    // A program not yet ended may still ask once more; it is refused, and that is recorded after the revocation.
    const events = w.store.tokenEvents(run.runId).map((e) => e.type);
    assert.ok(events.includes("revoked"), "the run's token is no longer good");
    assert.ok(events.slice(events.indexOf("revoked") + 1).every((type) => type === "refused"), events.join(" "));
    assert.ok(!w.supervisor.list().some((p) => p.kind === "tool"), "the provider process is gone");
    assert.match(result.assignment.blockReason ?? "", /APPROVAL_REVOKED/);
  } finally { await w.cleanup(); }
});

test("looking at readiness many times leaves one record check, not one for each look", async () => {
  const w = await nexusWorld();
  try {
    for (let i = 0; i < 5; i++) assert.equal(w.connections.explain(CONNECTION).steps.find((s) => s.gate === "records")!.passed, true);
    const db = new DatabaseSync(join(w.dir, "providers.db"), { readOnly: true });
    try { assert.equal((db.prepare("SELECT count(*) c FROM checks").get() as { c: number }).c, 1); }
    finally { db.close(); }
  } finally { await w.cleanup(); }
});
