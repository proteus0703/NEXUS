// Offline: the launch plan is pure data. It must always carry the safety flags and never carry a forbidden one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildChildEnvironment, buildLaunchPlan } from "../../src/adapters/claude-code/launch-plan.ts";
import { jsonSchemaFor } from "../../src/adapters/claude-code/envelope.ts";
import { MANDATORY_ENV_SCRUB, trialImplementerPolicy, trialReviewerPolicy } from "../../src/adapters/claude-code/policy.ts";
import type { AdapterPolicy, LaunchPlan } from "../../src/adapters/claude-code/contract.ts";
import { architectRequest, CLI_SESSION, DISPOSABLE_ROOT, implementationRequest, reviewRequest, syntheticReport, syntheticReview } from "../../testkit/adapters/requests.ts";
import { hostile } from "../../testkit/helpers.ts";

const policy = (): AdapterPolicy => trialImplementerPolicy(DISPOSABLE_ROOT);
const plan = (p: AdapterPolicy = policy()): LaunchPlan => {
  const r = buildLaunchPlan(implementationRequest(), p, CLI_SESSION);
  if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
  return r.plan;
};
const valueOf = (args: string[], flag: string): string | undefined => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };

test("the plan always carries the safety flags, with the NEXUS-assigned session id", () => {
  const p = plan();
  assert.equal(p.executable, "claude");
  for (const flag of ["-p", "--verbose", "--restricted", "--strict-mcp-config"]) assert.ok(p.args.includes(flag), flag);
  assert.equal(valueOf(p.args, "--output-format"), "stream-json");
  assert.equal(valueOf(p.args, "--session-id"), CLI_SESSION);
  assert.equal(valueOf(p.args, "--permission-mode"), "dontAsk");
  assert.equal(valueOf(p.args, "--permission-prompts"), "none");
  assert.equal(valueOf(p.args, "--tools"), "Read,Write,Edit,Glob,Grep");
  assert.equal(valueOf(p.args, "--allowedTools"), "Read,Write,Edit,Glob,Grep");
  assert.match(valueOf(p.args, "--disallowedTools") ?? "", /Bash.*PowerShell.*WebFetch.*WebSearch.*Agent/);
  assert.equal(valueOf(p.args, "--model"), "sonnet");
  assert.equal(valueOf(p.args, "--max-budget-usd"), "1");
  assert.deepEqual(JSON.parse(valueOf(p.args, "--settings") ?? "null"), { disableAllHooks: true });
  const schema = JSON.parse(valueOf(p.args, "--json-schema") ?? "null") as { type: string };
  assert.equal(schema.type, "object");
  assert.deepEqual(p.unverifiedFlags, ["--max-turns"], "--max-turns is documented but not listed by the installed --help");
  assert.equal(valueOf(p.args, "--max-turns"), "12");
});

test("the plan never carries a forbidden flag, value or credential-like text", () => {
  const forbidden = [
    "--bare", "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "bypassPermissions", "--fallback-model",
    "--resume", "-r", "--continue", "-c", "--fork-session", "--from-pr", "--permission-prompt-tool", "--mcp-config", "--add-dir", "--plugin-dir", "--plugin-url",
    "--agents", "--chrome", "--remote-control", "--cloud", "--bg", "--background", "--worktree", "-w", "--teleport", "--no-session-persistence", "--allow-account-switch", "--betas", "--ide",
  ];
  for (const p of [plan(), plan(trialReviewerPolicy(DISPOSABLE_ROOT))]) {
    for (const f of forbidden) assert.ok(!p.args.includes(f), `plan contains ${f}`);
    assert.ok(!/api[-_ ]?key|token|secret|password|sk-ant/i.test(JSON.stringify(p.args)), "no credential-like text in arguments");
    assert.ok(!p.args.some((a) => /^(auto|default)$/.test(a)), "no classifier mode");
  }
});

test("the plan is data only: it carries environment NAMES, no values, and no task text in the argument list", () => {
  const p = plan();
  assert.deepEqual(p.env.scrub, [...MANDATORY_ENV_SCRUB]);
  assert.ok(p.env.allow.every((n) => typeof n === "string"));
  assert.ok(p.stdin.includes("A-1") && p.stdin.includes("SESS-synthetic01"), "the task text travels on stdin");
  assert.ok(!p.args.join(" ").includes("pure function"), "the task text is not on the command line");
  assert.equal(p.cwd, implementationRequest().context.workspaceRoot);
  assert.deepEqual(p.nexus, { runId: "RUN-1", sessionId: "SESS-synthetic01", role: "implementer", step: "IMPLEMENTATION" });
});

test("the plan is a pure function: same input, same output, input untouched", () => {
  const req = implementationRequest();
  const pol = policy();
  const before = JSON.stringify([req, pol]);
  const a = buildLaunchPlan(req, pol, CLI_SESSION);
  const b = buildLaunchPlan(req, pol, CLI_SESSION);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify([req, pol]), before);
});

test("the turn bound is the smaller of the request's and the policy's", () => {
  const lower = buildLaunchPlan(implementationRequest({ maxTurns: 3 }), policy(), CLI_SESSION);
  assert.ok(lower.ok && valueOf(lower.plan.args, "--max-turns") === "3");
  const higher = buildLaunchPlan(implementationRequest({ maxTurns: 99 }), policy(), CLI_SESSION);
  assert.ok(higher.ok && valueOf(higher.plan.args, "--max-turns") === "12");
  const bad = buildLaunchPlan(implementationRequest({ maxTurns: 0 }), policy(), CLI_SESSION);
  assert.ok(!bad.ok && bad.code === "PLAN_REFUSED");
});

test("an unsafe policy produces no plan", () => {
  for (const bad of [{ ...policy(), permissionMode: "bypassPermissions" }, { ...policy(), tools: ["Read", "Bash"] }, { ...policy(), authMode: "api-key" }, null]) {
    const r = buildLaunchPlan(implementationRequest(), hostile<AdapterPolicy>(bad), CLI_SESSION);
    assert.ok(!r.ok && r.code === "POLICY_INVALID", JSON.stringify(bad)?.slice(0, 40));
  }
});

test("a workspace outside the disposable root, or equal to it, or an escape, produces no plan", () => {
  const sep = DISPOSABLE_ROOT.includes("\\") ? "\\" : "/";
  for (const ws of [DISPOSABLE_ROOT, `${DISPOSABLE_ROOT}-other${sep}x`, `${DISPOSABLE_ROOT}${sep}..${sep}outside`, process.platform === "win32" ? "D:\\elsewhere" : "/elsewhere", "relative"]) {
    const r = buildLaunchPlan(implementationRequest({ workspaceRoot: ws }), policy(), CLI_SESSION);
    assert.ok(!r.ok && r.code === "PLAN_REFUSED", ws);
  }
  assert.ok(buildLaunchPlan(implementationRequest({ workspaceRoot: `${DISPOSABLE_ROOT}${sep}a${sep}b` }), policy(), CLI_SESSION).ok);
});

test("the CLI session id must be a UUID", () => {
  for (const id of ["SESS-synthetic01", "", "11111111-2222-4333-8444-55555555555", "not-a-uuid"]) {
    const r = buildLaunchPlan(implementationRequest(), policy(), id);
    assert.ok(!r.ok && r.code === "PLAN_REFUSED", id);
  }
});

test("a reviewer step needs a read-only policy; architect steps are not supported by this adapter", () => {
  assert.ok(buildLaunchPlan(reviewRequest(), trialReviewerPolicy(DISPOSABLE_ROOT), CLI_SESSION).ok);
  const writable = buildLaunchPlan(reviewRequest(), policy(), CLI_SESSION);
  assert.ok(!writable.ok && writable.code === "PLAN_REFUSED");
  const arch = buildLaunchPlan(architectRequest(), policy(), CLI_SESSION);
  assert.ok(!arch.ok && arch.code === "UNSUPPORTED_STEP");
});

test("an oversize prompt is refused instead of truncated", () => {
  const p = policy();
  p.limits.maxPromptChars = 100;
  const r = buildLaunchPlan(implementationRequest(), p, CLI_SESSION);
  assert.ok(!r.ok && r.code === "PLAN_REFUSED");
});

test("the child environment is an allow-list copy: API-key and provider variables never survive", () => {
  const source: Record<string, string | undefined> = {
    Path: "C:\\synthetic\\bin", USERPROFILE: "C:\\synthetic\\home", TEMP: "C:\\synthetic\\tmp",
    ANTHROPIC_API_KEY: "SYNTHETIC-NOT-A-KEY", ANTHROPIC_AUTH_TOKEN: "x", CLAUDE_CODE_OAUTH_TOKEN: "x", CLAUDE_CODE_USE_BEDROCK: "1",
    ANTHROPIC_BASE_URL: "http://x", OPENAI_API_KEY: "x", AWS_ACCESS_KEY_ID: "x", UNLISTED: "y", HOME: undefined,
  };
  const env = buildChildEnvironment(source, plan().env);
  assert.deepEqual(Object.keys(env).sort(), ["Path", "TEMP", "USERPROFILE"]);
  for (const n of [...MANDATORY_ENV_SCRUB, "OPENAI_API_KEY", "AWS_ACCESS_KEY_ID", "UNLISTED"]) assert.equal(Object.hasOwn(env, n), false, n);
});

test("scrubbing wins even if a hostile plan lists a name in both lists; a configured config directory is set explicitly", () => {
  const p = plan();
  const env = buildChildEnvironment({ ANTHROPIC_API_KEY: "x", PATH: "p" }, { allow: ["PATH", "ANTHROPIC_API_KEY"], scrub: p.env.scrub, configDir: DISPOSABLE_ROOT });
  assert.deepEqual(env, { PATH: "p", CLAUDE_CONFIG_DIR: DISPOSABLE_ROOT });
});

test("the CLI-side JSON schemas mirror the NEXUS document keys", () => {
  const impl = jsonSchemaFor("implementer") as { required: string[]; properties: { output: { required: string[]; properties: Record<string, unknown>; additionalProperties: boolean } } };
  assert.deepEqual([...impl.required].sort(), ["outcome", "schema"]);
  const keys = Object.keys(syntheticReport());
  assert.deepEqual(Object.keys(impl.properties.output.properties).sort(), [...keys, "findingResponses", "delivery"].sort());
  for (const k of impl.properties.output.required) assert.ok(keys.includes(k), k);
  assert.equal(impl.properties.output.additionalProperties, false);
  const rev = jsonSchemaFor("reviewer") as { properties: { output: { required: string[]; properties: Record<string, unknown> } } };
  assert.deepEqual(Object.keys(rev.properties.output.properties).sort(), [...Object.keys(syntheticReview()), "checks", "notPerformed"].sort());
});
