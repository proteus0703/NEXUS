/**
 * The provider-independent contract (NEXUS-06). A provider adapter turns one vendor's output into ProviderEvents and sends
 * every tool request through the ToolPort it is given, which is NEXUS. An adapter has no other way to affect anything, and
 * an effect the stream reports that NEXUS did not perform fails the run (supervise.ts).
 *
 * A run with a live adapter starts only where the owner authorised a live run of that configuration (supervise.ts, admission.ts).
 */
export type Transport = "synthetic" | "live";

export const TOOL_NAMES = ["list_files", "read_file", "write_file", "delete_file", "run_tests", "run_script", "git_status", "git_diff", "git_log", "git_commit"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
/** The tools that execute code from the workspace, which a model may have written. */
export const PROGRAM_TOOLS: readonly ToolName[] = ["run_tests", "run_script"];

/** What pays for a request. `unknown` is never acceptable. */
export const BILLING_SOURCES = ["subscription", "usage-credits", "api-key", "cloud-provider", "local", "unknown"] as const;
export type BillingSource = (typeof BILLING_SOURCES)[number];

export type ProviderEvent =
  /**
   * Must be first. `tools` are NEXUS tool names; `foreign` are the other TOOLS the provider can use, by name and nothing else.
   * What is around the provider rather than a tool it uses (a plugin, another tool server) is `context`, and the permission mode it
   * reports is `permissionMode` (absent: it did not say). A tool and a marker never share a field (NEXUS-14, D13-3).
   */
  | { type: "started"; model: string; runtime: string; billing: BillingSource; tools: string[]; foreign: string[]; context?: string[]; permissionMode?: string; basis?: StartBasis; conversation?: string;
    /** The program was asked to continue one conversation and reports another: what it still knows of the first cannot be told. */
    diverted?: boolean }
  /** The model is using a NEXUS tool. The request itself reaches NEXUS through the ToolPort. */
  | { type: "tool-use"; callId: string; tool: string; input: unknown }
  /** Something ran, or could run, that NEXUS does not mediate. */
  | { type: "foreign-tool"; name: string; callId?: string; input?: unknown }
  /** What the program says came of one of its own tool uses. Its report, not something NEXUS watched. */
  | { type: "tool-result"; callId: string; ok: boolean; text?: string; exit?: number }
  /** Something of the provider's own configuration happened (a hook ran, a subagent started, a background task began). Not a tool use. */
  /** `compaction`: the program summarised its own conversation, so what it was told earlier may no longer be in it word for word. */
  | { type: "context"; kind: "hook" | "subagent" | "background-task" | "compaction" }
  | { type: "model"; model: string }
  | { type: "billing"; billing: BillingSource }
  /** What the provider says it used since its last report. Its own figures: not a bill, and not checked by NEXUS. */
  | { type: "usage"; inputTokens: number; outputTokens: number; costUsdEstimate: number | null; cachedInputTokens?: number }
  | { type: "completed"; output: unknown; turns: number; denied?: Array<{ tool: string; input: Record<string, unknown> }> }
  /** `blocked`: nothing is wrong with the run, but it needs an owner decision (a usage limit, for example). */
  /** `limit`: the run ended at this limit of the program's run; `turns`: what it says it had taken by then. */
  | { type: "failed"; blocked: boolean; reason: string; limit?: "turns" | "budget" | "usage" | "context"; turns?: number }
  /** The provider's output could not be understood. */
  | { type: "invalid"; reason: string; limit?: "size" };

export interface ToolDefinition { name: ToolName; description: string; inputSchema: Record<string, unknown> }
export interface ToolReply { ok: boolean; content: string }
export interface ToolPort {
  definitions(): readonly ToolDefinition[];
  call(tool: string, input: unknown): Promise<ToolReply>;
}

export interface ProviderRequest {
  runId: string; model: string; prompt: string;
  /** The connection's reasoning setting, in the provider's own word. No provider reports it back, so it is not verified. */
  effort?: string;
  /** Aborted the moment NEXUS stops the run, and when it is over: whatever the adapter opened for it must close. */
  signal: AbortSignal;
  /** How much longer the owner's approval holds. Nothing the adapter opens for the run may outlive it. */
  authorisedMs?: number;
  /** The provider's own conversation of this role on this assignment, to be continued where the program can. */
  resume?: string;
  /** What to send in place of the prompt where that conversation is continued: what it has not been told yet. */
  followUp?: string;
}
/** A run's reports added up. The cost is null unless every report gave one. */
/** `cachedInputTokens`: the part of `inputTokens` the provider read again from its cache; absent where it did not say. */
export interface Usage { reports: number; inputTokens: number; outputTokens: number; costUsdEstimate: number | null; cachedInputTokens?: number; cachedPartial?: boolean }
export interface ProviderRun {
  readonly events: AsyncIterable<ProviderEvent>;
  /** Stops the provider. NEXUS has already stopped serving its tools when it calls this. */
  cancel(): void | Promise<void>;
  /**
   * False: the adapter knows that no program of this run has run, and that none will, so the run cost nothing. Left out:
   * one is taken to have. An adapter whose `start` throws has started nothing.
   */
  ran?(): boolean;
}
export interface ProviderAdapter {
  readonly id: string;
  readonly transport: Transport;
  /** False where the program cannot say what a run costs: then nothing is started that a cost limit has to be held for. */
  readonly reportsCost?: boolean;
  start(request: ProviderRequest, tools: ToolPort): ProviderRun;
}

/** One line of the execution record. Holds names, paths, codes and a hash of the input: never prompt or file content. */
export interface ToolRecord {
  runId: string;
  /** Requests are numbered from 1; the run itself is 0. */
  seq: number;
  tool: string;
  subject: string;
  inputSha256: string;
  outcome: "requested" | "done" | "refused" | "failed";
  code: string;
  at: string;
}

/**
 * Where a part of a start report comes from, when it is NOT the program's own report in the run's stream (NEXUS-15C, F5). A part not named here
 * was reported by the program itself, in this run.
 *  - "configured": NEXUS set it when it launched the program, and the program did not say it back. It is what was asked for, not what was seen.
 *  - "detected": NEXUS asked the provider about it separately, before the run (its version, its sign-in, its list of models).
 *  - "unreported": the program says nothing of it, and NEXUS claims nothing.
 */
export type StartPart = "model" | "runtime" | "billing" | "tools" | "permissionMode";
export type StartBasis = Partial<Record<StartPart, "configured" | "detected" | "unreported">>;
