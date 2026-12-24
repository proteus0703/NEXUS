// NEXUS-05: a project's workspace can be chosen, but only while no work has been planned against the old one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rig } from "../testkit/rig.ts";

test("the workspace can be changed before any work is planned", () => {
  const r = rig();
  r.create();
  assert.equal(r.engine.setWorkspaceRoot(r.projectId, "C:/synthetic/elsewhere").workspaceRoot, "C:/synthetic/elsewhere");
  assert.equal(r.engine.registry.requireProject(r.projectId).workspaceRoot, "C:/synthetic/elsewhere");
});

test("it cannot be changed once an assignment has left the start", () => {
  const r = rig();
  const a = r.create();
  r.engine.start(r.projectId, a.id);
  assert.throws(() => r.engine.setWorkspaceRoot(r.projectId, "C:/synthetic/elsewhere"), { code: "WORKSPACE_IN_USE" });
});

test("it may not overlap another project's workspace, and must be a usable path", () => {
  const r = rig();
  r.engine.registerProject({ id: "P-2", name: "two", workspaceRoot: "C:/synthetic/two" });
  assert.throws(() => r.engine.setWorkspaceRoot(r.projectId, "C:/synthetic/two/inner"), { code: "WORKSPACE_OVERLAP" });
  assert.throws(() => r.engine.setWorkspaceRoot(r.projectId, "  "), { code: "INVALID_INPUT" });
  assert.throws(() => r.engine.setWorkspaceRoot("P-none", "C:/synthetic/x"), { code: "PROJECT_NOT_FOUND" });
});
