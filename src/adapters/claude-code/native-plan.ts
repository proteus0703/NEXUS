/**
 * Standard Mode launch plan (NEXUS-13): a pure description of how the vendor's UNMODIFIED program is started
 * with its OWN tools, under its OWN permission and approval prompts. Nothing is executed here.
 *
 * What this plan never does: pass a bypass or automatic mode, `--dangerously-skip-permissions` or `--permission-prompts none`; disable the
 * provider's hooks or settings; touch its sign-in; put an API key, token or provider routing variable in its environment.
 * One mode needs saying: `acceptEdits`, which the owner may choose for a project, makes the provider accept file edits itself; the disclosure says so.
 * Prompts that arrive in a non-interactive run are routed to NEXUS's own approval tool, so that the owner answers them.
 *
 * Flags are those of the vendor's CLI reference as read on 2026-12-20. `--permission-prompt-tool` was not part of any
 * earlier NEXUS trial: it is listed as unverified, and the qualification procedure must confirm it against the installed
 * version before a run depends on it. Nothing here is OS isolation, and nothing says it is.
 */
import type { AgentRequest } from "../../agents.ts";
import { jsonSchemaFor } from "./envelope.ts";
import type { LaunchPlan, StreamLimits } from "./contract.ts";
import { buildPrompt } from "./launch-plan.ts";
import { DEFAULT_LIMITS, isStrictlyInside, LIMIT_CAPS, MANDATORY_ENV_SCRUB, POLICY_CAPS } from "./policy.ts";
import { isAbsolute } from "node:path";
import { STEP_TIME_CEILING_MS } from "../../steptime.ts";
import { nativeReadsOnly, nativeToolName, NATIVE_PERMISSION_MODES, NATIVE_WRITING_TOOLS } from "../../capabilities/connection.ts";

export { NATIVE_PERMISSION_MODES };
const RULE = /^[A-Z][A-Za-z]{1,30}(\([^()\r\n]{1,200}\))?$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._\-[\]]{0,63}$/;
const EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
const KEYS: readonly string[] = ["executable", "permissionMode", "allowedTools", "disallowedTools", "permissionPromptTool", "mcpConfigPath", "model", "maxTurns", "maxBudgetUsd", "timeoutMs", "workspaceRoot", "effort", "envAllow", "envScrub", "configDir", "limits"];
/**
 * The names a native run's environment is made of: an allow-list, so nothing else of the owner's environment (a key, a token, a proxy or gateway
 * address, NODE_OPTIONS) reaches the program or the commands it runs. The second line is Windows' own description of the computer, which installed
 * development tools need to be found and to start (observed offline, NEXUS-14 Q2: without PATHEXT, PowerShell does not find node or npm; npm and
 * build tools read ComSpec and the Program Files folders). None of them holds a secret or says where requests go.
 */
export const NATIVE_BASE_ENV: readonly string[] = [
  "PATH", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOME", "LANG",
  "ComSpec", "PATHEXT", "windir", "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData",
  "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
];
const BASE_ENV = NATIVE_BASE_ENV;

export interface NativePolicy {
  executable: "claude";
  permissionMode: string;
  /** The provider's own tools by rule, for example `Read`, `Edit`, `Bash(npm test:*)`. What the owner approved. */
  allowedTools: string[];
  /** Rules that are always refused, beyond what the provider itself refuses. */
  disallowedTools: string[];
  /** Full name of the NEXUS tool that answers the provider's permission prompts (the owner decides); required for `default` and `acceptEdits`. */
  permissionPromptTool: string | null;
  /** The MCP configuration that makes that tool available: a file NEXUS wrote for this run. */
  mcpConfigPath: string | null;
  model: string;
  /** Absent: the program is given no turn limit, its own default. */
  maxTurns?: number; maxBudgetUsd: number; timeoutMs: number;
  /** Where the work is: a project folder strictly inside this one. */
  workspaceRoot: string;
  /** The reasoning setting NEXUS decided for this run, in the provider's word; absent: the program's own. */
  effort?: string;
  envAllow: string[]; envScrub: string[];
  /** The provider's own settings folder. Null: the program's own (your profile), which Standard Mode leaves alone. */
  configDir: string | null;
  limits: StreamLimits;
}
export type NativeCheck = { ok: true; policy: NativePolicy } | { ok: false; errors: Array<{ code: string; message: string }> };

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const within = (v: unknown, lo: number, hi: number, integer: boolean): v is number => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi && (!integer || Number.isInteger(v));

export function validateNativePolicy(input: unknown): NativeCheck {
  const errors: Array<{ code: string; message: string }> = [];
  const fail = (code: string, message: string): void => { errors.push({ code, message }); };
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, errors: [{ code: "SHAPE", message: "policy must be an object" }] };
  const p = input as Record<string, unknown>;
  for (const key of Object.keys(p)) if (!KEYS.includes(key)) fail("UNKNOWN_KEY", `unknown setting "${key.slice(0, 40)}"`);
  if (p.executable !== "claude") fail("SHAPE", 'executable must be exactly "claude"');
  if (typeof p.permissionMode !== "string" || !NATIVE_PERMISSION_MODES.includes(p.permissionMode)) {
    fail("PERMISSION_MODE", `permissionMode must be one of ${NATIVE_PERMISSION_MODES.join("|")}: modes that answer the provider's prompts for you are refused`);
  }
  for (const key of ["allowedTools", "disallowedTools", "envAllow", "envScrub"] as const) if (!isStrings(p[key])) fail("SHAPE", `${key} must be an array of strings`);
  if (isStrings(p.allowedTools)) {
    if (p.allowedTools.length === 0) fail("TOOLS", "name at least one provider tool the owner approved");
    for (const r of p.allowedTools) if (!RULE.test(r)) fail("TOOL_RULE", `"${r.slice(0, 60)}" is not a tool rule such as Read or Bash(npm test:*)`);
  }
  if (isStrings(p.disallowedTools)) for (const r of p.disallowedTools) if (!RULE.test(r)) fail("TOOL_RULE", `"${r.slice(0, 60)}" is not a tool rule`);
  if (isStrings(p.envAllow)) for (const n of p.envAllow) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG|AWS_|AZURE_|GOOGLE_|GCP_|OPENAI_|GITHUB_|GH_)/i.test(n) || /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i.test(n)) fail("ENV_NOT_ALLOWED", `${n} looks credential- or provider-related and may not be passed`);
  }
  if (isStrings(p.envScrub)) for (const n of MANDATORY_ENV_SCRUB) if (!p.envScrub.includes(n)) fail("SCRUB_INCOMPLETE", `envScrub must include ${n}`);
  const answered = p.permissionMode === "default" || p.permissionMode === "acceptEdits";
  if (answered && (typeof p.permissionPromptTool !== "string" || !/^mcp__[A-Za-z0-9_-]{1,40}__[A-Za-z0-9_-]{1,60}$/.test(p.permissionPromptTool))) {
    fail("PROMPT_TOOL", "in this mode the provider's prompts need an approval tool, named as mcp__<server>__<tool>: without one nobody can answer them");
  }
  if (p.permissionPromptTool !== null && typeof p.permissionPromptTool !== "string") fail("PROMPT_TOOL", "permissionPromptTool must be a string or null");
  if (p.permissionPromptTool !== null && (typeof p.mcpConfigPath !== "string" || !isAbsolute(p.mcpConfigPath))) fail("MCP_CONFIG", "the approval tool needs the absolute path of the MCP configuration NEXUS wrote");
  if (typeof p.model !== "string" || !MODEL.test(p.model)) fail("MODEL", "model must be one explicit alias or id");
  if (p.maxTurns !== undefined && !within(p.maxTurns, 1, Number.MAX_SAFE_INTEGER, true)) fail("BOUND", "maxTurns must be a whole number of at least 1, or absent");
  // The same ceiling as the owner's time settings (steptime.ts): a lower one here would refuse a launch those allow.
  if (!within(p.timeoutMs, POLICY_CAPS.minTimeoutMs, STEP_TIME_CEILING_MS, true)) fail("BOUND", `timeoutMs must be an integer in ${POLICY_CAPS.minTimeoutMs}..${STEP_TIME_CEILING_MS}`);
  if (!within(p.maxBudgetUsd, Number.MIN_VALUE, 50, false)) fail("BOUND", "maxBudgetUsd must be > 0 and <= 50");
  if (typeof p.workspaceRoot !== "string" || !isAbsolute(p.workspaceRoot)) fail("WORKSPACE", "workspaceRoot must be an absolute path");
  // Standard Mode leaves the provider's sign-in where the provider keeps it: a redirected settings folder would be a sign-in NEXUS manages.
  if (p.configDir !== null) fail("CONFIG_DIR", "configDir must be null: Standard Mode uses the provider's own sign-in and settings, which NEXUS does not redirect");
  if (p.effort !== undefined && (typeof p.effort !== "string" || !EFFORTS.includes(p.effort))) fail("EFFORT", `effort must be one of ${EFFORTS.join("|")}, or absent`);
  if (typeof p.limits !== "object" || p.limits === null || Array.isArray(p.limits)) fail("SHAPE", "limits must be an object");
  else {
    const l = p.limits as Record<string, unknown>;
    for (const key of Object.keys(l)) if (!(key in LIMIT_CAPS)) fail("UNKNOWN_KEY", `unknown limit "${key.slice(0, 40)}"`);
    for (const [key, cap] of Object.entries(LIMIT_CAPS)) if (!((key === "maxEvents" || key === "maxTotalBytes") && l[key] === undefined) && !within(l[key], 1, cap, true)) fail("BOUND", `limits.${key} must be an integer in 1..${cap}`);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, policy: p as unknown as NativePolicy };
}

export type NativePlanResult =
  | { ok: true; plan: LaunchPlan }
  | { ok: false; code: "POLICY_INVALID" | "PLAN_REFUSED" | "UNSUPPORTED_STEP"; message: string };
const refuse = (code: "POLICY_INVALID" | "PLAN_REFUSED" | "UNSUPPORTED_STEP", message: string): NativePlanResult => ({ ok: false, code, message });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The default policy for a project folder. Ask first (`default`); the owner's own rules decide what needs no question. */
export function standardPolicy(workspaceRoot: string, over: Partial<NativePolicy> & Pick<NativePolicy, "model" | "allowedTools">): NativePolicy {
  return {
    executable: "claude", permissionMode: "default", disallowedTools: [], permissionPromptTool: "mcp__nexus__approve", mcpConfigPath: null,
    maxBudgetUsd: 5, timeoutMs: 30 * 60_000, workspaceRoot, envAllow: [...BASE_ENV], envScrub: [...MANDATORY_ENV_SCRUB],
    configDir: null, limits: { ...DEFAULT_LIMITS }, ...over,
  };
}

export function buildNativeLaunchPlan(req: AgentRequest, policyInput: NativePolicy, cliSessionId: string): NativePlanResult {
  const checked = validateNativePolicy(policyInput);
  if (!checked.ok) return refuse("POLICY_INVALID", checked.errors.map((e) => `${e.code}: ${e.message}`).join("; "));
  const policy = checked.policy;
  if (req.role === "architect") return refuse("UNSUPPORTED_STEP", `the Claude Code adapter does not handle ${req.step}`);
  if (!UUID.test(cliSessionId)) return refuse("PLAN_REFUSED", "the CLI session id must be a UUID");
  if (!isStrictlyInside(policy.workspaceRoot, req.context.workspaceRoot) && policy.workspaceRoot !== req.context.workspaceRoot) return refuse("PLAN_REFUSED", "the request's workspace is not the policy's");
  if (req.maxTurns !== undefined && (!Number.isInteger(req.maxTurns) || req.maxTurns < 1)) return refuse("PLAN_REFUSED", "the request's turn bound must be an integer >= 1");
  if (req.role === "reviewer") {
    // An allow-list, not a deny-list: a reviewer reads, and every other tool is refused whatever it is called.
    const writes = policy.allowedTools.filter((r) => !nativeReadsOnly(r));
    if (writes.length > 0) return refuse("PLAN_REFUSED", `a reviewer step may use only reading tools; not ${writes.join(", ")}`);
  }
  const stdin = buildPrompt(req as AgentRequest & { role: "implementer" | "reviewer" });
  if (stdin.length > policy.limits.maxPromptChars) return refuse("PLAN_REFUSED", "the prompt exceeds the policy limit");
  const least = Math.min(req.maxTurns ?? Number.POSITIVE_INFINITY, policy.maxTurns ?? Number.POSITIVE_INFINITY);
  const turns = Number.isFinite(least) ? least : undefined;
  const args = nativeArgs(policy, req.role, cliSessionId, turns, jsonSchemaFor(req.role, req.step, req.context.delivery));
  return {
    ok: true,
    plan: {
      executable: policy.executable, args, cwd: req.context.workspaceRoot, stdin, timeoutMs: policy.timeoutMs, cliSessionId,
      env: { allow: [...policy.envAllow], scrub: [...policy.envScrub], configDir: policy.configDir },
      unverifiedFlags: NATIVE_UNVERIFIED_FLAGS,
      nexus: { runId: req.runId, sessionId: req.sessionId, role: req.role, step: req.step },
    },
  };
}

/**
 * Flags the vendor's documentation names but the installed program's `--help` (2.1.353, read 2026-12-21) does not list: `--max-turns`
 * and `--permission-prompt-tool`. The others are in the help. All of them are confirmed by the qualification procedure before a run depends on them.
 */
export const NATIVE_UNVERIFIED_FLAGS: string[] = ["--max-turns", "--permission-prompt-tool", "--resume", "--effort", "--tools"];

/** The arguments of one native launch from a checked policy. The task goes to the program's standard input, never here. */
/**
 * Set by NEXUS in the program's environment (not inherited from anywhere): the account's claude.ai connectors (mail, drive, calendar, docs) are not
 * offered to a project's run. The vendor documents this variable; whether it is honoured by 2.1.353 is shown by the start report of a run (Q1b).
 */
export const NATIVE_FIXED_ENV: Readonly<Record<string, string>> = { ENABLE_CLAUDEAI_MCP_SERVERS: "false" };
/**
 * Set as well for a run of a delegated assignment, and for no other: the program returns to the project folder after every shell command,
 * so that a command's relative paths are read from there (delegation.ts relies on it). NEXUS cannot observe the folder itself.
 */
export const NATIVE_FOLDER_ENV: Readonly<Record<string, string>> = { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" };

export function nativeArgs(policy: NativePolicy, role: string, cliSessionId: string, turns: number | undefined, schema?: unknown, verifies = false, resume = false): string[] {
  // A role that only reads keeps the reading rules; its writing tools are denied outright, so that the program refuses them itself too.
  const reads = role !== "implementer";
  const allowed = reads ? policy.allowedTools.filter(nativeReadsOnly) : policy.allowedTools;
  // Verification the owner delegated: the shell exists, with no rule that allows it, so that every command is put to NEXUS.
  const shell = reads && verifies ? ["Bash"] : [];
  const denied = [...new Set([...policy.disallowedTools, ...(reads ? NATIVE_WRITING_TOOLS.filter((t) => !shell.includes(t)) : [])])];
  // The vendor's help lists `manual` where its documentation says `default`; they are the same mode.
  const mode = policy.permissionMode === "default" ? "manual" : policy.permissionMode;
  return [
    "-p", "--output-format", "stream-json", "--verbose",
    // The conversation is kept by the program, so that this role's later steps are follow-ups in it.
    resume ? "--resume" : "--session-id", cliSessionId,
    "--permission-mode", mode,
    ...(policy.permissionPromptTool === null ? [] : ["--permission-prompt-tool", policy.permissionPromptTool]),
    // Only the integrations the owner selected for the project are offered: the MCP servers of NEXUS's own configuration, if any, and no others (not
    // the user's, a plugin's or the account's connectors). The sign-in, the provider's permission checks and its other settings are not touched.
    ...(policy.mcpConfigPath ? ["--mcp-config", policy.mcpConfigPath] : []),
    "--strict-mcp-config",
    // Skills and slash commands of installed plugins are context a run does not need; the plugins themselves stay installed for the owner's own use.
    "--disable-slash-commands",
    // Which built-in tools exist at all: the owner's, and no others, so that the program's start report lists exactly these.
    "--tools", [...new Set([...allowed, ...shell].map(nativeToolName).filter((n) => !n.startsWith("mcp__")))].join(","),
    "--allowedTools", allowed.join(","),
    ...(denied.length === 0 ? [] : ["--disallowedTools", denied.join(",")]),
    "--model", policy.model,
    ...(policy.effort === undefined ? [] : ["--effort", policy.effort]),
    "--max-budget-usd", String(policy.maxBudgetUsd),
    // With no turn limit set the program is given none.
    ...(turns === undefined ? [] : ["--max-turns", String(turns)]),
    ...(schema === undefined ? [] : ["--json-schema", JSON.stringify(schema)]),
  ];
}
