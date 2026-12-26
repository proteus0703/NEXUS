/**
 * One supervised provider run. The only way to run an adapter: it refuses a live one, refuses a connection that is not
 * ready, serves the provider's tools through the ToolGateway, and stops at the first thing it cannot account for. On any
 * stop the gateway is sealed before the provider is told to cancel, so a provider that ignores the request can do nothing
 * more; what was still waiting its turn is judged after that.
 */
import { activityLog, type ToolActivity } from "./activity.ts";
import { chargeableConnection } from "../workspace/catalogue.ts";
import { modelMatches } from "./catalogue.ts";
import { AUTOMATIC } from "../effort/policy.ts";
import { UNTIL_REVOKED, canonicalMode, connectionReadiness, nativeRulesFor, nativeToolName, NATIVE_PERMISSION_MODES, type Connection, type ConnectionFacts } from "../capabilities/connection.ts";
import { RUNTIME_ROW, runtimeVerdict } from "./runtime.ts";
import { admissionProblem, type Admission } from "./admission.ts";
import { NexusError } from "../errors.ts";
import type { ExecutionSession } from "../execution/types.ts";
import { redact, scrubPaths } from "../redact.ts";
import { callKey, ToolGateway } from "./gateway.ts";
import type { ProviderAdapter, ProviderEvent, ProviderRun, ToolRecord, Usage } from "./types.ts";

export type RunCode =
  | "COMPLETED" | "NOT_READY" | "LIVE_NOT_AUTHORISED" | "ADAPTER_MISMATCH" | "PROVIDER_FAILED" | "PROVIDER_BLOCKED" | "PROTOCOL"
  | "UNMEDIATED_TOOL" | "TOOL_NOT_ALLOWED" | "UNEXPLAINED_CALL" | "BILLING_SOURCE" | "MODEL_MISMATCH" | "RUNTIME_MISMATCH"
  | "RECORDING_FAILED" | "CALL_LIMIT" | "TIMEOUT" | "CANCELLED" | "BUDGET_EXCEEDED" | "USAGE_UNREPORTED" | "APPROVAL_EXPIRED"
  /** No program of the provider ever ran: NEXUS refused the start, or it failed. The reason says which. */
  | "START_REFUSED";

export interface RunReport {
  status: "completed" | "blocked" | "failed" | "cancelled";
  code: RunCode;
  reason: string;
  /** Only on a completed run; still to be validated by the engine's schemas. */
  output?: unknown;
  turns: number;
  /** The limit of the run that ended it, where one did. */
  limit?: "turns" | "time" | "budget" | "usage" | "size" | "context";
  usage: Usage;
  /** Files the provider asked to change that the approved plan does not allow. Nothing was done to them. */
  outsidePlan?: string[];
  /** False only when no program of the provider ever ran: the refusal cost nothing. */
  started: boolean;
  /** The provider had handed over its result, whatever NEXUS then made of the run: its work may have been charged. */
  answered: boolean;
  /** The provider was told to stop and did not confirm that it had. */
  unconfirmed?: boolean;
  /** The program said it summarised its own conversation during this run. */
  compacted?: boolean;
  /** Standard Mode: how many times the provider's own tools acted. NEXUS recorded each; it did not mediate them. */
  nativeToolUses?: number;
  activity?: { calls: ToolActivity[]; omitted: number; omittedByTool: Record<string, number> };
  written?: string[];
  commandsRun?: string[];
  /** What the provider's own program says it refused. */
  denied?: Array<{ tool: string; input: Record<string, unknown> }>;
}

export interface SuperviseOptions {
  /**
   * For a Standard Mode run in a mode that asks: the name of NEXUS's approval tool, as the start report lists it. It is the
   * program's own to call for a prompt. The model using it as a tool is not a prompt, and ends the run.
   */
  promptTool?: string;
  /** Tools this run has besides what its role keeps of the connection's: verification the owner delegated. */
  also?: readonly string[];
  runId: string;
  adapter: ProviderAdapter;
  connection: Connection;
  facts: ConnectionFacts;
  session: ExecutionSession;
  record(entry: ToolRecord): void;
  prompt: string;
  timeoutMs: number;
  signal?: AbortSignal;
  maxEvents?: number;
  maxToolCalls?: number;
  /** What is left for this run of a limit over several runs; a reported cost past it stops the run. */
  maxCostUsd?: number;
  /** The reasoning setting for this run, decided by NEXUS; null for none. Absent: the connection's own. */
  effort?: string | null;
  /**
   * Standard Mode: the permission mode the launch was planned in; absent, the approved connection's own. The mode the program reports at its
   * start must be this one (D13-2). A native connection that names none is not ready, so one is always known.
   */
  plannedPermissionMode?: string;
  /** A live run only: the owner's authorisation as it held when the run was admitted (providers/admission.ts). */
  admission?: Admission;
  /** What `maxCostUsd` is left of, in words. */
  maxCostOf?: string;
  /** As `GatewayOptions.approved`. */
  approved?(path: string): boolean;
  /** Told why the run is being stopped, as soon as that is known and before the provider is told. */
  onStop?(code: RunCode, reason: string): void;
  /** Told each usage report as it arrives, so that it is kept even if the run is never seen to end. */
  onUsage?(report: { inputTokens: number; outputTokens: number; costUsdEstimate: number | null }): void;
  /** Told the moment the result arrives: from here the work may have been charged, however the run ends. */
  onAnswer?(turns: number): void;
  /** Told the start report once it has passed every test. */
  onStarted?(started: Extract<ProviderEvent, { type: "started" }>): void;
  /** The provider's conversation to continue, where there is one. */
  resume?: string;
  /** What that conversation is sent in place of the prompt. */
  followUp?: string;
}

/** The record of which model answered, where the connection names a kind of model and not one. */
export const MODEL_ROW = "model:";
const CANCEL_GRACE_MS = 5_000;

type Stop = { code: RunCode; reason: string };
/** Ends a run that nothing is wrong with, but that the owner has to decide about. */
const NEEDS_DECISION: readonly RunCode[] = ["PROVIDER_BLOCKED", "BUDGET_EXCEEDED", "USAGE_UNREPORTED", "APPROVAL_EXPIRED"];
const count = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) >= 0;
/** Why something was not started, in words the owner may be shown: no folder of this computer and no secret. */
export const notStarted = (why: unknown): string => {
  const said = why instanceof Error ? `${why instanceof NexusError ? `${why.code}: ` : ""}${why.message}` : String(why);
  return `the provider program was not started: ${redact(scrubPaths(said))}`.slice(0, 500);
};

/** `cost` adds up what was reported: a limit passed by that is passed, whatever other reports left out. */
function overLimit(used: Usage, cost: number, c: Connection): string | null {
  const l = c.limits;
  if (l?.maxInputTokens !== undefined && used.inputTokens > l.maxInputTokens) return "more input tokens than the connection allows";
  if (l?.maxOutputTokens !== undefined && used.outputTokens > l.maxOutputTokens) return "more output tokens than the connection allows";
  if (l?.maxCostUsdEstimate !== undefined && cost > l.maxCostUsdEstimate) return "a higher cost estimate than the connection allows";
  return null;
}
/** A limit that nothing was reported against has not been kept: it is unknown. */
/** A charge is possible and an amount of money is to be held to: the connection's limit, or what the run was given. */
const moneyHeld = (c: Connection, maxCostUsd: number | undefined): boolean => chargeableConnection(c)
  && (maxCostUsd !== undefined || c.limits?.maxCostUsdEstimate !== undefined || c.limits?.maxTotalCostUsdEstimate !== undefined);

function unchecked(used: Usage, c: Connection, maxCostUsd: number | undefined): boolean {
  const l = c.limits;
  const tokens = l?.maxInputTokens !== undefined || l?.maxOutputTokens !== undefined;
  return (tokens && used.reports === 0) || (used.costUsdEstimate === null && (l?.maxCostUsdEstimate !== undefined || moneyHeld(c, maxCostUsd)));
}

export async function superviseRun(o: SuperviseOptions): Promise<RunReport> {
  const c = o.connection;
  let turns = 0;
  const used: Usage = { reports: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: null };
  /** The reported costs added up, and whether a report came without one: the total is then not known. */
  let reportedCost = 0;
  let costless = false;
  let unsaid = false;
  const record = (outcome: ToolRecord["outcome"], code: string): boolean => {
    try { o.record({ runId: o.runId, seq: 0, tool: "run", subject: c.id, inputSha256: "", outcome, code, at: new Date().toISOString() }); return true; }
    catch { return false; }
  };
  /** Standard Mode (NEXUS-13): the tools of the provider's own program that the owner approved, by name. */
  const native = c.execution === "native";
  /** A reviewer keeps only the reading tools, whatever the connection names: the same narrowing the launch plan applies. */
  const nativeNames = new Set([...nativeRulesFor(c.nativeTools ?? [], o.session?.owner?.role), ...(o.also ?? [])].map(nativeToolName));
  /**
   * What the provider's program has around it that is the owner's own configuration of it (plugins, other tool servers, hooks, subagents, background
   * tasks, an allowed permission mode). These stay in force under the provider's own rules and are recorded. What a subagent reports using is
   * checked by name like the main thread's (the parser reports each of its tool uses). NEXUS reads what the program reports: it cannot prevent
   * what the program has already done, and says so.
   */
  const nativeAllowed = (name: string): boolean => native && nativeNames.has(nativeToolName(name));
  const plannedMode = canonicalMode(o.plannedPermissionMode ?? c.permissionMode ?? "");
  let nativeUses = 0;
  /** What the program's own tools were asked and what it says came of them. */
  const activity = activityLog();
  /** The paths its file tools named, as given (the record's copy is blanked): what a run wrote by name is not "generated". */
  const written: string[] = [];
  /** Its commands, and of them those it reported as having run: what each says it writes is what can count as generated. */
  const asked = new Map<string, string>();
  const commandsRun: string[] = [];
  let denied: RunReport["denied"];
  let refused: (() => string[]) | undefined;
  /** Set once the adapter has started a run, and once a result has arrived. */
  let run: ProviderRun | undefined;
  let begun = false;
  let answered = false;
  let compacted = false;
  /** Which limit ended the run, where one did. */
  let limit: RunReport["limit"];
  const ran = (): boolean => begun && run?.ran?.() !== false;
  const end = (code: RunCode, reason: string, output?: unknown): RunReport => {
    const status = code === "COMPLETED" ? "completed" : NEEDS_DECISION.includes(code) ? "blocked" : code === "CANCELLED" ? "cancelled" : "failed";
    if (!record(code === "COMPLETED" ? "done" : "failed", code === "COMPLETED" ? "" : code) && code === "COMPLETED") {
      return { status: "failed", code: "RECORDING_FAILED", reason: "the outcome could not be recorded", turns, usage: used, started: ran(), answered };
    }
    const outsidePlan = refused?.() ?? [];
    const ended = code === "TIMEOUT" ? "time" as const : code === "PROVIDER_FAILED" || code === "PROVIDER_BLOCKED" || limit === "size" ? limit : undefined;
    return { status, code, reason, turns, ...(ended ? { limit: ended } : {}), ...(compacted ? { compacted } : {}), usage: used, started: ran(), answered, ...(code === "COMPLETED" ? { output } : {}), ...(outsidePlan.length ? { outsidePlan } : {}), ...(nativeUses ? { nativeToolUses: nativeUses } : {}), ...(activity.calls().length ? { activity: { calls: activity.calls(), omitted: 0, omittedByTool: {} }, written, commandsRun } : {}), ...(denied ? { denied } : {}) };
  };

  // Live execution runs only for a native connection the owner authorised for this configuration, with an adapter that says it is live.
  if (o.adapter.transport !== c.transport) return end("LIVE_NOT_AUTHORISED", "the adapter and the connection do not have the same transport");
  if (c.transport !== "synthetic") {
    const why = admissionProblem(c, o.admission, o.facts.now);
    if (why !== null || o.adapter.transport !== "live") return end("LIVE_NOT_AUTHORISED", why ?? "live provider execution is not authorised");
  }
  if (o.adapter.id !== c.adapterId) return end("ADAPTER_MISMATCH", "the adapter is not the one the connection names");
  const ready = connectionReadiness(c, o.facts);
  if (!ready.ready) return end("NOT_READY", ready.reason);
  if (o.signal?.aborted) return end("CANCELLED", "the run was cancelled before it started");
  if (!record("requested", "")) return { status: "failed", code: "RECORDING_FAILED", reason: "the run could not be recorded, so it was not started", turns, usage: used, started: false, answered: false };

  let interrupt: (stop: Stop) => void = () => {};
  const interrupted = new Promise<Stop>((resolve) => { interrupt = resolve; });
  const ended = new AbortController();
  /** NEXUS stops serving the run's tools, and says so, before anything else happens. A halt waits for no record. */
  const shut = (why: string): void => { gateway.seal(); ended.abort(why); };
  const gateway = new ToolGateway({
    runId: o.runId, session: o.session, allow: c.tools, record: o.record,
    onViolation: (v) => { shut(v.code); interrupt({ code: v.code, reason: v.message }); },
    ...(o.maxToolCalls === undefined ? {} : { maxCalls: o.maxToolCalls }),
    ...(o.approved === undefined ? {} : { approved: o.approved }),
  });
  refused = () => [...gateway.outsidePlan];
  const onAbort = (): void => {
    shut(typeof o.signal?.reason === "string" ? o.signal.reason : "CANCELLED");
    interrupt({ code: "CANCELLED", reason: "the run was cancelled" });
  };
  o.signal?.addEventListener("abort", onAbort, { once: true });
  // The run may not outlast the approval it starts under: the gates have passed, so there is one and it has time left.
  const left = o.facts.approval && o.facts.approval.expiresAt !== UNTIL_REVOKED ? Date.parse(o.facts.approval.expiresAt) - Date.parse(o.facts.now) : undefined;
  const expiry: Stop = { code: "APPROVAL_EXPIRED", reason: "the owner's approval ran out while the run was in flight" };
  const last: Stop = left !== undefined && left < o.timeoutMs ? expiry : { code: "TIMEOUT", reason: `no result within ${o.timeoutMs} ms` };
  const timer = setTimeout(() => { shut(last.code); interrupt(last); }, Math.min(o.timeoutMs, left ?? o.timeoutMs));

  const uses: string[] = [];
  let started = false;
  let result: { completed: true; output: unknown } | { completed: false; code: RunCode; reason: string } | undefined;

  /** Checks one event; returns why the run must stop now, if it must. */
  const apply = (e: ProviderEvent): Stop | null => {
    if (e.type === "invalid") { limit = e.limit ?? limit; return { code: "PROTOCOL", reason: e.reason }; }
    if (e.type === "failed") {
      if (result?.completed) return { code: "PROTOCOL", reason: "a failure after the result" };
      if (!result) {
        limit = e.limit;
        turns = e.turns ?? turns;
      }
      result ??= { completed: false, code: e.blocked ? "PROVIDER_BLOCKED" : "PROVIDER_FAILED", reason: e.reason };
      return null;
    }
    if (e.type === "started") {
      if (started) return { code: "PROTOCOL", reason: "the provider started twice" };
      started = true;
      // Standard Mode: the provider's own tools are allowed where the owner approved them; everything else is still refused.
      const unlisted = e.foreign.filter((x) => !nativeAllowed(x));
      const context = e.context ?? [];
      if (native) {
        // The mode the program reports is the mode this configuration was approved to launch in: another one is another launch (D13-2).
        const reported = e.permissionMode === undefined ? undefined : canonicalMode(e.permissionMode);
        if (reported === undefined) return { code: "UNMEDIATED_TOOL", reason: "the provider did not report its permission mode, so it cannot be compared with the one approved" };
        if (!NATIVE_PERMISSION_MODES.includes(reported)) return { code: "UNMEDIATED_TOOL", reason: `the provider reported the permission mode ${e.permissionMode}, which leaves no prompt in force` };
        if (plannedMode === "" || reported !== plannedMode) return { code: "UNMEDIATED_TOOL", reason: `the provider reported the permission mode ${e.permissionMode}, not the approved ${plannedMode || "none"}` };
        for (const t of context) if (!record("done", `native-context:${t}`.slice(0, 80))) return { code: "RECORDING_FAILED", reason: "the provider's setting could not be recorded" };
      } else {
        const odd = [...context, ...(e.permissionMode !== undefined && e.permissionMode !== "dontAsk" ? [`permission-mode:${e.permissionMode}`] : [])];
        if (odd.length > 0) return { code: "UNMEDIATED_TOOL", reason: `the provider has settings NEXUS does not mediate: ${odd.join(", ")}` };
      }
      if (unlisted.length > 0) return { code: "UNMEDIATED_TOOL", reason: `the provider has tools ${native ? "the owner did not approve" : "NEXUS does not mediate"}: ${unlisted.join(", ")}` };
      const extra = e.tools.filter((t) => !gateway.offered.some((n) => n === t) && !(native && o.promptTool !== undefined && t === o.promptTool));
      if (extra.length > 0) return { code: "TOOL_NOT_ALLOWED", reason: `the provider was given tools this run does not offer: ${extra.join(", ")}` };
      // An update of the program within its major version is taken up and recorded; everything else of this report is what shows it compatible.
      const version = runtimeVerdict(c.runtime, e.runtime);
      if (!version.ok) return { code: "RUNTIME_MISMATCH", reason: version.why };
      if (version.updated && !record("done", `${RUNTIME_ROW}${e.runtime}`.slice(0, 80))) return { code: "RECORDING_FAILED", reason: "the program's version could not be recorded" };
      if (!modelMatches(c.model, e.model)) return { code: "MODEL_MISMATCH", reason: `the model is ${e.model || "unknown"}, not the approved ${c.model}` };
      // Where the connection names "the current model of a kind", which one answered is recorded.
      if (e.model !== c.model && !record("done", `${MODEL_ROW}${e.model}`.slice(0, 80))) return { code: "RECORDING_FAILED", reason: "the model could not be recorded" };
      if (e.billing === "unknown" || !c.billingAllowed.includes(e.billing)) return { code: "BILLING_SOURCE", reason: `the billing source is ${e.billing}, which is not allowed` };
      // The start report passed every test: what it showed is what a separate check would have shown.
      try { o.onStarted?.(e); } catch { /* the run does not depend on the note */ }
      return null;
    }
    if (!started) {
      // Observed in every owner-run call (Q1, Q1b, Q2b): the owner's own start hooks report BEFORE the program's start report. For a native connection
      // that is the owner's configuration at work, recorded like any later hook; everything else before the start report still ends the run, and the
      // start report itself is judged in full when it comes. A mediated connection is unchanged: nothing may come first.
      if (native && e.type === "context" && e.kind === "hook") return record("done", "native-context:hook") ? null : { code: "RECORDING_FAILED", reason: "a native event could not be recorded" };
      return { code: "PROTOCOL", reason: "the provider did not report how it started" };
    }
    switch (e.type) {
      case "tool-use":
        if (native && o.promptTool !== undefined && e.tool === o.promptTool) return { code: "UNMEDIATED_TOOL", reason: "the model used the approval tool itself: only the provider's program may ask the owner through it" };
        uses.push(callKey(e.tool, e.input)); return null;
      case "tool-result": {
        activity.result(e);
        const command = asked.get(e.callId);
        if (command !== undefined && (e.ok || e.exit !== undefined || /^Exit code \d+/.test(e.text ?? ""))) commandsRun.push(command);
        return null;
      }
      case "foreign-tool":
        activity.use(e.callId, e.name, e.input);
        if (e.callId !== undefined) { const command = (e.input as { command?: unknown } | undefined)?.command; if (typeof command === "string") asked.set(e.callId, command); }
        if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(e.name)) {
          const given = (e.input ?? {}) as Record<string, unknown>;
          for (const key of ["file_path", "notebook_path", "path"]) if (typeof given[key] === "string") written.push(...(given[key] as string).split(", "));
        }
        if (nativeAllowed(e.name)) {
          // The provider's own tool, under the provider's own permission prompts. NEXUS cannot prevent it, so it records that it happened.
          nativeUses += 1;
          return record("done", `native:${e.name}`.slice(0, 80)) ? null : { code: "RECORDING_FAILED", reason: "a native tool use could not be recorded" };
        }
        return { code: "UNMEDIATED_TOOL", reason: `the provider used ${e.name}, which ${native ? "the owner did not approve (reported after the fact: the run is ended, what was done is not undone)" : "NEXUS does not mediate"}` };
      case "context":
        // The program looking after its own memory is neither a tool nor a setting: it is noted, and what was told is told again later.
        if (e.kind === "compaction") { compacted = true; return !native || record("done", "native-context:compaction") ? null : { code: "RECORDING_FAILED", reason: "a native event could not be recorded" }; }
        // The owner's own provider configuration at work, not a tool: recorded for a native connection, refused for a mediated one.
        if (!native) return { code: "UNMEDIATED_TOOL", reason: `the provider reported ${e.kind}, which NEXUS does not mediate` };
        return record("done", `native-context:${e.kind}`) ? null : { code: "RECORDING_FAILED", reason: "a native event could not be recorded" };
      case "model": return modelMatches(c.model, e.model) ? null : { code: "MODEL_MISMATCH", reason: `the model changed to ${e.model}` };
      case "billing": return e.billing !== "unknown" && c.billingAllowed.includes(e.billing) ? null : { code: "BILLING_SOURCE", reason: `the billing source became ${e.billing}` };
      case "usage": {
        const cost = e.costUsdEstimate;
        if (!count(e.inputTokens) || !count(e.outputTokens) || !(cost === null || (Number.isFinite(cost) && cost >= 0))) return { code: "PROTOCOL", reason: "a usage report that is not a count" };
        reportedCost = Math.round((reportedCost + (cost ?? 0)) * 1e9) / 1e9;
        costless ||= cost === null;
        used.costUsdEstimate = costless ? null : reportedCost;
        used.inputTokens += e.inputTokens;
        used.outputTokens += e.outputTokens;
        // A cached count is believed only where it is a part of the input it is said of; a total not every report gave says so.
        const cached = e.cachedInputTokens !== undefined && count(e.cachedInputTokens) && e.cachedInputTokens <= e.inputTokens ? e.cachedInputTokens : undefined;
        if (cached !== undefined) used.cachedInputTokens = (used.cachedInputTokens ?? 0) + cached;
        unsaid ||= cached === undefined;
        if (unsaid && used.cachedInputTokens !== undefined) used.cachedPartial = true;
        used.reports += 1;
        try { o.onUsage?.({ inputTokens: e.inputTokens, outputTokens: e.outputTokens, costUsdEstimate: cost }); }
        catch { return { code: "RECORDING_FAILED", reason: "what the run used could not be recorded" }; }
        // Where this could be charged and a limit has to hold, a cost that is not said ends the run.
        if (cost === null && moneyHeld(c, o.maxCostUsd)) {
          return { code: "USAGE_UNREPORTED", reason: "the provider did not say what it cost, so the cost limit cannot be held" };
        }
        const over = overLimit(used, reportedCost, c)
          ?? (o.maxCostUsd !== undefined && reportedCost > o.maxCostUsd ? `a higher cost than was left of ${o.maxCostOf ?? "the connection's total limit"}` : null);
        return over === null ? null : { code: "BUDGET_EXCEEDED", reason: `the provider reports ${over}` };
      }
      case "completed":
        if (result) return { code: "PROTOCOL", reason: "more than one result" };
        turns = e.turns;
        answered = true;
        result = { completed: true, output: e.output };
        denied = e.denied;
        try { o.onAnswer?.(turns); } catch { /* the report says it too */ }
        return null;
      default: return { code: "PROTOCOL", reason: "an event of an unknown kind" };
    }
  };

  let stop: Stop | null = null;
  try {
    // What was decided for this run, where something was; else the connection's own setting. "automatic" is NEXUS's word only.
    const effort = o.effort !== undefined ? o.effort : c.effort === AUTOMATIC ? null : c.effort ?? null;
    run = o.adapter.start({ runId: o.runId, model: c.model, prompt: o.prompt, signal: ended.signal, ...(o.resume === undefined ? {} : { resume: o.resume }), ...(o.followUp === undefined ? {} : { followUp: o.followUp }), ...(effort === null ? {} : { effort }), ...(left === undefined ? {} : { authorisedMs: left }) }, gateway);
    begun = true;
    const events = run.events[Symbol.asyncIterator]();
    for (let count = 1; ; count += 1) {
      const next = await Promise.race([interrupted, events.next()]);
      if ("code" in next) { stop = next; break; }
      stop = o.signal?.aborted ? { code: "CANCELLED", reason: "the run was cancelled" } : gateway.violation
        ? { code: gateway.violation.code, reason: gateway.violation.message } : null;
      if (stop || next.done) break;
      const tooMany = o.maxEvents !== undefined && count > o.maxEvents;
      if (tooMany) limit = "size";
      stop = tooMany ? { code: "PROTOCOL", reason: "the provider sent too many events" } : apply(next.value);
      if (stop) break;
    }
  } catch (e) {
    // What failed before any program ran is told as it is: there was no output to read.
    stop = o.signal?.aborted ? { code: "CANCELLED", reason: "the run was cancelled" }
      : ran() ? { code: "PROVIDER_FAILED", reason: "the provider's output could not be read" }
      : { code: "START_REFUSED", reason: notStarted(e) };
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
    shut(stop?.code ?? "the run is over");
  }

  const stopped = async (s: Stop): Promise<RunReport> => {
    // NEXUS's own safeguard on size is told as the run's end, not as the provider breaking a rule.
    try { if (limit !== "size") o.onStop?.(s.code, s.reason); } catch { /* the report says it too */ }
    const confirmed = run === undefined || await cancel(run);
    // Only now, with the token gone and the program told to end, is what was still waiting judged.
    await gateway.judge();
    const report = end(s.code, s.reason);
    return confirmed ? report : { ...report, unconfirmed: true };
  };
  if (stop) return stopped(stop);
  // What waited behind a request that was still being served is judged now; a violation found only here ends the run too.
  await gateway.judge();
  if (gateway.violation) return stopped({ code: gateway.violation.code, reason: gateway.violation.message });
  if (!ran() && (!result || (!result.completed && result.code === "PROVIDER_FAILED"))) {
    return end("START_REFUSED", notStarted(result?.reason ?? "the adapter ended without starting it"));
  }
  /** A run that ended on its own is also asked to end, once: where what it started is seen not to be gone, the run is reported as not confirmed. A detached program is not seen. */
  const settled = async (r: RunReport): Promise<RunReport> => (run === undefined || c.transport !== "live" || !ran() || await cancel(run) ? r : { ...r, unconfirmed: true });
  if (!result) return settled(end("PROTOCOL", "the provider's output ended without a result"));
  if (!result.completed) return settled(end(result.code, result.reason));

  // Every use the stream reported must be a request NEXUS received, and the other way round.
  const unmatched = [...gateway.calls];
  for (const use of uses) {
    const at = unmatched.indexOf(use);
    if (at < 0) return settled(end("UNMEDIATED_TOOL", `the provider reported using ${use.slice(0, use.lastIndexOf(" "))}, but NEXUS never received the request`));
    unmatched.splice(at, 1);
  }
  if (unmatched.length > 0) return settled(end("UNEXPLAINED_CALL", `NEXUS received ${unmatched.length} tool request(s) that the model did not make`));
  if (unchecked(used, c, o.maxCostUsd)) return settled(end("USAGE_UNREPORTED", "the provider did not report the usage that the connection's limits are checked against"));
  return settled(end("COMPLETED", "completed", result.output));
}

/** Asks the provider to stop, and does not wait for ever for it to say it has. False: it has not said so. */
async function cancel(run: ProviderRun): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), CANCEL_GRACE_MS); });
  const confirmed = await Promise.race([(async () => { await run.cancel(); })().then(() => true, () => false), grace]);
  clearTimeout(timer);
  return confirmed;
}
