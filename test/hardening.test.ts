// Regression tests for defects reported by an independent review of the first complete prototype.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hasCode as code } from "../testkit/helpers.ts";
import { rig, answer, drive } from "../testkit/rig.ts";
import { SYNTHETIC_OWNER } from "../testkit/synthetic.ts";
import { codeOf, count, hostile } from "../testkit/helpers.ts";
import type { AgentResponse } from "../src/agents.ts";
import type { AgentBindings } from "../src/assignments.ts";
import { isInsideBoundary } from "../src/registry.ts";
import { validate } from "../src/schemas.ts";
import { openDb } from "../src/db.ts";
import { review as reviewFindings } from "../testkit/builders.ts";
import { AGENTS } from "../testkit/world.ts";


test("a pause survives halt and clear-halt: the assignment returns to PAUSED, not to a runnable state", async () => {
  const r = rig(); const a = r.create();
  r.engine.start(r.projectId, a.id);
  r.engine.pause(SYNTHETIC_OWNER, r.projectId, a.id);
  r.engine.halt(SYNTHETIC_OWNER, "x");
  r.engine.clearHalt(SYNTHETIC_OWNER);
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "PAUSED");
  assert.equal((await r.engine.step(r.projectId, a.id)).ran, false);
  assert.equal(r.architect.calls, 0);
  r.engine.resume(SYNTHETIC_OWNER, r.projectId, a.id);
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "ARCHITECTURE_ASSESSMENT");
});

test("a result is discarded when the owner paused and resumed (or halted and cleared) while the agent was running", async () => {
  for (const flip of ["pause-resume", "halt-clear"] as const) {
    const r = rig({ impl: { delayMs: 80 } }); const a = r.create();
    await drive(r, a.id, "REQUIREMENTS_APPROVAL");
    answer(r.engine, r.projectId, a.id);
    const running = r.engine.step(r.projectId, a.id);
    if (flip === "pause-resume") { r.engine.pause(SYNTHETIC_OWNER, r.projectId, a.id); r.engine.resume(SYNTHETIC_OWNER, r.projectId, a.id); }
    else { r.engine.halt(SYNTHETIC_OWNER, "x"); r.engine.clearHalt(SYNTHETIC_OWNER); }
    const out = await running;
    assert.equal(out.discarded, true, flip);
    assert.equal(r.engine.get(r.projectId, a.id)!.state, "IMPLEMENTATION", flip);
    assert.equal(count(r.db, "SELECT count(*) c FROM candidates"), 0, flip);
  }
});

test("boundary: backslash traversal, UNC roots, drive-less absolute paths and dot-space segments", () => {
  const no: Array<[string, string]> = [
    ["\\\\srv\\share\\ws", "src\\..\\..\\..\\evil"],
    ["ws", "..\\..\\evil"],
    ["/srv/ws", "..\\evil"],
    ["E:\\ws", "\\ws\\src\\x"],
    ["E:\\ws", "/ws/src/x"],
    ["C:/ws", "src\\.. \\..\\x"],
    ["C:/ws", "src/.. /../x"],
    ["C:/ws", "src/foo./../../x"],
    ["\\\\srv\\share\\ws", "\\\\srv\\share\\other\\x"],
    ["\\\\srv\\share\\ws", "\\\\other\\share\\ws\\x"],
  ];
  for (const [root, p] of no) assert.equal(isInsideBoundary(root, p), false, `${root} | ${p}`);
  const yes: Array<[string, string]> = [
    ["\\\\srv\\share\\ws", "\\\\srv\\share\\ws\\src\\x.ts"], ["\\\\srv\\share\\ws", "src\\x.ts"],
    ["C:/ws", "src/x.ts"], ["C:\\ws", "src\\x.ts"], ["/srv/ws", "src/x.ts"], ["C:/ws", "src/./x.ts"],
  ];
  for (const [root, p] of yes) assert.equal(isInsideBoundary(root, p), true, `${root} | ${p}`);
});

test("workspace overlap is detected for UNC roots too", () => {
  const r = rig({ skipProject: true });
  r.engine.registerProject({ id: "U-1", name: "u", workspaceRoot: "\\\\srv\\share\\ws" });
  assert.throws(() => r.engine.registerProject({ id: "U-2", name: "u", workspaceRoot: "\\\\srv\\share\\ws" }), code("WORKSPACE_OVERLAP"));
  assert.throws(() => r.engine.registerProject({ id: "U-3", name: "u", workspaceRoot: "\\\\srv\\share\\ws\\sub" }), code("WORKSPACE_OVERLAP"));
  r.engine.registerProject({ id: "U-4", name: "u", workspaceRoot: "\\\\srv\\share\\other" });
});

test("malformed blocked/failed reasons and turn counts cannot wedge the engine", async () => {
  const cases: Array<[string, unknown, string]> = [
    ["empty blocked reason", { status: "blocked", turns: 1, reason: "" }, "BLOCKED"],
    ["object blocked reason", { status: "blocked", turns: 1, reason: { x: 1 } }, "BLOCKED"],
    ["object failed reason", { status: "failed", turns: 1, reason: { x: 1 } }, "FAILED"],
    ["NaN turns", { status: "completed", turns: NaN, output: {} }, "BLOCKED"],
    ["negative turns", { status: "completed", turns: -1000, output: {} }, "BLOCKED"],
    ["fractional turns", { status: "completed", turns: 1.5, output: {} }, "BLOCKED"],
    ["Infinity turns", { status: "completed", turns: Infinity, output: {} }, "BLOCKED"],
  ];
  for (const [name, resp, want] of cases) {
    const r = rig({ arch: { override: () => hostile<AgentResponse>(resp) } });
    const a = r.create(); r.engine.start(r.projectId, a.id);
    const cur = await r.engine.runToWait(r.projectId, a.id);
    assert.equal(cur.state, want, name);
    assert.equal(count(r.db, "SELECT count(*) c FROM agent_runs WHERE status='running'"), 0, `${name}: no run left running`);
  }
});

test("schema guard ignores inherited names and flags broader approval-like keys", () => {
  const base = reviewFindings();
  for (const k of ["constructor", "toString", "hasOwnProperty", "valueOf"]) {
    const v = validate("reviewFindings", { ...base, [k]: "x" });
    assert.equal(v.ok && !Object.hasOwn(v.value as object, k), true, `${k}: left out of the document`);
  }
  const own = JSON.parse(JSON.stringify(base).replace(/}$/, ',"__proto__":{"x":1}}'));
  const kept = validate("reviewFindings", own);
  assert.equal(kept.ok && !("x" in (kept.value as object)), true, "nothing is taken over from it");
  for (const k of ["approvedBy", "isApproved", "owner_approved", "accepted_by", "signOff", "decisionMade"]) {
    const v = validate("reviewFindings", { ...base, [k]: true });
    assert.equal(v.ok, false);
    assert.ok(!v.ok && v.errors.some((e) => e.code === "SELF_APPROVAL_ATTEMPT"), k);
  }
});

test("an assignment must bind all three roles to non-empty agent ids", () => {
  const r = rig();
  const bad: unknown[] = [{ architect: AGENTS.architect, implementer: AGENTS.implementer }, { architect: AGENTS.architect, implementer: AGENTS.implementer, reviewer: "" }, { architect: AGENTS.architect, implementer: AGENTS.implementer, reviewer: 7 }, null];
  for (const agents of bad) assert.throws(() => r.engine.createAssignment(r.projectId, { title: "t", agents: hostile<AgentBindings>(agents) }), (e: unknown) => ["INVALID_INPUT", "ROLE_INDEPENDENCE"].includes(codeOf(e) ?? ""));
  assert.equal(count(r.db, "SELECT count(*) c FROM assignments"), 0);
});

test("INSERT OR REPLACE cannot rewrite append-only history", () => {
  const r = rig(); const a = r.create(); r.engine.start(r.projectId, a.id);
  assert.throws(() => r.db.prepare("INSERT OR REPLACE INTO transitions(seq,project_id,assignment_id,from_state,to_state,event,actor,reason,created_at) VALUES(1,?,?,?,?,?,?,?,?)")
    .run(r.projectId, a.id, "ASSIGNED", "ACCEPTED", "OWNER_ACCEPTED", "owner:x", null, "t"), /append-only|constraint|immutable/i);
  assert.equal(r.engine.history(r.projectId, a.id)!.transitions[0]!.to, "ARCHITECTURE_ASSESSMENT");
  openDb;
});

test("config and patch key checks ignore inherited property names", () => {
  const r = rig({ skipProject: true });
  for (const key of ["toString", "constructor", "hasOwnProperty"]) {
    assert.throws(() => r.engine.registerProject({ id: `K-${key}`, name: "k", workspaceRoot: `C:/k/${key}`, config: { [key]: 5 } }), code("INVALID_INPUT"), key);
  }
});
