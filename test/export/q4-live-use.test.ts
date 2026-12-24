// NEXUS-14 Q4, Astra F2: an evidence package keeps four things apart: a live connection that is set up, a run that was
// requested and not started, a run the vendor's program is confirmed to have done, and the usage that program reported.
// A request alone shows no execution, no model call and no charge. SYNTHETIC: no model is called, no program is started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { buildEvidencePackage } from "../../src/export/package.ts";
import { classifyLiveRun, liveState, type LiveRunEvidence, type LiveUse } from "../../src/runner/names.ts";
import { recordNote, STANDIN_NOTE, type ProviderRecords } from "../../src/runner/service.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { AGENTS, fixedClock } from "../../testkit/world.ts";
import { cleanupScratch, raw, scratchDir } from "../ui/harness.ts";
import { unzip } from "./helpers.ts";
import { executionLine, exportConversation } from "../../ui/public/export.js";

const dirs = new Set<string>();
after(async () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); await cleanupScratch(); });

const use = (o: Partial<LiveUse> = {}): LiveUse => ({ configured: [], requestedNotStarted: [], unconfirmed: [], startedOnly: [], modelCalled: [], usageReported: [], ...o });
const seen = (o: Partial<LiveRunEvidence>): LiveRunEvidence => ({ asked: true, status: "failed", code: "PROVIDER_FAILED", turns: 0, usageTokens: 0, startupReported: false, toolReported: false, ...o });

test("a run is classed by what is recorded of it: a request confirms nothing, and a start-up no model call", () => {
  assert.equal(classifyLiveRun(seen({ asked: false, code: "LIVE_NOT_AUTHORISED", status: "blocked" })), "not-requested");
  assert.equal(classifyLiveRun(seen({ code: "START_REFUSED" })), "requested-not-started");
  // Asked, not refused at the start, and nothing of the program on record.
  assert.equal(classifyLiveRun(seen({})), "unconfirmed");
  assert.equal(classifyLiveRun(seen({ code: "TIME_LIMIT" })), "unconfirmed");
  assert.equal(classifyLiveRun(seen({ status: "running", code: "" })), "unconfirmed");
  // Astra: start-up hooks are written before any model is asked. They show the program started, and no more.
  assert.equal(classifyLiveRun(seen({ startupReported: true })), "started-only");
  assert.equal(classifyLiveRun(seen({ startupReported: true, code: "PROTOCOL" })), "started-only");
  assert.equal(classifyLiveRun(seen({ startupReported: true, code: "UNMEDIATED_TOOL", status: "blocked" })), "started-only");
  assert.equal(classifyLiveRun(seen({ status: "completed", code: "COMPLETED" })), "started-only", "a result with no turn, tool or tokens shows no model call");
  // Only what a model's answer produces shows a model call.
  assert.equal(classifyLiveRun(seen({ turns: 1 })), "model-called");
  assert.equal(classifyLiveRun(seen({ toolReported: true })), "model-called");
  assert.equal(classifyLiveRun(seen({ usageTokens: 10 })), "model-called");
  assert.equal(classifyLiveRun(seen({ startupReported: true, turns: 6, usageTokens: 31022, toolReported: true, status: "completed", code: "COMPLETED" })), "model-called");
});

test("the record's own note has a sentence for each thing it shows, and says what cannot be told", () => {
  assert.equal(liveState(use()), "none");
  assert.equal(recordNote(use()), STANDIN_NOTE);
  assert.equal(liveState(use({ configured: ["CONN-real"] })), "configured");
  assert.equal(liveState(use({ configured: ["CONN-real"], requestedNotStarted: ["RUN-r"] })), "configured", "a refused start is not execution");
  assert.equal(liveState(use({ configured: ["CONN-real"], unconfirmed: ["RUN-u"] })), "unconfirmed");
  assert.equal(liveState(use({ configured: ["CONN-real"], unconfirmed: ["RUN-u"], startedOnly: ["RUN-s"] })), "started");
  assert.equal(liveState(use({ configured: ["CONN-real"], startedOnly: ["RUN-s"], modelCalled: ["RUN-x"] })), "model-called");

  const refused = recordNote(use({ configured: ["CONN-real"], requestedNotStarted: ["RUN-r"] }));
  assert.match(refused, /Requested but not started: for 1 run\(s\) \(RUN-r\).*the program was not started \(START_REFUSED\)\. No model was called for them and they used nothing\./);
  assert.doesNotMatch(refused, /Model call shown|Program started|Reported usage/);
  const unknown = recordNote(use({ configured: ["CONN-real"], unconfirmed: ["RUN-u"] }));
  assert.match(unknown, /Not confirmed: for 1 run\(s\) \(RUN-u\).*Whether the program ran, called a model or used anything cannot be told from this record\./);
  assert.match(unknown, /Reported usage: none\..*not known from this record/);
  assert.doesNotMatch(unknown, /Model call shown|Program started/);
  const started = recordNote(use({ configured: ["CONN-real"], startedOnly: ["RUN-s"] }));
  assert.match(started, /Program started, model call not shown: for 1 run\(s\) \(RUN-s\).*That the program started is shown\. Whether a model was called or anything was used cannot be told from this record\./);
  assert.doesNotMatch(started, /Model call shown|so it ran and a model was called/);
  const ran = recordNote(use({ configured: ["CONN-real"], requestedNotStarted: ["RUN-r"], startedOnly: ["RUN-s"], modelCalled: ["RUN-x"], usageReported: [{ runId: "RUN-x", inputTokens: 100, outputTokens: 20, costUsdEstimate: 0.05 }] }));
  assert.match(ran, /Model call shown: for 1 run\(s\) \(RUN-x\) the vendor's program reported a turn, a tool use or token usage/);
  assert.match(ran, /Program started, model call not shown: for 1 run\(s\) \(RUN-s\)/);
  assert.match(ran, /Requested but not started: for 1 run\(s\) \(RUN-r\)/);
  assert.match(ran, /Reported usage: RUN-x: 100 input and 20 output tokens, estimated cost USD 0\.05\..*its estimate and not a charge\. For a run not listed, no usage was reported and what it used is not known\. What was charged.*is not in this record\./);
  assert.doesNotMatch(ran, /was charged, as|RUN-r: \d|RUN-s: \d/, "nothing is said to have been charged, and only the reporting run has usage");
  assert.match(recordNote(use({ configured: ["C"], modelCalled: ["RUN-x"], usageReported: [{ runId: "RUN-x", inputTokens: 1, outputTokens: 1, costUsdEstimate: null }] })), /RUN-x: 1 input and 1 output tokens, no cost reported/);
  // The stand-in is spoken of only for the runs that were its own.
  for (const note of [refused, unknown, started, ran]) {
    assert.match(note, /A run here on a connection whose transport is synthetic was made by NEXUS's SYNTHETIC stand-in/);
    assert.doesNotMatch(note, /Any other run here/);
  }
});

function packageWith(live: LiveUse) {
  const db = openDb(":memory:");
  const engine = new Engine({ db, now: fixedClock(), authenticator: new SyntheticAuthenticator(), agents: [new SimulatedArchitect(AGENTS.architect), new SimulatedImplementer(AGENTS.implementer), new SimulatedReviewer(AGENTS.reviewer, {})] });
  engine.registerProject({ id: "P1", name: "P1", workspaceRoot: "C:/synthetic/P1" });
  engine.freezeRequirements("P1", [{ id: "R-1", text: "It greets." }]);
  const records: ProviderRecords = { note: recordNote(live), live, roles: { architect: null, implementer: null, reviewer: live.configured[0] ?? null }, connections: [], runs: [], usage: { runs: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: null, unreported: 0 } as ProviderRecords["usage"] };
  const made = buildEvidencePackage({ db, projectId: "P1", now: () => new Date("2026-12-21T12:00:00Z"), providerSource: { records: () => records } });
  const files = unzip(made.bytes);
  const data = JSON.parse(files.get("evidence.json")!.toString("utf8")) as { knownLimitations: string[]; providers: ProviderRecords };
  return { html: files.get("report.html")!.toString("utf8"), limits: data.knownLimitations.join(" "), data };
}

/** Every sentence a package's limitations and report say about provider runs in general. */
const BLANKET = /Provider runs in this package were made by NEXUS's SYNTHETIC stand-in program|No model was called and its usage figures are made up/;

test("a package whose only live run was requested and refused at its start says no model was called, and names the run as not started", () => {
  for (const live of [use({ configured: ["CONN-real"] }), use({ configured: ["CONN-real"], requestedNotStarted: ["RUN-r"] })]) {
    const p = packageWith(live);
    assert.match(p.html, /Provider runs \(a live connection is set up; its program was not started\)/);
    assert.match(p.limits, /that program was not started for any provider run in this package: no model was called by any provider run recorded here/);
    assert.match(p.limits, /on a connection whose transport is synthetic was made by NEXUS's stand-in program/);
    assert.doesNotMatch(p.limits + p.html, /for those a model was called/);
    assert.match(p.html, /<td>CONN-real<\/td><td>(none|RUN-r)<\/td><td>none<\/td><td>none<\/td><td>none<\/td><td>none<\/td>/, "nothing is listed as unknown, started or as a model call");
    assert.deepEqual(p.data.providers.live, live);
  }
  assert.match(packageWith(use({ configured: ["CONN-real"], requestedNotStarted: ["RUN-r"] })).html, /Requested, not started<\/th>[\s\S]*<td>RUN-r<\/td>/);
});

// Astra, defect 1: where execution is uncertain the package said, in the next sentence, that every provider run was the
// stand-in's and that no model was called. Each state now has one statement, and none of them says both.
test("where live execution is uncertain, the package nowhere says that the provider runs were the stand-in's or that no model was called", () => {
  for (const live of [use({ configured: ["CONN-real"], unconfirmed: ["RUN-u"] }), use({ configured: ["CONN-real"], unconfirmed: ["RUN-u"], startedOnly: ["RUN-s"] }), use({ configured: ["CONN-real"], startedOnly: ["RUN-s"] })]) {
    const p = packageWith(live);
    assert.doesNotMatch(p.limits, BLANKET, JSON.stringify(live));
    assert.doesNotMatch(p.html, BLANKET);
    assert.doesNotMatch(p.limits + p.html, /no model was called by any|for those a model was called|Any other run here/);
    assert.match(p.limits, /cannot be told from this package/);
    assert.match(p.limits, /No provider run in this package is shown to have (started a vendor's program or to have )?called a model/);
    // The stand-in is still described, for its own runs only.
    assert.match(p.limits, /Any provider run in this package on a connection whose transport is synthetic was made by NEXUS's stand-in program.*for such a run no model was called/);
    assert.equal(p.data.knownLimitations.filter((l) => /stand-in/.test(l)).length, 1, "one statement about provider runs, not two");
  }
  const unknown = packageWith(use({ configured: ["CONN-real"], unconfirmed: ["RUN-u"] }));
  assert.match(unknown.html, /Provider runs \(a vendor.{1,8}s program was asked; that it ran is not confirmed\)/);
  assert.match(unknown.limits, /whether it ran, called a model or used anything cannot be told from this package/);
});

// Astra, defect 2: a start-up hook shows that the program started. It does not show that a model was called.
test("a run of which only the program's start-up is on record is exported as started, with the model call not shown", () => {
  const p = packageWith(use({ configured: ["CONN-real"], startedOnly: ["RUN-s"] }));
  assert.match(p.html, /Provider runs \(a vendor.{1,8}s program started; no model call is shown\)/);
  assert.match(p.html, /Program started, model call not shown<\/th>[\s\S]*<td>none<\/td><td>RUN-s<\/td><td>none<\/td>/);
  assert.match(p.limits, /is shown to have started, and no turn, tool use or token usage of it is on record: whether a model was called for it, and what it used, cannot be told/);
  assert.match(p.limits, /No provider run in this package is shown to have called a model/);
  assert.doesNotMatch(p.limits + p.html, /a model was called\.|so it ran and a model was called/);
});

test("a package with a shown model call names it apart from the other classes; one with only the stand-in says what it always said", () => {
  const ran = packageWith(use({ configured: ["CONN-real"], requestedNotStarted: ["RUN-r"], startedOnly: ["RUN-s"], modelCalled: ["RUN-abc"], usageReported: [{ runId: "RUN-abc", inputTokens: 7, outputTokens: 3, costUsdEstimate: 0.01 }] }));
  assert.match(ran.html, /Provider runs \(a model call through a vendor.{1,8}s own program is shown for some\)/);
  assert.match(ran.html, /Model call shown<\/th>[\s\S]*<td>RUN-r<\/td><td>none<\/td><td>RUN-s<\/td><td>RUN-abc<\/td>/);
  assert.match(ran.html, /RUN-abc: 7 in, 3 out, USD 0\.01/);
  assert.match(ran.limits, /reported a turn, a tool use or token usage: for those a model was called/);
  assert.match(ran.limits, /For a run in any other class this package does not show that a model was called/);
  assert.match(ran.limits, /a cost is its own estimate, not a charge/);
  assert.doesNotMatch(ran.limits, BLANKET);
  const standIn = packageWith(use());
  assert.match(standIn.html, /Provider runs \(SYNTHETIC stand-in\)</);
  assert.match(standIn.limits, BLANKET);
  assert.doesNotMatch(standIn.limits + standIn.html, /own program|Requested, not started|Model call shown/);
});

// Astra's case: the request row is written before the adapter starts, so a START_REFUSED run has one too.
test("Astra F2: requested then START_REFUSED, start-up hooks only, a silent failure and a live run that called a model are each exported as what the record shows", async () => {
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
    const providers = env.providers!;
    const store = providers.store;
    const projectId = (await done("project-create", { name: "F2", requirements: "A thing.", workspace: "new" })).projectId!;
    await done("provider-role", { projectId, role: "architect", connectionId: "CONN-standin" });
    assert.deepEqual(providers.records(projectId)!.live, use());

    const id = (await done("provider-connection-save", { name: "Real one", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read"], permissionMode: "dontAsk", acceptCharges: true })).id!;
    await done("provider-role", { projectId, role: "reviewer", connectionId: id });
    assert.deepEqual(providers.records(projectId)!.live, use({ configured: [id] }));

    // The rows are written as supervise.ts writes them: the run, the request, what the program reported, the end.
    const begin = (runId: string, connectionId: string) => store.beginRun({ runId, projectId, assignmentId: "A-1", sessionId: `S-${runId}`, role: "reviewer", step: "INDEPENDENT_REVIEW", connectionId, configuration: "sha256:test" });
    const row = (runId: string, connectionId: string, outcome: "requested" | "done" | "failed", code: string) => store.record({ runId, seq: 0, tool: "run", subject: connectionId, inputSha256: "", outcome, code, at: "2026-12-21T12:00:00.000Z" });
    const none = { reports: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: null };

    // Refused before the request (as a missing live authorisation leaves it): no request row at all.
    begin("RUN-unasked", id);
    row("RUN-unasked", id, "failed", "LIVE_NOT_AUTHORISED");
    store.finishRun("RUN-unasked", { status: "blocked", code: "LIVE_NOT_AUTHORISED", reason: "live provider execution is not authorised", turns: 0, usage: none });
    // Requested, and then the program could not be started.
    begin("RUN-refused", id);
    row("RUN-refused", id, "requested", "");
    row("RUN-refused", id, "failed", "START_REFUSED");
    store.finishRun("RUN-refused", { status: "failed", code: "START_REFUSED", reason: "the provider program was not started: not found", turns: 0, usage: none });
    assert.equal(store.asked("RUN-refused"), true, "the request alone is on record for it");
    let r = providers.records(projectId)!;
    assert.deepEqual(r.live, use({ configured: [id], requestedNotStarted: ["RUN-refused"] }));
    assert.equal(liveState(r.live), "configured");
    assert.doesNotMatch(r.note, /Model call shown|Program started|Reported usage/);

    // Requested, ended without a refusal at the start, and nothing of the program on record.
    begin("RUN-silent", id);
    row("RUN-silent", id, "requested", "");
    row("RUN-silent", id, "failed", "PROVIDER_FAILED");
    store.finishRun("RUN-silent", { status: "failed", code: "PROVIDER_FAILED", reason: "the provider's output could not be read", turns: 0, usage: none });
    // Astra, defect 2: the program started and reported its hooks, then was stopped before any turn. Q4's runs had such
    // rows too, six of them, before anything else.
    begin("RUN-hooks", id);
    row("RUN-hooks", id, "requested", "");
    row("RUN-hooks", id, "done", "native-context:hook");
    row("RUN-hooks", id, "done", "native-context:hook");
    row("RUN-hooks", id, "failed", "PROTOCOL");
    store.finishRun("RUN-hooks", { status: "failed", code: "PROTOCOL", reason: "the provider did not report how it started", turns: 0, usage: none });
    // The stand-in being asked, and completing, is not live execution.
    begin("RUN-standin", "CONN-standin");
    row("RUN-standin", "CONN-standin", "requested", "");
    row("RUN-standin", "CONN-standin", "done", "");
    store.finishRun("RUN-standin", { status: "completed", code: "COMPLETED", reason: "completed", turns: 2, usage: { reports: 1, inputTokens: 5, outputTokens: 5, costUsdEstimate: 0 } });
    // A live run that really ran, as Q4's did: the program's own rows, turns, a usage report, completed.
    begin("RUN-live", id);
    row("RUN-live", id, "requested", "");
    row("RUN-live", id, "done", "native-context:hook");
    row("RUN-live", id, "done", "native:Read");
    row("RUN-live", id, "done", "");
    store.finishRun("RUN-live", { status: "completed", code: "COMPLETED", reason: "completed", turns: 6, usage: { reports: 1, inputTokens: 29742, outputTokens: 1280, costUsdEstimate: 0.056564 } });

    r = providers.records(projectId)!;
    assert.deepEqual(r.live, use({
      configured: [id], requestedNotStarted: ["RUN-refused"], unconfirmed: ["RUN-silent"], startedOnly: ["RUN-hooks"], modelCalled: ["RUN-live"],
      usageReported: [{ runId: "RUN-live", inputTokens: 29742, outputTokens: 1280, costUsdEstimate: 0.056564 }],
    }));
    assert.match(r.note, /Model call shown: for 1 run\(s\) \(RUN-live\)/);
    assert.match(r.note, /Program started, model call not shown: for 1 run\(s\) \(RUN-hooks\)/);
    assert.match(r.note, /Requested but not started: for 1 run\(s\) \(RUN-refused\)/);
    assert.match(r.note, /Not confirmed: for 1 run\(s\) \(RUN-silent\)/);
    assert.match(r.note, /Reported usage: RUN-live: 29742 input and 1280 output tokens, estimated cost USD 0\.056564\./);
    assert.doesNotMatch(r.note, /RUN-unasked|RUN-standin/);

    // And in the package itself, built from this record.
    const made = buildEvidencePackage({ db: env.db, projectId, now: () => new Date("2026-12-21T12:00:00Z"), providerSource: providers });
    const files = unzip(made.bytes);
    const html = files.get("report.html")!.toString("utf8");
    const data = JSON.parse(files.get("evidence.json")!.toString("utf8")) as { providers: ProviderRecords; knownLimitations: string[] };
    assert.deepEqual(data.providers.live.modelCalled, ["RUN-live"]);
    assert.deepEqual(data.providers.live.startedOnly, ["RUN-hooks"]);
    assert.deepEqual(data.providers.live.requestedNotStarted, ["RUN-refused"]);
    assert.match(html, /Requested, not started<\/th>[\s\S]*<td>RUN-refused<\/td><td>RUN-silent<\/td><td>RUN-hooks<\/td><td>RUN-live<\/td>/);
    // The note, the limitation and the table of one package say the same of each run.
    const said = data.knownLimitations.join(" ") + html;
    assert.doesNotMatch(said, /Provider runs in this package were made by NEXUS's SYNTHETIC stand-in program|Any other run here/);
    assert.equal(data.providers.note, r.note);
  } finally { await server.close(); await env.closeExecution(); env.close(); }
});

// Simulation removal, second delta (Astra S2.1, S2.2). A run whose connection is on no record is not classed, and a package holding one
// is never labelled the stand-in's: not when it is the only kind of run, and not beside the stand-in's own runs.
const STAND_IN_HEADING = /Provider runs \(SYNTHETIC stand-in\)/;
const UNCLASSED_HEADING = /Provider runs \(not classified: what made some runs cannot be told from this record\)</;
const UNCLASSED_LIMIT = /holds provider runs whose connection is on no record that says what it was: what made them cannot be told from this package: they are not shown to be a real provider's and not shown to be the stand-in's/;

test("S2.1: the state of a record with unclassed runs is never 'none', and its note, heading and limitation do not call it the stand-in's", () => {
  assert.equal(liveState(use({ unresolved: ["RUN-x"] })), "unresolved");
  assert.equal(liveState(use({ unresolved: [] })), "none", "an empty list is none");
  assert.equal(liveState(use({ configured: ["CONN-real"], modelCalled: ["RUN-m"], unresolved: ["RUN-x"] })), "model-called", "what is shown of a real provider still leads");
  const p = packageWith(use({ unresolved: ["RUN-x", "RUN-y"] }));
  assert.match(p.html, UNCLASSED_HEADING);
  assert.doesNotMatch(p.html, STAND_IN_HEADING);
  assert.match(p.html, /Not classified: the connection is on no record that says what it was<\/th>[\s\S]*?<td>RUN-x, RUN-y<\/td>/);
  assert.match(p.limits, UNCLASSED_LIMIT);
  assert.match(p.limits, /No provider run in this package is shown to have started a vendor's program or to have called a model, and the package does not say that none did\./);
  assert.doesNotMatch(p.limits, /Provider runs in this package were made by NEXUS's SYNTHETIC stand-in program/);
  assert.doesNotMatch(p.limits, /No model was called and its usage figures are made up\./, "the blanket statement is not made");
  assert.doesNotMatch(p.html, /as the stand-in reports them/);
  assert.deepEqual(p.data.providers.live.unresolved, ["RUN-x", "RUN-y"]);
  // Beside what is shown of a real provider: the state's own statement, and one more for the runs that cannot be classed.
  const beside = packageWith(use({ configured: ["CONN-real"], modelCalled: ["RUN-m"], unresolved: ["RUN-x"] }));
  assert.match(beside.html, /Provider runs \(a model call through a vendor.{1,8}s own program is shown for some\); some runs are not classified</);
  assert.match(beside.html, /<td>RUN-x<\/td>/);
  assert.match(beside.limits, /for those a model was called/);
  assert.match(beside.limits, /Besides the runs classed above, this package holds provider runs whose connection is on no record/);
  // Without such runs nothing changed: one statement, and the stand-in's package says what it always said.
  assert.match(packageWith(use()).html, STAND_IN_HEADING);
  assert.doesNotMatch(packageWith(use()).limits + packageWith(use({ configured: ["CONN-real"], modelCalled: ["RUN-m"] })).limits, /not classified|on no record/);
});

/** A demonstration environment with a project, its store, and the rows written as supervise.ts writes them. */
async function recorded(name: string) {
  const dir = scratchDir();
  dirs.add(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
  const done = async (route: string, body: unknown) => {
    const r = await raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) });
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.json)}`);
    return (r.json as { result: Record<string, string> }).result;
  };
  const providers = env.providers!, store = providers.store;
  const projectId = (await done("project-create", { name, requirements: "A thing.", workspace: "new" })).projectId!;
  const none = { reports: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: null };
  const begin = (runId: string, connectionId: string) => store.beginRun({ runId, projectId, assignmentId: "A-1", sessionId: `S-${runId}`, role: "reviewer", step: "INDEPENDENT_REVIEW", connectionId, configuration: "sha256:test" });
  const row = (runId: string, connectionId: string, outcome: "requested" | "done" | "failed", code: string) => store.record({ runId, seq: 0, tool: "run", subject: connectionId, inputSha256: "", outcome, code, at: "2026-12-21T12:00:00.000Z" });
  /** One run: its rows, then its end. */
  const ran = (runId: string, connectionId: string, rows: Array<["requested" | "done" | "failed", string]>, end: { status: "completed" | "failed" | "blocked"; code: string; turns?: number; usage?: typeof none | { reports: number; inputTokens: number; outputTokens: number; costUsdEstimate: number } }) => {
    begin(runId, connectionId);
    for (const [outcome, code] of rows) row(runId, connectionId, outcome, code);
    store.finishRun(runId, { status: end.status, code: end.code, reason: end.code, turns: end.turns ?? 0, usage: end.usage ?? none });
  };
  const built = () => {
    const made = buildEvidencePackage({ db: env.db, projectId, now: () => new Date("2026-12-21T12:00:00Z"), providerSource: providers });
    const files = unzip(made.bytes);
    const data = JSON.parse(files.get("evidence.json")!.toString("utf8")) as { providers: ProviderRecords; knownLimitations: string[] };
    return { html: files.get("report.html")!.toString("utf8"), data, limits: data.knownLimitations.join(" ") };
  };
  /** The conversation export as the page makes it, from what the server sends with the project. */
  const exported = async () => {
    const overview = (await raw(server.port, "GET", "/api/overview", { headers })).json as { result: { projects: Array<{ id: string; execution?: Parameters<typeof executionLine>[0] }> } };
    const execution = overview.result.projects.find((p) => p.id === projectId)!.execution;
    const text = exportConversation({ projectName: name, assignmentTitle: "a", role: "reviewer", items: [], format: "md", product: true, live: true, execution: execution ?? null }).text;
    return { execution, text, line: text.split("\n")[2]! };
  };
  return { env, done, providers, store, projectId, ran, built, exported, close: async () => { await server.close(); await env.closeExecution(); env.close(); } };
}
const usage5 = { reports: 1, inputTokens: 5, outputTokens: 5, costUsdEstimate: 0 };

test("S2.1: a generated package whose only provider run is on a connection on no record is 'not classified', nowhere the stand-in's", async () => {
  const w = await recorded("Unclassed only");
  try {
    w.ran("RUN-gone", "CONN-nowhere", [["requested", ""], ["done", ""]], { status: "completed", code: "COMPLETED", turns: 2, usage: usage5 });
    const p = w.built();
    assert.equal(liveState(p.data.providers.live), "unresolved");
    assert.deepEqual(p.data.providers.live, use({ unresolved: ["RUN-gone"] }));
    assert.match(p.html, UNCLASSED_HEADING);
    assert.doesNotMatch(p.html, STAND_IN_HEADING);
    assert.match(p.html, /Not classified: the connection is on no record that says what it was<\/th>[\s\S]*?<td>RUN-gone<\/td>/);
    assert.match(p.limits, UNCLASSED_LIMIT);
    assert.doesNotMatch(p.limits + p.html, /Provider runs in this package were made by NEXUS's SYNTHETIC stand-in program|as the stand-in reports them/);
    assert.equal(p.data.knownLimitations.filter((l) => /No model was called and its usage figures are made up\./.test(l)).length, 0, "no limitation says that no model was called");
    assert.match(p.data.providers.note, /^Not classified: for 1 run\(s\) \(RUN-gone\)/);
    assert.match(p.data.providers.note, /No run here is shown to be a real provider's\./);
    assert.match(p.html, /Totals: 1 run\(s\), 5 input and 5 output tokens as they are on record, over every run: .*for a run that is not classified which of the two they are cannot be told\./);
    // The run itself is in the package as it was recorded.
    assert.deepEqual(p.data.providers.runs.map((r) => [r.runId, r.connectionId, r.status, r.turns]), [["RUN-gone", "CONN-nowhere", "completed", 2]]);
  } finally { await w.close(); }
});

test("S2.1: a generated package with the stand-in's runs and an unclassed run is not labelled synthetic; each kind keeps its own words", async () => {
  const w = await recorded("Stand-in and unclassed");
  try {
    w.ran("RUN-standin", "CONN-standin", [["requested", ""], ["done", ""]], { status: "completed", code: "COMPLETED", turns: 2, usage: usage5 });
    // The stand-in alone: synthetic, as it always was.
    const alone = w.built();
    assert.match(alone.html, STAND_IN_HEADING);
    assert.match(alone.limits, /Provider runs in this package were made by NEXUS's SYNTHETIC stand-in program/);
    assert.equal(alone.data.providers.live.unresolved, undefined);
    // With one run that cannot be classed beside it.
    w.ran("RUN-gone", "CONN-nowhere", [["requested", ""]], { status: "failed", code: "PROVIDER_FAILED" });
    const p = w.built();
    assert.equal(liveState(p.data.providers.live), "unresolved");
    assert.match(p.html, UNCLASSED_HEADING);
    assert.doesNotMatch(p.html, STAND_IN_HEADING);
    assert.match(p.html, /<td>RUN-gone<\/td>/);
    assert.match(p.limits, UNCLASSED_LIMIT);
    assert.doesNotMatch(p.limits, /Provider runs in this package were made by NEXUS's SYNTHETIC stand-in program/);
    // The stand-in's run is still described as the stand-in's, for itself only.
    assert.match(p.limits, /Any provider run in this package on a connection whose transport is synthetic was made by NEXUS's stand-in program.*for such a run no model was called/);
    assert.match(p.data.providers.note, /A run here on a connection whose transport is synthetic was made by NEXUS's SYNTHETIC stand-in/);
    assert.deepEqual(w.providers.executionOf(w.projectId), { classification: "unresolved", real: 0, synthetic: 1, unresolved: 1, shown: { modelCalled: 0, startedOnly: 0, startRefused: 0, unconfirmed: 0, notRequested: 0 } });
    assert.deepEqual(p.data.providers.runs.map((r) => [r.runId, r.connectionId]), [["RUN-standin", "CONN-standin"], ["RUN-gone", "CONN-nowhere"]]);
  } finally { await w.close(); }
});

// S2.2: a run on a real provider's connection says whose it was. What happened is what the record shows of it, in the classes the
// evidence record already keeps; the conversation export is worded from those, as the page gets them from the server.
test("S2.2: a generated conversation export keeps a refused start and an uncertain run apart from confirmed provider execution", async () => {
  const w = await recorded("Refused and uncertain");
  try {
    const id = (await w.done("provider-connection-save", { name: "Real one", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read"], permissionMode: "dontAsk", acceptCharges: true })).id!;
    // Requested, and the program could not be started. Nothing ran.
    w.ran("RUN-refused", id, [["requested", ""], ["failed", "START_REFUSED"]], { status: "failed", code: "START_REFUSED" });
    let x = await w.exported();
    assert.deepEqual(x.execution, { classification: "real", real: 1, synthetic: 0, unresolved: 0, shown: { modelCalled: 0, startedOnly: 0, startRefused: 1, unconfirmed: 0, notRequested: 0 } });
    assert.match(x.line, /^Provider runs on record for this project\. Requested, start refused \(1 run\): a request to a provider's program is on record and the program was not started\. No model was called for it\./);
    assert.doesNotMatch(x.text, /Confirmed provider execution|Real provider execution|may have been called|it ran and a model was called/, "a refused start is not execution");
    // Requested, and nothing the program reported is on record.
    w.ran("RUN-silent", id, [["requested", ""], ["failed", "PROVIDER_FAILED"]], { status: "failed", code: "PROVIDER_FAILED" });
    x = await w.exported();
    assert.match(x.line, /Uncertain execution \(1 run\): a request to a provider's program is on record and nothing the program reported is\. Whether it ran or called a model cannot be told\./);
    assert.match(x.line, /Requested, start refused \(1 run\)/);
    assert.doesNotMatch(x.text, /Confirmed provider execution|it ran and a model was called/);
    // Refused before the provider was asked, and a start-up without a model call: each in its own words.
    w.ran("RUN-unasked", id, [["failed", "LIVE_NOT_AUTHORISED"]], { status: "blocked", code: "LIVE_NOT_AUTHORISED" });
    w.ran("RUN-hooks", id, [["requested", ""], ["done", "native-context:hook"], ["failed", "PROTOCOL"]], { status: "failed", code: "PROTOCOL" });
    w.ran("RUN-standin", "CONN-standin", [["requested", ""], ["done", ""]], { status: "completed", code: "COMPLETED", turns: 2, usage: usage5 });
    x = await w.exported();
    assert.match(x.line, /Refused before any request \(1 run\): the run was on a real provider's connection and the provider was never asked\. Nothing ran for it\./);
    assert.match(x.line, /Provider program started, model call not shown \(1 run\)/);
    assert.match(x.line, /Historical synthetic execution \(1 run\): made by a scripted stand-in of NEXUS's own/);
    assert.doesNotMatch(x.text, /Confirmed provider execution/, "four runs on a real connection, and none of them shown to have called a model");
    // Only a run of which the program reported a turn, a tool use or usage is confirmed.
    w.ran("RUN-live", id, [["requested", ""], ["done", "native-context:hook"], ["done", "native:Read"]], { status: "completed", code: "COMPLETED", turns: 6, usage: { reports: 1, inputTokens: 29742, outputTokens: 1280, costUsdEstimate: 0.056564 } });
    x = await w.exported();
    assert.deepEqual(x.execution, { classification: "mixed", real: 5, synthetic: 1, unresolved: 0, shown: { modelCalled: 1, startedOnly: 1, startRefused: 1, unconfirmed: 1, notRequested: 1 } });
    assert.match(x.line, /Confirmed provider execution \(1 run\): the vendor's own program reported a turn, a tool use or token usage, so it ran and a model was called\./);
    // The export says of each run what the evidence record says of it: the same classes, from the same rows.
    const live = w.providers.records(w.projectId)!.live;
    assert.deepEqual([live.modelCalled, live.startedOnly, live.requestedNotStarted, live.unconfirmed], [["RUN-live"], ["RUN-hooks"], ["RUN-refused"], ["RUN-silent"]]);
  } finally { await w.close(); }
});

test("S2.2: without what the record shows, the export claims no execution for a run on a real provider's connection", () => {
  const line = executionLine({ classification: "real", real: 2, synthetic: 0, unresolved: 0 });
  assert.match(line, /2 runs on a real provider's connection: what the record shows of them \(whether the provider's program started, and whether a model was called\) was not sent with this conversation, so this export does not say\./);
  assert.doesNotMatch(line, /Confirmed provider execution|a model was called\.|may have been called/);
  assert.match(executionLine({ classification: "real", real: 3, synthetic: 0, unresolved: 0, shown: { modelCalled: 1, startedOnly: 0, startRefused: 0, unconfirmed: 0, notRequested: 0 } }), /2 runs on a real provider's connection of which nothing more was sent: whether the program started is not said here\./);
});

// Simulation removal, final targeted correction (Astra S2.1a). With a real connection set up and no program started, the package said
// "no model was called by any provider run recorded here". Beside a run that cannot be classed that is not known, and is no longer said.
/** Statements that speak for every provider run in a package. None may stand beside a run that cannot be classed. */
const OF_EVERY_RUN = /no model was called by any provider run recorded here|was not started for any provider run in this package|Provider runs in this package were made by NEXUS's SYNTHETIC stand-in program|No model was called and its usage figures are made up\./;
const SCOPED = /For the provider runs in this package whose connection is on record, that program was not started and no model was called\. That is established for those runs only: it is not said of the runs that are not classified, which follow\./;
const ALSO = /Besides the runs classed above, this package holds provider runs whose connection is on no record that says what it was: what made them cannot be told from this package/;
const SCOPED_HEADING = /Provider runs \(a live connection is set up; its program was not started for any run whose connection is on record; some runs are not classified\)</;

test("S2.1a: in every state, a package holding an unclassed run makes no statement about every provider run", () => {
  const real = { configured: ["CONN-real"] };
  const states: Array<[string, Partial<LiveUse>]> = [
    ["unresolved", {}], ["configured", real], ["configured", { ...real, requestedNotStarted: ["RUN-r"] }], ["unconfirmed", { ...real, unconfirmed: ["RUN-u"] }],
    ["started", { ...real, startedOnly: ["RUN-s"] }], ["model-called", { ...real, modelCalled: ["RUN-m"] }],
    ["model-called", { ...real, requestedNotStarted: ["RUN-r"], unconfirmed: ["RUN-u"], startedOnly: ["RUN-s"], modelCalled: ["RUN-m"] }],
  ];
  for (const [state, shown] of states) {
    const live = use({ ...shown, unresolved: ["RUN-x"] });
    assert.equal(liveState(live), state);
    const p = packageWith(live);
    assert.doesNotMatch(p.limits, OF_EVERY_RUN, `${state}: ${JSON.stringify(shown)}`);
    assert.doesNotMatch(p.html, /its program was not started\)|Provider runs \(SYNTHETIC stand-in\)|as the stand-in reports them/, state);
    // The unclassed run is named, and what is said of it is that it cannot be told.
    assert.match(p.html, /Not classified: the connection is on no record that says what it was<\/th>[\s\S]*?<td>RUN-x<\/td>/, state);
    assert.match(p.limits, /what made them cannot be told from this package: they are not shown to be a real provider's and not shown to be the stand-in's/, state);
    assert.equal(p.data.knownLimitations.filter((l) => /provider run/i.test(l)).length, state === "unresolved" ? 1 : 2, `${state}: the state's statement, and the one for the unclassed runs`);
    assert.deepEqual(p.data.providers.live, live, "the record itself is as it was");
  }
  // The configured state without an unclassed run says what it always said, of every run, and is right to.
  for (const shown of [real, { ...real, requestedNotStarted: ["RUN-r"] }]) {
    const p = packageWith(use(shown));
    assert.match(p.limits, /that program was not started for any provider run in this package: no model was called by any provider run recorded here/);
    assert.match(p.html, /Provider runs \(a live connection is set up; its program was not started\)</);
    assert.doesNotMatch(p.limits, SCOPED);
  }
});

test("S2.1a: a generated package with a real connection set up and an unclassed historical run does not say that no recorded run called a model", async () => {
  const w = await recorded("Configured and unclassed");
  try {
    const id = (await w.done("provider-connection-save", { name: "Real one", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read"], permissionMode: "dontAsk", acceptCharges: true })).id!;
    await w.done("provider-role", { projectId: w.projectId, role: "reviewer", connectionId: id });
    w.ran("RUN-gone", "CONN-nowhere", [["requested", ""], ["done", ""]], { status: "completed", code: "COMPLETED", turns: 3, usage: usage5 });
    const p = w.built();
    assert.deepEqual(p.data.providers.live, use({ configured: [id], unresolved: ["RUN-gone"] }));
    assert.equal(liveState(p.data.providers.live), "configured");
    assert.doesNotMatch(p.limits, OF_EVERY_RUN);
    assert.match(p.limits, SCOPED);
    assert.match(p.limits, ALSO);
    assert.match(p.html, SCOPED_HEADING);
    assert.match(p.html, /<td>RUN-gone<\/td>/);
    // Nothing in the package says of RUN-gone, which reported three turns, that no model was called for it.
    assert.doesNotMatch(p.limits + p.data.providers.note, /no model was called by any|No model was called for (it|them)\./);
    assert.match(p.data.providers.note, /Not classified: for 1 run\(s\) \(RUN-gone\)/);
    assert.deepEqual(p.data.providers.runs.map((r) => [r.runId, r.connectionId, r.turns]), [["RUN-gone", "CONN-nowhere", 3]]);
  } finally { await w.close(); }
});

test("S2.1a: a generated package with refused provider starts and an unclassed historical run says 'not started' of the refused runs only", async () => {
  const w = await recorded("Refused and unclassed");
  try {
    const id = (await w.done("provider-connection-save", { name: "Real one", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read"], permissionMode: "dontAsk", acceptCharges: true })).id!;
    w.ran("RUN-refused-1", id, [["requested", ""], ["failed", "START_REFUSED"]], { status: "failed", code: "START_REFUSED" });
    w.ran("RUN-refused-2", id, [["requested", ""], ["failed", "START_REFUSED"]], { status: "failed", code: "START_REFUSED" });
    // The refused starts alone: every run's status is established, and the package may say so of all of them.
    const before = w.built();
    assert.match(before.limits, /no model was called by any provider run recorded here/);
    w.ran("RUN-gone", "CONN-nowhere", [["requested", ""]], { status: "failed", code: "PROVIDER_FAILED" });
    const p = w.built();
    assert.deepEqual(p.data.providers.live, use({ configured: [id], requestedNotStarted: ["RUN-refused-1", "RUN-refused-2"], unresolved: ["RUN-gone"] }));
    assert.equal(liveState(p.data.providers.live), "configured");
    assert.doesNotMatch(p.limits, OF_EVERY_RUN);
    assert.match(p.limits, SCOPED);
    assert.match(p.limits, /A run that was requested and refused at its start is named as such in the provider section\./);
    assert.match(p.limits, ALSO);
    assert.match(p.html, SCOPED_HEADING);
    // The refused runs keep their own class and their own sentence; the unclassed run is in neither.
    assert.match(p.html, /Requested, not started<\/th>[\s\S]*<td>RUN-refused-1, RUN-refused-2<\/td>/);
    assert.match(p.data.providers.note, /Requested but not started: for 2 run\(s\) \(RUN-refused-1, RUN-refused-2\)/);
    assert.match(p.data.providers.note, /Not classified: for 1 run\(s\) \(RUN-gone\)/);
    assert.doesNotMatch(p.data.providers.note, /RUN-gone[^.]*not started/);
  } finally { await w.close(); }
});
