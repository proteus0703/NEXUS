// NEXUS-14: the Standard Mode adapter around a launcher it is given, the owner's separate live authorisation, and the supervisor's admission of a live run.
// SYNTHETIC: the "launcher" replays stream lines built from the documented shapes. No program is started, no model is called, no network is used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { runAll } from "../../src/cleanup.ts";
import { configurationDigest, connectionReadiness, type Connection, type ConnectionFacts, type Evidence } from "../../src/capabilities/connection.ts";
import { claudeNativeAdapter, type NativeLauncher, type NativeProcess } from "../../src/adapters/claude-code/native-adapter.ts";
import { DEFAULT_LIMITS } from "../../src/adapters/claude-code/policy.ts";
import { admissionProblem, disclosureProblem, DISCLOSURE_OUT_OF_DATE, LiveAdmissions, type Admission } from "../../src/providers/admission.ts";
import { superviseRun, type RunReport } from "../../src/providers/supervise.ts";
import { ProviderConnections } from "../../src/runner/connections.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { standardDisclosureDigest, STANDARD_DISCLOSURE } from "../../src/standard/disclosure.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { MODEL, NOW, RUNTIME, sink, workspace } from "../providers/kit.ts";

const SID = "22222222-2222-4222-8222-222222222222";
const LATER = "2026-12-19T18:00:00.000Z";
const line = (o: Record<string, unknown>) => JSON.stringify({ session_id: SID, ...o });
const init = (over: Record<string, unknown> = {}) => line({
  type: "system", subtype: "init", model: MODEL, claude_code_version: RUNTIME, apiKeySource: "none", permissionMode: "dontAsk",
  tools: ["Read", "Edit", "StructuredOutput"], mcp_servers: [], plugins: [], ...over,
});
const assistant = (content: unknown[], over: Record<string, unknown> = {}) => line({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", model: MODEL, content }, ...over });
const use = (name: string, id = "tu_1") => ({ type: "tool_use", id, name, input: {} });
const result = (over: Record<string, unknown> = {}) => line({
  type: "result", subtype: "success", is_error: false, num_turns: 2, result: '{"ok":true}', total_cost_usd: 0.01,
  usage: { input_tokens: 10, output_tokens: 5 }, ...over,
});

/** A live Standard Mode connection as it would be approved: Low effort, the owner's tools, a permission mode. */
const live = (patch: Partial<Connection> = {}): Connection => ({
  id: "CONN-live", adapterId: "claude-code", transport: "live", model: MODEL, runtime: RUNTIME, effort: "low", tools: [], billingAllowed: ["subscription"],
  programs: "native", isolationBackend: null, providerEgress: "unrestricted-accepted", execution: "native", nativeTools: ["Read", "Edit"],
  riskDisclosure: standardDisclosureDigest(), permissionMode: "dontAsk", ...patch,
});
const observed = (detail: string): Evidence => ({ result: "passed", basis: "observed", detail });
const liveFacts = (c: Connection, patch: Partial<ConnectionFacts> = {}): ConnectionFacts => ({
  authentication: observed("signed in by the owner"), model: { ...observed("model"), model: c.model }, toolMediation: observed("handshake"),
  billing: { ...observed("subscription"), source: "subscription" }, records: observed("sink"), backends: [],
  approval: { by: "owner", configuration: configurationDigest(c), expiresAt: "2026-12-26T00:00:00.000Z" }, liveAdmission: true, now: NOW, ...patch,
});
const grant = (c: Connection, runs = 1): Admission => ({ connectionId: c.id, configuration: configurationDigest(c), expiresAt: LATER, runsLeft: runs, by: "owner" });

interface Launched { executable: string; args: string[]; env: Record<string, string>; cwd: string; input: string; timeoutMs: number }
/** Replays synthetic lines as the program's output; remembers how it was started and whether it was killed. */
function replay(lines: string[], exit = 0) {
  const seen = { launches: [] as Launched[], killed: 0 };
  const launcher: NativeLauncher = {
    launch(spec): NativeProcess {
      seen.launches.push({ executable: spec.executable, args: spec.args, env: spec.env, cwd: spec.cwd, input: spec.input, timeoutMs: spec.timeoutMs });
      async function* out() { yield* lines; }
      return { lines: out(), exited: Promise.resolve({ code: exit, signal: null }), kill: async () => { seen.killed += 1; } };
    },
  };
  return { launcher, seen };
}
const ENV = { PATH: "C:\\bin", USERPROFILE: "C:\\Users\\x", ANTHROPIC_API_KEY: "secret", CLAUDE_CODE_OAUTH_TOKEN: "secret", CLAUDE_CONFIG_DIR: "C:\\elsewhere", AWS_ACCESS_KEY_ID: "x" };

function adapterFor(c: Connection, launcher: NativeLauncher, role: "architect" | "implementer" | "reviewer" = "implementer") {
  return claudeNativeAdapter({
    rightsProblem: async () => null, launcher, connection: c, role, workspaceRoot: "C:\\work\\p1", envSource: () => ENV, limits: DEFAULT_LIMITS, maxTurns: 20, maxBudgetUsd: 1, timeoutMs: 60_000,
    noKeyMeans: "subscription", newSessionId: () => SID,
  });
}
async function supervised(c: Connection, lines: string[], o: { admission?: Admission | null; role?: "implementer" | "reviewer"; exit?: number; facts?: ConnectionFacts; effort?: string; onStarted?: (e: unknown) => void } = {}) {
  const { launcher, seen } = replay(lines, o.exit ?? 0);
  const w = await workspace(o.role ?? "implementer");
  const s = sink();
  try {
    const report: RunReport = await superviseRun({
      runId: "RUN-l", adapter: adapterFor(c, launcher, o.role ?? "implementer"), connection: c, facts: o.facts ?? liveFacts(c), session: w.session, record: s.record,
      prompt: "the task", timeoutMs: 5_000, effort: o.effort ?? "low", ...(o.admission === null ? {} : { admission: o.admission ?? grant(c) }), ...(o.onStarted ? { onStarted: o.onStarted } : {}),
    });
    return { report, seen, records: s.records };
  } finally { await w.cleanup(); }
}

// ---- admission: the owner's own authorisation, for this configuration only ----

test("a live run is admitted only for a native connection that the owner consented to, for this configuration, in time, with runs left; at any reasoning setting (NEXUS-15)", () => {
  const c = live();
  assert.equal(admissionProblem(c, grant(c), NOW), null);
  assert.equal(admissionProblem(c, null, NOW)?.includes("has not authorised"), true);
  for (const effort of ["medium", "high", "automatic"]) assert.equal(admissionProblem(live({ effort }), grant(live({ effort })), NOW), null, effort);
  assert.match(admissionProblem(c, { ...grant(c), configuration: "sha256:other" }, NOW)!, /another configuration/);
  assert.match(admissionProblem(live({ nativeTools: ["Read"] }), grant(c), NOW)!, /another configuration/, "a changed connection is not what was authorised");
  assert.match(admissionProblem(c, { ...grant(c), expiresAt: NOW }, NOW)!, /ended/);
  assert.match(admissionProblem(c, grant(c, 0), NOW)!, /no runs left/);
  assert.match(admissionProblem({ ...c, execution: undefined }, grant(c), NOW)!, /Standard Mode connection/);
  assert.equal(admissionProblem({ ...c, transport: "synthetic" }, null, NOW), null, "a synthetic connection needs none");
});

test("the holder gives one run at a time, only for exactly what was authorised, and is emptied by a revocation", () => {
  let now = NOW;
  const h = new LiveAdmissions(() => now);
  const c = live();
  assert.throws(() => h.grant(c, 501, LATER, "o"), /1 to 500 runs/);
  assert.throws(() => h.grant(c, 0, LATER, "o"), /1 to 500 runs/);
  assert.throws(() => h.grant(c, 1, "2027-02-01T12:00:00.000Z", "o"), /within 31 days/);
  assert.equal(h.grant(live({ effort: "high" }), 1, LATER, "o").runsLeft, 1, "any reasoning setting");
  h.revoke(c.id);
  h.grant(c, 2, LATER, "o");
  assert.equal(h.current(c)?.runsLeft, 2);
  assert.equal(h.current(live({ nativeTools: ["Read"] })), null);
  assert.equal(h.consume(c)?.runsLeft, 2, "what held just before");
  assert.equal(h.consume(c)?.runsLeft, 1);
  assert.equal(h.consume(c), null);
  h.grant(c, 1, LATER, "o");
  h.revoke(c.id);
  assert.equal(h.consume(c), null);
  h.grant(c, 1, LATER, "o");
  now = "2026-12-19T19:00:00.000Z";
  assert.equal(h.current(c), null, "ended");
});

test("the live gate passes only on a held authorisation, and every other gate still has to pass", () => {
  const c = live();
  assert.equal(connectionReadiness(c, liveFacts(c)).ready, true);
  const without = connectionReadiness(c, liveFacts(c, { liveAdmission: false }));
  assert.deepEqual(without.gates.filter((g) => !g.passed).map((g) => g.id), ["live-authorisation"]);
  assert.match(without.reason, /needs your consent to run/);
  const unapproved = connectionReadiness(c, liveFacts(c, { approval: undefined }));
  assert.deepEqual(unapproved.gates.filter((g) => !g.passed).map((g) => g.id), ["owner-approval"]);
  // NEXUS-15: a live Standard Mode connection is checked by its own runs, so what was or was not seen before holds no run back; it is said.
  const unseen = connectionReadiness(c, liveFacts(c, { authentication: undefined, model: undefined, toolMediation: undefined, billing: undefined }));
  assert.equal(unseen.ready, true);
  assert.match(unseen.gates.find((g) => g.id === "authentication")!.detail, /checked when a run starts/);
  const failedBefore = connectionReadiness(c, liveFacts(c, { toolMediation: { result: "failed", basis: "observed", detail: "it has tools the owner did not approve: Bash" } }));
  assert.equal(failedBefore.ready, true);
  assert.match(failedBefore.gates.find((g) => g.id === "tool-mediation")!.detail, /last look failed.*next run looks again/);
  // A model given only NEXUS's tools is checked by its own runs in the same way.
  const { execution: _e, permissionMode: _p, nativeTools: _n, riskDisclosure: _r, ...rest } = c;
  const mediated: Connection = { ...rest, programs: "none", tools: [] };
  assert.equal(connectionReadiness(mediated, liveFacts(mediated, { authentication: undefined })).gates.find((g) => g.id === "authentication")!.passed, true);
  assert.equal(admissionProblem(mediated, grant(mediated), NOW), null, "it runs no programs, so it is admitted as a mediated connection");
  assert.match(admissionProblem({ ...mediated, programs: "isolated" }, grant({ ...mediated, programs: "isolated" }), NOW)!, /Standard Mode connection/);
});

// ---- the adapter: the launch, the stream, the result ----

test("the adapter launches the unmodified program with the approved tools and mode, the task on standard input, and no credential in its environment", async () => {
  const c = live({ nativeTools: ["Read", "Edit", "Bash(npm test:*)"] });
  const { launcher, seen } = replay([init({ tools: ["Read", "Edit", "Bash", "StructuredOutput"] }), assistant([use("Edit")]), result()]);
  const run = adapterFor(c, launcher).start({ runId: "R", model: MODEL, prompt: "the task", effort: "low", signal: new AbortController().signal }, { definitions: () => [], call: async () => ({ ok: false, content: "" }) });
  const events = [];
  for await (const e of run.events) events.push(e);
  const l = seen.launches[0]!;
  const v = (flag: string) => l.args[l.args.indexOf(flag) + 1];
  assert.equal(l.executable, "claude");
  assert.equal(l.input, "the task");
  assert.equal(l.cwd, "C:\\work\\p1");
  assert.equal(v("--permission-mode"), "dontAsk");
  assert.equal(v("--tools"), "Read,Edit,Bash");
  assert.equal(v("--allowedTools"), "Read,Edit,Bash(npm test:*)");
  assert.equal(v("--effort"), "low");
  assert.equal(v("--session-id"), SID);
  assert.equal(v("--model"), MODEL);
  for (const bad of ["--dangerously-skip-permissions", "--permission-prompts", "--bare", "--restricted", "--settings"]) assert.ok(!l.args.includes(bad), bad);
  assert.ok(!l.args.join(" ").includes("bypassPermissions"));
  assert.ok(!l.args.includes("the task"), "the task is not on the command line");
  assert.deepEqual(Object.keys(l.env).sort(), ["ENABLE_CLAUDEAI_MCP_SERVERS", "PATH", "USERPROFILE"], "the filtered environment plus the one variable NEXUS sets, and no key, token, provider variable or redirected settings folder");
  assert.equal(l.env.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
  assert.deepEqual(events.map((e) => e.type), ["started", "model", "foreign-tool", "usage", "completed"]);
  assert.equal(seen.killed, 1, "the program is always ended when the run is over");
});

test("a reviewer's launch has only the reading tools, and the program is told to refuse the writing ones", async () => {
  const c = live({ nativeTools: ["Read", "Grep", "Edit", "Bash(npm test:*)"] });
  const { launcher, seen } = replay([init({ tools: ["Read", "Grep", "StructuredOutput"] }), result()]);
  const run = adapterFor(c, launcher, "reviewer").start({ runId: "R", model: MODEL, prompt: "p", effort: "low", signal: new AbortController().signal }, { definitions: () => [], call: async () => ({ ok: false, content: "" }) });
  for await (const _ of run.events) { /* drained */ }
  const a = seen.launches[0]!.args;
  assert.equal(a[a.indexOf("--tools") + 1], "Read,Grep");
  assert.equal(a[a.indexOf("--allowedTools") + 1], "Read,Grep");
  for (const t of ["Edit", "Bash", "WebFetch", "Agent"]) assert.ok(a[a.indexOf("--disallowedTools") + 1]!.split(",").includes(t), t);
});

test("what the adapter cannot launch it says, and starts nothing: an unknown effort, no mode, a mode that needs an approval tool; a model with no reasoning setting is started without one", async () => {
  const none = async (c: Connection, effort: string | undefined) => {
    const { launcher, seen } = replay([init(), result()]);
    const run = adapterFor(c, launcher).start({ runId: "R", model: MODEL, prompt: "p", ...(effort ? { effort } : {}), signal: new AbortController().signal }, { definitions: () => [], call: async () => ({ ok: false, content: "" }) });
    const out = [];
    for await (const e of run.events) out.push(e);
    return { out, launched: seen.launches.length };
  };
  const odd = await none(live(), "enormous");
  assert.equal(odd.launched, 0);
  assert.match(JSON.stringify(odd.out), /no reasoning setting called enormous/);
  const { launcher: plain, seen: started } = replay([init(), result()]);
  for await (const _ of adapterFor(live(), plain).start({ runId: "R", model: MODEL, prompt: "p", signal: new AbortController().signal }, { definitions: () => [], call: async () => ({ ok: false, content: "" }) }).events) { /* drain */ }
  assert.equal(started.launches.length, 1);
  assert.equal(started.launches[0]!.args.includes("--effort"), false, "nothing is sent where nothing was chosen");
  const asks = await none(live({ permissionMode: "default" }), "low");
  assert.equal(asks.launched, 0, "a mode that asks needs the approval tool, which is not built");
  assert.match(JSON.stringify(asks.out), /PROMPT_TOOL/);
  const mediated = await none({ ...live(), execution: undefined, permissionMode: undefined }, "low");
  assert.equal(mediated.launched, 0);
});

// ---- the supervisor: admission, results, usage, interruption ----

test("an admitted live run completes: the structured result, the usage, and the tools used are all reported", async () => {
  const r = await supervised(live(), [init(), assistant([use("Edit"), use("Read", "tu_2")]), result()]);
  assert.equal(r.report.code, "COMPLETED", r.report.reason);
  assert.deepEqual(r.report.output, { ok: true }, "a document in the program's answer is read as one");
  assert.deepEqual([r.report.usage.inputTokens, r.report.usage.outputTokens, r.report.usage.costUsdEstimate], [10, 5, 0.01]);
  assert.equal(r.report.nativeToolUses, 2);
  assert.deepEqual(r.records.map((x) => x.code).filter((x) => x.startsWith("native")), ["native:Edit", "native:Read"]);
  assert.equal(r.seen.launches.length, 1);
});

test("without the owner's authorisation for this configuration nothing is launched", async () => {
  const c = live();
  for (const [name, admission] of [["none", null], ["other configuration", { ...grant(c), configuration: "sha256:x" }], ["ended", { ...grant(c), expiresAt: NOW }], ["used up", grant(c, 0)]] as const) {
    const r = await supervised(c, [init(), result()], { admission });
    assert.equal(r.report.code, "LIVE_NOT_AUTHORISED", name);
    assert.equal(r.seen.launches.length, 0, `${name}: the program was not started`);
  }
  // NEXUS-15: the qualification-only Low restriction is gone. A consented connection at another setting runs.
  const medium = live({ effort: "medium" });
  const r = await supervised(medium, [init(), result()], { admission: grant(medium), effort: "medium" });
  assert.equal(r.report.code, "COMPLETED", r.report.reason);
  assert.equal(r.seen.launches[0]!.args[r.seen.launches[0]!.args.indexOf("--effort") + 1], "medium");
  const synthetic = await supervised({ ...c, transport: "synthetic" }, [init(), result()]);
  assert.equal(synthetic.report.code, "LIVE_NOT_AUTHORISED", "the adapter and the connection must agree on the transport");
});

test("a run that leaves what was approved is ended: another permission mode, an unapproved tool, a subagent's tool, a reported mode that is missing", async () => {
  const c = live();
  assert.equal((await supervised(c, [init({ permissionMode: "acceptEdits" }), result()])).report.code, "UNMEDIATED_TOOL");
  assert.equal((await supervised(c, [init({ permissionMode: undefined }), result()])).report.code, "UNMEDIATED_TOOL");
  assert.equal((await supervised(c, [init({ permissionMode: "bypassPermissions" }), result()])).report.code, "UNMEDIATED_TOOL");
  assert.equal((await supervised(c, [init({ tools: ["Read", "Edit", "WebFetch"] }), result()])).report.code, "UNMEDIATED_TOOL");
  assert.equal((await supervised(c, [init(), assistant([use("Bash")]), result()])).report.code, "UNMEDIATED_TOOL");
  const sub = await supervised(c, [init(), assistant([use("Bash")], { parent_tool_use_id: "tu_9" }), result()]);
  assert.equal(sub.report.code, "UNMEDIATED_TOOL");
  assert.ok(sub.records.some((x) => x.code === "native-context:subagent"));
  const ok = await supervised(c, [init({ plugins: [{ name: "mine" }], mcp_servers: [{ name: "other", status: "connected" }] }), line({ type: "system", subtype: "hook_started", hook_name: "x" }), result()]);
  assert.equal(ok.report.code, "COMPLETED", ok.report.reason);
  assert.ok(ok.records.some((x) => x.code === "native-context:plugin:mine") && ok.records.some((x) => x.code === "native-context:hook"));
  assert.equal((await supervised(c, [init({ tools: ["Read", "StructuredOutput"] }), result()], { role: "reviewer" })).report.code, "COMPLETED");
  assert.equal((await supervised(c, [init({ tools: ["Read", "Edit"] }), result()], { role: "reviewer" })).report.code, "UNMEDIATED_TOOL", "a reviewer's start report lists a writing tool");
});

test("failure, interruption and a program that ends badly are reported and the program is ended", async () => {
  const c = live();
  const failed = await supervised(c, [init(), result({ subtype: "error_during_execution", is_error: true, errors: ["x"] })]);
  assert.equal(failed.report.status, "failed");
  const crashed = await supervised(c, [init(), assistant([use("Read")])], { exit: 1 });
  assert.notEqual(crashed.report.code, "COMPLETED");
  assert.ok(crashed.seen.killed >= 1);
  const blocked = await supervised(c, [init(), line({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } }), result({ subtype: "error_max_turns", is_error: true, errors: ["limit"] })]);
  assert.notEqual(blocked.report.code, "COMPLETED");
  // The owner's stop: the abort ends the program and the run says so.
  const { launcher, seen } = replay([init()]);
  const never: NativeLauncher = { launch: (spec) => { const p = launcher.launch(spec); async function* hang() { yield init(); await new Promise<void>((resolve) => spec.signal.addEventListener("abort", () => resolve(), { once: true })); } return { ...p, lines: hang() }; } };
  const w = await workspace("implementer");
  const stop = new AbortController();
  try {
    const pending = superviseRun({ runId: "RUN-s", adapter: adapterFor(c, never), connection: c, facts: liveFacts(c), session: w.session, record: sink().record, prompt: "p", timeoutMs: 5_000, effort: "low", admission: grant(c), signal: stop.signal });
    setTimeout(() => stop.abort("halt"), 50);
    const done = await pending;
    assert.equal(done.status, "cancelled");
    assert.ok(seen.killed >= 1, "the program was ended");
  } finally { await w.cleanup(); }
});

// ---- the owner's authorisation, as an act ----

test("the owner authorises a live run of an approved configuration; nobody else, and nothing else", async () => {
  const t = tempDir("live-");
  const store = new ProviderStore(join(t.dir, "providers.db"), () => NOW);
  const b = new ProviderConnections({ standInProviders: true, store, authenticator: new SyntheticAuthenticator(), now: () => NOW, adapter: () => { throw new Error("no program is started"); } });
  try {
    const c = live();
    const code = (name: string) => (e: unknown) => (e as { code?: string }).code === name;
    assert.throws(() => b.authoriseLive({ not: "the owner" }, c, 1, 1), code("UNAUTHENTICATED"));
    assert.throws(() => b.authoriseLive(SYNTHETIC_OWNER, c, 1, 1), code("NOT_APPROVED"), "an approval of exactly this configuration comes first");
    const ack = { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase };
    const asked = b.requestApproval(SYNTHETIC_OWNER, c, "2026-12-26T12:00:00.000Z", ack);
    b.confirmApproval(SYNTHETIC_OWNER, c, asked.token);
    assert.equal(b.facts(c).liveAdmission, false);
    assert.throws(() => b.authoriseLive(SYNTHETIC_OWNER, c, 501, 1), code("LIVE_NOT_AUTHORISED"));
    assert.throws(() => b.authoriseLive(SYNTHETIC_OWNER, c, 1, 24 * 40), code("LIVE_NOT_AUTHORISED"));
    assert.throws(() => b.authoriseLive(SYNTHETIC_OWNER, live({ effort: "high" }), 1, 1), code("NOT_APPROVED"), "another configuration holds no approval");
    const a = b.authoriseLive(SYNTHETIC_OWNER, c, 2, 1);
    assert.equal(a.runsLeft, 2);
    assert.equal(b.facts(c).liveAdmission, true);
    assert.equal(b.facts(live({ nativeTools: ["Read"] })).liveAdmission, false, "only exactly what was authorised");
    assert.ok(store.decisions(c.id).some((d) => d.action === "authorise-live" && d.outcome === "accepted"));
    const approval = store.approvals(c.id)[0]!;
    b.revoke(SYNTHETIC_OWNER, c, approval.id, "test");
    assert.equal(b.facts(c).liveAdmission, false, "taking the approval back takes the authorisation back");
    assert.throws(() => b.authoriseLive(SYNTHETIC_OWNER, { ...c, transport: "synthetic" }, 1, 1), code("INVALID_INPUT"));
  } finally { await runAll(() => store.close(), t.cleanup); }
});

// ---- D1: an earlier disclosure is refused by the live authorisation and by the check, as by the gate ----

test("D1: a connection that carries an earlier disclosure is refused a live authorisation and a check, even with an approval of its configuration still on record", async () => {
  const t = tempDir("live-");
  const store = new ProviderStore(join(t.dir, "providers.db"), () => NOW);
  let adapters = 0;
  const b = new ProviderConnections({ standInProviders: true, store, authenticator: new SyntheticAuthenticator(), now: () => NOW, rights: async () => { throw new Error("the rights are not asked for"); }, adapter: () => { adapters++; throw new Error("no program is started"); } });
  try {
    const code = (name: string) => (e: unknown) => (e as { code?: string }).code === name;
    const STANDARD_2 = "sha256:a2365444a7fca60082870dae9c75fa482eca6a03817b2114945799d9d163a0d4";
    for (const earlier of [STANDARD_2, "sha256:old", undefined]) {
      const old = live({ id: `conn-old-${String(earlier).slice(7, 12)}`, ...(earlier === undefined ? {} : { riskDisclosure: earlier }) });
      if (earlier === undefined) delete (old as { riskDisclosure?: string }).riskDisclosure;
      // What an approval given before the disclosure changed leaves behind: active, and for exactly this configuration.
      store.addApproval({ id: `APR-${String(earlier).slice(7, 12)}`, connectionId: old.id, configuration: configurationDigest(old), connection: old, by: "owner", assurance: "synthetic", expiresAt: "2026-12-26T12:00:00.000Z" });
      assert.ok(store.activeApproval(old.id, configurationDigest(old), NOW), "the earlier approval is still on record");
      assert.throws(() => b.authoriseLive(SYNTHETIC_OWNER, old, 1, 1), code("RISK_NOT_ACKNOWLEDGED"));
      assert.equal(b.facts(old).liveAdmission, false);
      assert.ok(store.decisions(old.id).some((d) => d.action === "authorise-live" && d.outcome === "rejected" && d.code === "RISK_NOT_ACKNOWLEDGED"), "the refusal is recorded");
      await assert.rejects(b.check(old), code("RISK_NOT_ACKNOWLEDGED"));
      await assert.rejects(b.check({ ...old, transport: "synthetic" }), code("RISK_NOT_ACKNOWLEDGED"), "a stand-in check of it is refused too");
      // Beneath the two acts: an authorisation cannot be granted, held or used for it, and one made by hand does not admit it.
      assert.throws(() => b.admissions.grant(old, 1, LATER, "owner"), /earlier Standard Mode disclosure/);
      assert.equal(b.admissions.consume(old), null);
      assert.match(admissionProblem(old, grant(old), NOW)!, /earlier Standard Mode disclosure/);
      assert.equal(disclosureProblem(old), DISCLOSURE_OUT_OF_DATE);
    }
    assert.equal(adapters, 0, "no adapter was made, so nothing was started");
    // The current disclosure is not affected: the same acts go through as before.
    const c = live();
    assert.equal(disclosureProblem(c), null);
    assert.equal(disclosureProblem({ ...c, execution: "mediated", riskDisclosure: "sha256:old" } as Connection), null, "only Standard Mode connections carry a disclosure");
    const asked = b.requestApproval(SYNTHETIC_OWNER, c, "2026-12-26T12:00:00.000Z", { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase });
    b.confirmApproval(SYNTHETIC_OWNER, c, asked.token);
    assert.equal(b.authoriseLive(SYNTHETIC_OWNER, c, 1, 1).runsLeft, 1);
  } finally { await runAll(() => store.close(), t.cleanup); }
});

// ---- Q0: the offline report ----

import { draftConnection } from "../../src/providers/catalogue.ts";
import { q0Report, renderQ0 } from "../../src/standard/q0.ts";

test("Q0 prints what would be started, compares every flag with the installed help, and flags those the help does not list", () => {
  const c = draftConnection({ id: "CONN-q", name: "q", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read", "Edit", "Bash(npm test:*)"], acceptCharges: true }).connection;
  const help = "  -p, --print\n  --output-format <format>\n  --verbose\n  --session-id <uuid>\n  --permission-mode <mode>\n  --tools <tools...>\n  --allowedTools, --allowed-tools <tools...>\n  --model <model>\n  --effort <level>\n  --no-session-persistence\n  --max-budget-usd <amount>\n  --strict-mcp-config\n  --disable-slash-commands\n";
  const r = q0Report(c, "implementer", "C:\\work\\p1", { PATH: "x", ANTHROPIC_API_KEY: "k", CLAUDE_CONFIG_DIR: "c" }, help);
  assert.equal(r.ok, true, r.problems.join("; "));
  assert.deepEqual(r.rules.allowed, ["Read", "Edit", "Bash(npm test:*)"]);
  assert.deepEqual(r.rules.denied, []);
  assert.deepEqual(r.environment.passedNames, ["PATH"]);
  assert.ok(r.environment.removedNames.includes("ANTHROPIC_API_KEY") && r.environment.removedNames.includes("CLAUDE_CONFIG_DIR"));
  const turns = r.flags.find((f) => f.flag === "--max-turns")!;
  assert.equal(turns.inHelp, false);
  assert.match(turns.note, /documented/);
  assert.ok(r.flags.filter((f) => f.flag !== "--max-turns").every((f) => f.inHelp === true));
  const text = renderQ0(r);
  assert.match(text, /nothing is started/);
  assert.doesNotMatch(text, /sk-|secret/);
  // A flag that is neither in the help nor documented makes Q0 fail; no help given says so instead of claiming a match.
  assert.equal(q0Report(c, "implementer", "C:\\work\\p1", {}, "  -p, --print\n").ok, false);
  assert.ok(q0Report(c, "implementer", "C:\\work\\p1", {}).flags.every((f) => f.inHelp === null));
  assert.deepEqual(q0Report(c, "reviewer", "C:\\work\\p1", {}).rules.tools, ["Read"]);
  assert.equal(q0Report({ ...c, effort: "high" }, "implementer", "C:\\work\\p1", {}).problems.length, 0, "the plan passes the setting NEXUS decided; admission, not Q0, holds the first trial to Low");
  assert.equal(q0Report({ ...c, effort: "automatic" }, "implementer", "C:\\work\\p1", {}).ok, false);
});

// ---- Q1 finding: only what the project selected is offered ----

import { nativeArgs as planArgs, NATIVE_FIXED_ENV, standardPolicy as planPolicy } from "../../src/adapters/claude-code/native-plan.ts";

test("Q1 scope: the launch offers no MCP server but the project's own, drops plugin skills, hides the account's connectors, and touches no safeguard", () => {
  const base = { model: "claude-sonnet-5-5", allowedTools: ["Read", "Glob", "Grep"], permissionMode: "dontAsk" as const, permissionPromptTool: null, effort: "low" as const };
  const args = planArgs(planPolicy("C:\\work\\p1", base), "implementer", SID, 40);
  assert.ok(args.includes("--strict-mcp-config"), "only MCP servers named in --mcp-config");
  assert.ok(!args.includes("--mcp-config"), "none selected: none named");
  assert.ok(args.includes("--disable-slash-commands"));
  assert.deepEqual(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2), ["--tools", "Read,Glob,Grep"]);
  // What must NOT be there: nothing that loosens the provider's own checks or touches the owner's settings.
  for (const never of ["--bare", "--dangerously-skip-permissions", "--setting-sources", "--settings", "--permission-prompts", "--allow-dangerously-skip-permissions"]) assert.ok(!args.includes(never), never);
  assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
  // The selected server (the approval tool's, later) is named and still strict.
  const withTool = planArgs(planPolicy("C:\\work\\p1", { ...base, permissionMode: "default", permissionPromptTool: "mcp__nexus__approve", mcpConfigPath: "C:\\nexus\\mcp.json" }), "implementer", SID, 40);
  assert.deepEqual(withTool.slice(withTool.indexOf("--mcp-config"), withTool.indexOf("--mcp-config") + 2), ["--mcp-config", "C:\\nexus\\mcp.json"]);
  assert.ok(withTool.includes("--strict-mcp-config"));
  // The environment the adapter hands the program: the account's connectors off, set by NEXUS and not inherited; the sign-in variables still absent.
  assert.deepEqual(NATIVE_FIXED_ENV, { ENABLE_CLAUDEAI_MCP_SERVERS: "false" });
});

// ---- Q4 preparation: what the real stream does first, and what the provider is told to answer with ----

test("Q4: a native run's own start hooks may report before its start report, as every owner-run call showed; nothing else may come first", async () => {
  const c = live();
  const hook = (subtype: string) => line({ type: "system", subtype, hook_event: "SessionStart", hook_name: "x" });
  // The observed order (Q1, Q1b, Q2b): hooks started, hooks answered, then init.
  const real = await supervised(c, [hook("hook_started"), hook("hook_started"), hook("hook_response"), hook("hook_response"), init(), assistant([use("Edit")]), result()]);
  assert.equal(real.report.status, "completed", real.report.reason);
  assert.equal(real.records.filter((x) => x.code === "native-context:hook").length, 4, "each is recorded");
  // The start report is still judged in full when it comes.
  const mode = await supervised(c, [hook("hook_started"), init({ permissionMode: "bypassPermissions" }), result()]);
  assert.equal(mode.report.code, "UNMEDIATED_TOOL");
  const tools = await supervised(c, [hook("hook_started"), init({ tools: ["Read", "Edit", "Bash"] }), result()]);
  assert.equal(tools.report.code, "UNMEDIATED_TOOL");
  // Anything else before the start report still ends the run, and so does a stream with hooks and no start report.
  const early = await supervised(c, [assistant([use("Edit")]), init(), result()]);
  assert.equal(early.report.code, "PROTOCOL");
  const never = await supervised(c, [hook("hook_started"), result()]);
  assert.notEqual(never.report.status, "completed");
});

test("Q4, NEXUS-15: every step is given the shape of the NEXUS document its task names, the Architect's plan and verification included; a check, which names none, is not", async () => {
  const schemaOf = async (role: "architect" | "implementer" | "reviewer", answer?: string) => {
    const { launcher, seen } = replay([init({ tools: role === "implementer" ? ["Read", "Edit", "StructuredOutput"] : ["Read", "StructuredOutput"] }), result()]);
    const events = adapterFor(live(), launcher, role).start({ runId: "RUN-s", model: MODEL, prompt: JSON.stringify({ schema: "nexus.provider-task/1", ...(answer ? { answer } : {}) }), signal: new AbortController().signal, effort: "low" }, { definitions: () => [], call: async () => ({ ok: false, content: "" }) }).events;
    for await (const _ of events) { /* drain */ }
    const args = seen.launches[0]!.args;
    const at = args.indexOf("--json-schema");
    return at < 0 ? null : JSON.parse(args[at + 1]!) as { properties: { schema: { const: string } }; required: string[] };
  };
  for (const [role, name] of [["implementer", "nexus.implementation-report/1"], ["reviewer", "nexus.review-findings/1"], ["architect", "nexus.implementation-assignment/1"], ["architect", "nexus.verification-result/1"]] as const) {
    assert.equal((await schemaOf(role, name))!.properties.schema.const, name);
  }
  assert.ok((await schemaOf("reviewer", "nexus.review-findings/1"))!.required.includes("candidateId"));
  assert.ok((await schemaOf("architect", "nexus.implementation-assignment/1"))!.required.includes("workspace"));
  assert.equal(await schemaOf("architect"), null, "a connection check names no document");
  assert.equal(await schemaOf("implementer", "something-else/1"), null);
  // The structured answer reaches the supervisor as the document itself.
  const doc = { schema: "nexus.review-findings/1", verdict: "pass" };
  const done = await supervised(live(), [init({ tools: ["Read", "StructuredOutput"] }), assistant([use("StructuredOutput")]), result({ result: "", structured_output: doc })], { role: "reviewer" });
  assert.equal(done.report.status, "completed", done.report.reason);
  assert.deepEqual(done.report.output, doc);
});

// ---- NEXUS-15: one consent, kept across restarts, visible and taken back; readiness from the first real run ----

test("NEXUS-15: the owner consents in one act; it is kept when NEXUS restarts, counts down, and is taken back without a password", async () => {
  const t = tempDir("consent-");
  const path = join(t.dir, "providers.db");
  let store = new ProviderStore(path, () => NOW);
  const book = (s: ProviderStore) => new ProviderConnections({ standInProviders: true, store: s, authenticator: new SyntheticAuthenticator(), now: () => NOW, adapter: () => { throw new Error("no program is started"); } });
  let b = book(store);
  const code = (name: string) => (e: unknown) => (e as { code?: string }).code === name;
  const c = live({ effort: "high" });
  const ack = { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase };
  try {
    assert.throws(() => b.consent({ not: "the owner" }, c, { acknowledgement: ack, runs: 5, days: 7 }), code("UNAUTHENTICATED"));
    assert.throws(() => b.consent(SYNTHETIC_OWNER, c, { runs: 5, days: 7 }), code("RISK_NOT_ACKNOWLEDGED"), "the risks are accepted in the same act, or it is not given");
    assert.throws(() => b.consent(SYNTHETIC_OWNER, c, { acknowledgement: ack, runs: 5, days: 60 }), code("INVALID_INPUT"));
    assert.throws(() => b.consent(SYNTHETIC_OWNER, c, { acknowledgement: ack, runs: 5000, days: 7 }), code("INVALID_INPUT"));
    assert.equal(b.facts(c).approval, undefined, "a refused consent leaves nothing behind");
    assert.equal(b.admissions.held(c.id), null);
    const given = b.consent(SYNTHETIC_OWNER, c, { acknowledgement: ack, runs: 5, days: 7 });
    assert.equal(given.runsLeft, 5);
    assert.equal(connectionReadiness(c, b.facts(c)).ready, true, "consent is all a live Standard Mode connection needs: its first run is its check");
    assert.ok(store.decisions(c.id).some((d) => d.action === "consent" && d.outcome === "accepted"));
    assert.equal(b.admissions.consume(c)?.runsLeft, 5);
    // A restart: another store on the same file, another book.
    store.close();
    store = new ProviderStore(path, () => NOW);
    b = book(store);
    assert.equal(b.admissions.current(c)?.runsLeft, 4, "what was used stays used, what was left is still there");
    assert.equal(connectionReadiness(c, b.facts(c)).ready, true);
    assert.equal(b.admissions.current(live({ effort: "high", nativeTools: ["Read"] })), null, "a changed connection is not what was consented to");
    let stopped = 0;
    b.watch(c, () => { stopped += 1; });
    b.withdraw(SYNTHETIC_OWNER, c);
    assert.equal(stopped, 1, "a run in flight on it is stopped");
    assert.equal(b.admissions.held(c.id), null);
    assert.equal(connectionReadiness(c, b.facts(c)).ready, false);
    store.close();
    store = new ProviderStore(path, () => NOW);
    assert.equal(book(store).admissions.held(c.id), null, "taken back stays taken back");
  } finally { await runAll(() => store.close(), t.cleanup); }
});

test("NEXUS-15: what the start of a real run showed is recorded as the connection's check, and a start that fails records none", async () => {
  const c = live();
  const seen: unknown[] = [];
  const ok = await supervised(c, [init(), result()], { onStarted: (e: unknown) => seen.push(e) });
  assert.equal(ok.report.code, "COMPLETED", ok.report.reason);
  assert.equal(seen.length, 1);
  const bad = await supervised(c, [init({ tools: ["Read", "Edit", "WebFetch"] }), result()], { onStarted: (e: unknown) => seen.push(e) });
  assert.equal(bad.report.code, "UNMEDIATED_TOOL");
  assert.equal(seen.length, 1, "a start report that fails a test is not evidence that the connection works");
  const t = tempDir("observed-");
  const store = new ProviderStore(join(t.dir, "providers.db"), () => NOW);
  try {
    const b = new ProviderConnections({ standInProviders: true, store, authenticator: new SyntheticAuthenticator(), now: () => NOW, adapter: () => { throw new Error("no program is started"); } });
    assert.equal(b.facts(c).authentication, undefined);
    b.observed(c, seen[0] as never);
    const f = b.facts(c);
    assert.deepEqual([f.authentication?.result, f.authentication?.basis, f.model?.model, f.billing?.source, f.toolMediation?.result], ["passed", "observed", MODEL, "subscription", "passed"]);
    assert.match(connectionReadiness(c, { ...f, liveAdmission: true, approval: { by: "owner", configuration: configurationDigest(c), expiresAt: "2026-12-26T00:00:00.000Z" } }).gates.find((g) => g.id === "authentication")!.detail, /reported by the program at the start of the last run/);
  } finally { await runAll(() => store.close(), t.cleanup); }
});
