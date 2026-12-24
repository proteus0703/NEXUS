// NEXUS-14 Q4, as observed on the pages: the work goes on after the plan is approved, a Standard Mode run's tools are
// listed, and nothing calls a real provider connection synthetic. SYNTHETIC: no model is called and no program is started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { contextRows, originMark, toolRows, usageNote } from "../../ui/public/providers-runs.js";
import { exportConversation } from "../../ui/public/export.js";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { REAL_NOTE, STANDIN_NOTE } from "../../src/runner/service.ts";
import type { ProvidersModel } from "../../src/runner/model.ts";
import type { Overview } from "../../src/ui/model.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

const dirs = new Set<string>();
after(async () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); await cleanupScratch(); });

// The rows as the Q4 runs left them: a Standard Mode run's tools are recorded on the run itself.
const call = (tool: string, outcome: string, code: string, subject = "CONN-1") => ({ tool, subject, outcome, code });
const Q4_CALLS = [
  call("run", "requested", ""), call("run", "done", "native-context:hook"), call("run", "done", "native-context:hook"), call("run", "done", "native-context:plugin:example"),
  call("run", "done", "native:Read"), call("run", "done", "native:Edit"), call("run", "done", "native:Bash"), call("run", "done", ""),
];

test("a Standard Mode run's own tools are listed by name, and what its program loaded is counted beside them", () => {
  assert.deepEqual(toolRows(Q4_CALLS).map((r) => r[0]), ["Read", "Edit", "Bash"]);
  assert.ok(toolRows(Q4_CALLS).every((r) => r[1] === "the provider's own tool" && r[2] === "reported by the program"));
  assert.deepEqual(contextRows(Q4_CALLS), [["hook", "2"], ["plugin:example", "1"]]);
  // A mediated run's tool requests are shown as before, and the run's own bookkeeping rows are not tools.
  const mediated = [call("run", "requested", ""), call("list_files", "allowed", "", "src"), call("write_file", "refused", "PATH_OUTSIDE", "../x"), call("run", "done", "")];
  assert.deepEqual(toolRows(mediated), [["list_files", "src", "allowed", ""], ["write_file", "../x", "refused", "PATH_OUTSIDE"]]);
  assert.deepEqual(contextRows(mediated), []);
  assert.deepEqual(toolRows([call("run", "requested", ""), call("run", "done", "")]), []);
});

// Simulation removal, S2. The note is worded from the server's classification of the recorded runs, and from nothing the page could work out
// from the connections listed now: a stand-in that is no longer listed was read as a real provider's when it was.
test("usage figures are worded from how the recorded runs were made: real, historical stand-in, mixed, or not classified", () => {
  const of = (classification: "none" | "real" | "synthetic" | "mixed" | "unresolved", real: number, synthetic: number, unresolved: number) => usageNote({ classification, real, synthetic, unresolved });
  const real = of("real", 2, 0, 0);
  assert.match(real, /^These figures are what the vendor's program reported\./);
  assert.match(real, /subscription uses your allowance/);
  assert.doesNotMatch(real, /made up|stand-in|Not classified/);
  // The stand-in's runs, whether or not the stand-in is offered now.
  const standIn = of("synthetic", 0, 3, 0);
  assert.match(standIn, /^Historical stand-in runs: these figures are made up by the stand-in, a script of NEXUS's own: no model was called for them and nothing was charged\.$/);
  assert.equal(usageNote({ classification: "synthetic", real: 0, synthetic: 3, unresolved: 0 }, false), "These figures are made up by the stand-in. Nothing is charged.", "the test environment, where the stand-in is what runs");
  assert.doesNotMatch(standIn, /vendor/);
  const mixed = of("mixed", 1, 2, 0);
  assert.match(mixed, /Real provider \(1 run\): the figures are what the vendor's program reported/);
  assert.match(mixed, /Historical stand-in \(2 runs\): the figures are made up/);
  assert.match(mixed, /The totals above add all of them together\./);
  // A run whose connection is on no record is neither a real provider's nor made up, alone or beside others.
  const unknown = of("unresolved", 0, 0, 1);
  assert.match(unknown, /^Not classified \(1 run\): the connection is on no record that says what it was\. These runs are not counted as a real provider's and not as the stand-in's/);
  assert.doesNotMatch(unknown, /what the vendor's program reported|these figures are made up/i);
  const withUnknown = of("unresolved", 1, 1, 1);
  for (const part of [/Real provider \(1 run\)/, /Historical stand-in \(1 run\)/, /Not classified \(1 run\)/]) assert.match(withUnknown, part);
  // Nothing on record, and nothing sent: neither is called the stand-in's, nor a vendor's.
  assert.equal(of("none", 0, 0, 0), "No provider run is on record for this project.");
  for (const missing of [null, undefined]) assert.doesNotMatch(usageNote(missing), /vendor's program reported|made up/);
  assert.equal(originMark("real"), null);
  assert.match(originMark("synthetic")!, /^Historical stand-in run: no model was called/);
  assert.match(originMark("unresolved")!, /^Not classified/);
  assert.match(originMark(undefined)!, /^Not classified/, "a run sent without its origin is not taken for a real provider's");
});

test("a conversation of a project with a real provider role is not exported as simulated", () => {
  const base = { projectName: "Q4 tally", assignmentTitle: "countLines", role: "reviewer" as const, items: [], format: "md" as const };
  const live = exportConversation({ ...base, live: true });
  assert.doesNotMatch(live.text, /SIMULATED|No live agent/);
  // The export knows only that a role is set to a real connection: it does not claim that any run called a model.
  assert.match(live.text, /may have called a model\. This export does not show which runs did; the provider run records do/);
  assert.doesNotMatch(live.text, /which called a model|was run by/);
  assert.doesNotMatch(live.name, /simulated/);
  const simulated = exportConversation(base);
  assert.match(simulated.text, /SIMULATED: synthetic content/);
  assert.match(simulated.name, /^nexus-simulated-/);
});

test("a role set to a real provider connection is shown as that provider, and the stand-in's notes are kept for the stand-in", async () => {
  const dir = scratchDir();
  dirs.add(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  try {
    const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
    const done = async (route: string, body: unknown) => {
      const r = await raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) });
      assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.json)}`);
      return (r.json as { result: Record<string, string> }).result;
    };
    const get = async <T>(path: string) => ((await raw(server.port, "GET", path, { headers })).json as { result: T }).result;
    assert.equal((await get<ProvidersModel>("/api/providers")).note, STANDIN_NOTE, "with only the stand-in, the page says so");

    const { projectId } = await done("project-create", { name: "Q4 like", requirements: "A thing.", workspace: "new" });
    const { id } = await done("provider-connection-save", { name: "Real one", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read", "Glob", "Grep"], permissionMode: "dontAsk", acceptCharges: true });
    await done("provider-role", { projectId, role: "reviewer", connectionId: id });
    await done("provider-role", { projectId, role: "architect", connectionId: "CONN-standin" });

    assert.equal((await get<ProvidersModel>("/api/providers")).note, REAL_NOTE);
    const team = (await get<Overview>("/api/overview")).projects.find((p) => p.id === projectId)!.team;
    assert.equal(team.reviewer.live, true);
    assert.equal(team.reviewer.providerName, "Claude Code");
    assert.equal(team.reviewer.connectionName, "Real one");
    assert.equal(team.reviewer.billing, "subscription");
    assert.doesNotMatch(team.reviewer.note ?? "", /SYNTHETIC/);
    assert.match(team.reviewer.note ?? "", /a model is called/);
    assert.notEqual(team.architect.live, true);
    assert.match(team.architect.note ?? "", /^SYNTHETIC/);
    assert.match(team.architect.providerName, /SYNTHETIC/);
    assert.notEqual(team.implementer.live, true);
  } finally { await server.close(); await env.closeExecution(); env.close(); }
});
