/**
 * NEXUS-03B.1 - typed contract for the FIRST official agent adapter (Claude Code CLI, `claude -p`).
 *
 * STATUS: offline preparation only.
 *  - Nothing under src/adapters/ starts a process, opens a socket, reads the environment or calls a model.
 *    (test/adapters/guard.test.ts enforces this by scanning the sources.)
 *  - Nothing here is registered with, or imported by, the Engine. The simulated adapters remain the only
 *    adapters the engine can use.
 *  - All fixtures and fakes used with this code are SYNTHETIC: they imitate the documented stream-json format
 *    and are not captures of a real run.
 *
 * SHAPE. This is the first, offline adapter's: nothing implements `AgentProcessLauncher` with real processes. Live runs use native-adapter.ts.
 *   AgentRequest --buildLaunchPlan(policy)--> LaunchPlan (data only) --launcher.launch--> AgentProcess
 *   AgentProcess.lines --parseStreamLine--> StreamEvent --ClaudeCodeAdapter--> AgentResponse
 *
 * DURABLE SESSION IDENTITY. NEXUS session ids look like `SESS-ab12cd34ef`; the CLI needs a UUID for `--session-id`.
 * For every run the adapter mints a fresh CLI session UUID and calls `SessionLedger.recordLaunch` and AWAITS it
 * BEFORE the process is launched. A runner must make that ledger durable (database row, fsync'd), so that after a
 * crash the engine's recovery can say exactly which CLI session an interrupted run was using. If recording fails,
 * the process is never launched.
 *
 * NO AUTOMATIC RESUME OR RETRY. The adapter never emits `--resume`, `--continue` or `--fork-session`, and never
 * relaunches a run. An interrupted, timed-out or failed run returns an outcome; the engine's existing rules apply
 * (RECOVERY_REQUIRED after a crash, an owner decision to retry). Resuming a CLI session would be a separate,
 * explicitly owner-approved action using a separate code path that does not exist yet.
 */
import type { AgentRequest } from "../../agents.ts";

/** Permission modes a trial may use. `bypassPermissions` and `auto` are deliberately not representable here. */
export type TrialPermissionMode = "plan" | "dontAsk" | "manual" | "acceptEdits";

/** What a controlled trial may allow. Validated by `validateAdapterPolicy`; the validator rejects unsafe values. */
export interface AdapterPolicy {
  /** Always `claude`: the runner resolves the path; the plan never carries a path or credentials. */
  executable: "claude";
  /** The only credential path a trial may use: the owner's own interactive login. API-key billing is not representable. */
  authMode: "subscription-login";
  permissionMode: TrialPermissionMode;
  /** `--tools`: the built-in tool set. Shell, network and MCP tools are rejected by the validator. */
  tools: string[];
  /** `--allowedTools`: pre-approved tools (must be a subset of `tools`). */
  allowedTools: string[];
  /** `--disallowedTools`: must include every mandatory deny entry. */
  disallowedTools: string[];
  /** `--restricted`: ignore user/project/local settings, drop code-running tools. Must be true. */
  restricted: true;
  /** `--strict-mcp-config` with no `--mcp-config`: no MCP server at all. Must be true. */
  noMcp: true;
  /** `--settings '{"disableAllHooks": true}'`. Must be true. */
  noHooks: true;
  /** One explicit model (alias or full id). No fallback model exists in the policy. */
  model: string;
  maxTurns: number;
  /** Passed as `--max-budget-usd`. It is a client-side ESTIMATE, not a billing cap. */
  maxBudgetUsd: number;
  timeoutMs: number;
  /** Absolute path of the disposable root; every workspace must be strictly inside it. */
  disposableRoot: string;
  /** Names (never values) copied from the runner's environment into the child. */
  envAllow: string[];
  /** Names that must never reach the child. Must include `MANDATORY_ENV_SCRUB`. */
  envScrub: string[];
  /** Optional CLAUDE_CONFIG_DIR. null = the CLI's default config directory (the owner's login). */
  configDir: string | null;
  /** Bounds applied to the CLI's stream. */
  limits: StreamLimits;
}

export interface StreamLimits {
  maxLineBytes: number;
  /** Events and bytes of a whole stream. Absent: no ceiling, as for the runs of a role; the isolated trial sets its own. */
  maxEvents?: number;
  maxTotalBytes?: number;
  maxOutputBytes: number;
  maxPromptChars: number;
}

/** A pure description of one launch. Contains names and arguments only - never environment values. */
export interface LaunchPlan {
  executable: "claude";
  args: string[];
  cwd: string;
  /** The prompt, written to the child's stdin (the argument list stays short and carries no task text). */
  stdin: string;
  timeoutMs: number;
  cliSessionId: string;
  env: { allow: string[]; scrub: string[]; configDir: string | null };
  /** Flags that the docs describe but that a developer's copy of `claude --help` did not list; a dry run must confirm them. */
  unverifiedFlags: string[];
  nexus: { runId: string; sessionId: string; role: AgentRequest["role"]; step: AgentRequest["step"] };
}

export type ResultSubtype = "success" | "error_max_turns" | "error_during_execution" | "error_max_budget_usd" | "error_max_structured_output_retries";

export interface InitEvent {
  type: "system"; subtype: "init"; session_id: string;
  model?: string; tools?: string[]; claude_code_version?: string; capabilities?: string[];
  mcp_servers?: Array<{ name: string; status: string }>; plugins?: unknown[]; plugin_errors?: unknown[]; mcp_server_errors?: unknown[];
}
export interface SystemOtherEvent { type: "system"; subtype: string; session_id?: string }
export interface AssistantEvent { type: "assistant"; session_id?: string; messageId?: string; toolUses: string[]; parentToolUseId: string | null }
export interface UserEvent { type: "user"; session_id?: string }
export interface OtherEvent { type: "other"; rawType: string; session_id?: string }
export interface ResultEvent {
  type: "result"; subtype: ResultSubtype; session_id: string; is_error: boolean; num_turns: number;
  result?: string; stop_reason: string | null; terminal_reason?: string; total_cost_usd?: number;
  permission_denials: number; errors: string[];
  /** What was refused, as the program lists it: in memory only, and redacted before anything is kept. */
  denied?: Array<{ tool: string; input: Record<string, unknown> }>;
  /** Present only when the CLI reports valid structured output. Kept RAW: it is never fixed up or re-shaped. */
  structured_output?: unknown;
}
export type StreamEvent = InitEvent | SystemOtherEvent | AssistantEvent | UserEvent | OtherEvent | ResultEvent;

export type StreamErrorCode = "NOT_JSON" | "NOT_OBJECT" | "MISSING_TYPE" | "LINE_TOO_LARGE" | "BAD_FIELD" | "UNKNOWN_RESULT_SUBTYPE" | "TOO_MANY_EVENTS" | "STREAM_TOO_LARGE" | "OUTPUT_TOO_LARGE";
export type ParseResult = { ok: true; event: StreamEvent } | { ok: false; code: StreamErrorCode; message: string };

/** `cleanup`: "confirmed" when nothing that the search found of what the program started was left running. A detached program is not found. */
export interface ProcessExit { code: number | null; signal: string | null; cleanup?: "confirmed" | "uncertain"; cleanupNote?: string; /** What the program wrote to its error output. */ errors?: string }

/**
 * What a future real runner implements: it owns the OS process. `lines` yields stdout one line at a time
 * (without the newline) and ends when stdout closes; `exited` settles when the process is gone; `terminate`
 * asks the process (tree) to stop and must make `lines` end. The adapter never touches an OS process itself.
 */
export interface AgentProcess {
  readonly lines: AsyncIterable<string>;
  readonly exited: Promise<ProcessExit>;
  terminate(): void | Promise<void>;
}
export interface AgentProcessLauncher {
  /** `env` is the already-filtered child environment; the launcher must use exactly it (no inheritance). */
  launch(plan: LaunchPlan, env: Record<string, string>): AgentProcess;
}

export interface LedgerEntry {
  nexusSessionId: string; runId: string; cliSessionId: string; role: AgentRequest["role"]; step: AgentRequest["step"]; plannedAtMs: number;
}
export interface SessionLedger {
  /** Must be durable when the returned promise settles. A rejection prevents the launch. */
  recordLaunch(entry: LedgerEntry): void | Promise<void>;
}

export type OutcomeCode =
  | "COMPLETED" | "AGENT_BLOCKED" | "AGENT_FAILED" | "NO_STRUCTURED_OUTPUT" | "OUTPUT_TOO_LARGE" | "RESULT_ERROR" | "API_ERROR_RESULT"
  | "POLICY_INVALID" | "PLAN_REFUSED" | "LEDGER_FAILED" | "LAUNCH_FAILED" | "SESSION_BUSY"
  | "SESSION_MISMATCH" | "MALFORMED_STREAM" | "MULTIPLE_RESULTS" | "TURN_LIMIT" | "TIMEOUT"
  | "PROCESS_EXIT" | "TERMINATED" | "NO_RESULT" | "EXIT_RESULT_CONFLICT" | "UNSUPPORTED_STEP";

/** One audit line per run, kept by the adapter for the runner / tests. Never contains prompt text or credentials. */
export interface RunRecord {
  runId: string; nexusSessionId: string; cliSessionId: string | null; outcome: OutcomeCode;
  exit: ProcessExit | null; events: number; turns: number; costUsdEstimate: number | null; permissionDenials: number;
  launched: boolean; exitConfirmed: boolean;
}

/** Injected timers, so the adapter's own time bounds can be tested without waiting. The real runner passes setTimeout-based timers. */
export interface Scheduler {
  /** Calls `fn` once after `ms`; the returned function cancels it. */
  after(ms: number, fn: () => void): () => void;
}
