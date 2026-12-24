// Simulation mode is no part of the product (owner decision, 2026-12-22). When the server says the page is the application (the owner signed in,
// work through real provider connections), no banner, status line, title, label, setting or export calls anything simulated: a role has a provider
// connection or is Not configured. The synthetic test and demonstration environment keeps its own wording, and still says what it is.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeElement, installFakeDom } from "../../testkit/fakedom.ts";
import { showMode } from "../../ui/public/dom.js";
import { isProduct, setProduct } from "../../ui/public/view.js";
import { cardSummary, workspaceOptions } from "../../ui/public/execution.js";
import { executionLine, exportConversation } from "../../ui/public/export.js";

installFakeDom();
afterEach(() => setProduct(false));
const page = (name: string) => readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", name), "utf8");
const SIMULATION = /simulat|stand-in|scripted|synthetic/i;

const badge = (live: boolean) => {
  const b = new FakeElement("span");
  showMode(true, b as never, null, live);
  return b;
};

test("the application's badge says whether a real provider is used in the project, and never calls the AI simulated", () => {
  assert.equal(isProduct(), false, "off until the server has said so");
  assert.equal(badge(false).textContent, "Operational · simulated AI", "the synthetic operational test rig is unchanged");
  setProduct(true);
  const none = badge(false);
  assert.equal(none.textContent, "No provider chosen in this project");
  assert.match(none.title, /No role of this project has a provider connection, so nothing can run in it\. Configure each role/);
  const live = badge(true);
  assert.equal(live.textContent, "Real provider in this project");
  assert.match(live.title, /A role with no connection is Not configured and runs nothing/);
  for (const b of [none, live]) assert.doesNotMatch(`${b.textContent} ${b.title}`, SIMULATION);
});

test("the page takes the application's wording from the server's answer, and from nothing else", () => {
  const app = page("app.js");
  assert.match(app, /setProduct\(o\.providerSetup\?\.operational === true\);/);
  assert.match(app, /document\.title = isProduct\(\) \? "NEXUS workspace" :/);
  // NEXUS's own fixed scripts never count as a project's local work in the application.
  assert.match(app, /const localProject = \([^)]*\) => !isProduct\(\) && usesFixture\(/);
  const html = page("index.html");
  assert.match(html, /<title>NEXUS workspace<\/title>/);
  assert.match(html, /id="btn-new"[^>]*>New assignment<\/button>/);
});

test("the workspace card and the workspace choice speak of provider runs, not of simulation", () => {
  const model = (workspace: string | null, records: unknown[]) => ({
    enabled: true, adapters: [], environments: [], folders: [],
    project: { id: "P-1", workspace, location: workspace, processes: [], running: [], records, evidence: [], roles: { architect: { adapter: "simulated" }, implementer: { adapter: "simulated" }, reviewer: { adapter: "simulated" } } },
  }) as never;
  assert.equal(cardSummary(model("w", [])).line, "Simulated project: nothing runs here", "the synthetic environment is unchanged");
  setProduct(true);
  assert.deepEqual(cardSummary(model(null, [])), { status: null, line: "No workspace: nothing can run in this project" });
  assert.deepEqual(cardSummary(model("w", [])), { status: null, line: "Workspace ready for provider runs" });
  assert.deepEqual(cardSummary(model("w", [{ kind: "test" }])), { status: null, line: "Workspace ready; earlier local records are kept" });
  assert.equal(workspaceOptions([])[0]!.label, "No workspace (nothing can run without one)");
  setProduct(false);
  assert.equal(workspaceOptions([])[0]!.label, "No workspace (simulated only)");
});

// S2 and S2.2: the export says whose the project's recorded runs were and, apart from that, what the record shows happened. It is not
// worded from whether a role has a connection now; a run that could not be classed is never taken for a real provider's; and a run on a
// real provider's connection is not thereby a run of its program.
test("an export from the application says what the record shows of the runs: confirmed, refused, uncertain, historical synthetic, not classified", () => {
  const base = { projectName: "p", assignmentTitle: "a", role: "implementer" as const, items: [], format: "md" as const };
  const none = { modelCalled: 0, startedOnly: 0, startRefused: 0, unconfirmed: 0, notRequested: 0 };
  const said = (execution: Parameters<typeof executionLine>[0], live = false) => {
    const out = exportConversation({ ...base, live, product: true, execution: execution ?? null });
    assert.match(out.text, /^# NEXUS conversation\n/);
    assert.doesNotMatch(out.name, /simulated/);
    assert.doesNotMatch(out.text, /SIMULATED: synthetic content|Simulated NEXUS conversation/);
    return out.text.split("\n")[2]!;
  };
  assert.match(said({ classification: "real", real: 4, synthetic: 0, unresolved: 0, shown: { ...none, modelCalled: 4 } }, true), /^Provider runs on record for this project\. Confirmed provider execution \(4 runs\): the vendor's own program reported a turn, a tool use or token usage, so it ran and a model was called\./);
  // Four runs on a real connection, none of which started anything: nothing is called execution.
  const refused = said({ classification: "real", real: 4, synthetic: 0, unresolved: 0, shown: { ...none, startRefused: 3, unconfirmed: 1 } }, true);
  assert.match(refused, /Requested, start refused \(3 runs\): a request to a provider's program is on record and the program was not started\. No model was called for them\./);
  assert.match(refused, /Uncertain execution \(1 run\)/);
  assert.doesNotMatch(refused, /Confirmed provider execution|it ran and a model was called/);
  // A project whose only runs were a stand-in's, and whose roles are on real connections now (live): the past is not relabelled.
  const historical = said({ classification: "synthetic", real: 0, synthetic: 2, unresolved: 0, shown: none }, true);
  assert.match(historical, /Historical synthetic execution \(2 runs\): made by a scripted stand-in of NEXUS's own, in an earlier version\. No model was called for them and their figures are made up\./);
  assert.match(historical, /No run on a real provider's connection is on record for this project\./);
  assert.doesNotMatch(historical, /vendor's own program|Confirmed provider execution/);
  const mixed = said({ classification: "mixed", real: 1, synthetic: 2, unresolved: 0, shown: { ...none, modelCalled: 1 } });
  assert.match(mixed, /Confirmed provider execution \(1 run\)/);
  assert.match(mixed, /Historical synthetic execution \(2 runs\)/);
  const unknown = said({ classification: "unresolved", real: 0, synthetic: 1, unresolved: 3, shown: none });
  assert.match(unknown, /Not classified \(3 runs\): the connection is on no record, so what made them cannot be told\. They are not counted as a real provider's and not as the stand-in's\./);
  assert.doesNotMatch(unknown, /No run on a real provider's connection is on record/, "with a run that cannot be classed, that is not said");
  assert.match(said({ classification: "none", real: 0, synthetic: 0, unresolved: 0, shown: none }), /^No provider run is on record for this project/);
  // Nothing sent: it says it does not say, and claims no real provider.
  assert.match(said(null, true), /^How this project's runs were made was not sent with this conversation, so this export does not say\./);
  assert.doesNotMatch(executionLine(undefined), /Confirmed provider execution|vendor's own program/);
  // The page hands on what the server sent with the project.
  assert.match(page("app.js"), /live: liveProject\(\), execution: p\.execution \?\? null \};/);
  assert.match(page("chat.js"), /product: isProduct\(\), execution: s\.execution \?\? null, when:/);
  // Outside the application nothing changed.
  assert.match(exportConversation(base).text, /^# Simulated NEXUS conversation\n\nSIMULATED: synthetic content/);
});

test("the application's screens have a product wording wherever the old ones said simulated", () => {
  // Each sentence that says simulated, scripted or stand-in sits on the other side of a check for the application.
  const guarded: Array<[string, RegExp]> = [
    ["execution-view.js", /if \(isProduct\(\)\) return \[\n\s+quiet\(p\.workspace \? `Workspace: \$\{p\.workspace\}\. Each role works in it through its provider connection/],
    ["execution-view.js", /if \(isProduct\(\)\) \{\n\s+\/\/ The application: a role works through its provider connection or not at all\. There is no adapter to choose/],
    ["execution-view.js", /isProduct\(\) \? "Removing keeps the folder and its files\. Nothing can run in this project until it has a workspace again\."/],
    ["sheets.js", /isProduct\(\) \? "Budget of run units \(NEXUS's own count, not money\)" : "Budget units \(simulated\)"/],
    ["sheets.js", /isProduct\(\) \? "These bound how much runs at once and in total\./],
    ["activity-view.js", /fact\(isProduct\(\) \? "Agent time" : "Agent time \(simulated\)"/],
    ["activity-view.js", /fact\(isProduct\(\) \? "Runs used" : "Runs used \(simulated\)"/],
    ["activity.js", /units\$\{isProduct\(\) \? "" : " \(simulated\)"\}/],
    ["expert.js", /const title = isProduct\(\) \? "Session transcript" :/],
  ];
  for (const [file, pattern] of guarded) assert.match(page(file), pattern, `${file}: ${pattern}`);
  // Providers, in the application: no stand-in section, and a stand-in is never a choice for a role.
  const providers = page("providers-runs.js");
  assert.doesNotMatch(providers, /Scripted stand-ins \(/);
  assert.match(providers, /const offered = data\.operational \? data\.connections\.filter\(\(c\) => !c\.synthetic\) : data\.connections;/);
  assert.match(providers, /p\.kind !== "standin"\)\);/);
});
