// NEXUS-10: the effort a provider connection's run is given, with the synthetic stand-in only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { connectionEffort } from "../../src/effort/store.ts";
import { DEFAULT_EFFORT_SETTINGS } from "../../src/effort/policy.ts";
import { draftConnection } from "../../src/providers/catalogue.ts";

const draft = (effort?: string, modelId = "synthetic-model-2") => draftConnection({ id: "CONN-x", name: "x", providerId: "nexus-standin", modelId, tools: ["read_file"], ...(effort === undefined ? {} : { effort }) }).connection;
const decide = (connection: ReturnType<typeof draft>, text: string) => connectionEffort({ connection, role: "implementer", task: { step: "IMPLEMENTATION", texts: [text], cycle: 0 }, settings: DEFAULT_EFFORT_SETTINGS, grant: null });

test("a new connection that names no setting is automatic and says so", () => {
  assert.deepEqual(draft("auto"), draft());
  assert.deepEqual(draft("automatic"), draft());
  assert.equal(draft().effort, "automatic");
  assert.equal("effort" in draft(undefined, "synthetic-model-1"), false); // nothing to choose
  // One saved before without any setting has none, and is given none.
  const { effort: _none, ...earlier } = draft();
  assert.deepEqual([decide(earlier, "Check the password handling.").status, decide(earlier, "x").applied], ["unsupported", null]);
  assert.deepEqual([decide(draft(), "Check the password handling.").applied, decide(draft(), "Update the README documentation.").applied], ["high", "low"]);
  assert.equal(decide(draft("medium"), "Check the password handling.").applied, "medium"); // the owner's fixed setting
});

test("a model with no reasoning settings is given none, and that is said", () => {
  const none = decide(draft(undefined, "synthetic-model-1"), "Check the password handling.");
  assert.deepEqual([none.status, none.applied], ["unsupported", null]);
});

test("a connection that could be charged is never treated as local", () => {
  const paid = { adapterId: "claude-code", model: "claude-sonnet-5-5", effort: "automatic", billingAllowed: ["subscription" as const] };
  const check = (effort: string) => connectionEffort({ connection: { ...paid, effort }, role: "reviewer", task: { step: "CONNECTION_CHECK", texts: [], cycle: 0 }, settings: DEFAULT_EFFORT_SETTINGS, grant: null });
  // Never exempt: automatic effort is decided for it like for any hosted model (NEXUS-15), and a check is administrative work, so the least.
  assert.deepEqual([check("automatic").mode, check("automatic").status, check("automatic").applied], ["auto", "chosen", "low"]);
  assert.deepEqual([check("low").status, check("low").applied], ["chosen", "low"]);
});

test("editing a connection keeps its reasoning setting unless the owner names another", () => {
  const body = { id: "CONN-x", name: "x", providerId: "nexus-standin", modelId: "synthetic-model-2", tools: ["read_file" as const] };
  const saved = (effort?: string, previous?: string | null, modelId = "synthetic-model-2") => draftConnection({ ...body, modelId, ...(effort === undefined ? {} : { effort }) }, undefined, previous === undefined ? null : { model: "synthetic-model-2", ...(previous === null ? {} : { effort: previous }) }).connection.effort;
  for (const previous of [null, "high", "automatic"]) for (const unsaid of [undefined, ""]) assert.equal(saved(unsaid, previous), previous ?? undefined, String(previous));
  assert.equal(saved("automatic", null), "automatic");
  assert.equal(saved("low", "high"), "low");
  assert.equal(saved(undefined, "high", "synthetic-model-1"), undefined); // the model chosen takes no setting
  assert.equal(saved(undefined), "automatic"); // a new connection
});
