/**
 * Builds a LaunchPlan: a pure description of what the first, offline adapter's runner would execute. Nothing is executed here.
 * Only flags that appear in BOTH a developer's copy of `claude --help` (checked 2026-12-17) and the official docs are used,
 * with one exception that is named in `unverifiedFlags`: `--max-turns` is documented but that help did not list it.
 */
import type { AgentRequest } from "../../agents.ts";
import { jsonSchemaFor } from "./envelope.ts";
import type { AdapterPolicy, LaunchPlan } from "./contract.ts";
import { isStrictlyInside, validateAdapterPolicy } from "./policy.ts";

export type PlanResult =
  | { ok: true; plan: LaunchPlan }
  | { ok: false; code: "POLICY_INVALID" | "PLAN_REFUSED" | "UNSUPPORTED_STEP"; message: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const refuse = (code: "POLICY_INVALID" | "PLAN_REFUSED" | "UNSUPPORTED_STEP", message: string): PlanResult => ({ ok: false, code, message });

const INSTRUCTIONS: Record<"implementer" | "reviewer", string> = {
  implementer: [
    "You are the implementer in a NEXUS workflow. Work only inside the current directory, using only the tools you have been given.",
    "Do exactly what the task below asks. Do not claim approval, acceptance or a verdict: the owner and the reviewer decide those.",
    "When finished, reply ONLY through the structured output: outcome \"completed\" with `output` = an implementation report for this assignment and session;",
    "or outcome \"blocked\" with a reason if you need a decision; or outcome \"failed\" with a reason if you cannot proceed.",
  ].join(" "),
  reviewer: [
    "You are the independent reviewer in a NEXUS workflow. You can only read. Do not modify anything.",
    "Review the report against the requirements and the workspace. Do not claim owner approval.",
    "Reply ONLY through the structured output: outcome \"completed\" with `output` = review findings for this candidate and session;",
    "or outcome \"blocked\" / \"failed\" with a reason.",
  ].join(" "),
};

/** The text sent on stdin. Deterministic; contains the request document and the NEXUS ids the agent must echo back. */
export function buildPrompt(req: AgentRequest & { role: "implementer" | "reviewer" }): string {
  return [
    INSTRUCTIONS[req.role],
    `NEXUS ids: assignmentId=${req.assignmentId} sessionId=${req.sessionId} step=${req.step}`,
    `Requirements: ${JSON.stringify(req.context.requirements)}`,
    `Allowed paths: ${JSON.stringify(req.context.allowedPaths)}`,
    `Task document: ${JSON.stringify(req.input)}`,
  ].join("\n");
}

export function buildLaunchPlan(req: AgentRequest, policyInput: AdapterPolicy, cliSessionId: string): PlanResult {
  const checked = validateAdapterPolicy(policyInput);
  if (!checked.ok) return refuse("POLICY_INVALID", checked.errors.map((e) => `${e.code}: ${e.message}`).join("; "));
  const policy = checked.policy;
  if (req.role === "architect") return refuse("UNSUPPORTED_STEP", `the Claude Code adapter does not handle ${req.step}`);
  if (!UUID.test(cliSessionId)) return refuse("PLAN_REFUSED", "the CLI session id must be a UUID");
  if (!isStrictlyInside(policy.disposableRoot, req.context.workspaceRoot)) return refuse("PLAN_REFUSED", "the workspace must be strictly inside the disposable root");
  if (req.maxTurns !== undefined && (!Number.isInteger(req.maxTurns) || req.maxTurns < 1)) return refuse("PLAN_REFUSED", "the request's turn bound must be an integer >= 1");
  if (req.role === "reviewer" && policy.tools.some((t) => t === "Write" || t === "Edit")) return refuse("PLAN_REFUSED", "a reviewer step requires a read-only policy");

  const stdin = buildPrompt(req);
  if (stdin.length > policy.limits.maxPromptChars) return refuse("PLAN_REFUSED", "the prompt exceeds the policy limit");
  const turns = Math.min(req.maxTurns ?? policy.maxTurns, policy.maxTurns);

  const args = [
    "-p", "--output-format", "stream-json", "--verbose",
    "--session-id", cliSessionId,
    "--permission-mode", policy.permissionMode, "--permission-prompts", "none",
    "--restricted", "--strict-mcp-config", "--settings", JSON.stringify({ disableAllHooks: true }),
    "--tools", policy.tools.join(","), "--allowedTools", policy.allowedTools.join(","), "--disallowedTools", policy.disallowedTools.join(","),
    "--model", policy.model,
    "--max-budget-usd", String(policy.maxBudgetUsd), "--max-turns", String(turns),
    "--json-schema", JSON.stringify(jsonSchemaFor(req.role, req.step, req.context.delivery)),
  ];
  return {
    ok: true,
    plan: {
      executable: policy.executable, args, cwd: req.context.workspaceRoot, stdin, timeoutMs: policy.timeoutMs, cliSessionId,
      env: { allow: [...policy.envAllow], scrub: [...policy.envScrub], configDir: policy.configDir },
      unverifiedFlags: ["--max-turns"],
      nexus: { runId: req.runId, sessionId: req.sessionId, role: req.role, step: req.step },
    },
  };
}

/**
 * Filters a source environment (supplied by the runner; this module never reads the real one) down to the plan's
 * allow-list. Matching is case-insensitive (Windows). Scrubbed names are removed even if also allowed.
 */
export function buildChildEnvironment(source: Record<string, string | undefined>, env: LaunchPlan["env"]): Record<string, string> {
  const allow = new Set(env.allow.map((n) => n.toLowerCase()));
  const scrub = new Set(env.scrub.map((n) => n.toLowerCase()));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    const key = name.toLowerCase();
    if (value === undefined || !allow.has(key) || scrub.has(key)) continue;
    out[name] = value;
  }
  if (env.configDir !== null) out.CLAUDE_CONFIG_DIR = env.configDir;
  return out;
}
