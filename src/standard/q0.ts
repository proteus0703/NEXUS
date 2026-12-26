/**
 * Qualification stage Q0 (NEXUS-14): OFFLINE. Prints exactly what NEXUS would start for a native connection (arguments, environment names, rules,
 * limits) and compares every flag with the installed program's own `--help` text, when the owner gives that text as a file. It starts nothing and
 * contacts nothing; the help text is read from a file the owner (or an earlier read-only `claude --help`) made.
 */
import { randomUUID } from "node:crypto";
import { nativeRulesFor, type Connection } from "../capabilities/connection.ts";
import { nativeArgs, NATIVE_FIXED_ENV, NATIVE_UNVERIFIED_FLAGS, standardPolicy, validateNativePolicy } from "../adapters/claude-code/native-plan.ts";
import { DEFAULT_LIMITS } from "../adapters/claude-code/policy.ts";

/** What the vendor's CLI reference (code.claude.com/docs/en/cli-reference and /permission-modes, read 2026-12-21) says of flags that the installed `--help` of 2.1.353 does not list. */
export const DOCUMENTED_NOT_IN_HELP: Readonly<Record<string, string>> = {
  "--max-turns": "documented, print mode only, no default limit; absent from the installed --help",
  "--permission-prompt-tool": "documented (v2.1.199+): names the MCP tool that answers prompts; mentioned in the installed --help only under --permission-prompts",
};

export interface FlagRow { flag: string; value: string | null; inHelp: boolean | null; note: string }
export interface Q0Report {
  ok: boolean; problems: string[]; executable: "claude"; cwd: string; args: string[]; flags: FlagRow[];
  environment: { passedNames: string[]; removedNames: string[]; settingsFolder: "the program's own (not redirected)" };
  rules: { allowed: string[]; denied: string[]; tools: string[] }; permissionMode: { approved: string; passed: string };
  limits: { maxTurns?: number; maxBudgetUsd: number; timeoutMs: number }; unverified: string[];
}

const after = (args: string[], flag: string): string[] => { const i = args.indexOf(flag); return i < 0 ? [] : (args[i + 1] ?? "").split(","); };
const FLAG = /^--[a-zA-Z][a-zA-Z-]*$/;
export function q0Report(c: Connection, role: "implementer" | "reviewer", workspaceRoot: string, env: Record<string, string | undefined>, helpText?: string): Q0Report {
  const problems: string[] = [];
  if (c.execution !== "native" || c.permissionMode === undefined) problems.push("this is not a Standard Mode connection with a permission mode");
  const effort = c.effort === "low" || c.effort === "medium" || c.effort === "high" ? c.effort : undefined;
  if (effort === undefined) problems.push(`the reasoning setting is ${c.effort ?? "not set"}: NEXUS passes a fixed one`);
  const policy = standardPolicy(workspaceRoot, {
    model: c.model, allowedTools: nativeRulesFor(c.nativeTools ?? [], role), permissionMode: c.permissionMode ?? "dontAsk", permissionPromptTool: null,
    ...(effort ? { effort } : {}), limits: DEFAULT_LIMITS, maxBudgetUsd: Math.min(5, c.limits?.maxCostUsdEstimate ?? 5),
  });
  const checked = validateNativePolicy(policy);
  if (!checked.ok) problems.push(...checked.errors.map((e) => `${e.code}: ${e.message}`));
  const args = checked.ok ? nativeArgs(policy, role, randomUUID(), policy.maxTurns) : [];
  const flags: FlagRow[] = [];
  args.forEach((a, i) => {
    if (!FLAG.test(a) && a !== "-p") return;
    const next = args[i + 1];
    const value = next === undefined || next.startsWith("-") ? null : a === "--session-id" ? "<a new UUID for each run>" : next;
    const inHelp = helpText === undefined ? null : a === "-p" ? /-p, --print/.test(helpText) : new RegExp(`(^|[\\s,])${a.replace(/[-]/g, "\\-")}([\\s,<=]|$)`, "m").test(helpText);
    flags.push({ flag: a, value, inHelp, note: inHelp === false ? (DOCUMENTED_NOT_IN_HELP[a] ?? "NOT in the installed help: do not rely on it until Q1 shows it accepted") : DOCUMENTED_NOT_IN_HELP[a] ?? "" });
  });
  const passed = Object.keys(env).filter((n) => policy.envAllow.some((a) => a.toLowerCase() === n.toLowerCase()) && !policy.envScrub.some((s) => s.toLowerCase() === n.toLowerCase()));
  const removed = Object.keys(env).filter((n) => !passed.includes(n));
  const modeIdx = args.indexOf("--permission-mode");
  return {
    ok: problems.length === 0 && flags.every((f) => f.inHelp !== false || f.flag in DOCUMENTED_NOT_IN_HELP), problems, executable: "claude", cwd: workspaceRoot, args, flags,
    environment: { passedNames: passed, removedNames: removed, settingsFolder: "the program's own (not redirected)" },
    rules: { allowed: after(args, "--allowedTools"), denied: after(args, "--disallowedTools"), tools: after(args, "--tools") },
    permissionMode: { approved: c.permissionMode ?? "none", passed: modeIdx >= 0 ? args[modeIdx + 1]! : "none" },
    limits: { ...(policy.maxTurns === undefined ? {} : { maxTurns: policy.maxTurns }), maxBudgetUsd: policy.maxBudgetUsd, timeoutMs: policy.timeoutMs }, unverified: [...NATIVE_UNVERIFIED_FLAGS],
  };
}

export function renderQ0(r: Q0Report): string {
  const out = ["NEXUS-14 Q0: what NEXUS would start (offline; nothing is started)", ""];
  out.push(`executable: ${r.executable}   working folder: ${r.cwd}`, `permission mode: approved ${r.permissionMode.approved}, passed ${r.permissionMode.passed}`);
  out.push(`built-in tools that exist: ${r.rules.tools.join(", ") || "none"}`, `allowed rules: ${r.rules.allowed.join(", ")}`, `denied rules: ${r.rules.denied.join(", ") || "none"}`);
  out.push(`limits: ${r.limits.maxTurns === undefined ? "no turn limit" : `${r.limits.maxTurns} turns`}, USD ${r.limits.maxBudgetUsd}, ${r.limits.timeoutMs} ms`, "");
  out.push("flags (the task goes to standard input, never here):");
  for (const f of r.flags) out.push(`  ${f.flag}${f.value === null ? "" : ` ${f.value.length > 60 ? `${f.value.slice(0, 57)}...` : f.value}`}   ${f.inHelp === null ? "(help not given)" : f.inHelp ? "in the installed help" : "NOT in the installed help"}${f.note ? `: ${f.note}` : ""}`);
  out.push("", `environment set by NEXUS: ${Object.entries(NATIVE_FIXED_ENV).map(([k, v]) => `${k}=${v}`).join(", ")} (documented; its effect is shown by a run's start report)`);
  out.push(`environment names passed: ${r.environment.passedNames.join(", ") || "none"}`, `environment names removed: ${r.environment.removedNames.join(", ") || "none"}`, `settings folder: ${r.environment.settingsFolder}`);
  out.push(`not yet observed against the real program: ${r.unverified.join(", ")}`);
  if (r.problems.length) out.push("", "PROBLEMS:", ...r.problems.map((p) => `  ${p}`));
  out.push("", r.ok ? "Q0 offline check: no problem found. The owner reads the list above against the vendor's reference before Q1." : "Q0 offline check: NOT ready.");
  return out.join("\n");
}
