// The browser script's pure helpers, exercised in Node without a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { onlyNamed,
  activityLine, approvalActions, clipText, decisionLabel, errorText, fingerprint, formatTime, humanize, jsonPreview, selectionFromHash, selectionToHash,
  shortDigest, stageStrip, stateClass, summarizeOutput, transcript, STAGES, SYNTHETIC_LABEL,
} from "../../ui/public/view.js";
import type { ApprovalView, Controls, RunView } from "../../src/ui/model.ts";

const controls = (over: Partial<Controls> = {}): Controls => ({
  start: false, step: false, run: false, pause: false, resume: false, halt: true, clearHalt: false, recover: false, approve: true, reject: true, confirm: false, abandon: false, notes: [], ...over,
});
const approval = (over: Partial<ApprovalView> = {}): ApprovalView => ({
  requestId: "REQ-1", kind: "REQUIREMENTS", requestedDecision: "approve_requirements", highImpact: false, status: "pending", summary: "s", evidence: [], createdAt: "t", candidateDigest: null,
  binding: { requestId: "REQ-1", projectId: "P", assignmentId: "A-1", requirementsDigest: "d", candidateId: null, requestedDecision: "approve_requirements" },
  stage: "decision", confirmable: false, recovery: false, ...over,
});
const run = (over: Partial<RunView> = {}): RunView => ({
  id: "RUN-1", sessionId: "S", role: "implementer", step: "IMPLEMENTATION", attempt: 1, cycle: 0, config: null, status: "completed", turns: 1, error: null, output: null, outputClipped: false,
  startedAt: "2026-12-17T10:00:00.000Z", endedAt: "2026-12-17T10:00:01.000Z", ...over,
});

test("the synthetic label is exactly the one the server sends", () => {
  assert.equal(SYNTHETIC_LABEL, "SYNTHETIC OWNER - demonstration only, not authentication");
});

test("text helpers: clipping, time, digest and humanised names", () => {
  assert.equal(clipText("abcdef", 6), "abcdef");
  assert.equal(clipText("abcdefg", 6), "abcde\u2026");
  assert.equal(clipText("x", 0), "\u2026");
  assert.equal(formatTime("2026-12-17T10:00:03.123Z"), "2026-12-17 10:00:03");
  assert.equal(formatTime(null), "");
  assert.equal(shortDigest("sha256:5376ab8a3a7d9c03f12e72da39a3976316dd5206f870c5dfdbe4839982fb4adc"), "sha256:5376ab8a3a7d\u2026");
  assert.equal(shortDigest("abc"), "abc");
  assert.equal(shortDigest(null), "");
  assert.equal(humanize("ARCHITECTURE_ASSESSMENT"), "Architecture assessment");
});

test("state classes separate done, bad, suspended, waiting, idle and active", () => {
  assert.equal(stateClass("ACCEPTED"), "state-done");
  for (const s of ["REJECTED", "FAILED"]) assert.equal(stateClass(s), "state-bad");
  for (const s of ["PAUSED", "HALTED", "INTERRUPTED"]) assert.equal(stateClass(s), "state-suspended");
  for (const s of ["BLOCKED", "REQUIREMENTS_APPROVAL", "AWAITING_OWNER_APPROVAL"]) assert.equal(stateClass(s), "state-waiting");
  assert.equal(stateClass("ASSIGNED"), "state-idle");
  for (const s of ["ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT"]) assert.equal(stateClass(s), "state-active");
});

test("the stage strip marks done, current and to-do, and follows suspended and blocked assignments to where they will return", () => {
  const base = { suspendedFrom: null, retryState: null };
  const at = (state: string, extra: Partial<{ suspendedFrom: string | null; retryState: string | null }> = {}) => stageStrip({ ...base, ...extra, state }).map((s) => s.status[0]).join("");
  assert.equal(at("ASSIGNED"), "ctttttttt");
  assert.equal(at("IMPLEMENTATION"), "dddcttttt");
  assert.equal(stageStrip({ ...base, state: "ACCEPTED" }).at(-1)!.status, "current");
  assert.equal(stageStrip({ ...base, state: "ACCEPTED" }).slice(0, -1).every((s) => s.status === "done"), true);
  assert.equal(stageStrip({ ...base, state: "CORRECTION" }).find((s) => s.status === "current")!.name, "INDEPENDENT_REVIEW");
  assert.equal(stageStrip({ ...base, state: "PAUSED", suspendedFrom: "IMPLEMENTATION" }).find((s) => s.status === "current")!.name, "IMPLEMENTATION");
  assert.equal(stageStrip({ ...base, state: "HALTED", suspendedFrom: "REQUIREMENTS_APPROVAL" }).find((s) => s.status === "current")!.name, "REQUIREMENTS_APPROVAL");
  assert.equal(stageStrip({ ...base, state: "BLOCKED", retryState: "INDEPENDENT_REVIEW" }).find((s) => s.status === "current")!.name, "INDEPENDENT_REVIEW");
  assert.ok(stageStrip({ ...base, state: "FAILED" }).every((s) => s.status === "todo"), "a terminal failure marks no stage as current");
  assert.equal(stageStrip({ ...base, state: "ASSIGNED" }).length, STAGES.length);
});

test("summarizeOutput describes each step's output and survives hostile shapes", () => {
  assert.match(summarizeOutput("ARCHITECTURE_ASSESSMENT", { summary: "the plan", tasks: [1, 2, 3] }), /plan: the plan \(3 task/);
  assert.match(summarizeOutput("IMPLEMENTATION", { summary: "did it", changes: [{}] }), /did it \(1 change/);
  assert.match(summarizeOutput("CORRECTION", { summary: "fixed", changes: [] }), /fixed \(0 change/);
  assert.match(summarizeOutput("INDEPENDENT_REVIEW", { verdict: "fail", findings: [{}, {}] }), /verdict fail, 2 finding/);
  assert.match(summarizeOutput("ARCHITECT_ASSESSMENT", { overall: "pass", results: [{}] }), /assessment pass over 1 requirement/);
  assert.equal(summarizeOutput("IMPLEMENTATION", null), "");
  assert.equal(summarizeOutput("IMPLEMENTATION", undefined), "");
  assert.equal(summarizeOutput("X", "plain"), "\"plain\"");
  assert.equal(summarizeOutput("INDEPENDENT_REVIEW", [1, 2]), "[1,2]");
  assert.match(summarizeOutput("INDEPENDENT_REVIEW", { verdict: { nested: true }, findings: "nope" }), /verdict \[object Object\], 0 finding/);
  assert.ok(summarizeOutput("UNKNOWN", { a: "x".repeat(500) }).length <= 160);
  assert.ok(summarizeOutput("ARCHITECTURE_ASSESSMENT", { summary: "y".repeat(500), tasks: [] }).length < 160);
});

test("transcript turns runs into request and response lines, including running, failed and invalid ones", () => {
  const lines = transcript([
    run({ output: { summary: "did it", changes: [{ path: "a" }] } }),
    run({ id: "RUN-2", attempt: 2, status: "invalid", turns: 1, error: "SCHEMA@summary: required", output: { note: "x" } }),
    run({ id: "RUN-3", status: "running", endedAt: null, turns: null }),
    run({ id: "RUN-4", status: "failed", turns: null, error: null, output: null }),
  ]);
  assert.deepEqual(lines.map((l) => l.speaker), ["nexus", "agent", "nexus", "agent", "nexus", "note", "nexus", "agent"]);
  assert.match(lines[0]!.text, /Implementation \(attempt 1, cycle 0\) - run RUN-1/);
  assert.match(lines[1]!.text, /^completed, 1 turn\(s\): did it \(1 change/);
  assert.match(lines[3]!.text, /^invalid, 1 turn\(s\): SCHEMA@summary: required/);
  assert.equal(lines[5]!.text, "working...");
  assert.equal(lines[7]!.text, "failed");
  assert.equal(lines[1]!.at, "2026-12-17T10:00:01.000Z");
  assert.deepEqual(transcript([]), []);
});

test("approval actions: every button is labelled synthetic; acceptance is two steps; recovery is an acknowledgement", () => {
  const step1 = approvalActions(approval(), controls());
  assert.deepEqual(step1.map((a) => [a.action, a.enabled, a.danger]), [["approve", true, false], ["reject", true, true]]);
  assert.ok(step1.every((a) => a.label.includes("(synthetic)")));
  const accept = approvalActions(approval({ requestedDecision: "accept_candidate", highImpact: true, kind: "ACCEPTANCE" }), controls());
  assert.match(accept[0]!.label, /step 1 of 2/);
  const second = approvalActions(approval({ requestedDecision: "accept_candidate", highImpact: true, stage: "confirmation", status: "awaiting_confirmation" }), controls({ approve: false, confirm: true }));
  assert.deepEqual(second.map((a) => [a.action, a.enabled]), [["confirm", true], ["reject", true]]);
  assert.match(second[0]!.label, /step 2 of 2/i);
  assert.ok(second.every((a) => a.label.includes("(synthetic)")));
  const lost = approvalActions(approval({ stage: "confirmation", status: "awaiting_confirmation" }), controls({ approve: false, confirm: false }));
  assert.equal(lost[0]!.enabled, false, "a confirmation the server no longer holds cannot be sent");
  const ack = approvalActions(approval({ recovery: true, requestedDecision: "acknowledge_interrupted_run" }), controls());
  assert.match(ack[0]!.label, /^Acknowledge \(synthetic\)/);
  const disabled = approvalActions(approval(), controls({ approve: false, reject: false }));
  assert.deepEqual(disabled.map((a) => a.enabled), [false, false]);
});

test("decision labels name every decision the broker can request", () => {
  for (const d of ["approve_requirements", "accept_candidate", "retry_step", "resume_interrupted_step", "extend_correction_limit", "acknowledge_interrupted_run"]) {
    assert.ok(decisionLabel(d).length > 10, d);
  }
  assert.equal(decisionLabel("something_new"), "Something new");
});

test("errorText formats structured refusals and tolerates anything else", () => {
  assert.equal(errorText({ ok: false, error: { code: "ILLEGAL_TRANSITION", message: "event RESUME is not allowed in state ASSIGNED" } }), "REFUSED ILLEGAL_TRANSITION: event RESUME is not allowed in state ASSIGNED");
  assert.equal(errorText({ error: { message: "m" } }), "REFUSED ERROR: m");
  for (const v of [null, undefined, 3, "x", {}, { error: 1 }, []]) assert.match(errorText(v), /^REFUSED/);
  assert.ok(errorText({ error: { code: "X", message: "m".repeat(1000) } }).length < 340);
});

test("activity lines, JSON previews, fingerprints and the selection hash round-trip", () => {
  assert.equal(activityLine({ at: "2026-12-17T10:00:03.000Z", source: "decision", text: "Decision accepted" }), "10:00:03  [decision] Decision accepted");
  assert.equal(jsonPreview({ a: 1 }), "{\n  \"a\": 1\n}");
  assert.ok(jsonPreview({ a: "x".repeat(10_000) }).length <= 4000);
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  assert.equal(typeof jsonPreview(cyclic), "string");
  assert.equal(fingerprint({ a: 1 }), fingerprint({ a: 1 }));
  assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: 2 }));
  assert.equal(fingerprint(cyclic), "");
  assert.equal(selectionToHash("DEMO-1", "A-2"), "#DEMO-1/A-2");
  assert.deepEqual(selectionFromHash(selectionToHash("P 1", "A/2")), { projectId: "P 1", assignmentId: "A/2" });
  for (const bad of ["", "#", "#x", "#a/b/c", "#%E0%A4%A/b"]) assert.equal(selectionFromHash(bad), null, bad);
});

test("a project with no assignment yet still has an address of its own", () => {
  assert.equal(selectionToHash("P-1", ""), "#P-1/");
  assert.deepEqual(selectionFromHash("#P-1/"), { projectId: "P-1", assignmentId: "" });
});

test("the keyboard returns to a redrawn control only when its name picks out exactly one", () => {
  const names = ["Apply to Greeting tool", "Apply to Greeting tool", "Pause Report formatter"];
  assert.equal(onlyNamed(names, "Pause Report formatter", (n) => n), "Pause Report formatter");
  assert.equal(onlyNamed(names, "Apply to Greeting tool", (n) => n), undefined);
  assert.equal(onlyNamed(names, "Halt", (n) => n), undefined);
});
