/**
 * Whether a provider connection may be used (NEXUS-06). Pure: a configuration and what is known about it come in, the
 * state of every gate comes out. A connection is ready only when all gates pass. What is unknown does not pass, and neither
 * does what was only declared or read in documentation. Signing in, or finding a model, is never enough.
 */
import { digestOf } from "../digest.ts";
import type { BackendId, BackendReport, Guarantee } from "../isolation/types.ts";
import { PROGRAM_TOOLS, type BillingSource, type ToolName, type Transport } from "../providers/types.ts";
import { standardDisclosureDigest } from "../standard/disclosure.ts";
import type { Status } from "./readiness.ts";

export const GATES = [
  "authentication", "model", "tool-mediation", "isolation", "network", "billing", "records", "owner-approval", "live-authorisation",
] as const;
export type GateId = (typeof GATES)[number];

/** Everything the owner approves. A change to any of it needs a new approval. */
export interface Connection {
  id: string;
  adapterId: string;
  transport: Transport;
  /** One full model id. */
  model: string;
  /** The version of the provider program that was checked. */
  runtime: string;
  /** How hard the model is to reason, in the provider's own word; part of the configuration an approval is for. */
  effort?: string;
  tools: ToolName[];
  billingAllowed: BillingSource[];
  /**
   * `none`: no program from the workspace is ever run. `isolated`: they run inside `isolationBackend`.
   * `synthetic-fixtures`: only for a synthetic connection, whose programs are a stand-in project's own.
   */
  programs: "none" | "isolated" | "synthetic-fixtures" | "native";
  isolationBackend: BackendId | null;
  /** Where the provider program itself may send data: restricted by the OS, or the owner accepts that it is not. */
  providerEgress: "restricted" | "unrestricted-accepted" | "undeclared";
  /** What one run may use, by the provider's own figures. Past a limit the run stops. Absent: no limit of this kind. */
  limits?: RunLimits;
  /**
   * `native` (Standard Mode, NEXUS-13): the provider's own tools act under the provider's own permission and approval
   * prompts, and nothing the operating system enforces is claimed. Absent or `mediated`: only NEXUS's tools.
   */
  execution?: "mediated" | "native";
  /** The provider's own tool rules a native connection may use, for example `Read`, `Edit`, `Bash(npm test:*)`. */
  nativeTools?: string[];
  /** The digest of the Standard Mode disclosure this configuration was made against; part of what an approval is for. */
  riskDisclosure?: string;
  /**
   * Standard Mode: the provider's permission mode this configuration is approved to launch in (NEXUS-14, D13-2). Part of what an approval is for;
   * the mode the program reports at its start must be this one.
   */
  permissionMode?: string;
}
/** The tool a native rule names: `Bash(npm test:*)` is `Bash`. */
export const nativeToolName = (rule: string): string => rule.replace(/\(.*$/s, "");
/**
 * Modes that leave every provider prompt in force. `dontAsk` denies what the owner did not pre-approve; it never grants.
 * `bypassPermissions` and `auto` answer prompts for the owner and are refused. `acceptEdits` is allowed because the owner chose it
 * for a project: the provider then accepts file edits itself, which the disclosure and the plan's own note say.
 */
export const NATIVE_PERMISSION_MODES: readonly string[] = ["default", "manual", "acceptEdits", "plan", "dontAsk"];
/** The vendor's CLI help (2.1.353) lists `manual` where its documentation says `default`; the documentation calls them equivalent. */
export const canonicalMode = (mode: string): string => (mode === "manual" ? "default" : mode);
/**
 * Whether the connection launches in a mode whose prompts somebody has to answer (`default`, also called `manual`, and
 * `acceptEdits`): such a run is given NEXUS's approval tool, behind which the owner answers. `dontAsk` and `plan` ask nobody.
 */
export const nativeAsks = (c: { execution?: string; permissionMode?: string }): boolean =>
  c.execution === "native" && ["default", "acceptEdits"].includes(canonicalMode(c.permissionMode ?? ""));
/** What a reviewer may use of the provider's own tools: it reads. Everything else is refused for that role, by name (a software control, not OS read-only). */
/** `ReadOnlyCommand` is Codex's: a command run in Codex's own read-only sandbox, which is how Codex reads. It is a command, named as one; that it changes nothing is Codex's sandbox, selected by NEXUS at launch and not observed. */
export const NATIVE_READ_ONLY_TOOLS: readonly string[] = ["Read", "Glob", "Grep", "LS", "NotebookRead", "ReadOnlyCommand"];
export const nativeReadsOnly = (tool: string): boolean => NATIVE_READ_ONLY_TOOLS.includes(nativeToolName(tool));
/** Tools that write, run or reach out: denied outright to a reviewer, in addition to its allow-list. */
export const NATIVE_WRITING_TOOLS: readonly string[] = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "PowerShell", "WebFetch", "WebSearch", "Agent", "Task"];
/** The rules a role may use: a reviewer keeps only the reading ones. */
export const nativeRulesFor = (rules: readonly string[], role: string | undefined): string[] => (role === "reviewer" || role === "architect" ? rules.filter(nativeReadsOnly) : [...rules]);
/** The end of an approval or a consent that has none: it holds until the owner takes it back. Anything else is a moment, so nothing kept earlier can read as this. */
export const UNTIL_REVOKED = "until-revoked";
export const stillRuns = (expiresAt: string, now: string): boolean => expiresAt === UNTIL_REVOKED || Date.parse(expiresAt) > Date.parse(now);
export interface RunLimits {
  maxInputTokens?: number; maxOutputTokens?: number; maxCostUsdEstimate?: number;
  /** All runs of this connection together, by what they reported: once reached, nothing more is started. */
  maxTotalCostUsdEstimate?: number;
}

/** `observed`: checked against the thing itself. `synthetic`: a stand-in, which only counts for a synthetic connection. */
/**
 * NEXUS-15C: `configured`: NEXUS set it at launch and the program did not say it back. `detected`: NEXUS asked the provider about it apart from
 * the run. `unreported`: the provider says nothing of it and NEXUS claims nothing. None of the three is an observation.
 */
export interface Evidence { result: "passed" | "failed"; basis: "observed" | "synthetic" | "declared" | "documented" | "configured" | "detected" | "unreported"; detail: string }

export interface ConnectionFacts {
  authentication?: Evidence | undefined;
  model?: (Evidence & { model: string }) | undefined;
  /** The provider was seen to have only NEXUS's tools. */
  toolMediation?: Evidence | undefined;
  billing?: (Evidence & { source: BillingSource }) | undefined;
  /** The execution record can be written and kept. */
  records?: Evidence | undefined;
  backends: readonly BackendReport[];
  approval?: { by: "owner"; configuration: string; expiresAt: string } | undefined;
  /** The owner's separate live authorisation holds for exactly this configuration now (providers/admission.ts). Only read for a live connection. */
  liveAdmission?: boolean | undefined;
  now: string;
}

export interface Gate { id: GateId; passed: boolean; detail: string }
export interface ConnectionReadiness { ready: boolean; status: Status; reason: string; gates: Gate[] }

export const configurationDigest = (c: Connection): string => digestOf({ ...c });

/** Guarantees the operating system must give a program a model wrote, and those NEXUS itself may give. */
const BY_OS: readonly Guarantee[] = ["filesystem", "memory", "processes", "cleanup"];
const BY_ANYONE: readonly Guarantee[] = ["duration", "output"];

export function connectionReadiness(c: Connection, f: ConnectionFacts): ConnectionReadiness {
  const gate = (id: GateId, problem: string | null, basis = "passed"): Gate => ({ id, passed: problem === null, detail: problem ?? basis });
  // What a stand-in's programs rest on. It is not confinement of code a model wrote, so nothing live may use it.
  const standIn = c.programs === "synthetic-fixtures" && c.transport === "synthetic";
  const STAND_IN = "reading files and the network rest on application enforcement only, not by the operating system: accepted for a synthetic run of a stand-in project";
  // A live Standard Mode connection is checked by its own runs (NEXUS-15): the start of every run is judged on exactly what a separate check
  // looks at, and the run is ended there if it fails. So what was or was not seen before does not hold a run back; it is shown.
  const byRun = c.transport === "live";
  const local = (e: Evidence | undefined): string | null => {
    if (!e) return "not checked";
    if (e.result !== "passed") return `the check failed: ${e.detail}`;
    return e.basis === "observed" || (e.basis === "synthetic" && c.transport === "synthetic") ? null : `only ${e.basis}, not observed`;
  };
  const evidence = (e: Evidence | undefined): string | null => {
    if (byRun) return null;
    if (!e) return "not checked";
    if (e.result !== "passed") return `the check failed: ${e.detail}`;
    if (e.basis === "observed" || (e.basis === "synthetic" && c.transport === "synthetic")) return null;
    return `only ${e.basis}, not observed`;
  };

  const backend = f.backends.find((b) => b.id === c.isolationBackend);
  const usable = !backend ? "no report for the isolation backend"
    : backend.state !== "ready" ? `${backend.name} is ${backend.state}: ${backend.detail}`
    : !backend.verified ? `${backend.name} has not been verified on this computer` : null;

  const native = c.execution === "native";
  const NATIVE = "Standard Mode: no operating-system isolation is claimed; the provider's own permission prompts apply. This connection was made against the current disclosure; your typed acceptance is asked for when you approve it";
  const risks = (): string | null => {
    if (c.programs !== "native") return "a native connection says its programs are native";
    if ((c.nativeTools ?? []).length === 0) return "a native connection names the provider tools it may use";
    if (c.permissionMode === undefined || !NATIVE_PERMISSION_MODES.includes(c.permissionMode)) return "a native connection names the permission mode it launches in (one that leaves the provider's prompts in force)";
    return c.riskDisclosure === standardDisclosureDigest() ? null : "the connection was not made against the current Standard Mode disclosure: the owner has not acknowledged the current risks";
  };

  const isolation = (): string | null => {
    if (native) return risks();
    if (c.programs === "native") return "only a native connection may run the provider's own programs";
    if (standIn) return null;
    if (c.programs === "none") {
      const runs = c.tools.filter((t) => PROGRAM_TOOLS.includes(t));
      return runs.length === 0 ? null : `this connection runs no programs, but offers ${runs.join(", ")}`;
    }
    if (c.programs !== "isolated") return "only a synthetic connection may run a stand-in project's programs";
    if (usable !== null || !backend) return usable ?? "no report for the isolation backend";
    const weak = [...BY_OS.filter((g) => backend.enforces[g] !== "os"), ...BY_ANYONE.filter((g) => backend.enforces[g] !== "os" && backend.enforces[g] !== "application")];
    return weak.length === 0 ? null : `not enforced strongly enough: ${weak.join(", ")}`;
  };

  const network = (): string | null => {
    if (c.providerEgress !== "restricted" && c.providerEgress !== "unrestricted-accepted") return "where the provider may send data has not been declared";
    if (native) return c.providerEgress === "unrestricted-accepted" ? null : "Standard Mode cannot claim that the network is restricted: nothing enforces it";
    if (standIn || c.programs === "none") return null;
    if (c.programs !== "isolated") return "only a synthetic connection may run a stand-in project's programs";
    return usable ??(backend?.enforces.network === "os" ? null : "the operating system does not block the network of programs");
  };

  const billing = (): string | null => {
    const problem = evidence(f.billing);
    if (byRun && (!f.billing || f.billing.result !== "passed")) return null;
    if (problem !== null || !f.billing) return problem ?? "not checked";
    const { source } = f.billing;
    return source !== "unknown" && c.billingAllowed.includes(source) ? null : `billed to ${source}, which is not allowed`;
  };

  const approval = (): string | null => {
    const a = f.approval;
    if (!a) return "the owner has not approved this connection";
    if (a.by !== "owner") return "only the owner can approve a connection";
    if (a.configuration !== configurationDigest(c)) return "the approval is for a different configuration";
    return stillRuns(a.expiresAt, f.now) ? null : "the approval has expired";
  };

  const HOW: Readonly<Record<string, string>> = { observed: "reported by the program at the start of the last run", configured: "as NEXUS set it at the last launch; the program does not report it", detected: "as the provider said when NEXUS asked it before the last run", unreported: "the provider does not report it; nothing is claimed" };
  const seen = (e: Evidence | undefined): string => (!byRun ? "passed" : !e ? "unverified: checked when a run starts; none has run yet" : e.result === "passed" ? HOW[e.basis] ?? "passed at the start of the last run" : `the last look failed (${e.detail.slice(0, 160)}); the next run looks again`);
  const gates: Gate[] = [
    gate("authentication", evidence(f.authentication), seen(f.authentication)),
    gate("model", !byRun && f.model && f.model.model !== c.model ? `checked ${f.model.model}, not ${c.model}` : evidence(f.model), seen(f.model)),
    gate("tool-mediation", evidence(f.toolMediation), seen(f.toolMediation)),
    gate("isolation", isolation(), native ? NATIVE : standIn ? STAND_IN : "passed"),
    gate("network", network(), native ? NATIVE : standIn ? STAND_IN : "passed"),
    gate("billing", billing(), seen(f.billing)),
    // NEXUS's own record is checked here and now, for every connection, live ones too (NEXUS-15C, F6): no run stands in for it.
    gate("records", local(f.records)),
    gate("owner-approval", approval()),
    gate("live-authorisation", c.transport === "synthetic" ? null : f.liveAdmission === true ? null : "this connection needs your consent to run: none holds for it as it is now"),
  ];
  const failed = gates.filter((g) => !g.passed);
  const ready = failed.length === 0;
  const status: Status = ready ? "Ready"
    : failed.every((g) => g.id === "live-authorisation") ? "Restricted"
    : gates[0]!.passed ? "Connected" : "Configuration required";
  const reason = ready ? "Every gate passed with synthetic evidence; no model is called."
    : failed.map((g) => `${g.id}: ${g.detail}.`).join(" ");
  return { ready, status, reason, gates };
}
