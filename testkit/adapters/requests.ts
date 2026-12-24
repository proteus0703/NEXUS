// Test-kit only: SYNTHETIC agent requests and the synthetic documents the fixtures carry. Not production code.
import type { AgentRequest } from "../../src/agents.ts";
import type { ImplementationAssignment, ImplementationReport, ReviewFindings } from "../../src/documents.ts";
import { DIGEST } from "../builders.ts";

export const WORKSPACE_ROOT = process.platform === "win32" ? "C:\\synthetic\\disposable\\ws-1" : "/synthetic/disposable/ws-1";
export const DISPOSABLE_ROOT = process.platform === "win32" ? "C:\\synthetic\\disposable" : "/synthetic/disposable";
/** The CLI session UUID that every synthetic fixture stream carries. */
export const CLI_SESSION = "11111111-2222-4333-8444-555555555555";
export const NEXUS_SESSION = "SESS-synthetic01";

const requirements = [{ id: "R-1", text: "A pure function add(a, b) returns a + b." }, { id: "R-2", text: "A test covers add." }];

export const assignment = (): ImplementationAssignment => ({
  schema: "nexus.implementation-assignment/1", assignmentId: "A-1", projectId: "P-1",
  requirementsSnapshot: { id: "S-1", version: 1, digest: DIGEST },
  summary: "Add a small pure function and its test to a throwaway repository.",
  tasks: [{ id: "T-1", description: "Add add()", requirementIds: ["R-1"] }, { id: "T-2", description: "Add a test", requirementIds: ["R-2"] }],
  workspace: { root: WORKSPACE_ROOT, allowedPaths: ["src/", "test/"] },
});

export const syntheticReport = (): ImplementationReport => ({
  schema: "nexus.implementation-report/1", assignmentId: "A-1", sessionId: NEXUS_SESSION, status: "completed",
  summary: "Added add() and a test.",
  changes: [{ path: "src/add.ts", description: "adds add()" }, { path: "test/add.test.ts", description: "tests add()" }],
  requirementCoverage: [
    { requirementId: "R-1", status: "implemented", evidence: [{ kind: "file", ref: "src/add.ts" }] },
    { requirementId: "R-2", status: "implemented", evidence: [{ kind: "test", ref: "test/add.test.ts" }] },
  ],
});

export const syntheticReview = (): ReviewFindings => ({
  schema: "nexus.review-findings/1", assignmentId: "A-1", sessionId: NEXUS_SESSION, candidateId: "C-1", verdict: "pass", findings: [],
});

type Overrides = { runId?: string; sessionId?: string; maxTurns?: number; workspaceRoot?: string };
const base = (o: Overrides) => ({
  runId: o.runId ?? "RUN-1", sessionId: o.sessionId ?? NEXUS_SESSION, projectId: "P-1", assignmentId: "A-1", maxTurns: o.maxTurns ?? 12,
  context: { requirements, workspaceRoot: o.workspaceRoot ?? WORKSPACE_ROOT, allowedPaths: ["src/", "test/"] },
});

export const implementationRequest = (o: Overrides = {}): AgentRequest => ({ ...base(o), role: "implementer", step: "IMPLEMENTATION", input: assignment() });

export const reviewRequest = (o: Overrides = {}): AgentRequest => ({
  ...base(o), role: "reviewer", step: "INDEPENDENT_REVIEW",
  input: { schema: "nexus.review-request/1", assignmentId: "A-1", sessionId: o.sessionId ?? NEXUS_SESSION, candidateId: "C-1", report: syntheticReport(), requirements },
});

export const architectRequest = (o: Overrides = {}): AgentRequest => ({
  ...base(o), role: "architect", step: "ARCHITECT_ASSESSMENT",
  input: { schema: "nexus.assessment-request/1", assignmentId: "A-1", sessionId: o.sessionId ?? NEXUS_SESSION, candidateId: "C-1", report: syntheticReport(), requirements },
});
