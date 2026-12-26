// Test-kit only: builders for valid handover documents. Not production code.
export const DIGEST = "sha256:" + "a".repeat(64);

export const requirements = () => [
  { id: "R-1", text: "The tool prints a greeting." },
  { id: "R-2", text: "The tool exits with code 0 on success." },
];

export const plan = (over: Record<string, unknown> = {}) => ({
  schema: "nexus.implementation-assignment/1",
  assignmentId: "A-1",
  projectId: "P-1",
  requirementsSnapshot: { id: "S-1", version: 1, digest: DIGEST },
  summary: "Implement greeting tool.",
  tasks: [
    { id: "T-1", description: "Print greeting", requirementIds: ["R-1"] },
    { id: "T-2", description: "Exit code", requirementIds: ["R-2"] },
  ],
  workspace: { root: "C:/synthetic/p1", allowedPaths: ["src/", "test/"] },
  ...over,
});

export const report = (over: Record<string, unknown> = {}) => ({
  schema: "nexus.implementation-report/1",
  assignmentId: "A-1",
  sessionId: "SESS-impl",
  status: "completed",
  summary: "Greeting implemented.",
  changes: [{ path: "src/greet.ts", description: "adds greet()" }],
  requirementCoverage: [
    { requirementId: "R-1", status: "implemented", evidence: [{ kind: "file", ref: "src/greet.ts" }] },
    { requirementId: "R-2", status: "implemented", evidence: [{ kind: "test", ref: "test/greet.test.ts" }] },
  ],
  ...over,
});

export const delivery = (over: Record<string, unknown> = {}) => ({
  kind: "command-line-tool",
  summary: "Prints a greeting.",
  reach: "this-computer",
  prerequisites: ["Node.js 24"],
  install: [],
  launch: ["Run node src/greet.ts in the project folder."],
  use: ["Read the greeting it prints."],
  limitations: [],
  ...over,
});

export const finding =(over: Record<string, unknown> = {}) => ({
  id: "F-1",
  severity: "blocking",
  requirementIds: ["R-1"],
  description: "Greeting missing punctuation.",
  evidence: [{ kind: "file", ref: "src/greet.ts" }],
  ...over,
});

export const review = (over: Record<string, unknown> = {}) => ({
  schema: "nexus.review-findings/1",
  assignmentId: "A-1",
  sessionId: "SESS-rev",
  candidateId: "A-1:c1",
  verdict: "pass",
  findings: [],
  checks: ["R-1", "R-2"].map((requirementId) => ({ requirementId, result: "met", method: "read the file", evidence: [{ kind: "file", ref: "src/greet.ts" }] })),
  ...over,
});

export const correction = (over: Record<string, unknown> = {}) => ({
  schema: "nexus.correction-request/1",
  assignmentId: "A-1",
  sessionId: "SESS-impl",
  candidateId: "A-1:c1",
  cycle: 1,
  maxCycles: 2,
  blockingFindings: [{ id: "F-1", requirementIds: ["R-1"], description: "Greeting missing punctuation." }],
  ...over,
});

export const verification = (over: Record<string, unknown> = {}) => ({
  schema: "nexus.verification-result/1",
  assignmentId: "A-1",
  sessionId: "SESS-arch",
  candidateId: "A-1:c1",
  overall: "pass",
  results: [
    { requirementId: "R-1", result: "met", evidence: [{ kind: "file", ref: "src/greet.ts" }] },
    { requirementId: "R-2", result: "met", evidence: [{ kind: "test", ref: "test/greet.test.ts" }] },
  ],
  ...over,
});

export const approvalRequest = (over: Record<string, unknown> = {}) => ({
  schema: "nexus.owner-approval-request/1",
  requestId: "REQ-1",
  kind: "ACCEPTANCE",
  projectId: "P-1",
  assignmentId: "A-1",
  requirementsSnapshotDigest: DIGEST,
  candidateId: "A-1:c1",
  candidateDigest: DIGEST,
  requestedDecision: "accept_candidate",
  highImpact: true,
  allowedVerdicts: ["approve", "reject"],
  summary: "Accept candidate A-1:c1?",
  evidence: [{ kind: "note", ref: "verification:A-1:c1" }],
  createdAt: "2026-12-17T00:00:00.000Z",
  ...over,
});

export const reviewRequest = (over: Record<string, unknown> = {}) => ({
  schema: "nexus.review-request/1",
  assignmentId: "A-1",
  sessionId: "SESS-rev",
  candidateId: "A-1:c1",
  report: report(),
  requirements: requirements(),
  ...over,
});
