/**
 * ClaudeCodeAdapter: the existing AgentAdapter contract implemented purely on top of the injected AgentProcessLauncher.
 * It has no way to start a process by itself, is not registered with the Engine, and is never given real I/O in this assignment.
 *
 * Outcome rules (every expected failure mode is a RESPONSE, never an exception):
 *  - completed  only for a success result with is_error=false, structured_output present, a session id equal to the one NEXUS
 *               assigned, a clean exit, and (if an envelope) outcome "completed". The document is handed over RAW.
 *  - blocked    the agent said so (envelope), no valid structured output, or a usage-limit block: an owner decision is needed.
 *  - failed     everything else: timeout, termination, non-zero exit, malformed stream, session mismatch, error results.
 * The adapter never retries, relaunches or resumes. See contract.ts ("NO AUTOMATIC RESUME OR RETRY").
 */
import { randomUUID } from "node:crypto";
import type { AgentAdapter, AgentRequest, AgentResponse } from "../../agents.ts";
import type {
  AdapterPolicy, AgentProcess, AgentProcessLauncher, InitEvent, OutcomeCode, ProcessExit, ResultEvent, RunRecord, Scheduler, SessionLedger, StreamEvent,
} from "./contract.ts";
import { interpretStructuredOutput } from "./envelope.ts";
import { buildChildEnvironment, buildLaunchPlan } from "./launch-plan.ts";
import { StreamReader } from "./stream.ts";

export interface ClaudeCodeAdapterOptions {
  agentId: string;
  role: "implementer" | "reviewer";
  policy: AdapterPolicy;
  launcher: AgentProcessLauncher;
  ledger: SessionLedger;
  /** Supplies the environment to filter. The adapter never reads the real process environment itself. */
  envSource: () => Record<string, string | undefined>;
  scheduler?: Scheduler;
  /** Mints the CLI session UUID for one run. Default: crypto.randomUUID. */
  newSessionId?: () => string;
  /** How long to wait for a terminated process to be gone before giving up on confirming it. */
  terminateGraceMs?: number;
}

const realScheduler: Scheduler = { after: (ms, fn) => { const t = setTimeout(fn, ms); return () => { clearTimeout(t); }; } };
const clean = (s: string, max = 200): string => s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
type Fatal = { code: OutcomeCode; message: string };
interface Seen { init: boolean; result: ResultEvent | undefined; fatal: Fatal | undefined; stopped: boolean; messageIds: Set<string>; anonymous: number; events: number }

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly agentId: string;
  readonly role: "implementer" | "reviewer";
  readonly kind = "claude-code-cli";
  /** One audit record per run (bounded). Contains no prompt text and no credentials. */
  readonly records: RunRecord[] = [];
  #o: ClaudeCodeAdapterOptions;
  #active = new Set<string>();
  #sched: Scheduler;

  constructor(options: ClaudeCodeAdapterOptions) {
    this.#o = options;
    this.agentId = options.agentId;
    this.role = options.role;
    this.#sched = options.scheduler ?? realScheduler;
  }

  async run(req: AgentRequest): Promise<AgentResponse> {
    try { return await this.#run(req); }
    catch { return this.#end(req, "LAUNCH_FAILED", "failed", "adapter internal error", { launched: false }); }
  }

  #end(req: AgentRequest | null, code: OutcomeCode, status: AgentResponse["status"], message: string, f: Partial<RunRecord> & { launched: boolean }, output?: unknown, turns = 0): AgentResponse {
    const r = req as Partial<AgentRequest> | null;
    this.records.push({
      runId: typeof r?.runId === "string" ? r.runId : "?", nexusSessionId: typeof r?.sessionId === "string" ? r.sessionId : "?", cliSessionId: null, outcome: code,
      exit: null, events: 0, turns, costUsdEstimate: null, permissionDenials: 0, exitConfirmed: false, ...f,
    });
    if (this.records.length > 1000) this.records.shift();
    const response: AgentResponse = { status, turns, reason: `${code}: ${clean(message)}` };
    if (output !== undefined) response.output = output;
    return response;
  }

  async #run(req: AgentRequest): Promise<AgentResponse> {
    if (typeof req !== "object" || req === null) return this.#end(null, "PLAN_REFUSED", "failed", "the request is not an object", { launched: false });
    if (req.role !== this.role) return this.#end(req, "UNSUPPORTED_STEP", "failed", `this adapter serves the ${this.role} role, not ${String(req.role)}`, { launched: false });

    const cliSessionId = (this.#o.newSessionId ?? randomUUID)();
    const planned = buildLaunchPlan(req, this.#o.policy, cliSessionId);
    if (!planned.ok) return this.#end(req, planned.code, "failed", planned.message, { launched: false });
    const plan = planned.plan;
    if (this.#active.has(req.sessionId)) return this.#end(req, "SESSION_BUSY", "failed", "a process for this session is already running; one process per session", { launched: false, cliSessionId });

    this.#active.add(req.sessionId);
    try {
      try { await this.#o.ledger.recordLaunch({ nexusSessionId: req.sessionId, runId: req.runId, cliSessionId, role: req.role, step: req.step, plannedAtMs: Date.now() }); }
      catch { return this.#end(req, "LEDGER_FAILED", "failed", "the session could not be recorded durably; nothing was launched", { launched: false, cliSessionId }); }

      let proc: AgentProcess;
      try { proc = this.#o.launcher.launch(plan, buildChildEnvironment(this.#o.envSource(), plan.env)); }
      catch { return this.#end(req, "LAUNCH_FAILED", "failed", "the process could not be launched", { launched: false, cliSessionId }); }
      return await this.#supervise(req, proc, plan.timeoutMs, cliSessionId);
    } finally { this.#active.delete(req.sessionId); }
  }

  async #supervise(req: AgentRequest, proc: AgentProcess, timeoutMs: number, cliSessionId: string): Promise<AgentResponse> {
    const limits = this.#o.policy.limits;
    const maxSeen = Math.min(req.maxTurns ?? this.#o.policy.maxTurns, this.#o.policy.maxTurns) + 1;
    const seen: Seen = { init: false, result: undefined, fatal: undefined, stopped: false, messageIds: new Set(), anonymous: 0, events: 0 };
    const reader = new StreamReader(limits);

    const consume = async (): Promise<ProcessExit | "fatal"> => {
      try {
        for await (const raw of proc.lines) {
          if (seen.stopped) break;
          const parsed = reader.push(raw);
          if (parsed === null) continue;
          seen.events += 1;
          if (!parsed.ok) { seen.fatal = { code: parsed.code === "OUTPUT_TOO_LARGE" ? "OUTPUT_TOO_LARGE" : "MALFORMED_STREAM", message: parsed.message }; return "fatal"; }
          const problem = this.#apply(seen, parsed.event, cliSessionId, maxSeen);
          if (problem) { seen.fatal = problem; return "fatal"; }
        }
      } catch { seen.fatal = { code: "PROCESS_EXIT", message: "the output stream could not be read" }; return "fatal"; }
      if (seen.stopped) return "fatal";
      return proc.exited;
    };

    let cancelTimer: () => void = () => {};
    const deadline = new Promise<"timeout">((resolve) => { cancelTimer = this.#sched.after(timeoutMs, () => resolve("timeout")); });
    const work = consume();
    work.catch(() => {});
    const first = await Promise.race([work, deadline]);
    cancelTimer();

    const turns = (): number => seen.result?.num_turns ?? seen.messageIds.size + seen.anonymous;
    const done = (code: OutcomeCode, status: AgentResponse["status"], message: string, extra: Partial<RunRecord> = {}, output?: unknown): AgentResponse =>
      this.#end(req, code, status, message, {
        launched: true, cliSessionId, events: seen.events, costUsdEstimate: seen.result?.total_cost_usd ?? null, permissionDenials: seen.result?.permission_denials ?? 0, ...extra,
      }, output, turns());

    if (first === "timeout") {
      seen.stopped = true;
      const confirmed = await this.#stop(proc);
      return done("TIMEOUT", "failed", `no completion within ${timeoutMs} ms; the process was asked to stop`, { exitConfirmed: confirmed });
    }
    if (first === "fatal" || seen.fatal) {
      const confirmed = await this.#stop(proc);
      const f = seen.fatal ?? { code: "PROCESS_EXIT" as const, message: "stream ended unexpectedly" };
      return done(f.code, "failed", f.message, { exitConfirmed: confirmed });
    }
    return this.#decide(seen.result, first, done);
  }

  /** Validates one event against the run; returns a fatal problem or undefined. Pure with respect to everything but `seen`. */
  #apply(seen: Seen, event: StreamEvent, cliSessionId: string, maxSeen: number): Fatal | undefined {
    if ("session_id" in event && event.session_id !== undefined && event.session_id !== cliSessionId) {
      return { code: "SESSION_MISMATCH", message: "the stream's session id is not the id NEXUS assigned" };
    }
    switch (event.type) {
      case "system":
        if (event.subtype === "init") seen.init = true;
        return undefined;
      case "assistant": {
        if (event.parentToolUseId !== null) return undefined;
        if (event.messageId !== undefined) seen.messageIds.add(event.messageId); else seen.anonymous += 1;
        return seen.messageIds.size + seen.anonymous > maxSeen ? { code: "TURN_LIMIT", message: `more than ${maxSeen - 1} turns observed` } : undefined;
      }
      case "result":
        if (!seen.init) return { code: "MALFORMED_STREAM", message: "a result arrived before the init event" };
        if (seen.result) return { code: "MULTIPLE_RESULTS", message: "more than one result message" };
        seen.result = event;
        return undefined;
      default: return undefined;
    }
  }

  #decide(
    result: ResultEvent | undefined, exit: ProcessExit,
    done: (code: OutcomeCode, status: AgentResponse["status"], message: string, extra?: Partial<RunRecord>, output?: unknown) => AgentResponse,
  ): AgentResponse {
    const x = { exit, exitConfirmed: true };
    if (!result) {
      if (exit.signal === "SIGTERM" || exit.code === 143) return done("TERMINATED", "failed", "the process was terminated (SIGTERM / exit 143) before a result", x);
      if (exit.code !== 0) return done("PROCESS_EXIT", "failed", `the process exited abnormally (code ${String(exit.code)}, signal ${String(exit.signal)}) without a result`, x);
      return done("NO_RESULT", "failed", "the stream ended without a result message", x);
    }
    switch (result.subtype) {
      case "error_max_turns": case "error_max_budget_usd": case "error_during_execution":
        return done("RESULT_ERROR", "failed", `CLI result ${result.subtype}${result.errors[0] ? `: ${result.errors[0]}` : ""}`, x);
      case "error_max_structured_output_retries":
        return done("NO_STRUCTURED_OUTPUT", "blocked", "the CLI could not produce valid structured output", x);
      case "success": break;
    }
    if (result.is_error) {
      const text = `CLI reported an error result${result.terminal_reason ? ` (${result.terminal_reason})` : ""}${result.result ? `: ${result.result}` : ""}`;
      return done("API_ERROR_RESULT", result.terminal_reason === "blocking_limit" ? "blocked" : "failed", text, x);
    }
    if (exit.code !== 0 || exit.signal !== null) return done("EXIT_RESULT_CONFLICT", "failed", `a success result but the process exit was code ${String(exit.code)} / signal ${String(exit.signal)}`, x);
    if (result.structured_output === undefined) return done("NO_STRUCTURED_OUTPUT", "blocked", "the run ended without structured output", x);

    const i = interpretStructuredOutput(result.structured_output);
    switch (i.kind) {
      case "completed": return done("COMPLETED", "completed", "completed", x, i.output);
      case "blocked": return done("AGENT_BLOCKED", "blocked", i.reason, x);
      case "failed": return done("AGENT_FAILED", "failed", i.reason, x);
      case "invalid-envelope": case "not-envelope": return done("COMPLETED", "completed", "output passed through unmodified for engine validation", x, i.raw);
    }
  }

  /** Asks the process to stop and waits (bounded by the grace period) for it to be gone. Returns whether the exit was confirmed. */
  async #stop(proc: AgentProcess): Promise<boolean> {
    let cancel: () => void = () => {};
    const grace = new Promise<false>((resolve) => { cancel = this.#sched.after(this.#o.terminateGraceMs ?? 5_000, () => resolve(false)); });
    const gone = (async (): Promise<true> => {
      try { await proc.terminate(); } catch { /* the exit promise below decides */ }
      await proc.exited;
      return true;
    })();
    gone.catch(() => {});
    const ok = await Promise.race([gone, grace]);
    cancel();
    return ok;
  }
}
