/**
 * Who a connection signs in to, which model it asks for, and what it may do, kept apart (NEXUS-08). A provider fixes the
 * program and how it is signed in; a model fixes its reasoning settings and what pays for it; the execution capabilities
 * (tools, programs, egress, limits) are the owner's and belong to neither.
 *
 * A model is known in one of three ways, and each definition says which (NEXUS-15C): "discovered" (the provider listed it on this computer),
 * "documented" (a name from the vendor's documentation, built in here: a suggestion, not a finding), or "manual" (typed by the owner, unverified).
 */
import { NexusError } from "../errors.ts";
import { NATIVE_PERMISSION_MODES, type Connection, type RunLimits } from "../capabilities/connection.ts";
import type { Inference } from "../effort/exempt.ts";
import { AUTOMATIC } from "../effort/policy.ts";
import { PROGRAM_TOOLS, TOOL_NAMES, type BillingSource, type ToolName, type Transport } from "./types.ts";
import { standardDisclosureDigest } from "../standard/disclosure.ts";
import { CODEX_STANDARD_NOTE } from "./program-facts.ts";

export interface ProviderDefinition {
  id: string; name: string;
  adapterId: string; transport: Transport;
  /** The version of the provider program a connection is made for. */
  runtime: string;
  signIn: string;
  /** Null: available. Otherwise why nothing can be made of it. */
  unavailable: string | null;
  /**
   * How it is run (NEXUS-15). "native": the vendor's own program with its own tools, as a Standard Mode connection. "mediated": a model with no
   * tools of its own, given NEXUS's. Absent: NEXUS's stand-in.
   */
  kind?: "native" | "mediated";
  /** Any model name may be given for it (Expert mode), so that a new model needs no change to NEXUS. The settings and billing of such a model are these. */
  open?: { efforts: readonly string[]; billing: BillingSource; chargeable: boolean; inference?: Inference };
  /** The only permission modes a connection to it may launch in. Absent: every mode that leaves the provider's prompts in force. */
  permissionModes?: readonly string[];
  /** What the shared Standard Mode text does not say of this provider, shown beside it where the owner consents (NEXUS-15C, F5). */
  standardNote?: readonly string[];
  /**
   * Whether the provider can be asked which models it has (NEXUS-15C). "listed": it is asked, and what it lists is "discovered". "none-documented":
   * the vendor documents no way to list the models of the owner's account without an API key, which NEXUS does not use for a signed-in
   * connection: the built-in names are suggestions from the documentation, and any other name is typed by hand and unverified.
   */
  modelListing?: "listed" | "none-documented";
}
export interface ModelDefinition {
  providerId: string; id: string; name: string;
  /** The reasoning settings the model takes, in the provider's words. Empty: it takes none. */
  efforts: readonly string[];
  /** Where its inference runs: "local" alone is exempt from automatic effort (NEXUS-10). Absent: hosted, or a stand-in for one. */
  inference?: Inference;
  billing: BillingSource;
  /** Using it costs money or a paid allowance: never picked by default, and saved only with that said (D9). */
  chargeable: boolean;
  /** Whether its program says what a run used, which limits are checked against. */
  reportsUsage: boolean;
  /** How NEXUS knows of it. Absent: documented (built in). */
  source?: ModelSource;
}
export type ModelSource = "discovered" | "documented" | "manual";
export const modelSource = (m: Pick<ModelDefinition, "source">): ModelSource => m.source ?? "documented";
export interface Catalogue { providers: readonly ProviderDefinition[]; models: readonly ModelDefinition[] }

const CLAUDE_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_ALIASES: readonly string[] = ["opus", "sonnet", "haiku", "fable"];
const CODEX_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
/** Names no model to Codex, which then uses the one it is set to. */
export const CODEX_DEFAULT_MODEL = "default";
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,99}$/;

export const CATALOGUE: Catalogue = {
  providers: [
    { id: "nexus-standin", name: "NEXUS stand-in (SYNTHETIC)", adapterId: "synthetic-process", transport: "synthetic", runtime: "synthetic-1", signIn: "None: it is a program of NEXUS's own.", unavailable: null },
    {
      // The version a new connection is set up with: the earliest one the live qualifications ran on (2.1.353, Q1 to Q5b). A later update of the same
      // major version runs under it without a change here, to the connection or to its approval (providers/runtime.ts); 2.1.354 was the first.
      id: "claude-code", name: "Claude Code", adapterId: "claude-code", transport: "live", runtime: "2.1.353",
      signIn: "The vendor's own sign-in, made by the owner in the vendor's program. NEXUS never sees it.",
      // Available only as a Standard Mode connection (NEXUS-14): the vendor's own program, unmodified. Running it still needs the owner's separate live authorisation.
      unavailable: null, kind: "native", open: { efforts: CLAUDE_EFFORTS, billing: "subscription", chargeable: true }, modelListing: "none-documented",
    },
    {
      // Built from the vendor's documentation; run live so far as Architect only (Q8). The version is the installed one, found when
      // NEXUS looks for providers; until then nothing can be made of it.
      id: "codex", name: "OpenAI Codex", adapterId: "codex", transport: "live", runtime: "",
      signIn: "The vendor's own sign-in, made by the owner in the vendor's program. NEXUS never sees it.",
      unavailable: "Codex was not found on this computer. Install OpenAI's Codex program, sign in to it yourself, then press Look for providers.",
      kind: "native", open: { efforts: CODEX_EFFORTS, billing: "subscription", chargeable: true }, permissionModes: ["dontAsk"], standardNote: CODEX_STANDARD_NOTE, modelListing: "none-documented",
    },
    {
      id: "ollama", name: "Ollama (models on this computer)", adapterId: "ollama", transport: "live", runtime: "",
      signIn: "None: the models run on this computer.",
      unavailable: "Ollama did not answer on this computer. Install and start Ollama, then press Look for providers.",
      kind: "mediated", open: { efforts: [], billing: "local", chargeable: false, inference: "local" }, modelListing: "listed",
    },
  ],
  models: [
    { providerId: "nexus-standin", id: "synthetic-model-1", name: "Stand-in model 1", efforts: [], billing: "local", chargeable: false, reportsUsage: true },
    { providerId: "nexus-standin", id: "synthetic-model-2", name: "Stand-in model 2, with reasoning settings", efforts: ["low", "medium", "high"], billing: "local", chargeable: false, reportsUsage: true },
    // 5.6: the vendor's model and Claude Code documentation on 2026-12-22 (Claude Code 2.1.354 or later runs it). 5.5 stays: connections and records name it.
    { providerId: "claude-code", id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", efforts: CLAUDE_EFFORTS, billing: "subscription", chargeable: true, reportsUsage: true },
    { providerId: "claude-code", id: "claude-opus-5-6", name: "Claude Opus 5.6", efforts: CLAUDE_EFFORTS, billing: "subscription", chargeable: true, reportsUsage: true },
    { providerId: "claude-code", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"], billing: "subscription", chargeable: true, reportsUsage: true },
    // The vendor's own names for "the current model of this kind" (its model configuration page): which model answered is recorded with each run.
    ...(["opus", "sonnet", "haiku", "fable"] as const).map((alias) => ({
      providerId: "claude-code", id: alias, name: `Claude ${alias[0]!.toUpperCase()}${alias.slice(1)} (the current one)`, efforts: CLAUDE_EFFORTS, billing: "subscription" as const, chargeable: true, reportsUsage: true,
    })),
    { providerId: "claude-code", id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: CLAUDE_EFFORTS, billing: "subscription", chargeable: true, reportsUsage: true },
    { providerId: "claude-code", id: "claude-haiku-5-5", name: "Claude Haiku 5.5", efforts: CLAUDE_EFFORTS, billing: "subscription", chargeable: true, reportsUsage: true },
    { providerId: "claude-code", id: "claude-fable-5-2", name: "Claude Fable 5.2", efforts: CLAUDE_EFFORTS, billing: "subscription", chargeable: true, reportsUsage: true },
    // "default": no model is named, and Codex uses the one it is set to. The others are the names in the vendor's documentation on 2026-12-21;
    // any other name can be typed in Expert mode.
    { providerId: "codex", id: CODEX_DEFAULT_MODEL, name: "Codex's own default model", efforts: CODEX_EFFORTS, billing: "subscription", chargeable: true, reportsUsage: true },
    ...["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"].map((id) => ({ providerId: "codex", id, name: id, efforts: CODEX_EFFORTS, billing: "subscription" as const, chargeable: true, reportsUsage: true })),
  ],
};

/**
 * Whether the model a program reports is the one a connection asks for. A vendor's alias ("opus") stands for whichever model of that family is
 * current, so a new model needs no change here: the reported name must be of that family, and which one it was is recorded.
 */
export function modelMatches(asked: string, reported: string): boolean {
  if (asked === reported) return true;
  return CLAUDE_ALIASES.includes(asked) && new RegExp("^claude-" + asked + "-[a-z0-9.-]{1,40}$", "i").test(reported);
}

/** What was found on this computer, laid over the built-in list: versions, whether a provider can be used at all, and the models it has. */
/**
 * `signIn`: what the program said when asked without running anything. "ok": signed in the way NEXUS runs it. "none": not signed in. "incompatible":
 * signed in another way, which a run would refuse (Codex on an API key: NEXUS runs Codex on a ChatGPT sign-in only). Absent where it cannot be
 * asked (Claude Code) or there is no sign-in (Ollama).
 */
export interface FoundProvider { providerId: string; at: string; installed: boolean; version: string | null; note: string; models: ModelDefinition[]; signIn?: "ok" | "none" | "incompatible" }

/**
 * Providers NEXUS is committed to and has not built (the outstanding matrix in docs/providers.md). Shown as what they are, so that nothing passes
 * for a connection: there is no adapter for any of them, and none can be selected.
 */
export const NOT_IMPLEMENTED_PROVIDERS: readonly string[] = [
  "Google (Antigravity CLI, Gemini CLI)", "GitHub Copilot", "Azure OpenAI", "DeepSeek", "OpenRouter", "LM Studio", "Custom OpenAI-compatible endpoint",
];

/**
 * How a provider stands on this computer, in the four words the Providers screen uses:
 *  - available: found by the last look, and nothing known stands in the way of a run;
 *  - disconnected: it is there, or you have a connection to it, and it cannot be used as it is (not signed in, signed in a way NEXUS does not
 *    run, no model to run, or gone since);
 *  - unavailable: not found, not looked for yet, or a version NEXUS does not run;
 *  - not implemented is not a state of these: see NOT_IMPLEMENTED_PROVIDERS.
 */
export type ProviderState = "available" | "disconnected" | "unavailable";
export function providerState(p: ProviderDefinition, seen: FoundProvider | undefined, connections: number): { state: ProviderState; detail: string } {
  if (!seen) return { state: connections > 0 ? "disconnected" : "unavailable", detail: "NEXUS has not looked for it yet. Press Look for providers." };
  if (!seen.installed || seen.version === null) return { state: connections > 0 ? "disconnected" : "unavailable", detail: seen.note };
  if (p.unavailable !== null && p.unavailable !== undefined) return { state: "unavailable", detail: p.unavailable };
  if (seen.signIn === "none" || seen.signIn === "incompatible") return { state: "disconnected", detail: seen.note };
  if (p.modelListing === "listed" && seen.models.length === 0) return { state: "disconnected", detail: seen.note };
  return { state: "available", detail: seen.note };
}
export function catalogueWith(found: readonly FoundProvider[], base: Catalogue = CATALOGUE): Catalogue {
  const by = new Map(found.map((x) => [x.providerId, x]));
  return {
    providers: base.providers.map((p) => {
      const seen = by.get(p.id);
      if (!seen) return p;
      // Looked for and not found, or it would not say its version: nothing new can be made of it, whichever provider it is (NEXUS-15C, F6).
      // A connection saved before is not touched by this: its own runs say what is wrong.
      if (!seen.installed || seen.version === null) return { ...p, unavailable: seen.note || p.unavailable || `${p.name} was not found on this computer.` };
      return { ...p, runtime: p.runtime === "" ? seen.version : p.runtime, unavailable: null };
    }),
    models: [...base.models, ...found.flatMap((x) => x.models.filter((m) => m.providerId === x.providerId && !base.models.some((b) => b.providerId === m.providerId && b.id === m.id)).map((m) => ({ ...m, source: "discovered" as const })))],
  };
}

/**
 * The definition of the model a connection names, of ITS provider (NEXUS-15C, F4): the one the provider listed or the vendor documents, or, for a
 * provider that takes any name, the name as the owner typed it with that provider's own settings. Never a model of the same name of another
 * provider. Null: the provider is not known, or it has no such model and takes no other.
 */
export function modelOf(c: { adapterId: string; model: string }, catalogue: Catalogue = CATALOGUE): ModelDefinition | null {
  const provider = catalogue.providers.find((p) => p.adapterId === c.adapterId);
  if (!provider) return null;
  const listed = catalogue.models.find((m) => m.providerId === provider.id && m.id === c.model);
  if (listed) return listed;
  return provider.open ? { providerId: provider.id, id: c.model, name: c.model, reportsUsage: true, ...provider.open, source: "manual" } : null;
}

/** The model a new connection starts with: one that costs nothing, or none. */
export const defaultModel = (providerId: string, catalogue: Catalogue = CATALOGUE): ModelDefinition | null =>
  catalogue.models.find((m) => m.providerId === providerId && !m.chargeable) ?? null;

export interface ConnectionDraft {
  id: string; name: string; providerId: string; modelId: string; effort?: string; tools: readonly string[];
  limits?: RunLimits; acceptCharges?: boolean;
  /** Expert mode: the model is named by hand, for a provider that takes any (a model newer than NEXUS's list). */
  customModel?: boolean;
  /** Standard Mode (NEXUS-13): the provider's own tools, by rule. Naming any makes the connection native. */
  nativeTools?: readonly string[];
  /** Standard Mode: the permission mode to launch in. Absent: dontAsk, which denies whatever the owner's rules do not approve. */
  permissionMode?: string;
}
export interface Drafted { name: string; about: string; connection: Connection }

const bad = (message: string): never => { throw new NexusError("INVALID_INPUT", message); };
const LIMITS = ["maxInputTokens", "maxOutputTokens", "maxCostUsdEstimate", "maxTotalCostUsdEstimate"] as const;

function limitsOf(input: unknown): RunLimits | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== "object" || Array.isArray(input)) return bad("limits are given by name");
  const given = input as Record<string, unknown>;
  for (const key of Object.keys(given)) if (!(LIMITS as readonly string[]).includes(key)) bad(`there is no limit called ${key.slice(0, 40)}`);
  const out: RunLimits = {};
  for (const key of LIMITS) {
    const value = given[key];
    if (value === undefined || value === null || value === "") continue;
    const whole = key.endsWith("Tokens");
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1e12 || (whole && !Number.isSafeInteger(value))) bad(`${key} is ${whole ? "a whole number" : "a number"} of zero or more`);
    out[key] = value as number;
  }
  return Object.keys(out).length ? out : undefined;
}

/** A rule of the provider's own tools: a name, or a name with a scope in brackets. No wildcard stands for every tool. */
const NATIVE_RULE = /^[A-Z][A-Za-z]{1,30}(\([^()\r\n]{1,200}\))?$/;
function nativeToolsOf(input: unknown): string[] | undefined {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input) || input.length === 0 || input.length > 50 || input.some((t) => typeof t !== "string" || !NATIVE_RULE.test(t))) return bad("name the provider's tools as rules such as Read, Edit or Bash(npm test:*)");
  return [...new Set(input as string[])];
}

/** A connection made from what the owner chose. Everything about it comes from the catalogue or is checked against it. */
export function draftConnection(input: ConnectionDraft, catalogue: Catalogue = CATALOGUE, previous: Pick<Connection, "model" | "effort"> | null = null): Drafted {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 60 || /[\p{Cc}]/u.test(name)) bad("a connection has a name of 1 to 60 characters");
  if (!/^CONN-[A-Za-z0-9-]{1,60}$/.test(input.id)) bad("that is not a connection id");
  const provider = catalogue.providers.find((p) => p.id === input.providerId) ?? bad("there is no such provider");
  if (provider.kind === "native" && input.nativeTools === undefined) throw new NexusError("LIVE_NOT_AUTHORISED", `${provider.name} is used only as a Standard Mode connection: name the provider's own tools. NEXUS does not mediate a vendor's program.`);
  if (provider.unavailable !== null) throw new NexusError(provider.transport === "live" ? "LIVE_NOT_AUTHORISED" : "INVALID_INPUT", provider.unavailable);
  const listed = catalogue.models.find((m) => m.providerId === provider.id && m.id === input.modelId);
  const typed = !listed && provider.open !== undefined && (input.customModel === true || previous?.model === input.modelId) && typeof input.modelId === "string" && MODEL_NAME.test(input.modelId);
  const model: ModelDefinition = listed ?? (typed ? { providerId: provider.id, id: input.modelId, name: input.modelId, reportsUsage: true, ...provider.open!, source: "manual" } : bad("that provider has no such model"));
  if (provider.kind === "mediated" && input.nativeTools !== undefined) bad(`${provider.name} has no tools of its own: choose from NEXUS's`);
  if (model.chargeable && input.acceptCharges !== true) bad(model.billing === "subscription"
    ? `${model.name} is chargeable in the sense that it uses a paid subscription's allowance, not a separate charge: say that you accept the charges to choose it`
    : `${model.name} is chargeable: say that you accept the charges to choose it`);
  // A change that names no setting keeps the one saved, or none where none was, unless the model takes none at all
  // (NEXUS-10). A new connection that names none is AUTOMATIC, and says so. A model that could be charged needs a fixed
  // setting until the owner has decided otherwise.
  const silent = input.effort === undefined || input.effort === "";
  const kept = silent && previous !== null;
  const unnamed = silent || input.effort === "auto" || input.effort === AUTOMATIC;
  const effort = model.efforts.length === 0 ? (unnamed ? undefined : input.effort) : kept ? previous.effort : unnamed ? AUTOMATIC : input.effort;
  if (effort !== undefined && effort !== AUTOMATIC && !model.efforts.includes(effort)) bad(`${model.name} has no reasoning setting called ${String(effort).slice(0, 40)}`);
  const native = nativeToolsOf(input.nativeTools);
  const permissionMode = input.permissionMode === undefined || input.permissionMode === "" ? "dontAsk" : input.permissionMode;
  if (native !== undefined && provider.permissionModes && !provider.permissionModes.includes(permissionMode)) bad(`${provider.name} launches only in the mode ${provider.permissionModes.join(" or ")}: it asks nobody, and its own sandbox decides`);
  if (native !== undefined && !NATIVE_PERMISSION_MODES.includes(permissionMode)) bad(`the permission mode is one of ${NATIVE_PERMISSION_MODES.join(", ")}: modes that answer the provider's prompts for you are not offered`);
  if (!Array.isArray(input.tools) || (input.tools.length === 0 && native === undefined) || input.tools.some((t) => !(TOOL_NAMES as readonly string[]).includes(t))) bad("choose at least one tool, from NEXUS's own or the provider's");
  const tools: ToolName[] = TOOL_NAMES.filter((t) => input.tools.includes(t));
  if (native !== undefined && tools.some((t) => PROGRAM_TOOLS.includes(t))) bad("a Standard Mode connection runs programs through the provider's own tools: leave NEXUS's program tools out");
  // A model given NEXUS's tools reads and writes files through NEXUS. Running what it wrote needs an isolation NEXUS does not have for it.
  if (provider.kind === "mediated" && tools.some((t) => PROGRAM_TOOLS.includes(t))) bad(`${provider.name}: a model on this computer may read and write files through NEXUS, not run programs. Leave ${PROGRAM_TOOLS.join(" and ")} out; use a Standard Mode provider for a role that runs tests`);
  const limits = limitsOf(input.limits);
  return {
    name,
    about: `${provider.name}, ${model.name}.`,
    connection: {
      id: input.id, adapterId: provider.adapterId, transport: provider.transport, model: model.id, runtime: provider.runtime,
      ...(effort === undefined ? {} : { effort }), tools, billingAllowed: [model.billing],
      programs: native !== undefined ? "native" : tools.some((t) => PROGRAM_TOOLS.includes(t)) ? "synthetic-fixtures" : "none",
      isolationBackend: null, providerEgress: "unrestricted-accepted", ...(limits ? { limits } : {}),
      ...(native === undefined ? {} : { execution: "native" as const, nativeTools: native, riskDisclosure: standardDisclosureDigest(), permissionMode }),
    },
  };
}

/**
 * Ready-made choices for what a connection is for (NEXUS-15, owner decision 4): the owner picks "reads" or "builds" and need not know a tool's
 * name; Expert mode shows and changes every one of them. "reads" suits an Architect and a Reviewer, who are held to reading whatever the
 * connection names; "builds" is for an Implementer.
 *  - Claude Code builds in the mode that asks: what these rules do not already allow, the provider asks the owner about, in NEXUS.
 *  - Codex asks nobody: its own sandbox lets it change the project folder and nothing else.
 *  - A model on this computer is given NEXUS's file tools. It runs no programs.
 */
export type ConnectionUse = "reads" | "builds";
export interface UseDefaults { tools: readonly ToolName[]; nativeTools?: readonly string[]; permissionMode?: string; says: string }
export const USE_DEFAULTS: Readonly<Record<string, Readonly<Record<ConnectionUse, UseDefaults>>>> = {
  "nexus-standin": {
    reads: { tools: ["list_files", "read_file"], says: "It may list and read the project's files." },
    builds: { tools: ["list_files", "read_file", "write_file", "run_tests"], says: "It may read and write the project's files and run its tests." },
  },
  "claude-code": {
    reads: { tools: [], nativeTools: ["Read", "Glob", "Grep"], permissionMode: "dontAsk", says: "It may read and search the project's files. Anything else is denied without asking." },
    builds: { tools: [], nativeTools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash(npm test:*)", "Bash(node --test:*)"], permissionMode: "default",
      says: "It may read, search and change the project's files and run its tests. For anything else it asks you, here in NEXUS, and no answer is a refusal." },
  },
  codex: {
    reads: { tools: [], nativeTools: ["ReadOnlyCommand"], permissionMode: "dontAsk", says: "It is started in Codex's read-only sandbox, where Codex reads by running commands. Codex asks nobody; its sandbox, not NEXUS, is what keeps it from changing anything." },
    builds: { tools: [], nativeTools: ["ReadOnlyCommand", "Command", "Edit"], permissionMode: "dontAsk", says: "It is started in Codex's workspace sandbox: it may change files in the project folder and run commands there. Codex asks nobody; its sandbox, not NEXUS, decides what is refused." },
  },
  ollama: {
    reads: { tools: ["list_files", "read_file"], says: "It may list and read the project's files, through NEXUS." },
    builds: { tools: ["list_files", "read_file", "write_file"], says: "It may read and write the project's files, through NEXUS. It runs no programs: tests are for a role on another provider." },
  },
};
