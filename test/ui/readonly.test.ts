// Read-only listing helpers added for the operational UI. They must not change any state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rig } from "../../testkit/rig.ts";
import { SYNTHETIC_OWNER } from "../../testkit/synthetic.ts";
import { count } from "../../testkit/helpers.ts";
import { listAssignments } from "../../src/assignments.ts";

test("registry.listProjects lists every registered project in registration order", () => {
  const r = rig();
  r.engine.registerProject({ id: "P-2", name: "Second", workspaceRoot: "C:/synthetic/second" });
  const list = r.engine.registry.listProjects();
  assert.deepEqual(list.map((p) => p.id), ["P-1", "P-2"]);
  assert.equal(list[1]!.name, "Second");
});

test("listAssignments and engine.listAssignments list a project's assignments in creation order, scoped to the project", () => {
  const r = rig();
  r.engine.registerProject({ id: "P-2", name: "Second", workspaceRoot: "C:/synthetic/second" });
  r.engine.freezeRequirements("P-2", [{ id: "R-1", text: "x" }]);
  const a1 = r.create("one");
  const a2 = r.create("two");
  r.engine.createAssignment("P-2", { title: "other project", agents: { architect: "arch-sim", implementer: "impl-sim", reviewer: "rev-sim" } });
  assert.deepEqual(r.engine.listAssignments("P-1").map((a) => a.id), [a1.id, a2.id]);
  assert.deepEqual(listAssignments(r.db, "P-1").map((a) => a.title), ["one", "two"]);
  assert.equal(r.engine.listAssignments("P-2").length, 1);
  assert.deepEqual(r.engine.listAssignments("nope"), []);
});

test("agentKinds reports every registered adapter with its role and kind", () => {
  const r = rig();
  const kinds = r.engine.agentKinds();
  assert.deepEqual(kinds.map((k) => [k.agentId, k.role, k.kind]).sort(), [["arch-sim", "architect", "simulated"], ["impl-sim", "implementer", "simulated"], ["rev-sim", "reviewer", "simulated"]]);
});

test("haltInfo is null until a halt is recorded, then carries the persisted reason", () => {
  const r = rig();
  assert.equal(r.engine.haltInfo(), null);
  r.create();
  r.engine.halt(SYNTHETIC_OWNER, "because");
  const info = r.engine.haltInfo();
  assert.equal(info?.reason, "because");
  assert.equal(info?.by, "synthetic-owner");
  r.engine.clearHalt(SYNTHETIC_OWNER);
  assert.equal(r.engine.haltInfo(), null);
});

test("the read-only helpers write nothing", () => {
  const r = rig();
  r.create();
  const tables = ["transitions", "decision_log", "security_events", "agent_runs", "meta", "assignments"];
  const before = tables.map((t) => count(r.db, `SELECT count(*) c FROM ${t}`));
  r.engine.registry.listProjects(); r.engine.listAssignments("P-1"); r.engine.agentKinds(); r.engine.haltInfo();
  assert.deepEqual(tables.map((t) => count(r.db, `SELECT count(*) c FROM ${t}`)), before);
});
