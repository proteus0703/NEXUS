/**
 * Types of the structured handover documents. `schemas.ts` validates untrusted input into exactly these shapes;
 * a test (`test/documents.test.ts`) checks that every schema accepts a document of the matching type.
 */
export type EvidenceKind = "file" | "test" | "log" | "note";
export interface Evidence { kind: EvidenceKind; ref: string }
export interface RequirementText { id: string; text: string }

export interface PlanTask { id: string; description: string; requirementIds: string[] }
export interface ImplementationAssignment {
  schema: "nexus.implementation-assignment/1";
  assignmentId: string; projectId: string;
  requirementsSnapshot: { id: string; version: number; digest: string };
  summary: string;
  tasks: PlanTask[];
  workspace: { root: string; allowedPaths: string[] };
  /** Commands the Architect expects the Implementer to need. They allow nothing until the owner delegates them (NXR-1). */
  capabilities?: Array<{ command: string; why: string }>;
  /** The commands that verify the work, as they are to be run. Registered so that they can be shown and delegated; they allow nothing by themselves. */
  verification?: Array<{ command: string; why: string }>;
}

export interface ChangeRecord { path: string; description: string }
export interface CoverageEntry { requirementId: string; status: "implemented" | "partial" | "not_implemented"; evidence: Evidence[] }
export interface FindingResponse { findingId: string; response: "fixed" | "disputed"; rationale: string }
export const DELIVERY_KINDS = ["website", "desktop-application", "command-line-tool", "script", "service", "library", "other"] as const;
export type DeliveryKind = (typeof DELIVERY_KINDS)[number];
export const DELIVERY_REACH = ["this-computer", "network-capable", "not-applicable"] as const;
/**
 * How finished work is installed, started and used, as the Implementer states it and the Architect checks it. Text only: NEXUS runs
 * none of it. `entry` is a file of the workspace to open; `address` is an address of this computer where the application answers
 * once the owner has started it.
 */
export interface DeliveryInstructions {
  kind: DeliveryKind; summary: string; reach: (typeof DELIVERY_REACH)[number];
  entry?: string; address?: string;
  prerequisites: string[]; install: string[]; launch: string[]; use: string[]; limitations: string[];
}

export interface ImplementationReport {
  schema: "nexus.implementation-report/1";
  assignmentId: string; sessionId: string; status: "completed"; summary: string;
  changes: ChangeRecord[];
  requirementCoverage: CoverageEntry[];
  findingResponses?: FindingResponse[];
  delivery?: DeliveryInstructions;
}

export interface Finding {
  id: string; severity: "blocking" | "non_blocking"; requirementIds: string[]; description: string; evidence: Evidence[];
}
export interface ReviewFindings {
  schema: "nexus.review-findings/1";
  assignmentId: string; sessionId: string; candidateId: string; verdict: "pass" | "fail";
  findings: Finding[];
}

export interface BlockingFinding { id: string; requirementIds: string[]; description: string }
export interface CorrectionRequest {
  schema: "nexus.correction-request/1";
  assignmentId: string; sessionId: string; candidateId: string; cycle: number; maxCycles: number;
  blockingFindings: BlockingFinding[];
}

/** Why something is unmet, in the Architect's words. Only `implementation` is a fault of the work and is corrected by itself. */
export type UnmetCause = "implementation" | "operational" | "unclear";
export interface RequirementResult { requirementId: string; result: "met" | "unmet" | "unverified"; cause?: UnmetCause; evidence: Evidence[] }
export interface VerificationResult {
  schema: "nexus.verification-result/1";
  assignmentId: string; sessionId: string; candidateId: string; overall: "pass" | "fail";
  results: RequirementResult[];
  /** Whether the report's delivery instructions were found right. */
  delivery?: { result: "met" | "unmet" | "unverified"; cause?: UnmetCause; evidence: Evidence[] };
  /** What kept the Architect from looking or from running something (access, a tool). Not a defect of the work, and not the owner's decision. */
  accessProblem?: string;
  /** Why correcting the work is not enough and the owner has to decide (scope, permission, cost, something destructive, doubt). */
  ownerDecision?: string;
}

export interface DecisionResult {
  schema: "nexus.decision-result/1";
  assignmentId: string; sessionId: string; candidateId: string;
  decisions: Array<{ requestId: string; decision: "allow" | "refuse" | "escalate"; reason: string; instruction?: string }>;
}

export interface OwnerApprovalRequest {
  schema: "nexus.owner-approval-request/1";
  requestId: string; kind: "REQUIREMENTS" | "ACCEPTANCE" | "INTERVENTION";
  projectId: string; assignmentId: string; requirementsSnapshotDigest: string;
  candidateId: string | null; candidateDigest: string | null;
  requestedDecision: string; highImpact: boolean; allowedVerdicts: Array<"approve" | "reject">;
  summary: string; evidence: Evidence[]; createdAt: string;
}

/** Inputs that NEXUS itself builds and hands to agents. */
export interface ReviewRequest {
  schema: "nexus.review-request/1";
  assignmentId: string; sessionId: string; candidateId: string;
  report: ImplementationReport; requirements: RequirementText[];
}
export interface ArchitectureRequest {
  schema: "nexus.architecture-request/1";
  assignmentId: string; projectId: string; workspaceRoot: string;
  snapshot: { id: string; version: number; digest: string; requirements: RequirementText[] };
}
export interface AssessmentRequest {
  schema: "nexus.assessment-request/1";
  /** What NEXUS has on record of the assignment (record.ts). */
  record?: Record<string, unknown>;
  assignmentId: string; sessionId: string; candidateId: string;
  report: ImplementationReport; requirements: RequirementText[];
}

/** What the Architect is asked between runs: each waiting permission, and what NEXUS would let it allow. */
export interface DecisionRequest {
  schema: "nexus.decision-request/1";
  assignmentId: string; sessionId: string; candidateId: string;
  requirements: RequirementText[]; tasks: PlanTask[];
  report: ImplementationReport;
  delegated: { forms: string[]; commands: string[] };
  requests: Array<{ id: string; command: string; decidable: boolean; script?: string; note?: string }>;
}

export interface DocumentTypes {
  implementationAssignment: ImplementationAssignment;
  implementationReport: ImplementationReport;
  reviewFindings: ReviewFindings;
  correctionRequest: CorrectionRequest;
  decisionResult: DecisionResult;
  verificationResult: VerificationResult;
  ownerApprovalRequest: OwnerApprovalRequest;
  reviewRequest: ReviewRequest;
}
