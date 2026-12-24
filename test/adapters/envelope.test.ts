// Offline: the CLI envelope carries completed / blocked / failed outcomes; the document inside is never touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { interpretStructuredOutput, ENVELOPE_SCHEMA } from "../../src/adapters/claude-code/envelope.ts";
import { syntheticReport } from "../../testkit/adapters/requests.ts";

const env = (over: Record<string, unknown>) => ({ schema: ENVELOPE_SCHEMA, ...over });

test("a completed envelope hands over the inner document unmodified (same reference)", () => {
  const output = syntheticReport();
  const r = interpretStructuredOutput(env({ outcome: "completed", output }));
  assert.equal(r.kind, "completed");
  assert.ok(r.kind === "completed" && r.output === output);
});

test("blocked and failed envelopes need a reason and carry no document", () => {
  assert.deepEqual(interpretStructuredOutput(env({ outcome: "blocked", reason: "needs a decision" })), { kind: "blocked", reason: "needs a decision" });
  assert.deepEqual(interpretStructuredOutput(env({ outcome: "failed", reason: "cannot compile" })), { kind: "failed", reason: "cannot compile" });
  for (const bad of [{ outcome: "blocked" }, { outcome: "failed", reason: "" }, { outcome: "failed", reason: "x".repeat(501) }, { outcome: "blocked", reason: "r", output: {} }, { outcome: "failed", reason: 3 }]) {
    assert.equal(interpretStructuredOutput(env(bad)).kind, "invalid-envelope", JSON.stringify(bad).slice(0, 50));
  }
});

test("an invalid envelope, extra keys or approval-like keys are passed through RAW for the engine to reject", () => {
  for (const raw of [env({ outcome: "completed" }), env({ outcome: "completed", output: syntheticReport(), approved: true }), env({ outcome: "done", output: {} }), env({ outcome: "completed", output: syntheticReport(), extra: 1 })]) {
    const r = interpretStructuredOutput(raw);
    assert.ok(r.kind === "invalid-envelope" && r.raw === raw);
  }
});

test("anything that is not an envelope is passed through raw, never repaired", () => {
  for (const raw of [syntheticReport(), { schema: "nexus.implementation-report/1" }, "text", 3, null, [], { verdict: "approve" }]) {
    const r = interpretStructuredOutput(raw);
    assert.ok(r.kind === "not-envelope" && r.raw === raw);
  }
});
