// Standard Mode (NEXUS-13): the provider's own tools under the provider's own prompts, with the owner's recorded
// acknowledgement of what is not protected. SYNTHETIC providers only: no vendor program, no model, no network, no host change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { runAll } from "../../src/cleanup.ts";
import { connectionReadiness, configurationDigest, type Connection } from "../../src/capabilities/connection.ts";
import { explainReadiness } from "../../src/capabilities/explain.ts";
import { buildNativeLaunchPlan, NATIVE_BASE_ENV, standardPolicy, validateNativePolicy, type NativePolicy } from "../../src/adapters/claude-code/native-plan.ts";
import { buildChildEnvironment } from "../../src/adapters/claude-code/launch-plan.ts";
import { draftConnection } from "../../src/providers/catalogue.ts";
import { compatibility } from "../../src/providers/compatibility.ts";
import { superviseRun } from "../../src/providers/supervise.ts";
import { ProviderConnections } from "../../src/runner/connections.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { acknowledgementProblem, STANDARD_DISCLOSURE, standardDisclosureDigest, standardDisclosureView } from "../../src/standard/disclosure.ts";
import { SYNTHETIC_AGENT, SYNTHETIC_OWNER, SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { CLI_SESSION, implementationRequest, reviewRequest, WORKSPACE_ROOT } from "../../testkit/adapters/requests.ts";
import { completed, connection, facts, scripted, sink, started, workspace } from "../providers/kit.ts";

const NOW = "2026-12-19T12:00:00.000Z";
const NEXT_WEEK = "2026-12-26T12:00:00.000Z";
const ACK = { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase };
const standard = (patch: Partial<Connection> = {}): Connection => connection({
  execution: "native", programs: "native", tools: [], nativeTools: ["Read", "Edit", "Bash(npm test:*)"], riskDisclosure: standardDisclosureDigest(), permissionMode: "dontAsk", ...patch,
});
const failing = (c: Connection): string[] => connectionReadiness(c, facts(c)).gates.filter((g) => !g.passed).map((g) => g.id);
/** A start report of a native run: the program says which permission mode it is in (NEXUS-14: it must, and it must be the approved one). */
const nstarted = (patch: Parameters<typeof started>[0] = {}) => started({ permissionMode: "dontAsk", context: [], ...patch });
const code = (name: string) => (e: unknown) => (e as { code?: string }).code === name;

// ---- the disclosure and the acknowledgement ----

test("the disclosure says what is not protected, and only the exact sentence for the current text counts", () => {
  const text = [...STANDARD_DISCLOSURE.limitations, ...STANDARD_DISCLOSURE.recommendations, ...STANDARD_DISCLOSURE.outOfScope].join(" ");
  for (const must of [/no independently verified operating-system isolation/i, /your Windows account/, /network access is not restricted/i, /never reads, copies or stores/, /prompts stay in force/, /backups/, /sensitive customer data/]) assert.match(text, must);
  assert.equal(acknowledgementProblem(ACK), null);
  for (const bad of [undefined, null, "yes", {}, { ...ACK, phrase: "i understand and accept these risks" }, { ...ACK, phrase: `${ACK.phrase} ` }, { disclosure: "sha256:old", phrase: ACK.phrase }]) {
    assert.notEqual(acknowledgementProblem(bad), null, JSON.stringify(bad));
  }
  assert.equal(standardDisclosureView().digest, standardDisclosureDigest());
});

test("the disclosure names the provider's read-only commands and its deny, ask and allow rules; an acknowledgement of an earlier text no longer counts (NEXUS-14 Q2, D2)", () => {
  assert.equal(STANDARD_DISCLOSURE.version, "standard-3");
  const said = STANDARD_DISCLOSURE.limitations.join(" ");
  assert.match(said, /built-in set of read-only commands.*without a rule of their own/s);
  // D2: the three kinds of the provider's rules and their order, what each does, and what NEXUS itself passes. Not "only a deny rule does".
  assert.match(said, /deny, then ask, then allow/);
  assert.match(said, /A deny rule refuses a matching command in every mode/);
  assert.match(said, /An ask rule makes the provider ask.*in the mode that never asks \(dontAsk\), a command that would be asked about is refused/s);
  assert.match(said, /cannot make an exception to a deny rule/);
  assert.match(said, /it passes no ask rule/);
  assert.doesNotMatch(said, /only a deny rule does/);
  const STANDARD_2 = "sha256:a2365444a7fca60082870dae9c75fa482eca6a03817b2114945799d9d163a0d4"; // the digest of standard-2, the text this replaces
  for (const earlier of [STANDARD_2]) {
    assert.notEqual(standardDisclosureDigest(), earlier);
    assert.match(acknowledgementProblem({ disclosure: earlier, phrase: STANDARD_DISCLOSURE.phrase }) ?? "", /not for the current Standard Mode disclosure/);
    assert.deepEqual(failing(standard({ riskDisclosure: earlier })), ["isolation"]);
  }
  const STANDARD_1 = "sha256:ccc30fb0fec616c40df5708da811c462f7e54281ab7d3a0139c5267f722eb62d"; // the digest of the text before this correction
  assert.notEqual(standardDisclosureDigest(), STANDARD_1);
  assert.match(acknowledgementProblem({ disclosure: STANDARD_1, phrase: STANDARD_DISCLOSURE.phrase }) ?? "", /not for the current Standard Mode disclosure/);
  const old = standard({ riskDisclosure: STANDARD_1 });
  assert.deepEqual(failing(old), ["isolation"], "a connection that carries the earlier digest is not ready until it is acknowledged again");
});

// ---- readiness: nothing is claimed that nothing enforces ----

test("a Standard Mode connection is ready with every gate satisfied, and says it relies on no isolation", () => {
  const c = standard();
  const r = connectionReadiness(c, facts(c));
  assert.equal(r.ready, true, r.reason);
  assert.match(r.gates.find((g) => g.id === "isolation")!.detail, /no operating-system isolation is claimed/);
  assert.match(r.gates.find((g) => g.id === "network")!.detail, /typed acceptance is asked for when you approve/);
});

test("it is not ready on a disclosure that is not the current one, without named tools, or if it claims a restricted network", () => {
  assert.deepEqual(failing(standard({ riskDisclosure: "sha256:an-earlier-disclosure" })), ["isolation"]);
  const { riskDisclosure: _omitted, ...without } = standard();
  assert.deepEqual(failing(without as Connection), ["isolation"]);
  assert.deepEqual(failing(standard({ nativeTools: [] })), ["isolation"]);
  assert.deepEqual(failing(standard({ providerEgress: "restricted" })), ["network"]);
  assert.deepEqual(failing(standard({ providerEgress: "undeclared" })), ["network"]);
});

test("a connection that is not native cannot claim native programs, and live execution stays closed", () => {
  assert.deepEqual(failing(connection({ programs: "native" })), ["isolation", "network"]);
  const live = standard({ transport: "live" });
  const r = connectionReadiness(live, facts(live));
  assert.equal(r.ready, false);
  assert.ok(r.gates.some((g) => g.id === "live-authorisation" && !g.passed));
});

test("changing the rules or the disclosure changes what an approval is for", () => {
  const c = standard();
  assert.notEqual(configurationDigest(c), configurationDigest(standard({ nativeTools: ["Read"] })));
  assert.notEqual(configurationDigest(c), configurationDigest(standard({ riskDisclosure: "sha256:x" })));
  assert.match(explainReadiness(standard({ riskDisclosure: "sha256:x" }), facts(standard())).steps.find((s) => s.gate === "isolation")!.next ?? "", /Standard Mode/);
});

// ---- building a connection ----

test("a connection is made native by naming the provider's tools, and carries the current disclosure", () => {
  const made = draftConnection({ id: "CONN-n1", name: "Native", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: [], nativeTools: ["Read", "Edit", "Bash(npm test:*)", "Read"] }).connection;
  assert.equal(made.execution, "native");
  assert.equal(made.programs, "native");
  assert.deepEqual(made.nativeTools, ["Read", "Edit", "Bash(npm test:*)"]);
  assert.equal(made.riskDisclosure, standardDisclosureDigest());
  for (const bad of [[], ["read"], ["*"], ["Bash("], ["Bash(a\nb)"], "Read", [1]]) {
    assert.throws(() => draftConnection({ id: "CONN-n2", name: "x", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: [], nativeTools: bad as never }), code("INVALID_INPUT"), JSON.stringify(bad));
  }
  assert.throws(() => draftConnection({ id: "CONN-n3", name: "x", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["run_tests"], nativeTools: ["Read"] }), code("INVALID_INPUT"));
  const plain = draftConnection({ id: "CONN-n4", name: "x", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["read_file"] }).connection;
  assert.equal(plain.execution, undefined);
  assert.equal(plain.programs, "none");
});

test("the vendor is available only as a Standard Mode connection, and a live one is not ready without the owner's authorisation", () => {
  const made = draftConnection({ id: "CONN-n5", name: "x", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read"], acceptCharges: true }).connection;
  assert.deepEqual([made.adapterId, made.transport, made.execution, made.permissionMode, made.billingAllowed], ["claude-code", "live", "native", "dontAsk", ["subscription"]]);
  assert.equal(draftConnection({ id: "CONN-n6", name: "x", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read"], acceptCharges: true, permissionMode: "plan" }).connection.permissionMode, "plan");
  for (const bad of [{ permissionMode: "bypassPermissions" }, { permissionMode: "auto" }, { nativeTools: undefined, tools: ["read_file"] }]) {
    assert.throws(() => draftConnection({ id: "CONN-n7", name: "x", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read"], acceptCharges: true, ...bad } as never), (e) => ["INVALID_INPUT", "LIVE_NOT_AUTHORISED"].includes((e as { code?: string }).code ?? ""), JSON.stringify(bad));
  }
  assert.throws(() => draftConnection({ id: "CONN-n8", name: "x", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: ["read_file"], acceptCharges: true }), code("LIVE_NOT_AUTHORISED"), "the vendor's program is not mediated");
  assert.equal(failing(made).includes("live-authorisation"), true, "a live connection is not ready without the owner's authorisation");
});

// ---- supervision: the provider's own tools are recorded, not mediated; anything unapproved still ends the run ----

async function run(steps: Parameters<typeof scripted>[0], c: Connection, role: "implementer" | "reviewer" = "implementer") {
  const w = await workspace(role);
  const s = sink();
  try {
    const report = await superviseRun({ runId: "RUN-n", adapter: scripted(steps), connection: c, facts: facts(c), session: w.session, record: s.record, prompt: "synthetic", timeoutMs: 5_000 });
    return { report, records: s.records };
  } finally { await w.cleanup(); }
}

test("an approved native tool is recorded and the run completes, with the count reported", async () => {
  const r = await run([nstarted({ tools: [], foreign: ["Read", "Bash"] }), { type: "foreign-tool", name: "Bash" }, { type: "foreign-tool", name: "Read" }, completed({ ok: true })], standard());
  assert.equal(r.report.code, "COMPLETED", r.report.reason);
  assert.equal(r.report.nativeToolUses, 2);
  assert.deepEqual(r.records.filter((x) => x.code.startsWith("native:")).map((x) => x.code), ["native:Bash", "native:Read"]);
});

test("a tool the owner did not approve ends the run, native or not", async () => {
  for (const steps of [[nstarted({ tools: [], foreign: ["Read", "WebFetch"] }), completed()], [nstarted({ tools: [] }), { type: "foreign-tool" as const, name: "WebFetch" }, completed()]]) {
    const r = await run(steps, standard());
    assert.equal(r.report.code, "UNMEDIATED_TOOL");
    assert.match(r.report.reason, /owner did not approve/);
  }
  const mediated = await run([nstarted(), { type: "foreign-tool", name: "Bash" }, completed()], connection());
  assert.equal(mediated.report.code, "UNMEDIATED_TOOL", "a connection that is not native is unchanged");
  assert.doesNotMatch(mediated.report.reason, /owner did not approve/);
});

test("a native connection with a stale disclosure is never started", async () => {
  const w = await workspace("implementer");
  const c = standard({ riskDisclosure: "sha256:old" });
  const adapter = scripted([nstarted({ tools: [] }), completed()]);
  try {
    const report = await superviseRun({ runId: "RUN-s", adapter, connection: c, facts: facts(c), session: w.session, record: sink().record, prompt: "x", timeoutMs: 5_000 });
    assert.equal(report.code, "NOT_READY");
    assert.equal(adapter.starts, 0);
  } finally { await w.cleanup(); }
});

// ---- approval: the owner's own typed acknowledgement, recorded ----

async function book(body: (b: ProviderConnections, store: ProviderStore) => void): Promise<void> {
  const t = tempDir("std-");
  const store = new ProviderStore(join(t.dir, "providers.db"), () => NOW);
  const b = new ProviderConnections({ store, authenticator: new SyntheticAuthenticator(), now: () => NOW, adapter: () => { throw new Error("no program is started"); } });
  try { body(b, store); } finally { await runAll(() => store.close(), t.cleanup); }
}

test("approval of a native connection needs the current disclosure and the exact sentence; each refusal is recorded", async () => {
  await book((b, store) => {
    const c = standard();
    for (const bad of [undefined, { ...ACK, phrase: "ok" }, { disclosure: "sha256:old", phrase: ACK.phrase }]) {
      assert.throws(() => b.requestApproval(SYNTHETIC_OWNER, c, NEXT_WEEK, bad), code("RISK_NOT_ACKNOWLEDGED"));
    }
    assert.throws(() => b.requestApproval(SYNTHETIC_OWNER, standard({ riskDisclosure: "sha256:old" }), NEXT_WEEK, ACK), code("RISK_NOT_ACKNOWLEDGED"));
    assert.throws(() => b.requestApproval(SYNTHETIC_AGENT, c, NEXT_WEEK, ACK), code("PRINCIPAL_NOT_PERMITTED"));
    const asked = b.requestApproval(SYNTHETIC_OWNER, c, NEXT_WEEK, ACK);
    assert.ok(asked.token);
    const log = store.decisions(c.id).map((d) => `${d.action} ${d.outcome} ${d.code}`);
    assert.equal(log.filter((l) => l.startsWith("acknowledge-standard-risks rejected RISK_NOT_ACKNOWLEDGED")).length, 4);
    assert.ok(log.some((l) => l === `acknowledge-standard-risks accepted ${standardDisclosureDigest().slice(7, 19)}`), log.join(" | "));
    const done = b.confirmApproval(SYNTHETIC_OWNER, c, asked.token);
    assert.match(done.approvalId, /^APR-/);
  });
});

test("a connection that is not native needs no acknowledgement", async () => {
  await book((b) => { assert.ok(b.requestApproval(SYNTHETIC_OWNER, connection(), NEXT_WEEK).token); });
});

// ---- the launch plan: the provider's own prompts are never suppressed ----

const MCP = process.platform === "win32" ? "C:\\synthetic\\run\\mcp.json" : "/synthetic/run/mcp.json";
const policy = (over: Partial<NativePolicy> = {}): NativePolicy => standardPolicy(WORKSPACE_ROOT, { model: "sonnet", allowedTools: ["Read", "Edit", "Bash(npm test:*)"], mcpConfigPath: MCP, ...over });
const built = (p: NativePolicy = policy(), req = implementationRequest()) => buildNativeLaunchPlan(req, p, CLI_SESSION);
const valueOf = (args: string[], flag: string): string | undefined => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };

test("the plan keeps every provider prompt and routes them to the owner's approval tool", () => {
  const r = built();
  assert.ok(r.ok, r.ok ? "" : r.message);
  const a = r.ok ? r.plan.args : [];
  assert.equal(valueOf(a, "--permission-mode"), "manual", "the vendor's help lists manual where its documentation says default");
  assert.equal(valueOf(a, "--permission-prompt-tool"), "mcp__nexus__approve");
  assert.equal(valueOf(a, "--allowedTools"), "Read,Edit,Bash(npm test:*)");
  for (const forbidden of ["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--permission-prompts", "--restricted", "--settings", "--bare"]) {
    assert.ok(!a.includes(forbidden), `${forbidden} must not be passed`);
  }
  assert.ok(!a.join(" ").includes("bypassPermissions"));
  // S13-4: only the owner's own tools exist in the program, so its start report lists exactly these and nothing the owner did not approve.
  assert.equal(valueOf(a, "--tools"), "Read,Edit,Bash");
  assert.ok(r.ok && r.plan.unverifiedFlags.includes("--tools") && r.plan.unverifiedFlags.includes("--effort"));
  assert.ok(r.ok && r.plan.unverifiedFlags.includes("--permission-prompt-tool"), "an unverified flag is named as such");
  assert.ok(r.ok && r.plan.env.scrub.includes("ANTHROPIC_API_KEY") && r.plan.env.scrub.includes("CLAUDE_CODE_OAUTH_TOKEN") && r.plan.env.configDir === null);
});

test("a native run's environment keeps what installed tools need and nothing that holds a credential or redirects requests (NEXUS-14 Q2)", () => {
  const p = standardPolicy(WORKSPACE_ROOT, { model: "claude-sonnet-5-5", allowedTools: ["Read"], permissionMode: "dontAsk", permissionPromptTool: null });
  assert.equal(validateNativePolicy(p).ok, true, "the allow-list itself passes the credential-name check");
  assert.deepEqual(p.envAllow, [...NATIVE_BASE_ENV]);
  const tools = {
    Path: "C:\\Windows\\system32;C:\\Program Files\\nodejs", PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: "C:\\Windows\\system32\\cmd.exe", SystemRoot: "C:\\Windows",
    windir: "C:\\Windows", ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", USERPROFILE: "C:\\Users\\o", TEMP: "C:\\t",
  };
  const never = {
    ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_BASE_URL: "https://elsewhere.invalid", CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CONFIG_DIR: "C:\\x", CLAUDE_CODE_GIT_BASH_PATH: "C:\\x\\bash.exe", CLAUDE_ENV_FILE: "C:\\x\\env.sh", CLAUDE_CODE_SHELL_PREFIX: "wrap",
    HTTP_PROXY: "http://p.invalid", HTTPS_PROXY: "http://p.invalid", ALL_PROXY: "p", NO_PROXY: "*", NODE_OPTIONS: "--require x", NODE_EXTRA_CA_CERTS: "C:\\x.pem",
    SSL_CERT_FILE: "C:\\x.pem", GITHUB_TOKEN: "t", GH_TOKEN: "t", NPM_TOKEN: "t", AWS_SECRET_ACCESS_KEY: "k", OPENAI_API_KEY: "k", NEXUS_TOOL_TOKEN: "t", BASH_ENV: "C:\\x.sh",
  };
  const env = buildChildEnvironment({ ...tools, ...never }, { allow: p.envAllow, scrub: p.envScrub, configDir: null });
  assert.deepEqual(env, tools, "every tool name passes, in whatever letter case Windows gives it; nothing else does");
  for (const n of Object.keys(never)) assert.equal(n in env, false, n);
  // A name that looks like a credential or a provider setting cannot be added to the list without the plan being refused.
  for (const n of ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_SHELL_PREFIX", "NPM_TOKEN", "GH_HOST"]) assert.equal(validateNativePolicy({ ...p, envAllow: [...p.envAllow, n] }).ok, false, n);
});

test("modes that answer the provider's prompts, credential variables and unsafe shapes are refused", () => {
  for (const mode of ["bypassPermissions", "auto", "dontAsk-everything", ""]) {
    const r = built(policy({ permissionMode: mode }));
    assert.equal(r.ok, false, mode);
  }
  assert.equal(built(policy({ permissionPromptTool: null })).ok, false, "the default mode needs a way to answer prompts");
  assert.equal(built(policy({ permissionMode: "plan", permissionPromptTool: null, mcpConfigPath: null })).ok, true, "plan mode asks nothing and needs none");
  assert.equal(built(policy({ envAllow: ["PATH", "ANTHROPIC_API_KEY"] })).ok, false);
  assert.equal(built(policy({ envScrub: [] })).ok, false);
  assert.equal(built(policy({ allowedTools: [] })).ok, false);
  assert.equal(built(policy({ allowedTools: ["*"] })).ok, false);
  assert.equal(built(policy({ maxBudgetUsd: 0 })).ok, false);
  assert.equal(validateNativePolicy("nope").ok, false);
});

test("a reviewer step never gets a tool that writes or runs, and the program is told to refuse them too", () => {
  assert.equal(built(policy(), reviewRequest()).ok, false, "the implementer's rules are not a reviewer's");
  const r = built(policy({ allowedTools: ["Read", "Glob", "Grep"] }), reviewRequest());
  assert.ok(r.ok);
  const denied = r.ok ? valueOf(r.plan.args, "--disallowedTools") ?? "" : "";
  for (const t of ["Write", "Edit", "Bash", "PowerShell"]) assert.ok(denied.split(",").includes(t), t);
});

test("the effort NEXUS decided is passed as given, and none is invented", () => {
  const withEffort = built(policy({ effort: "low" }));
  assert.equal(withEffort.ok && valueOf(withEffort.plan.args, "--effort"), "low");
  const without = built();
  assert.ok(without.ok && !without.plan.args.includes("--effort"));
});

test("dontAsk keeps the provider's own refusal of anything the owner did not pre-approve, and needs no approval tool", () => {
  const r = built(policy({ permissionMode: "dontAsk", permissionPromptTool: null, mcpConfigPath: null }));
  assert.ok(r.ok);
  assert.equal(r.ok && valueOf(r.plan.args, "--permission-mode"), "dontAsk");
  assert.ok(r.ok && !r.plan.args.includes("--permission-prompt-tool") && !r.plan.args.includes("--mcp-config"));
});

// ---- S13-1: a reviewer reads, in supervision as in the plan ----

test("a reviewer on a native connection is held to the reading tools, by supervision and by compatibility", async () => {
  const c = standard({ nativeTools: ["Read", "Grep", "Edit", "Bash(npm test:*)"] });
  const ok = await run([nstarted({ tools: [], foreign: ["Read", "Grep"] }), { type: "foreign-tool", name: "Read" }, completed({ ok: true })], c, "reviewer");
  assert.equal(ok.report.code, "COMPLETED", ok.report.reason);
  for (const name of ["Edit", "Bash"]) {
    const r = await run([nstarted({ tools: [] }), { type: "foreign-tool", name }, completed()], c, "reviewer");
    assert.equal(r.report.code, "UNMEDIATED_TOOL", name);
    assert.deepEqual(r.records.filter((x) => x.code.startsWith("native:")), [], "nothing was recorded as used");
  }
  assert.equal((await run([nstarted({ tools: [], foreign: ["Edit"] }), completed()], c, "reviewer")).report.code, "UNMEDIATED_TOOL", "also when it is only listed at the start");
  assert.equal((await run([nstarted({ tools: [] }), { type: "foreign-tool", name: "Edit" }, completed({ ok: true })], c)).report.code, "COMPLETED", "an implementer may");
  // Compatibility reads the catalogue, so these are made as the owner would make them.
  const made = (nativeTools: string[]) => compatibility(draftConnection({ id: "CONN-c1", name: "C", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: [], nativeTools }).connection);
  const roles = made(["Read", "Grep", "Edit", "Bash(npm test:*)"]);
  assert.deepEqual(roles.map((r) => r.usable), [true, true, true], roles.flatMap((r) => r.problems).join("; "));
  assert.match(roles.find((r) => r.role === "reviewer")!.notes.join(" "), /only the reading tools: Edit, Bash\(npm test:\*\)/);
  assert.equal(made(["Edit"]).find((r) => r.role === "reviewer")!.usable, false);
  assert.equal(made(["Read"]).find((r) => r.role === "implementer")!.usable, false, "an implementer must be able to change files");
});

// ---- S13-3: the plan's own validation is as strict as the earlier adapter policy ----

test("the plan refuses a redirected sign-in folder, a bad effort, unknown settings, missing limits and a reviewer's non-reading tool", () => {
  for (const [name, over] of [
    ["configDir", { configDir: "C:\\elsewhere" }], ["effort flag", { effort: "--dangerously-skip-permissions" }], ["effort number", { effort: 3 as unknown as string }],
    ["limits", { limits: {} as NativePolicy["limits"] }], ["unknown limit", { limits: { ...policy().limits, extra: 1 } as unknown as NativePolicy["limits"] }],
    ["unknown key", { settings: "{}" } as unknown as Partial<NativePolicy>],
  ] as const) assert.equal(built(policy(over)).ok, false, name);
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) assert.equal(built(policy({ effort })).ok, true, effort);
  for (const tool of ["WebFetch", "Agent", "Monitor", "Task"]) assert.equal(built(policy({ allowedTools: ["Read", tool] }), reviewRequest()).ok, false, tool);
  assert.equal(built(policy({ allowedTools: ["Read", "Glob", "Grep"] }), reviewRequest()).ok, true);
  const r = built(policy({ allowedTools: ["Read", "Grep"] }), reviewRequest());
  assert.ok(r.ok && ["WebFetch", "Agent", "Edit"].every((t) => (valueOf(r.plan.args, "--disallowedTools") ?? "").split(",").includes(t)));
});

// ---- S13-4: what the program reports at its start, and the owner's own provider configuration ----

test("supervision agrees with the plan: the start report of exactly the owner's tools in the approved mode, and the owner's own plugins, hooks and servers, pass", async () => {
  const c = standard();
  const r = await run([nstarted({ tools: [], foreign: ["Read", "Edit", "Bash"], context: ["plugin:mine", "mcp-server:other"] }),
    { type: "context", kind: "hook" }, { type: "context", kind: "subagent" }, { type: "foreign-tool", name: "Read" }, completed({ ok: true })], c);
  assert.equal(r.report.code, "COMPLETED", r.report.reason);
  assert.equal(r.report.nativeToolUses, 1, "only a tool is a tool use");
  const kept = r.records.map((x) => x.code);
  for (const x of ["native-context:plugin:mine", "native-context:mcp-server:other", "native-context:hook", "native-context:subagent", "native:Read"]) assert.ok(kept.includes(x), x);
  assert.equal((await run([nstarted({ tools: [], foreign: ["Read", "Glob", "TodoWrite"] }), completed()], c)).report.code, "UNMEDIATED_TOOL", "a built-in tool the owner did not approve still ends the run");
  const mediated = (patch: Parameters<typeof started>[0]) => run([started(patch), completed()], connection());
  assert.equal((await mediated({ context: ["plugin:mine"] })).report.code, "UNMEDIATED_TOOL", "a connection that is not native is unchanged");
  assert.equal((await mediated({ permissionMode: "acceptEdits" })).report.code, "UNMEDIATED_TOOL");
  assert.equal((await mediated({ permissionMode: "dontAsk" })).report.code, "COMPLETED");
  assert.equal((await run([started(), { type: "context", kind: "hook" }, completed()], connection())).report.code, "UNMEDIATED_TOOL");
});

// ---- D13-3: a tool and a marker are different things ----

test("a tool named like a marker is a tool: it is judged by name, never taken for the owner's configuration", async () => {
  const c = standard();
  for (const name of ["hook", "subagent", "background-task", "plugin:x", "mcp-server:y", "permission-mode:dontAsk"]) {
    const r = await run([nstarted({ tools: [] }), { type: "foreign-tool", name }, completed({ ok: true })], c);
    assert.equal(r.report.code, "UNMEDIATED_TOOL", name);
    assert.ok(!r.records.some((x) => x.code.startsWith("native-context:")), name);
  }
  const listed = await run([nstarted({ tools: [], foreign: ["hook", "plugin:x"] }), completed()], c);
  assert.equal(listed.report.code, "UNMEDIATED_TOOL", "also in the start report");
});

// ---- D13-1 and D13-2: a subagent's tool uses are judged like the main thread's; the reported mode matches the planned one ----

test("a tool used inside a subagent is checked and recorded like any other, and an unapproved one ends the run", async () => {
  const c = standard({ nativeTools: ["Read", "Agent"] });
  // The reviewer's probe: Agent is approved, Bash is not, and the subagent uses it.
  const bad = await run([nstarted({ tools: [] }), { type: "foreign-tool", name: "Agent" }, { type: "context", kind: "subagent" }, { type: "foreign-tool", name: "Bash" }, completed({ ok: true })], c);
  assert.equal(bad.report.code, "UNMEDIATED_TOOL");
  assert.match(bad.report.reason, /Bash.*owner did not approve.*after the fact/);
  assert.ok(!bad.records.some((x) => x.code === "native:Bash"), "an unapproved use is not recorded as a native use");
  const good = await run([nstarted({ tools: [] }), { type: "foreign-tool", name: "Agent" }, { type: "context", kind: "subagent" }, { type: "foreign-tool", name: "Read" }, completed({ ok: true })], c);
  assert.equal(good.report.code, "COMPLETED", good.report.reason);
  assert.deepEqual(good.records.map((x) => x.code).filter((x) => x.startsWith("native")), ["native:Agent", "native-context:subagent", "native:Read"]);
  assert.equal(good.report.nativeToolUses, 2, "the subagent's tool use is counted with the parent's");
  // A reviewer: the same narrowing applies inside a subagent.
  const rc = standard({ nativeTools: ["Read", "Edit"] });
  assert.equal((await run([nstarted({ tools: [] }), { type: "context", kind: "subagent" }, { type: "foreign-tool", name: "Edit" }, completed({ ok: true })], rc, "reviewer")).report.code, "UNMEDIATED_TOOL");
  assert.equal((await run([nstarted({ tools: [] }), { type: "context", kind: "subagent" }, { type: "foreign-tool", name: "Read" }, completed({ ok: true })], rc, "reviewer")).report.code, "COMPLETED");
  // Not native: a subagent still ends the run at once.
  assert.equal((await run([nstarted(), { type: "context", kind: "subagent" }, completed()], connection())).report.code, "UNMEDIATED_TOOL");
});

test("the reported permission mode must be the approved one; one the program does not report is refused", async () => {
  const withMode = async (approved: string, reported: string | undefined, planned?: string) => {
    const c = standard({ permissionMode: approved });
    const w = await workspace("implementer");
    const s = sink();
    try {
      const first = reported === undefined ? started({ tools: [], context: [] }) : nstarted({ tools: [], permissionMode: reported });
      return (await superviseRun({ runId: "RUN-m", adapter: scripted([first, completed({ ok: true })]), connection: c, facts: facts(c), session: w.session, record: s.record, prompt: "synthetic", timeoutMs: 5_000, ...(planned ? { plannedPermissionMode: planned } : {}) })).code;
    } finally { await w.cleanup(); }
  };
  assert.equal(await withMode("dontAsk", "dontAsk"), "COMPLETED");
  assert.equal(await withMode("dontAsk", "acceptEdits"), "UNMEDIATED_TOOL", "a different, allowed mode is still a different launch");
  assert.equal(await withMode("acceptEdits", "acceptEdits"), "COMPLETED");
  assert.equal(await withMode("acceptEdits", "dontAsk"), "UNMEDIATED_TOOL");
  assert.equal(await withMode("dontAsk", undefined), "UNMEDIATED_TOOL", "not reported: it cannot be compared");
  for (const mode of ["bypassPermissions", "auto"]) assert.equal(await withMode("dontAsk", mode), "UNMEDIATED_TOOL", mode);
  assert.equal(await withMode("default", "default"), "COMPLETED");
  assert.equal(await withMode("manual", "default"), "COMPLETED", "the vendor's help says manual where its documentation says default: the same mode");
  assert.equal(await withMode("default", "manual"), "COMPLETED");
  assert.equal(await withMode("dontAsk", "dontAsk", "plan"), "UNMEDIATED_TOOL", "a launch planned in another mode than the report");
  assert.equal(await withMode("dontAsk", "bypassPermissions", "bypassPermissions"), "UNMEDIATED_TOOL", "naming a forbidden mode as planned does not admit it");
  // A native connection that names no mode, or one that answers the provider's prompts for the owner, is not ready.
  const { permissionMode: _none, ...unnamed } = standard();
  assert.deepEqual(failing(unnamed as Connection), ["isolation"]);
  assert.deepEqual(failing(standard({ permissionMode: "bypassPermissions" })), ["isolation"]);
  assert.notEqual(configurationDigest(standard()), configurationDigest(standard({ permissionMode: "plan" })), "the mode is part of what an approval is for");
});

// NEXUS-14 Q1: the real start report offered the account's connectors (mail, drive, docs) beyond the three tools approved. Offered is judged, not only used.
test("a start report that offers tools beyond the approved ones (the real Q1 init did) ends the run before anything is used", async () => {
  const c = standard({ nativeTools: ["Read", "Glob", "Grep"] });
  const r = await run([nstarted({ tools: [], foreign: ["Glob", "Grep", "Read", "mcp__claude_ai_Gmail__send_message", "mcp__claude_ai_Claude_Docs__read"] }), completed({ ok: true })], c);
  assert.notEqual(r.report.code, "COMPLETED");
  assert.equal(r.report.code, "UNMEDIATED_TOOL");
  const clean = await run([nstarted({ tools: [], foreign: ["Glob", "Grep", "Read"] }), { type: "foreign-tool", name: "Read" }, completed({ ok: true })], c);
  assert.equal(clean.report.code, "COMPLETED", clean.report.reason);
});
