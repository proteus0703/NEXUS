/** What records call NEXUS's SYNTHETIC stand-in provider. Its own module, so that the export can name it without the runner. */
import type { ExecutionSummary, RunOrigin } from "./model.ts";
export const STANDIN_PROVIDER_ID = "nexus-standin";
export const STANDIN_PROVIDER_NAME = "NEXUS stand-in (SYNTHETIC)";

/**
 * What a record shows of the connections that start a vendor's own program, and of the runs made on them. Each class rests
 * on what was recorded and on nothing else, and a run is in the weakest class its record supports:
 *  - configured: the connection is set up for the project or was named by a run. It says nothing of any run.
 *  - requestedNotStarted: NEXUS recorded that it was about to ask, and the run ended START_REFUSED: no program ran.
 *  - unconfirmed: asked, not refused at the start, and nothing of the program is on record: it may or may not have run.
 *  - startedOnly: the program was heard from (its start-up hooks, plug-ins or settings are on record, or the run ended with a
 *    result), and no turn, tool use or token usage is. The program started; that a model was called is not shown.
 *  - modelCalled: a turn, a tool use or token usage is on record. Those come only from a model's answer.
 * usageReported lists, apart from all of that, the runs whose program reported usage, with its own cost estimate if it gave one.
 */
export interface LiveUse {
  configured: string[]; requestedNotStarted: string[]; unconfirmed: string[]; startedOnly: string[]; modelCalled: string[];
  usageReported: Array<{ runId: string; inputTokens: number; outputTokens: number; costUsdEstimate: number | null }>;
  /**
   * Runs whose connection is on no record that says what it was (neither a connection this version knows nor one that was saved), and of which
   * nothing the vendor's program reported is on record either. They are in no class above and are not the stand-in's: what made them cannot
   * be told. Absent when there are none, so that a record without them reads as it always did.
   */
  unresolved?: string[];
}

export type { ExecutionSummary, RunOrigin };
export type LiveRunKind = ReturnType<typeof classifyLiveRun>;
/** `kinds`: for each run whose origin is real, its class in the evidence record (classifyLiveRun). */
export function summariseExecution(origins: readonly RunOrigin[], kinds: readonly LiveRunKind[] = []): ExecutionSummary {
  const k = (x: LiveRunKind): number => kinds.filter((y) => y === x).length;
  const shown = { modelCalled: k("model-called"), startedOnly: k("started-only"), startRefused: k("requested-not-started"), unconfirmed: k("unconfirmed"), notRequested: k("not-requested") };
  const n = (o: RunOrigin): number => origins.filter((x) => x === o).length;
  const real = n("real"), synthetic = n("synthetic"), unresolved = n("unresolved");
  const classification = origins.length === 0 ? "none" : unresolved > 0 ? "unresolved" : real > 0 && synthetic > 0 ? "mixed" : real > 0 ? "real" : "synthetic";
  return { classification, real, synthetic, unresolved, shown };
}
/** What is said of runs that cannot be classed. */
export const unresolvedSentence = (ids: readonly string[]): string =>
  `Not classified: for ${ids.length} run(s) (${ids.join(", ")}) the connection is on no record that says what it was. They are not counted as a real provider's and not as the stand-in's: whether a model was called, and whether their figures are a vendor's or made up, cannot be told from this record.`;
/**
 * What is recorded of one run on such a connection. `startupReported`: a row for the program's own start-up (a hook, a
 * plug-in, a setting), which it writes before any model is asked. `toolReported`: a row for a tool use, which only a
 * model's answer contains. `usageTokens`: the tokens the program reported, 0 when it reported none.
 */
export interface LiveRunEvidence { asked: boolean; status: string; code: string; turns: number; usageTokens: number; startupReported: boolean; toolReported: boolean }
/** "not-requested": the provider was never asked, so the run is in no class. A request alone confirms nothing, and a start-up alone no model call. */
export function classifyLiveRun(e: LiveRunEvidence): "not-requested" | "requested-not-started" | "unconfirmed" | "started-only" | "model-called" {
  if (!e.asked) return "not-requested";
  if (e.code === "START_REFUSED") return "requested-not-started";
  if (e.turns > 0 || e.toolReported || e.usageTokens > 0) return "model-called";
  if (e.startupReported || e.status === "completed") return "started-only";
  return "unconfirmed";
}
/** Whether the record holds runs that cannot be classed: then nothing may be said of all its runs together, in any state. */
export const hasUnresolved = (live: LiveUse): boolean => (live.unresolved?.length ?? 0) > 0;
/**
 * The strongest thing the record shows. Only "model-called" means that a model was called. "none" means that every run on record is the
 * stand-in's, and is said only when that is known: where nothing of a real provider is shown and a run cannot be classed, the state is
 * "unresolved", never "none". With something of a real provider shown, the state is that one, and hasUnresolved says what else there is.
 */
export const liveState = (live: LiveUse): "none" | "unresolved" | "configured" | "unconfirmed" | "started" | "model-called" =>
  live.modelCalled.length > 0 ? "model-called" : live.startedOnly.length > 0 ? "started" : live.unconfirmed.length > 0 ? "unconfirmed"
    : live.configured.length > 0 || live.requestedNotStarted.length > 0 ? "configured" : hasUnresolved(live) ? "unresolved" : "none";
/** What a record of provider runs says of itself: one sentence for each thing it shows, and none for what it does not. */
export function liveSentences(live: LiveUse): string[] {
  const out: string[] = [];
  const runs = (ids: string[]) => `${ids.length} run(s) (${ids.join(", ")})`;
  if (live.configured.length) out.push(`Set up: a connection that starts a vendor's own program (${live.configured.join(", ")}). Being set up, approved or given to a role is not a run.`);
  if (live.requestedNotStarted.length) out.push(`Requested but not started: for ${runs(live.requestedNotStarted)} NEXUS recorded that it was about to ask the program, and the program was not started (START_REFUSED). No model was called for them and they used nothing.`);
  if (live.unconfirmed.length) out.push(`Not confirmed: for ${runs(live.unconfirmed)} the request is on record and nothing the program reported is. Whether the program ran, called a model or used anything cannot be told from this record.`);
  if (live.startedOnly.length) out.push(`Program started, model call not shown: for ${runs(live.startedOnly)} the vendor's program reported its own start-up or ended with a result, and no turn, tool use or token usage is on record. That the program started is shown. Whether a model was called or anything was used cannot be told from this record.`);
  if (live.modelCalled.length) out.push(`Model call shown: for ${runs(live.modelCalled)} the vendor's program reported a turn, a tool use or token usage, so it ran and a model was called.`);
  if (live.unconfirmed.length + live.startedOnly.length + live.modelCalled.length > 0) {
    out.push(live.usageReported.length
      ? `Reported usage: ${live.usageReported.map((u) => `${u.runId}: ${u.inputTokens} input and ${u.outputTokens} output tokens, ${u.costUsdEstimate === null ? "no cost reported" : `estimated cost USD ${u.costUsdEstimate}`}`).join("; ")}. These are the program's own figures; a cost is its estimate and not a charge. For a run not listed, no usage was reported and what it used is not known. What was charged, or taken from a subscription's allowance, is not in this record.`
      : "Reported usage: none. No program reported usage or a cost for these runs, so what they used is not known from this record.");
  }
  return out;
}
