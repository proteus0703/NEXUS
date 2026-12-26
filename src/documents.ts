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
/** How the Reviewer checked one requirement. Its own account. */
export interface ReviewCheck { requirementId: string; result: "met" | "unmet" | "unverified"; method: string; evidence: Evidence[] }
export interface ReviewFindings {
  checks?: ReviewCheck[]; notPerformed?: string[];
  schema: "nexus.review-findings/1";
  assignmentId: string; sessionId: string; candidateId: string; verdict: "pass" | "fail";
  findings: Finding[];
}

export interface BlockingFinding { id: string; requirementIds: string[]; description: string }
export interface CorrectionRequest {
  schema: "nexus.correction-request/1";
  /** The Architect's correction instructions, where it gave any. */
  instructions?: string;
  assignmentId: string; sessionId: string; candidateId: string; cycle: number; maxCycles: number;
  blockingFindings: BlockingFinding[];
}

/** Why something is unmet, in the Architect's words. Only `implementation` is a fault of the work and is corrected by itself. */
export type UnmetCause = "implementation" | "operational" | "unclear";
export interface RequirementResult { requirementId: string; result: "met" | "unmet" | "unverified"; cause?: UnmetCause; evidence: Evidence[] }
export const CARRIED_KINDS = ["non_blocking_defect", "optional_improvement", "future_stage", "limitation", "owner_decision"] as const;
export type CarriedKind = (typeof CARRIED_KINDS)[number];
export interface VerificationResult {
  schema: "nexus.verification-result/1";
  assignmentId: string; sessionId: string; candidateId: string; overall: "pass" | "fail";
  results: RequirementResult[];
  /** Whether the report's delivery instructions were found right. */
  delivery?: { result: "met" | "unmet" | "unverified"; cause?: UnmetCause; evidence: Evidence[] };
  /** What kept the Architect from looking or from running something (access, a tool). Not a defect of the work, and not the owner's decision. */
  accessProblem?: string;
  /** What the Implementer is to do about what was found. */
  instructions?: string;
  /** Why correcting the work is not enough and the owner has to decide (scope, permission, cost, something destructive, doubt). */
  ownerDecision?: string;
  /** After an earlier rejection: what has advanced since, so that the work goes round again although the same requirements are unmet. */
  progress?: string;
  /** Where the Reviewer failed the candidate and the Architect passes it: why. */
  reviewDisagreement?: string;
  /** What the Architect accepts the work with: it goes to the owner beside the candidate and is not a ground for correction. */
  carried?: Array<{ kind: CarriedKind; note: string }>;
}

/** The Architect on a step a limit left unfinished: go on, or ask the owner. It grants nothing. */
export interface ContinuationResult {
  schema: "nexus.continuation-result/1";
  assignmentId: string; sessionId: string;
  next: "continue" | "owner"; reason: string; guidance?: string;
}
export interface ContinuationRequest {
  schema: "nexus.continuation-request/1";
  assignmentId: string; sessionId: string;
  requirements: RequirementText[]; tasks: ImplementationAssignment["tasks"];
  interrupted: { step: "IMPLEMENTATION" | "CORRECTION"; reason: string; runsWithoutProgress: number; continuations: number; filesChangedByLastRun: string[] };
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
  /** What the Architect asks of this review. */
  instructions?: string;
}
/** The Architect's instructions to the independent Reviewer of one candidate. */
export interface ReviewBrief { schema: "nexus.review-brief/1"; assignmentId: string; sessionId: string; candidateId: string; instructions: string }
export interface BriefingRequest {
  schema: "nexus.briefing-request/1";
  assignmentId: string; sessionId: string; candidateId: string;
  report: ImplementationReport; requirements: RequirementText[];
  /** The plan, and what the Architect has on record of the work so far. */
  record: Record<string, unknown>;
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
  earlier?: Array<{ command: string; disposition: string }>;
  requests: Array<{ id: string; command: string; decidable: boolean; script?: string; note?: string }>;
}

export interface DocumentTypes {
  implementationAssignment: ImplementationAssignment;
  implementationReport: ImplementationReport;
  reviewFindings: ReviewFindings;
  correctionRequest: CorrectionRequest;
  decisionResult: DecisionResult;
  continuationResult: ContinuationResult;
  verificationResult: VerificationResult;
  ownerApprovalRequest: OwnerApprovalRequest;
  reviewRequest: ReviewRequest;
  reviewBrief: ReviewBrief;
}
