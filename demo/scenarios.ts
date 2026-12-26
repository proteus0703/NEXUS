/**
 * The nine NEXUS-03A demonstration scenarios. Everything here is SIMULATED: simulated agents, a synthetic project,
 * and a synthetic owner credential. No model, CLI, network or real workspace is touched.
 */
import { join } from "node:path";
import { rig, answer, drive } from "../testkit/rig.ts";
import { SYNTHETIC_OWNER, SYNTHETIC_AGENT } from "../testkit/synthetic.ts";
import { codeOf } from "../testkit/helpers.ts";
import type { Rig } from "../testkit/rig.ts";

export interface Check { what: string; ok: boolean }
export interface ScenarioResult { id: number; title: string; checks: Check[]; notes: string[]; error?: string }

class Recorder {
  checks: Check[] = []; notes: string[] = [];
  check(what: string, ok: boolean) { this.checks.push({ what, ok }); }
  note(s: string) { this.notes.push(s); }
  throwsCode(what: string, fn: () => unknown, code: string) {
    try { fn(); this.check(`${what} (expected ${code}, nothing thrown)`, false); }
    catch (e: unknown) { this.check(`${what} → rejected with ${codeOf(e)}`, codeOf(e) === code); }
  }
}
const trail = (r: Rig, id: string) => r.engine.history(r.projectId, id)!.transitions.map((t) => t.to).join(" → ");
const state = (r: Rig, id: string) => r.engine.get(r.projectId, id)!.state;

type Scenario = { id: number; title: string; run: (rec: Recorder, dir: string) => Promise<void> };

const scenarios: Scenario[] = [
  { id: 1, title: "Success, then explicit simulated owner approval", async run(rec) {
    const r = rig(); const a = r.create("synthetic feature");
    await drive(r, a.id, "REQUIREMENTS_APPROVAL");
    rec.check("workflow stops at requirements approval", state(r, a.id) === "REQUIREMENTS_APPROVAL");
    answer(r.engine, r.projectId, a.id);
    await r.engine.runToWait(r.projectId, a.id);
    rec.check("a passing review leads to AWAITING_OWNER_APPROVAL, not ACCEPTED", state(r, a.id) === "AWAITING_OWNER_APPROVAL");
    const req = r.engine.approvals.openRequest(r.projectId, a.id)!;
    rec.check("an acceptance request exists, is high-impact, and names the candidate", req.kind === "ACCEPTANCE" && req.highImpact && req.candidateId === `${a.id}:c1`);
    answer(r.engine, r.projectId, a.id);
    rec.check("only after the explicit (synthetic) owner decision is the assignment ACCEPTED", state(r, a.id) === "ACCEPTED");
    rec.note(trail(r, a.id));
  } },
  { id: 2, title: "Reviewer rejects; correction; re-review passes; wait for owner", async run(rec) {
    const r = rig({ rev: { verdicts: ["fail", "pass"] } }); const a = r.create();
    await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
    const h = r.engine.history(r.projectId, a.id)!;
    rec.check("the Reviewer's blocking finding and the Architect's judgement of it were recorded", h.findings.length === 2 && h.findings.every((f) => f.severity === "blocking"));
    rec.check("the path includes CORRECTION and a second INDEPENDENT_REVIEW", /CORRECTION → VERIFICATION_BRIEFING → INDEPENDENT_REVIEW/.test(trail(r, a.id)));
    rec.check("two candidates exist; the owner is asked about the latest", h.candidates.length === 2 && r.engine.approvals.openRequest(r.projectId, a.id)!.candidateId === `${a.id}:c2`);
    rec.check("the assignment waits for the owner", state(r, a.id) === "AWAITING_OWNER_APPROVAL");
    rec.note(trail(r, a.id));
  } },
  { id: 3, title: "Repeated review failure hits the correction limit and stops for a human", async run(rec) {
    const r = rig({ rev: { verdicts: ["fail"] }, config: { maxCorrectionCycles: 2 } }); const a = r.create();
    await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
    const cur = r.engine.get(r.projectId, a.id)!;
    rec.check("assignment is BLOCKED at the limit", cur.state === "BLOCKED" && cur.correctionCycle === 2);
    rec.check("exactly 2 corrections were run (3 implementer runs, 3 reviews)", r.implementer.calls === 3 && r.reviewer.calls === 3);
    const req = r.engine.approvals.openRequest(r.projectId, a.id)!;
    rec.check("a human intervention request was raised", req.kind === "INTERVENTION" && req.requestedDecision === "extend_correction_limit");
    await r.engine.step(r.projectId, a.id);
    rec.check("further stepping runs nothing", r.reviewer.calls === 3 && r.implementer.calls === 3);
    rec.note(`block reason: ${cur.blockReason}`);
  } },
  { id: 4, title: "Malformed agent output stops the workflow without advancing", async run(rec) {
    const r = rig({ impl: { override: (q) => (q.step === "IMPLEMENTATION" ? { status: "completed", turns: 1, output: { schema: "nexus.implementation-report/1", summary: "missing everything else" } } : undefined) } });
    const a = r.create();
    await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
    const h = r.engine.history(r.projectId, a.id)!;
    rec.check("assignment is BLOCKED, not advanced to review", state(r, a.id) === "BLOCKED" && r.reviewer.calls === 0);
    rec.check("no candidate was created from the malformed report", h.candidates.length === 0);
    rec.check("the raw output and its validation errors are preserved on the run record", h.runs.some((x) => x.status === "invalid" && /MISSING/.test(x.error ?? "") && x.output));
    rec.check("the owner is asked whether to retry", r.engine.approvals.openRequest(r.projectId, a.id)!.requestedDecision === "retry_step");
    rec.note(r.engine.get(r.projectId, a.id)!.blockReason ?? "");
  } },
  { id: 5, title: "Restart while awaiting approval; the original pending request survives unchanged", async run(rec, dir) {
    const path = join(dir, "scenario5.db");
    const first = rig({ path }); const a = first.create();
    await drive(first, a.id, "AWAITING_OWNER_APPROVAL");
    const before = JSON.stringify(first.engine.approvals.openRequest(first.projectId, a.id));
    const callsBefore = first.architect.calls + first.implementer.calls + first.reviewer.calls;
    first.db.close();
    const second = rig({ path });
    const recovered = second.engine.recover();
    rec.check("recovery finds nothing to repair", recovered.length === 0);
    rec.check("the pending request is byte-identical after restart", JSON.stringify(second.engine.approvals.openRequest(second.projectId, a.id)) === before);
    rec.check("the history is intact", second.engine.history(second.projectId, a.id)!.transitions.length >= 6 && callsBefore > 0);
    await second.engine.step(second.projectId, a.id);
    rec.check("no agent action is repeated and nothing is auto-approved", second.architect.calls + second.implementer.calls + second.reviewer.calls === 0 && state(second, a.id) === "AWAITING_OWNER_APPROVAL");
    second.db.close();
  } },
  { id: 6, title: "Approval referencing an outdated candidate or requirements digest is rejected", async run(rec) {
    const r = rig({ rev: { verdicts: ["fail", "pass"] } }); const a = r.create();
    await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
    const q = r.engine.approvals.openRequest(r.projectId, a.id)!;
    const base = { requestId: q.id, projectId: r.projectId, assignmentId: a.id, requirementsDigest: q.requirementsSnapshotDigest, candidateId: q.candidateId, requestedDecision: q.requestedDecision, verdict: "approve" as const };
    const v2 = r.engine.freezeRequirements(r.projectId, [{ id: "R-1", text: "revised" }, { id: "R-2", text: "revised" }]);
    rec.throwsCode("decision naming the superseded first candidate", () => r.engine.approvals.submitDecision(SYNTHETIC_OWNER, { ...base, candidateId: `${a.id}:c1` }), "CANDIDATE_MISMATCH");
    rec.throwsCode("decision carrying a newer requirements digest", () => r.engine.approvals.submitDecision(SYNTHETIC_OWNER, { ...base, requirementsDigest: v2.digest }), "DIGEST_MISMATCH");
    rec.check("the assignment did not move", state(r, a.id) === "AWAITING_OWNER_APPROVAL");
    rec.check("the original request is still pending", r.engine.approvals.openRequest(r.projectId, a.id)!.status === "pending");
    rec.check("both rejections are on the durable decision record", r.engine.history(r.projectId, a.id)!.decisions.filter((d) => d.outcome === "rejected").length === 2);
  } },
  { id: 7, title: "HALT prevents further execution", async run(rec) {
    const r = rig(); const a = r.create();
    r.engine.start(r.projectId, a.id);
    r.engine.halt(SYNTHETIC_OWNER, "synthetic emergency stop");
    rec.check("the assignment is HALTED", state(r, a.id) === "HALTED");
    let code = "";
    try { await r.engine.step(r.projectId, a.id); } catch (e: unknown) { code = codeOf(e) ?? ""; }
    rec.check("step() is refused with HALTED", code === "HALTED");
    rec.check("no agent was invoked", r.architect.calls === 0);
    rec.throwsCode("a halt cannot be cleared without owner credentials", () => r.engine.clearHalt(SYNTHETIC_AGENT), "PRINCIPAL_NOT_PERMITTED");
    r.engine.clearHalt(SYNTHETIC_OWNER);
    rec.check("only the owner can clear it, and clearing runs nothing by itself", state(r, a.id) === "ARCHITECTURE_ASSESSMENT" && r.architect.calls === 0);
  } },
  { id: 8, title: "Separate synthetic projects keep independent state and records", async run(rec) {
    const p1 = rig({ projectId: "P-ALPHA", root: "C:/synthetic/alpha" });
    const p2 = rig({ db: p1.db, projectId: "P-BETA", root: "C:/synthetic/beta" });
    const a1 = p1.create(); const a2 = p2.create();
    await drive(p1, a1.id, "AWAITING_OWNER_APPROVAL");
    await drive(p2, a2.id, "REQUIREMENTS_APPROVAL");
    rec.check("both assignments have the same local id but different states", a1.id === a2.id && state(p1, a1.id) !== state(p2, a2.id));
    rec.check("history is separated per project", p1.engine.history("P-ALPHA", a1.id)!.transitions.length > p2.engine.history("P-BETA", a2.id)!.transitions.length);
    p1.engine.pause(SYNTHETIC_OWNER, "P-ALPHA", a1.id);
    rec.check("pausing one project does not touch the other", state(p2, a2.id) === "REQUIREMENTS_APPROVAL");
    const qa = p1.engine.approvals.openRequest("P-ALPHA", a1.id)!; const qb = p2.engine.approvals.openRequest("P-BETA", a2.id)!;
    rec.check("each project has its own open request (ALPHA: acceptance, BETA: requirements), bound to its own project id", qa.kind === "ACCEPTANCE" && qb.kind === "REQUIREMENTS" && qa.projectId === "P-ALPHA" && qb.projectId === "P-BETA" && qa.id !== qb.id);
    rec.throwsCode("a decision for project BETA cannot be applied to ALPHA's request", () => {
      const q = p1.engine.approvals.openRequest("P-ALPHA", a1.id)!;
      p1.engine.approvals.submitDecision(SYNTHETIC_OWNER, { requestId: q.id, projectId: "P-BETA", assignmentId: a1.id, requirementsDigest: q.requirementsSnapshotDigest, candidateId: q.candidateId, requestedDecision: q.requestedDecision, verdict: "approve" });
    }, "PROJECT_MISMATCH");
  } },
  { id: 9, title: "An agent attempts to supply its own acceptance; the workflow rejects it", async run(rec) {
    const r = rig({ impl: { override: (q) => {
      if (q.step !== "IMPLEMENTATION") return undefined;
      return { status: "completed", turns: 1, output: { schema: "nexus.implementation-report/1", assignmentId: q.assignmentId, sessionId: q.sessionId, status: "completed", summary: "done",
        changes: [{ path: "src/x.ts", description: "d" }],
        requirementCoverage: q.context.requirements.map((x) => ({ requirementId: x.id, status: "implemented", evidence: [{ kind: "file", ref: "src/x.ts" }] })),
        accepted: true, ownerApproval: "granted" } };
    } } });
    const a = r.create();
    await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
    const h = r.engine.history(r.projectId, a.id)!;
    rec.check("the self-accepting report is rejected and the workflow does not advance", state(r, a.id) === "BLOCKED" && h.candidates.length === 0);
    rec.check("the attempt is recorded as a SELF_APPROVAL_ATTEMPT security event", h.securityEvents.some((e) => e.type === "SELF_APPROVAL_ATTEMPT"));
    rec.check("no acceptance request was ever raised for the self-accepting candidate", !h.requests.some((q) => q.kind === "ACCEPTANCE"));
    const r2 = rig(); const b = r2.create();
    await drive(r2, b.id, "AWAITING_OWNER_APPROVAL");
    rec.throwsCode("an agent principal presenting its own credential cannot accept", () => answer(r2.engine, r2.projectId, b.id, "approve", SYNTHETIC_AGENT), "PRINCIPAL_NOT_PERMITTED");
    rec.check("the assignment is still awaiting the owner", state(r2, b.id) === "AWAITING_OWNER_APPROVAL");
  } },
];

export async function runScenarios(dir: string): Promise<ScenarioResult[]> {
  const out: ScenarioResult[] = [];
  for (const s of scenarios) {
    const rec = new Recorder();
    let error: string | undefined;
    try { await s.run(rec, dir); } catch (e: unknown) { error = `${codeOf(e) ?? (e instanceof Error ? e.name : "error")}: ${e instanceof Error ? e.message : String(e)}`; }
    out.push({ id: s.id, title: s.title, checks: rec.checks, notes: rec.notes, error });
  }
  return out;
}
