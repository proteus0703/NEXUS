// Offline: the trial policy validator must reject obviously unsafe policies. No process, no network, no model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { trialImplementerPolicy, trialReviewerPolicy, validateAdapterPolicy, MANDATORY_ENV_SCRUB } from "../../src/adapters/claude-code/policy.ts";
import type { AdapterPolicy } from "../../src/adapters/claude-code/contract.ts";
import { hostile } from "../../testkit/helpers.ts";

const ROOT = process.platform === "win32" ? "C:\\synthetic\\disposable" : "/synthetic/disposable";
const good = (): AdapterPolicy => trialImplementerPolicy(ROOT);
const codes = (p: unknown): string[] => { const r = validateAdapterPolicy(p); return r.ok ? [] : r.errors.map((e) => e.code); };
const mutate = (f: (p: Record<string, unknown>) => void): unknown => { const p: Record<string, unknown> = structuredClone(good()) as unknown as Record<string, unknown>; f(p); return p; };

test("the shipped implementer and reviewer trial policies are valid", () => {
  assert.equal(validateAdapterPolicy(good()).ok, true);
  assert.equal(validateAdapterPolicy(trialReviewerPolicy(ROOT)).ok, true);
});

test("the implementer policy has no shell, network, MCP or hook capability and a fixed bound", () => {
  const p = good();
  assert.deepEqual(p.tools, ["Read", "Write", "Edit", "Glob", "Grep"]);
  assert.equal(p.permissionMode, "dontAsk");
  assert.equal(p.authMode, "subscription-login");
  for (const n of MANDATORY_ENV_SCRUB) assert.ok(p.envScrub.includes(n), `${n} must be scrubbed`);
  assert.ok(p.maxTurns > 0 && p.maxTurns <= 30 && p.timeoutMs <= 30 * 60_000 && p.maxBudgetUsd > 0 && p.maxBudgetUsd <= 5);
});

test("the reviewer policy cannot write: no Write/Edit tool and both are denied", () => {
  const p = trialReviewerPolicy(ROOT);
  assert.deepEqual(p.tools, ["Read", "Glob", "Grep"]);
  for (const t of ["Write", "Edit", "NotebookEdit"]) assert.ok(p.disallowedTools.includes(t));
});

test("bypass and classifier modes are not representable", () => {
  for (const mode of ["bypassPermissions", "auto", "default", "", 5]) assert.ok(codes(mutate((p) => { p.permissionMode = mode; })).includes("PERMISSION_MODE"), String(mode));
});

test("shell, network and MCP tools are rejected, bare or scoped", () => {
  for (const tool of ["Bash", "PowerShell", "Bash(git *)", "WebFetch", "WebSearch", "Agent", "mcp__x__y", "Task"]) {
    assert.ok(codes(mutate((p) => { p.tools = ["Read", tool]; p.allowedTools = ["Read"]; })).includes("TOOL_NOT_ALLOWED"), `tools: ${tool}`);
    assert.ok(codes(mutate((p) => { p.allowedTools = ["Read", tool]; })).includes("TOOL_NOT_ALLOWED"), `allowedTools: ${tool}`);
  }
});

test("allowedTools must be a subset of tools; the mandatory deny list must be present", () => {
  assert.ok(codes(mutate((p) => { p.allowedTools = ["Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit"]; })).includes("ALLOWED_NOT_IN_TOOLS"));
  assert.ok(codes(mutate((p) => { p.disallowedTools = ["Bash"]; })).includes("DENY_LIST_INCOMPLETE"));
});

test("API-key and provider environment can never be allowed, and the scrub list is mandatory", () => {
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "AWS_SECRET_ACCESS_KEY", "MY_TOKEN", "DB_PASSWORD", "ANTHROPIC_BASE_URL"]) {
    assert.ok(codes(mutate((p) => { p.envAllow = ["PATH", name]; })).includes("ENV_NOT_ALLOWED"), name);
  }
  assert.ok(codes(mutate((p) => { p.envScrub = ["ANTHROPIC_API_KEY"]; })).includes("SCRUB_INCOMPLETE"));
  assert.ok(codes(mutate((p) => { p.envAllow = ["PATH", "HTTPS_PROXY"]; p.envScrub = [...MANDATORY_ENV_SCRUB, "HTTPS_PROXY"]; })).includes("ENV_ALLOW_SCRUB_OVERLAP"));
});

test("only the owner's subscription login is representable as authentication", () => {
  for (const m of ["api-key", "bedrock", "setup-token", undefined]) assert.ok(codes(mutate((p) => { p.authMode = m; })).includes("AUTH_MODE"), String(m));
});

test("restricted, no-MCP and no-hook flags cannot be switched off", () => {
  for (const key of ["restricted", "noMcp", "noHooks"]) assert.ok(codes(mutate((p) => { p[key] = false; })).includes("SAFETY_FLAG"), key);
});

test("turns, wall-clock and spend must be bounded and positive", () => {
  const bad = (key: string, v: unknown) => assert.ok(codes(mutate((p) => { p[key] = v; })).includes("BOUND"), `${key}=${String(v)}`);
  for (const v of [0, -1, 31, 1.5, Infinity, NaN, "5"]) bad("maxTurns", v);
  for (const v of [0, 999, 30 * 60_000 + 1, Infinity, NaN]) bad("timeoutMs", v);
  for (const v of [0, -1, 5.01, Infinity, NaN]) bad("maxBudgetUsd", v);
});

test("the model must be one explicit name: no fallback list, no empty value", () => {
  for (const m of ["", "sonnet,opus", "sonnet opus", "a;b", 3]) assert.ok(codes(mutate((p) => { p.model = m; })).includes("MODEL"), String(m));
});

test("the disposable root must be absolute and not a drive/file-system root", () => {
  for (const r of ["relative/dir", "", "/", "C:\\", "C:/", "\\\\server\\share"]) assert.ok(codes(mutate((p) => { p.disposableRoot = r; })).includes("DISPOSABLE_ROOT"), r);
});

test("a policy with unknown keys, a wrong shape or hostile content is rejected as data (never thrown)", () => {
  assert.ok(codes(mutate((p) => { p.fallbackModel = "opus"; })).includes("UNKNOWN_KEY"));
  assert.ok(codes(mutate((p) => { p.dangerouslySkipPermissions = true; })).includes("UNKNOWN_KEY"));
  for (const v of [null, undefined, 3, "x", [], hostile<AdapterPolicy>(null)]) assert.ok(codes(v).includes("SHAPE") || validateAdapterPolicy(v).ok === false);
  assert.ok(codes(mutate((p) => { p.tools = "Read"; })).includes("SHAPE"));
  assert.ok(codes(mutate((p) => { p.limits = { maxLineBytes: 0 }; })).includes("BOUND"));
});

test("the config directory is null or absolute", () => {
  assert.equal(validateAdapterPolicy(hostile<AdapterPolicy>({ ...good(), configDir: null })).ok, true);
  assert.ok(codes(mutate((p) => { p.configDir = "relative"; })).includes("CONFIG_DIR"));
});
