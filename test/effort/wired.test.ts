// NEXUS-10: the policy as the simulated team's runs use it, through the real engine hooks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/db.ts";
import { effortLine } from "../../ui/public/sheets.js";
import { effortHistory, effortSettings, grantEffort, runEffort, saveEffortSettings } from "../../src/effort/store.ts";
import { billingOf, configProblem, DEFAULT_TEAM, giveDefaultTeam, listConnections, readTeam, saveTeam } from "../../src/workspace/config.ts";
import { runConfigs, runHooks } from "../../src/workspace/limits.ts";

const info = (runId: string, over: { role?: "architect" | "implementer" | "reviewer"; texts?: string[]; cycle?: number } = {}) => ({
  runId, projectId: "P-1", assignmentId: "A-1", role: over.role ?? "implementer" as const, step: "IMPLEMENTATION" as const,
  task: { texts: over.texts ?? ["greet returns a greeting."], cycle: over.cycle ?? 0 },
});
const run = (db: ReturnType<typeof openDb>, i: ReturnType<typeof info>) => { runHooks(db).runPrepared!(i); return { record: runEffort(db, i.runId)!, config: runConfigs(db, [i.runId]).get(i.runId)! }; };

test("AUTO is the default for hosted models, and the run records what it chose and why", () => {
  const db = openDb(":memory:");
  giveDefaultTeam(db, "P-1");
  for (const role of ["architect", "implementer", "reviewer"] as const) assert.equal(DEFAULT_TEAM[role].effort, "automatic", role);
  assert.equal(configProblem(listConnections(db), DEFAULT_TEAM.implementer), null);
  const { record, config } = run(db, info("RUN-1"));
  assert.deepEqual([record.mode, record.status, record.applied, record.kind, record.via, record.observed], ["auto", "chosen", "medium", "coding", "simulated", null]);
  assert.equal(config.effort, "medium");
  assert.ok(record.rationale.length > 0);
});

test("a role moves up for security work and back down, and its configuration is not changed by it", () => {
  const db = openDb(":memory:");
  giveDefaultTeam(db, "P-1");
  const texts = [["Read and list the files."], ["Check the password handling."], ["Update the README documentation."]];
  assert.deepEqual(texts.map((t, i) => run(db, info(`RUN-${i}`, { texts: t })).config.effort), ["low", "high", "low"]);
  assert.equal(readTeam(db, "P-1").team.implementer.effort, "automatic");
  assert.equal(run(db, info("RUN-9")).config.modelId, DEFAULT_TEAM.implementer.modelId); // nor provider or model
});

test("a local role is left alone: nothing automatic, whatever the settings say", () => {
  const db = openDb(":memory:");
  giveDefaultTeam(db, "P-1");
  const local = { providerId: "ollama", connectionId: "ollama-local", modelId: "qwen-coder", effort: null };
  saveTeam(db, "P-1", { ...DEFAULT_TEAM, implementer: local });
  saveEffortSettings(db, "P-1", { economy: true, ceiling: "low" });
  const { record, config } = run(db, info("RUN-1", { texts: ["Check the password handling."] }));
  assert.deepEqual([record.mode, record.status, record.applied, record.economy, config.effort], ["local-exempt", "exempt", null, false, null]);
  // The hosted reviewer of the same project follows the hosted policy and the owner's ceiling.
  assert.deepEqual([run(db, info("RUN-2", { role: "reviewer", texts: ["Check the password handling."] })).record.applied], ["low"]);
});

test("owner settings and an approval for one assignment are used, and only for it", () => {
  const db = openDb(":memory:");
  giveDefaultTeam(db, "P-1");
  const exceptional = { texts: ["Check the password handling."], cycle: 2 };
  const step = (runId: string, assignmentId = "A-1") => { const i = { ...info(runId, exceptional), assignmentId, step: "CORRECTION" as const }; runHooks(db).runPrepared!(i); return runEffort(db, runId)!; };
  // Claude's listed settings have no xhigh: "max" stands above it and is never chosen by AUTO.
  assert.deepEqual([step("RUN-1").applied, step("RUN-2").awaitingApproval], ["high", "xhigh"]);
  grantEffort(db, "P-1", "A-1", "xhigh", { at: "2026-12-20T00:00:00.000Z", by: "owner", assurance: "synthetic" });
  const granted = step("RUN-3");
  assert.deepEqual([granted.awaitingApproval, granted.applied], [null, "high"]);
  assert.match(granted.rationale.join(" "), /xhigh is not offered/);
  assert.equal(step("RUN-4", "A-2").awaitingApproval, "xhigh");
  saveEffortSettings(db, "P-1", { approvalAbove: "medium" });
  assert.equal(effortSettings(db, "P-1").approvalAbove, "medium");
});

test("a run's effort record is written once", () => {
  const db = openDb(":memory:");
  giveDefaultTeam(db, "P-1");
  run(db, info("RUN-1"));
  assert.throws(() => runHooks(db).runPrepared!(info("RUN-1", { texts: ["Check the password."] }))); // as the run's configuration
  assert.equal(runEffort(db, "RUN-1")!.applied, "medium");
  assert.deepEqual(effortHistory(db, "P-1", 10), []); // history is of runs the engine knows
});

test("a team saved before with a provider's own automatic setting keeps that meaning (N10-6)", () => {
  const db = openDb(":memory:");
  saveTeam(db, "P-1", { ...DEFAULT_TEAM, implementer: { providerId: "openai", connectionId: "openai-personal", modelId: "codex", effort: "auto" } });
  const { record, config } = run(db, info("RUN-1", { texts: ["Check the password handling."] }));
  assert.deepEqual([record.mode, record.applied, config.effort], ["fixed", "auto", "auto"]);
});

test("a local entry pointed at another service is chargeable; a local one is not (N10-3)", () => {
  const db = openDb(":memory:");
  const config = { providerId: "ollama", connectionId: "ollama-home", modelId: "qwen-coder", effort: null };
  const at = (endpoint: string) => billingOf(listConnections(db).map((c) => (c.id === "ollama-home" ? { ...c, providerId: "ollama", fields: { ...c.fields, endpoint } } : c)).concat(
    listConnections(db).some((c) => c.id === "ollama-home") ? [] : [{ ...listConnections(db)[0]!, id: "ollama-home", providerId: "ollama", method: "local", fields: { endpoint } }]), config);
  assert.equal(at("https://api.paid-vendor.example/v1"), "unknown");
  for (const here of ["http://localhost:11434", "http://192.168.1.20:11434"]) assert.equal(at(here), "local", here);
});

test("a simulated run with a refused setting says it is a simulation and claims no admission", () => {
  const db = openDb(":memory:");
  // Refused: a provider's own automatic setting cannot be held to the project's ceiling.
  saveTeam(db, "P-1", { ...DEFAULT_TEAM, implementer: { providerId: "openai", connectionId: "openai-personal", modelId: "codex", effort: "auto" } });
  saveEffortSettings(db, "P-1", { ceiling: "medium" });
  const { record, config } = run(db, info("RUN-1"));
  assert.deepEqual([record.status, record.applied, record.via, record.observed, config.effort], ["refused", null, "simulated", null, null]);
  const line = effortLine({ ...record, runId: "RUN-1", assignmentId: "A-1", usage: null });
  assert.match(line, /no permitted setting, nothing sent/);
  assert.match(line, /Simulation only: no provider was asked or admitted, and no model was called\.$/);
  assert.match(effortLine({ ...record, via: "program", runId: "RUN-1", assignmentId: "A-1", usage: null }), /The provider program was not started\.$/);
});
