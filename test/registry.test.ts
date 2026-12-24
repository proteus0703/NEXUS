import { test } from "node:test";
import assert from "node:assert/strict";
import { codeOf, hostile } from "../testkit/helpers.ts";
import { openDb } from "../src/db.ts";
import { ProjectRegistry, isInsideBoundary, DEFAULT_CONFIG, type ProjectConfig } from "../src/registry.ts";
import { digestOf } from "../src/digest.ts";

const clock = () => "2026-12-17T10:00:00.000Z";
const setup = () => { const db = openDb(":memory:"); return { db, reg: new ProjectRegistry(db, clock) }; };
const REQS = [{ id: "R-1", text: "greets" }, { id: "R-2", text: "exits 0" }];

test("registering a project stores identity, root and defaulted config", () => {
  const { reg } = setup();
  const p = reg.registerProject({ id: "P-1", name: "One", workspaceRoot: "C:/synthetic/p1" });
  assert.equal(p.id, "P-1");
  assert.deepEqual(p.config, DEFAULT_CONFIG);
  assert.deepEqual(reg.getProject("P-1"), p);
  assert.equal(reg.getProject("nope"), null);
});

test("project-specific config overrides defaults and is validated", () => {
  const { reg } = setup();
  const p = reg.registerProject({ id: "P-1", name: "One", workspaceRoot: "C:/s/p1", config: { maxCorrectionCycles: 1, maxAgentRuns: 7 } });
  assert.equal(p.config.maxCorrectionCycles, 1);
  assert.equal(p.config.maxAgentRuns, 7);
  assert.equal(p.config.maxStepAttempts, DEFAULT_CONFIG.maxStepAttempts);
  for (const bad of [{ maxCorrectionCycles: -1 }, { maxAgentRuns: 0 }, { maxTurnsPerRun: 1.5 }, { runTimeoutMs: 0 }, { unknownKey: 1 }]) {
    assert.throws(() => reg.registerProject({ id: "P-" + Math.random(), name: "x", workspaceRoot: "C:/s", config: hostile<Partial<ProjectConfig>>(bad) }), /INVALID_INPUT|config/, JSON.stringify(bad));
  }
});

test("duplicate and malformed project ids are rejected", () => {
  const { reg } = setup();
  reg.registerProject({ id: "P-1", name: "One", workspaceRoot: "C:/s/p1" });
  assert.throws(() => reg.registerProject({ id: "P-1", name: "Dup", workspaceRoot: "C:/s/x" }), (e: unknown) => codeOf(e) === "PROJECT_EXISTS");
  assert.throws(() => reg.registerProject({ id: "bad id!", name: "x", workspaceRoot: "C:/s" }), (e: unknown) => codeOf(e) === "INVALID_INPUT");
  assert.throws(() => reg.registerProject({ id: "P-2", name: "", workspaceRoot: "C:/s" }), (e: unknown) => codeOf(e) === "INVALID_INPUT");
});

test("two projects may not share overlapping workspace roots", () => {
  const { reg } = setup();
  reg.registerProject({ id: "P-1", name: "One", workspaceRoot: "C:/synthetic/p1" });
  assert.throws(() => reg.registerProject({ id: "P-2", name: "Two", workspaceRoot: "C:/synthetic/p1/sub" }), (e: unknown) => codeOf(e) === "WORKSPACE_OVERLAP");
  assert.throws(() => reg.registerProject({ id: "P-3", name: "Three", workspaceRoot: "C:/synthetic" }), (e: unknown) => codeOf(e) === "WORKSPACE_OVERLAP");
  assert.doesNotThrow(() => reg.registerProject({ id: "P-4", name: "Four", workspaceRoot: "C:/synthetic/p1x" }));
});

test("freezing requirements creates versioned, digested, immutable snapshots", () => {
  const { reg, db } = setup();
  reg.registerProject({ id: "P-1", name: "One", workspaceRoot: "C:/s/p1" });
  const s1 = reg.freezeRequirements("P-1", REQS);
  const s2 = reg.freezeRequirements("P-1", [...REQS, { id: "R-3", text: "logs" }]);
  assert.equal(s1.version, 1);
  assert.equal(s2.version, 2);
  assert.equal(s1.digest, digestOf({ projectId: "P-1", version: 1, requirements: REQS }));
  assert.notEqual(s1.digest, s2.digest);
  assert.deepEqual(reg.getSnapshot("P-1", s1.id)?.requirements, REQS);
  assert.equal(reg.latestSnapshot("P-1")?.id, s2.id);
  assert.throws(() => db.prepare("UPDATE requirement_snapshots SET requirements_json='[]'").run(), /append-only/);
});

test("requirement sets are validated", () => {
  const { reg } = setup();
  reg.registerProject({ id: "P-1", name: "One", workspaceRoot: "C:/s/p1" });
  assert.throws(() => reg.freezeRequirements("P-1", []), (e: unknown) => codeOf(e) === "INVALID_INPUT");
  assert.throws(() => reg.freezeRequirements("P-1", [{ id: "R-1", text: "a" }, { id: "R-1", text: "b" }]), (e: unknown) => codeOf(e) === "INVALID_INPUT");
  assert.throws(() => reg.freezeRequirements("P-1", [{ id: "bad id", text: "a" }]), (e: unknown) => codeOf(e) === "INVALID_INPUT");
  assert.throws(() => reg.freezeRequirements("P-1", [{ id: "R-1", text: "" }]), (e: unknown) => codeOf(e) === "INVALID_INPUT");
  assert.throws(() => reg.freezeRequirements("NOPE", REQS), (e: unknown) => codeOf(e) === "PROJECT_NOT_FOUND");
});

test("identical requirements in different projects get different digests", () => {
  const { reg } = setup();
  reg.registerProject({ id: "P-1", name: "One", workspaceRoot: "C:/s/p1" });
  reg.registerProject({ id: "P-2", name: "Two", workspaceRoot: "C:/s/p2" });
  assert.notEqual(reg.freezeRequirements("P-1", REQS).digest, reg.freezeRequirements("P-2", REQS).digest);
});

test("snapshots are only visible inside their own project", () => {
  const { reg } = setup();
  reg.registerProject({ id: "P-1", name: "One", workspaceRoot: "C:/s/p1" });
  reg.registerProject({ id: "P-2", name: "Two", workspaceRoot: "C:/s/p2" });
  const s = reg.freezeRequirements("P-1", REQS);
  assert.equal(reg.getSnapshot("P-2", s.id), null);
  assert.equal(reg.latestSnapshot("P-2"), null);
});

test("returned snapshots are detached copies", () => {
  const { reg } = setup();
  reg.registerProject({ id: "P-1", name: "One", workspaceRoot: "C:/s/p1" });
  const s = reg.freezeRequirements("P-1", REQS);
  const first = s.requirements[0];
  assert.ok(first);
  first.text = "tampered";
  assert.equal(reg.getSnapshot("P-1", s.id)?.requirements[0]?.text, "greets");
});

test("boundary check accepts only paths inside the workspace root", () => {
  const root = "C:/synthetic/p1";
  for (const ok of ["src/a.ts", "./src/a.ts", "src/../src/a.ts", "C:/synthetic/p1/src/a.ts", "C:\\synthetic\\p1\\src\\a.ts", "c:/SYNTHETIC/p1/x"]) {
    assert.equal(isInsideBoundary(root, ok), true, ok);
  }
  for (const bad of ["../p2/a.ts", "src/../../p2/a.ts", "C:/synthetic/p1x/a.ts", "C:/synthetic/p2/a.ts", "D:/synthetic/p1/a.ts",
    "..\\p2\\a.ts", "\\\\server\\share\\a", "src/a\0.ts", "", "   ", "C:/synthetic/p1/../p2/a.ts"]) {
    assert.equal(isInsideBoundary(root, bad), false, JSON.stringify(bad));
  }
});

test("isInsideWorkspace is evaluated against the named project only", () => {
  const { reg } = setup();
  reg.registerProject({ id: "P-1", name: "One", workspaceRoot: "C:/s/p1" });
  reg.registerProject({ id: "P-2", name: "Two", workspaceRoot: "C:/s/p2" });
  assert.equal(reg.isInsideWorkspace("P-1", "src/a.ts"), true);
  assert.equal(reg.isInsideWorkspace("P-1", "C:/s/p2/a.ts"), false);
  assert.equal(reg.isInsideWorkspace("P-2", "C:/s/p2/a.ts"), true);
  assert.throws(() => reg.isInsideWorkspace("NOPE", "a"), (e: unknown) => codeOf(e) === "PROJECT_NOT_FOUND");
});
