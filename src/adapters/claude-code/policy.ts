/**
 * What a controlled trial may allow, and a validator that rejects obviously unsafe policies.
 * Pure data and pure functions: no process, no environment, no file-system access.
 */
import { isAbsolute, parse, relative, resolve, sep } from "node:path";
import type { AdapterPolicy, StreamLimits } from "./contract.ts";

/** Environment names that must never reach the child (API-key billing, provider routing, alternative credentials). */
export const MANDATORY_ENV_SCRUB: readonly string[] = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID", "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  // Would replace the reasoning setting NEXUS passes, so that the record would say something that did not happen (NEXUS-10).
  "CLAUDE_CODE_EFFORT_LEVEL",
];

/** Tools that must always be denied (shell, network, delegation). */
export const MANDATORY_DENY: readonly string[] = ["Bash", "PowerShell", "WebFetch", "WebSearch", "Agent"];

/** The only built-in tools a trial may use: file read/write inside the workspace, no shell, no network, no MCP. */
export const TRIAL_TOOLS: readonly string[] = ["Read", "Write", "Edit", "Glob", "Grep"];

export const POLICY_CAPS = { maxTurns: 30, minTimeoutMs: 1_000, maxTimeoutMs: 30 * 60_000, maxBudgetUsd: 5 } as const;
export const LIMIT_CAPS: Required<StreamLimits> = {
  maxLineBytes: 4 * 1024 * 1024, maxEvents: 100_000, maxTotalBytes: 64 * 1024 * 1024, maxOutputBytes: 4 * 1024 * 1024, maxPromptChars: 1_000_000,
};
/** A role's run: only what one message or one prompt may be, which is what can be held in memory. How long it goes on is the program's matter. */
export const NATIVE_STREAM_LIMITS: StreamLimits = Object.freeze({ maxLineBytes: LIMIT_CAPS.maxLineBytes, maxOutputBytes: LIMIT_CAPS.maxOutputBytes, maxPromptChars: LIMIT_CAPS.maxPromptChars });
export const DEFAULT_LIMITS: StreamLimits = { maxLineBytes: 1024 * 1024, maxEvents: 5_000, maxTotalBytes: 8 * 1024 * 1024, maxOutputBytes: 256 * 1024, maxPromptChars: 200_000 };

/** Names copied from the runner's environment into the child: what a CLI needs to start, and nothing credential-like. */
const BASE_ENV_ALLOW: readonly string[] = ["PATH", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOME", "LANG"];

const PERMISSION_MODES: readonly string[] = ["plan", "dontAsk", "manual", "acceptEdits"];
const SENSITIVE_PREFIX = /^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG|AWS_|AZURE_|GOOGLE_|GCP_|OPENAI_|GITHUB_|GH_)/i;
const SENSITIVE_WORD = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._\-[\]]{0,63}$/;

export interface PolicyError { code: string; message: string }
export type PolicyValidation = { ok: true; policy: AdapterPolicy } | { ok: false; errors: PolicyError[] };

const KEYS: readonly string[] = [
  "executable", "authMode", "permissionMode", "tools", "allowedTools", "disallowedTools", "restricted", "noMcp", "noHooks", "model",
  "maxTurns", "maxBudgetUsd", "timeoutMs", "disposableRoot", "envAllow", "envScrub", "configDir", "limits",
];
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const inRange = (v: unknown, min: number, max: number, integer: boolean): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max && (!integer || Number.isInteger(v));

/** True when `child` is strictly inside `root` (not equal to it). Case-insensitive where the path separator is a backslash. */
export function isStrictlyInside(root: string, child: string): boolean {
  const norm = (p: string) => (sep === "\\" ? resolve(p).toLowerCase() : resolve(p));
  const rel = relative(norm(root), norm(child));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function validateAdapterPolicy(input: unknown): PolicyValidation {
  const errors: PolicyError[] = [];
  const fail = (code: string, message: string) => { errors.push({ code, message }); };
  if (!isRecord(input)) return { ok: false, errors: [{ code: "SHAPE", message: "policy must be an object" }] };
  for (const key of Object.keys(input)) if (!KEYS.includes(key)) fail("UNKNOWN_KEY", `unknown policy key "${key}"`);

  if (input.executable !== "claude") fail("SHAPE", 'executable must be exactly "claude"');
  if (input.authMode !== "subscription-login") fail("AUTH_MODE", 'authMode must be "subscription-login": no API key, token or provider credential may be used');
  if (typeof input.permissionMode !== "string" || !PERMISSION_MODES.includes(input.permissionMode)) fail("PERMISSION_MODE", `permissionMode must be one of ${PERMISSION_MODES.join("|")}`);

  const listOk = (key: string): string[] | null => {
    const v = input[key];
    if (!isStrings(v)) { fail("SHAPE", `${key} must be an array of strings`); return null; }
    return v;
  };
  const tools = listOk("tools"), allowed = listOk("allowedTools"), denied = listOk("disallowedTools"), envAllow = listOk("envAllow"), envScrub = listOk("envScrub");
  for (const [key, list] of [["tools", tools], ["allowedTools", allowed]] as const) {
    for (const t of list ?? []) if (!TRIAL_TOOLS.includes(t)) fail("TOOL_NOT_ALLOWED", `${key}: "${t}" is not a permitted trial tool (shell, network, MCP and delegation tools are refused)`);
  }
  if (tools && allowed) for (const t of allowed) if (!tools.includes(t)) fail("ALLOWED_NOT_IN_TOOLS", `allowedTools entry "${t}" is not in tools`);
  if (denied) for (const t of MANDATORY_DENY) if (!denied.includes(t)) fail("DENY_LIST_INCOMPLETE", `disallowedTools must include ${t}`);

  if (envAllow) for (const n of envAllow) if (SENSITIVE_PREFIX.test(n) || SENSITIVE_WORD.test(n)) fail("ENV_NOT_ALLOWED", `environment name ${n} looks credential- or provider-related and may not be passed to the child`);
  if (envScrub) for (const n of MANDATORY_ENV_SCRUB) if (!envScrub.includes(n)) fail("SCRUB_INCOMPLETE", `envScrub must include ${n}`);
  if (envAllow && envScrub) for (const n of envAllow) if (envScrub.includes(n)) fail("ENV_ALLOW_SCRUB_OVERLAP", `${n} is both allowed and scrubbed`);

  for (const flag of ["restricted", "noMcp", "noHooks"]) if (input[flag] !== true) fail("SAFETY_FLAG", `${flag} must be true`);
  if (typeof input.model !== "string" || !MODEL.test(input.model)) fail("MODEL", "model must be one explicit alias or id (no list, no fallback)");
  if (!inRange(input.maxTurns, 1, POLICY_CAPS.maxTurns, true)) fail("BOUND", `maxTurns must be an integer in 1..${POLICY_CAPS.maxTurns}`);
  if (!inRange(input.timeoutMs, POLICY_CAPS.minTimeoutMs, POLICY_CAPS.maxTimeoutMs, true)) fail("BOUND", `timeoutMs must be an integer in ${POLICY_CAPS.minTimeoutMs}..${POLICY_CAPS.maxTimeoutMs}`);
  if (!inRange(input.maxBudgetUsd, Number.MIN_VALUE, POLICY_CAPS.maxBudgetUsd, false)) fail("BOUND", `maxBudgetUsd must be > 0 and <= ${POLICY_CAPS.maxBudgetUsd}`);

  const root = input.disposableRoot;
  if (typeof root !== "string" || root === "" || !isAbsolute(root) || parse(root).root === root) fail("DISPOSABLE_ROOT", "disposableRoot must be an absolute path that is not a file-system root");
  if (input.configDir !== null && (typeof input.configDir !== "string" || !isAbsolute(input.configDir))) fail("CONFIG_DIR", "configDir must be null or an absolute path");

  if (!isRecord(input.limits)) fail("SHAPE", "limits must be an object");
  else {
    for (const key of Object.keys(input.limits)) if (!(key in LIMIT_CAPS)) fail("UNKNOWN_KEY", `unknown limit "${key}"`);
    for (const [key, cap] of Object.entries(LIMIT_CAPS)) {
      const v = input.limits[key];
      if (v === undefined) fail("SHAPE", `limits.${key} is required`);
      else if (!inRange(v, 1, cap, true)) fail("BOUND", `limits.${key} must be an integer in 1..${cap}`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, policy: input as unknown as AdapterPolicy };
}

const baseEnv = (): { envAllow: string[]; envScrub: string[] } => ({ envAllow: [...BASE_ENV_ALLOW], envScrub: [...MANDATORY_ENV_SCRUB] });

/** The profile drawn up for the first live trial, which was never run: implementer, file tools only, no shell/network/MCP/hooks. */
export function trialImplementerPolicy(disposableRoot: string, model = "sonnet"): AdapterPolicy {
  return {
    executable: "claude", authMode: "subscription-login", permissionMode: "dontAsk",
    tools: [...TRIAL_TOOLS], allowedTools: [...TRIAL_TOOLS],
    disallowedTools: [...MANDATORY_DENY, "NotebookEdit", "AskUserQuestion"],
    restricted: true, noMcp: true, noHooks: true, model,
    maxTurns: 12, maxBudgetUsd: 1, timeoutMs: 10 * 60_000, disposableRoot, ...baseEnv(), configDir: null, limits: { ...DEFAULT_LIMITS },
  };
}

/** Read-only reviewer profile (a LATER step): can read the workspace, cannot write. */
export function trialReviewerPolicy(disposableRoot: string, model = "sonnet"): AdapterPolicy {
  const reviewerTools = ["Read", "Glob", "Grep"];
  return {
    ...trialImplementerPolicy(disposableRoot, model),
    tools: reviewerTools, allowedTools: [...reviewerTools],
    disallowedTools: [...MANDATORY_DENY, "Write", "Edit", "NotebookEdit", "AskUserQuestion"],
    maxTurns: 8, timeoutMs: 5 * 60_000,
  };
}
