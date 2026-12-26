// Which controls the toolbar offers (NEXUS-04B §2): one assignment action at a time, project and global levels kept apart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assignmentPrimary, modelFor, projectActions } from "../../ui/public/controls.js";
import type { Controls } from "../../src/ui/model.ts";

const none: Controls = { start: false, step: false, run: false, pause: false, resume: false, halt: false, clearHalt: false, recover: false, approve: false, reject: false, confirm: false, abandon: false, notes: [] };
const state = (over: Partial<Parameters<typeof assignmentPrimary>[0]> = {}, controls: Partial<Controls> = {}) =>
  assignmentPrimary({ hasProject: true, hasAssignment: true, archived: false, pendingDecision: null, controls: { ...none, ...controls }, ...over });

test("exactly one primary action follows from where the assignment stands", () => {
  assert.equal(state({ hasProject: false }), null);
  assert.equal(state({ hasAssignment: false, controls: null }), "new");
  assert.equal(state({ hasAssignment: false, controls: null, archived: true }), null);
  assert.equal(state({}, { start: true }), "start");
  assert.equal(state({}, { run: true }), "run");
  assert.equal(state({}, { recover: true, run: true }), "recover");
  assert.equal(state({}, { resume: true }), "resume");
  assert.equal(state({ pendingDecision: "approve_requirements" }, { approve: true }), "review");
  assert.equal(state({ pendingDecision: "approve_requirements" }, { resume: true }), "resume", "a paused assignment's decision is refused until it resumes");
  assert.equal(state({ pendingDecision: "acknowledge_interrupted_run" }, { resume: true }), "review", "resuming needs the acknowledgement first");
  assert.equal(state({}, {}), null);
  assert.equal(state({ controls: null }), null, "while the assignment is still loading");
});

const project = (over: Record<string, unknown> = {}) => ({ archived: false, paused: null, halt: null, assignments: [{ state: "IMPLEMENTATION", running: false, pendingDecision: null }], ...over });
const shown = (a: ReturnType<typeof projectActions>) => Object.entries(a).filter(([, v]) => v.shown).map(([k, v]) => (v.disabled ? `${k}(disabled)` : k)).sort();

test("project actions follow the project's own pause and halt, and a global halt holds them", () => {
  assert.deepEqual(shown(projectActions(project(), false)), ["continue", "halt", "pause", "settings"]);
  assert.deepEqual(shown(projectActions(project({ assignments: [{ state: "ACCEPTED", running: false, pendingDecision: null }] }), false)), ["halt", "pause", "settings"]);
  assert.deepEqual(shown(projectActions(project({ assignments: [{ state: "IMPLEMENTATION", running: true, pendingDecision: null }] }), false)), ["halt", "pause", "settings"]);
  assert.deepEqual(shown(projectActions(project({ paused: { at: "t", scope: "project" } }), false)), ["halt", "resume", "settings"]);
  assert.deepEqual(shown(projectActions(project({ halt: { reason: "r", by: "o", at: "t" } }), false)), ["clear", "settings"]);
  assert.deepEqual(shown(projectActions(project({ paused: { at: "t", scope: "project" } }), true)), ["resume(disabled)", "settings"]);
  assert.deepEqual(shown(projectActions(project({ halt: { reason: "r", by: "o", at: "t" } }), true)), ["clear(disabled)", "settings"]);
  assert.deepEqual(shown(projectActions(project({ archived: true }), false)), ["halt", "settings"]);
  assert.deepEqual(shown(projectActions(undefined, false)), []);
});

test("an assignment's record is used only while that assignment is the one selected", () => {
  const model = { panels: { control: { assignment: { projectId: "P", id: "A-1" } } } };
  assert.equal(modelFor(model, { projectId: "P", assignmentId: "A-1" }), model);
  assert.equal(modelFor(model, { projectId: "Q", assignmentId: "A-1" }), null, "another project's A-1");
  assert.equal(modelFor(model, { projectId: "P", assignmentId: "A-2" }), null);
  assert.equal(modelFor(model, null), null);
  assert.equal(modelFor(null, { projectId: "P", assignmentId: "A-1" }), null);
});
