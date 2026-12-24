// Live provider execution stays impossible: the run refuses it, no readiness passes it, and no product module can start it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentRequest } from "../../src/agents.ts";
import { readiness } from "../../src/capabilities/readiness.ts";
import type { ExecutionHost } from "../../src/execution/host.ts";
import { superviseRun } from "../../src/providers/supervise.ts";
import { providerAgent } from "../../src/runner/agent.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { completed, connection, facts, scripted, sink, started, workspace } from "./kit.ts";

test("a live adapter is never started, whatever its evidence says", async () => {
  const w = await workspace();
  try {
    const live = connection({ transport: "live", adapterId: "claude-code" });
    const observed = facts(live);
    for (const e of [observed.authentication, observed.model, observed.toolMediation, observed.billing, observed.records]) e!.basis = "observed";
    for (const [transport, conn] of [["live", live], ["live", connection()], ["synthetic", live]] as const) {
      const adapter = scripted([started(), completed()], transport, "claude-code");
      const report = await superviseRun({ runId: "RUN-1", adapter, connection: conn, facts: observed, session: w.session, record: sink().record, prompt: "x", timeoutMs: 1_000 });
      assert.equal(report.code, "LIVE_NOT_AUTHORISED", `${transport} adapter, ${conn.transport} connection`);
      assert.equal(adapter.starts, 0);
    }
  } finally { await w.cleanup(); }
});

test("the workspace still shows Claude Code as restricted even when every local tool is present", () => {
  const r = readiness({
    role: "implementer", adapterId: "claude-code", environmentId: "windows-native", workspaceRegistered: true,
    permissions: { workspace: "write", terminal: "develop", browser: true }, executionEnabled: true, running: false, interrupted: false,
    facts: { permissionModel: true, chrome: true, git: true },
  });
  assert.equal(r.status, "Restricted");
  assert.ok(r.capabilities.every((c) => !c.available));
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");
const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const files = walk(ROOT).map((f) => ({ path: relative(ROOT, f).replaceAll("\\", "/"), text: readFileSync(f, "utf8") }));
const providerSide = files.filter((f) => /^(providers|adapters|capabilities)\//.test(f.path));

test("no provider, adapter or capability module can reach a way of starting a process or opening a connection", () => {
  assert.ok(providerSide.some((f) => f.path === "providers/supervise.ts"));
  for (const f of providerSide) {
    assert.doesNotMatch(f.text, /execution\/(process|host|service|sandbox)|ProcessSupervisor|node:(child_process|http|net)/, f.path);
  }
});

// NEXUS-07: one module now runs a supervised provider step for the engine. It may call superviseRun and nothing else of
// this list, which no other module may; superviseRun itself refuses anything live (first test above).
const SUPERVISES = "runner/agent.ts";

test("nothing outside the adapter modules and the offline trial tooling builds a provider launch or reads a provider stream", () => {
  for (const f of files.filter((x) => !x.path.startsWith("adapters/") && !x.path.startsWith("trial/"))) {
    assert.doesNotMatch(f.text, /mediatedLaunch|claudeEvents|buildLaunchPlan|AgentProcessLauncher/, f.path);
    if (f.path !== SUPERVISES) assert.doesNotMatch(f.text, /superviseRun\(\{|import\s*\{[^}]*\bsuperviseRun\b/, f.path);
  }
  assert.ok(files.some((f) => f.path === SUPERVISES && f.text.includes("superviseRun({")));
});

test("the engine's provider adapter refuses a live connection before it opens a session or makes a provider adapter", async () => {
  const t = tempDir("live-");
  const store = new ProviderStore(join(t.dir, "providers.db"));
  let opened = 0, made = 0;
  try {
    const agent = providerAgent({
      agentId: "A", role: "implementer", store, connection: () => connection({ transport: "live" }), connections: { facts: (c) => facts(c) },
      host: { workspaceOf: () => t.dir, openSession: async () => { opened += 1; throw new Error("not to be reached"); } } as unknown as ExecutionHost,
      adapter: () => { made += 1; return scripted([], "live"); },
    });
    const request = {
      runId: "RUN-1", sessionId: "SESS-1", projectId: "P1", assignmentId: "A-1", maxTurns: 1, role: "implementer", step: "IMPLEMENTATION",
      context: { requirements: [], workspaceRoot: t.dir, allowedPaths: [] }, input: {},
    } as unknown as AgentRequest;
    const answer = await agent.run(request);
    assert.equal(answer.status, "blocked");
    assert.match(answer.reason!, /^LIVE_NOT_AUTHORISED/);
    assert.deepEqual([opened, made], [0, 0]);
    assert.equal(store.run("RUN-1")!.code, "LIVE_NOT_AUTHORISED");
  } finally { store.close(); t.cleanup(); }
});

// NEXUS-07: a provider run can now start a process (src/runner). What it can start is pinned here.
test("a provider run starts only NEXUS's own stand-in, or (NEXUS-14, Standard Mode) the vendor's program through the one launcher, which finds it by full path outside the project", () => {
  const runSide = files.filter((f) => /^(runner|toolserver)\//.test(f.path));
  const starting = runSide.filter((f) => /supervisor\.start\(|executable\s*:/.test(f.text));
  assert.deepEqual(starting.map((f) => f.path), ["runner/native-launcher.ts", "runner/process-adapter.ts"]);
  const launcher = starting[0]!.text;
  // One start for a run, and one to ask a program its version or its sign-in (NEXUS-15): both by full path, neither through a shell.
  assert.equal([...launcher.matchAll(/supervisor\.start\(/g)].length, 2);
  assert.match(launcher, /executable = \(o\.program \?\? findProgram\)\(env, cwd, name\)/);
  assert.match(launcher, /executable = \(o\.program \?\? findProgram\)\(spec\.env, spec\.cwd, spec\.executable\)/, "the program is the one found by full path, never a name a connection or the project gives");
  assert.doesNotMatch(launcher, /shell\s*:\s*true|process\.env\b/);
  const text = starting[1]!.text;
  assert.deepEqual([...text.matchAll(/executable\s*:\s*([^,\n]+)/g)].map((m) => m[1]), ["process.execPath"]);
  assert.deepEqual([...text.matchAll(/supervisor\.start\(/g)].length, 1);
  // One program, named by a constant of this file and by nothing that a caller, a connection or a setting gives.
  assert.match(text, /^const PROGRAM = fileURLToPath\(new URL\("\.\.\/\.\.\/testkit\/provider\/synthetic-provider\.ts", import\.meta\.url\)\);$/m);
  assert.match(text, /PROGRAM, "--model", request\.model, /);
  assert.match(text, /transport: "synthetic",/);
  assert.doesNotMatch(text, /process\.env\b|transport: "live"/);
});
