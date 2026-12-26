/**
 * Simulated agents. They never call a model, a CLI or the network: output is built from the request alone.
 * `override` lets a scenario substitute any raw response (malformed, blocked, self-approving, ...).
 */
import type { AgentAdapter, AgentRequest, AgentResponse, Role } from "./agents.ts";
import type { ImplementationAssignment, ImplementationReport, ReviewFindings, VerificationResult } from "./documents.ts";

export interface SimOptions {
  override?: (req: AgentRequest, callIndex: number) => AgentResponse | undefined | Promise<AgentResponse | undefined>;
  delayMs?: number;
}

abstract class SimulatedAgent implements AgentAdapter {
  readonly agentId: string;
  abstract readonly role: Role;
  readonly kind = "simulated";
  calls = 0;
  #opts: SimOptions;
  constructor(agentId: string, opts: SimOptions = {}) { this.agentId = agentId; this.#opts = opts; }

  async run(req: AgentRequest): Promise<AgentResponse> {
    const index = this.calls++;
    if (this.#opts.delayMs) await new Promise((r) => setTimeout(r, this.#opts.delayMs));
    const forced = await this.#opts.override?.(req, index);
    return forced ?? this.respond(req);
  }
  protected abstract respond(req: AgentRequest): AgentResponse;
  protected unsupported(req: AgentRequest): AgentResponse {
    return { status: "failed", turns: 1, reason: `simulated ${this.role} does not handle ${req.step}` };
  }
}

export class SimulatedArchitect extends SimulatedAgent {
  readonly role = "architect" as const;
  #assessments: Array<"pass" | "fail">;
  #assessed = 0;
  constructor(agentId: string, opts: SimOptions & { assessments?: Array<"pass" | "fail"> } = {}) {
    super(agentId, opts);
    this.#assessments = opts.assessments ?? [];
  }
  protected override respond(req: AgentRequest): AgentResponse {
    if (req.step === "ARCHITECTURE_ASSESSMENT") {
      const s = req.input.snapshot;
      const plan: ImplementationAssignment = {
        schema: "nexus.implementation-assignment/1", assignmentId: req.assignmentId, projectId: req.projectId,
        requirementsSnapshot: { id: s.id, version: s.version, digest: s.digest },
        summary: "Simulated plan: one task per requirement.",
        tasks: s.requirements.map((q) => ({ id: `T-${q.id}`, description: q.text, requirementIds: [q.id] })),
        workspace: { root: req.input.workspaceRoot, allowedPaths: ["src/", "test/"] },
      };
      return { status: "completed", turns: 1, output: plan };
    }
    if (req.step === "ARCHITECT_ASSESSMENT") {
      // Without a script of its own the stand-in agrees with the Reviewer.
      const review = (req.input as { review?: { verdict?: string; findings?: Array<{ severity: string; requirementIds: string[] }> } | null }).review;
      const scripted = this.#assessments[Math.min(this.#assessed++, this.#assessments.length - 1)];
      const found = new Set(scripted === undefined && review?.verdict === "fail" ? (review.findings ?? []).filter((f) => f.severity === "blocking").flatMap((f) => f.requirementIds) : []);
      const verdict = scripted ?? (found.size > 0 ? "fail" : "pass");
      const wanting = (id: string, i: number): boolean => verdict === "fail" && (scripted === undefined ? found.has(id) : i === 0);
      const result: VerificationResult = {
        schema: "nexus.verification-result/1", assignmentId: req.assignmentId, sessionId: req.sessionId, candidateId: req.input.candidateId,
        overall: verdict,
        results: req.input.requirements.map((q, i) => ({
          requirementId: q.id, result: wanting(q.id, i) ? "unmet" as const : "met" as const,
          ...(wanting(q.id, i) ? { cause: "implementation" as const } : {}),
          evidence: [{ kind: "note" as const, ref: `simulated-verification:${q.id}` }],
        })),
        ...(req.context.delivery ? { delivery: { result: "met" as const, evidence: [{ kind: "note" as const, ref: "simulated-verification:delivery" }] } } : {}),
      };
      return { status: "completed", turns: 1, output: result };
    }
    if (req.step === "VERIFICATION_BRIEFING") {
      return { status: "completed", turns: 1, output: { schema: "nexus.review-brief/1", assignmentId: req.assignmentId, sessionId: req.sessionId, candidateId: req.input.candidateId, instructions: "Verify every requirement against what is there." } };
    }
    if (req.step === "CONTINUATION_DECISION") {
      return { status: "completed", turns: 1, output: { schema: "nexus.continuation-result/1", assignmentId: req.assignmentId, sessionId: req.sessionId, next: "continue", reason: "simulated: go on" } };
    }
    // The stand-in allows nothing by itself.
    if (req.step === "DELEGATION_DECISION") {
      return { status: "completed", turns: 1, output: { schema: "nexus.decision-result/1", assignmentId: req.assignmentId, sessionId: req.sessionId, candidateId: req.input.candidateId,
        decisions: req.input.requests.map((r) => ({ requestId: r.id, decision: "refuse", reason: "simulated decision" })) } };
    }
    return this.unsupported(req);
  }
}

export class SimulatedImplementer extends SimulatedAgent {
  readonly role = "implementer" as const;
  protected override respond(req: AgentRequest): AgentResponse {
    if (req.step !== "IMPLEMENTATION" && req.step !== "CORRECTION") return this.unsupported(req);
    const base = req.context.allowedPaths?.find((p) => p.endsWith("/")) ?? "src/"; // a folder: a plan may name files too
    const path = `${base}${req.assignmentId.toLowerCase()}-module.ts`;
    const report: ImplementationReport = {
      schema: "nexus.implementation-report/1", assignmentId: req.assignmentId, sessionId: req.sessionId, status: "completed",
      summary: req.step === "CORRECTION" ? "Simulated correction." : "Simulated implementation.",
      changes: [{ path, description: "simulated change" }],
      requirementCoverage: req.context.requirements.map((q) => ({
        requirementId: q.id, status: "implemented" as const, evidence: [{ kind: "file" as const, ref: path }],
      })),
    };
    if (req.context.delivery) {
      report.delivery = {
        kind: "library", summary: "A simulated module: no program was written.", reach: "not-applicable",
        prerequisites: [], install: [], launch: ["Nothing to start: the work is simulated."], use: ["Nothing to use: the work is simulated."], limitations: ["Simulated work: no file holds it."],
      };
    }
    if (req.step === "CORRECTION") {
      report.findingResponses = req.input.blockingFindings.map((f) => ({ findingId: f.id, response: "fixed" as const, rationale: "simulated fix" }));
    }
    return { status: "completed", turns: 1, output: report };
  }
}

export class SimulatedReviewer extends SimulatedAgent {
  readonly role = "reviewer" as const;
  #verdicts: Array<"pass" | "fail">;
  #reviews = 0;
  constructor(agentId: string, opts: SimOptions & { verdicts?: Array<"pass" | "fail"> } = {}) {
    super(agentId, opts);
    this.#verdicts = opts.verdicts ?? ["pass"];
  }
  protected override respond(req: AgentRequest): AgentResponse {
    if (req.step !== "INDEPENDENT_REVIEW") return this.unsupported(req);
    const n = this.#reviews++;
    const verdict = this.#verdicts[Math.min(n, this.#verdicts.length - 1)] ?? "pass";
    const firstRequirement = req.input.requirements[0];
    const firstChange = req.input.report.changes[0];
    const findings: ReviewFindings["findings"] = verdict === "fail" && firstRequirement && firstChange ? [{
      id: `F-${n + 1}`, severity: "blocking", requirementIds: [firstRequirement.id],
      description: "Simulated blocking finding.", evidence: [{ kind: "file", ref: firstChange.path }],
    }] : [];
    const review: ReviewFindings = {
      schema: "nexus.review-findings/1", assignmentId: req.assignmentId, sessionId: req.sessionId,
      candidateId: req.input.candidateId, verdict, findings, checks: simulatedChecks(req.input.requirements, findings),
    };
    return { status: "completed", turns: 1, output: review };
  }
}

/** A stand-in's answer for each requirement, agreeing with its findings. It inspected nothing and says so. */
export const simulatedChecks = (requirements: ReadonlyArray<{ id: string }>, findings: ReviewFindings["findings"]): NonNullable<ReviewFindings["checks"]> => {
  const unmet = new Set(findings.filter((f) => f.severity === "blocking").flatMap((f) => f.requirementIds));
  return requirements.map((r) => ({ requirementId: r.id, result: unmet.has(r.id) ? "unmet" as const : "met" as const, method: "Simulated: nothing was inspected.", evidence: [{ kind: "log" as const, ref: "simulated review" }] }));
};
