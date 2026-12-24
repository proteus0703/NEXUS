/**
 * What the engine of NEXUS-08 adds to a request (see src/engine.ts, stream `engine`). Declared here as optional, so that
 * the provider side is complete with or without it; the shapes are those of src/agents.ts.
 */
import type { AgentContext, AgentResponse } from "../agents.ts";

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

export type ProviderContext = AgentContext & { timeLimitMs?: number; record?: RunRecorder };
