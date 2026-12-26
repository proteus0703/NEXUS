import type {
  ArchitectureRequest, AssessmentRequest, BriefingRequest, ContinuationRequest, DecisionRequest, CorrectionRequest, ImplementationAssignment, RequirementText, ReviewRequest,
} from "./documents.ts";

export type Role = "architect" | "implementer" | "reviewer";

/** Context NEXUS supplies with every request (a real agent would hold this in its own session). */
export interface AgentContext {
  /** The approved plan, for a correction: a conversation begun again has not been told it. */
  plan?: ImplementationAssignment;
  /** Set where this step's last answer could not be used: it is given back to its author to be repaired. */
  repair?: { errors: string; answer: string };
  requirements: RequirementText[];
  workspaceRoot: string;
  allowedPaths: string[] | null;
  /** The approved plan's verification commands. */
  verification?: string[];
  /** For a review or an assessment: the implementer's run that made the candidate being judged. */
  candidateRunId?: string;
  /** Aborted when the run is halted, paused or out of time. Whatever the run started must then stop. */
  signal?: AbortSignal;
  /** The engine's time limit for this run, in ms. An adapter's own ceiling must not be shorter than it. */
  timeLimitMs?: number;
  /** The work is handed over with delivery instructions: the report gives them and the assessment verifies them. */
  delivery?: boolean;
  /** An earlier run of this step stopped at a limit and left work in the folder. The files are named by NEXUS; the rest is a note. */
  continuation?: { reason: string; files: string[]; guidance?: string; report?: string };
  /** Said to a Reviewer or Architect of a candidate that was adopted from a run that had not succeeded. */
  provenance?: string;
  /** What is on record of the runs that made the candidate under review (handover.ts). */
  evidence?: Record<string, unknown>;
  /** What must survive a halt, a stop or a crash, told at once. */
  record?: RunRecorder;
}

/** Synchronous, and never throws to the adapter. None of it can accept, approve or advance anything. */
export interface RunRecorder {
  /** The provider's work is over and may have been charged; NEXUS has not finished reading what it did. */
  spent(turns: number): void;
  /** The finished answer, complete with `security` and `changed`: exactly what run() is about to return. */
  completed(response: AgentResponse): void;
  /** A violation seen (PROVIDER_...): recorded as a security event now, and not a second time from the answer. */
  violation(security: string, reason?: string): void;
  /** Something this run started could not be confirmed to have ended. */
  stillRunning(reason: string): void;
}

interface RequestBase {
  runId: string; sessionId: string; projectId: string; assignmentId: string; maxTurns?: number | undefined; context: AgentContext;
}
/** What NEXUS asks an agent to do. The step determines the role and the type of the input. */
export type AgentRequest =
  | (RequestBase & { role: "architect"; step: "ARCHITECTURE_ASSESSMENT"; input: ArchitectureRequest })
  | (RequestBase & { role: "implementer"; step: "IMPLEMENTATION"; input: ImplementationAssignment })
  | (RequestBase & { role: "architect"; step: "VERIFICATION_BRIEFING"; input: BriefingRequest })
  | (RequestBase & { role: "reviewer"; step: "INDEPENDENT_REVIEW"; input: ReviewRequest })
  | (RequestBase & { role: "implementer"; step: "CORRECTION"; input: CorrectionRequest })
  | (RequestBase & { role: "architect"; step: "ARCHITECT_ASSESSMENT"; input: AssessmentRequest })
  | (RequestBase & { role: "architect"; step: "DELEGATION_DECISION"; input: DecisionRequest })
  | (RequestBase & { role: "architect"; step: "CONTINUATION_DECISION"; input: ContinuationRequest });

/**
 * Explicit outcome states: completed, blocked or failed. `output` is untrusted until the engine has validated it;
 * the engine also treats the rest of the response as untrusted at runtime.
 */
export interface AgentResponse {
  status: "completed" | "blocked" | "failed"; output?: unknown; reason?: string; turns: number;
  /** A violation seen during the run, as `PROVIDER_...`: the engine records it as a security event. It can only add a record. */
  security?: string;
  /**
   * The workspace files an implementer's run really changed, where NEXUS itself saw them. It can only get the candidate
   * refused: a path outside the plan's allowed paths is a security event, and the step is not accepted.
   */
  changed?: string[];
  /** With `blocked`: nothing was tried, and the owner has a question to answer first. The run is not counted against the step. */
  unattempted?: boolean;
  /** With `blocked` or `failed`: the run ended at this limit of the provider's run, as the adapter saw it. */
  /** A fingerprint of the folder as a run that stopped at a limit left it: the same one again is not progress. */
  workspaceState?: string;
  limit?: RunLimit;
}
/** Which limit ended a run. A turn limit or a stream safeguard is continued without the owner; money and subscription limits never are. */
export type RunLimit = "turns" | "time" | "budget" | "usage" | "size" | "context";
export const RUN_LIMITS: readonly RunLimit[] = ["turns", "time", "budget", "usage", "size", "context"];

export interface AgentAdapter {
  readonly agentId: string;
  readonly role: Role;
  readonly kind: string;
  run(req: AgentRequest): Promise<AgentResponse>;
}
