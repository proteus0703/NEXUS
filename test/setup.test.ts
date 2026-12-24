// Guided setup: what is shown as ready must have been checked; everything else says why not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSetupReport, type SetupInputs } from "../src/setup/report.ts";

const bare: SetupInputs = { mode: "demonstration", nodeVersion: "24.24.0", git: null, browser: null, execution: null, backends: [], providers: [], auth: null, limits: null };
const items = (r: ReturnType<typeof buildSetupReport>, id: string) => r.sections.find((s) => s.id === id)?.items ?? [];

test("with nothing detected, nothing but the runtime is ready", () => {
  const r = buildSetupReport(bare);
  // The order the owner asked for (NEXUS-07, Stream H).
  assert.deepEqual(r.sections.map((s) => s.id), ["environment", "components", "workspace", "security", "providers", "browser", "isolation", "limits", "team", "project", "approvals"]);
  const ready = r.sections.flatMap((s) => s.items).filter((i) => i.state === "ready").map((i) => i.label);
  // Loopback-only listening is a property of the server itself (test/ui/server.test.ts), not something detected.
  assert.deepEqual(ready, ["Node.js", "Network access"]);
  assert.ok(items(r, "browser")[0]?.action, "a missing browser says what to do");
});

test("an old runtime is not ready", () => {
  assert.equal(items(buildSetupReport({ ...bare, nodeVersion: "20.11.0" }), "environment")[0]?.state, "unavailable");
});

test("an isolation backend is ready only when it is ready AND verified", () => {
  const backend = (state: "ready" | "approval-required" | "designed", verified: boolean) => ({ id: "windows-job" as const, name: "Job limits", state, verified, detail: "d",
    enforces: { filesystem: "none" as const, network: "none" as const, memory: "os" as const, cpu: "os" as const, processes: "os" as const, duration: "application" as const, output: "application" as const, disk: "application" as const, cleanup: "os" as const } });
  const state = (b: ReturnType<typeof backend>) => items(buildSetupReport({ ...bare, backends: [b] }), "isolation")[0]?.state;
  assert.equal(state(backend("ready", true)), "ready");
  assert.equal(state(backend("ready", false)), "unverified");
  assert.equal(state(backend("approval-required", false)), "approval-required");
  assert.equal(state(backend("designed", false)), "not-built");
});

test("isolation always states that no backend stops a hostile program unless one does", () => {
  const r = buildSetupReport(bare);
  const verdict = items(r, "isolation").find((i) => i.label === "Isolation for live AI agents");
  assert.equal(verdict?.state, "unavailable");
});

test("a provider is never ready unless its readiness model says so", () => {
  const r = buildSetupReport({ ...bare, providers: [{ name: "Claude Code", ready: false, detail: "no owner approval" }] });
  assert.deepEqual(items(r, "providers").map((i) => i.state), ["unavailable"]);
  assert.equal(items(buildSetupReport(bare), "providers")[0]?.state, "simulated");
});

test("demonstration mode is labelled as simulated security; operational mode needs a registered owner", () => {
  assert.equal(items(buildSetupReport(bare), "security")[0]?.state, "simulated");
  const op = (registered: boolean) => items(buildSetupReport({ ...bare, mode: "operational", auth: { registered, credentialStore: null } }), "security")[0]?.state;
  assert.equal(op(false), "unavailable");
  assert.equal(op(true), "ready");
});

const item = (inputs: Partial<SetupInputs>, section: string, label: string) => {
  const found = items(buildSetupReport({ ...bare, ...inputs }), section).find((i) => i.label === label);
  assert.ok(found, `an item "${label}" in ${section}`);
  return found;
};
const backend = (more: Record<string, unknown> = {}) => ({ id: "windows-job" as const, name: "Job limits", state: "ready" as const, verified: true, detail: "d",
  enforces: { filesystem: "os" as const, network: "os" as const, privileges: "os" as const, memory: "os" as const, cpu: "os" as const, processes: "os" as const, duration: "application" as const, output: "application" as const, disk: "application" as const, cleanup: "os" as const }, ...more });
const registered = { registered: true, credentialStore: null };
const unregistered = { registered: false, credentialStore: null };

test("whatever is not ready says what is missing, what to do about it and what still works", () => {
  const variants: Partial<SetupInputs>[] = [
    {},
    { nodeVersion: "20.11.0" },
    { nodeVersion: "24.12.0" },
    { nodeVersion: "26.0.0" },
    { mode: "operational", auth: unregistered },
    { mode: "operational", auth: registered, execution: { workspaceRoot: "workspaces" }, backends: [backend({ verified: false }), backend({ state: "approval-required", verified: false }), backend({ state: "designed", verified: false }), backend({ state: "unavailable", verified: false })] },
    { browser: { name: "Configured browser", version: "1.2.3.4", managed: true, integrity: "not checked" }, rights: { state: "elevated", integrity: "high" }, folders: { state: "shared", others: ["Some Group"] } },
    { rights: { state: "unknown", integrity: null, reason: "the check could not be run" }, folders: { state: "unknown", others: [], reason: "the permissions could not be read" } },
    { providers: [{ name: "Claude Code", ready: false, detail: "no owner approval" }], auth: { registered: true, credentialStore: "A store" } },
  ];
  for (const v of variants) {
    for (const i of buildSetupReport({ ...bare, ...v }).sections.flatMap((s) => s.items)) {
      if (i.state === "ready") continue;
      for (const [what, text] of [["detail", i.detail], ["action", i.action], ["usable", i.usable]]) assert.ok(typeof text === "string" && text.trim() !== "", `${i.label} (${i.state}) has no ${what}`);
    }
  }
});

test("a Node.js older than the current security release is not verified, and says so", () => {
  const node = (nodeVersion: string) => item({ nodeVersion }, "environment", "Node.js");
  assert.equal(node("24.12.0").state, "unverified");
  assert.match(node("24.12.0").detail, /security fixes \(24\.24\.0 as of 2026-12-19\)/);
  assert.equal(node("24.23.9").state, "unverified");
  assert.equal(node("24.24.0").state, "ready");
  assert.equal(node("24.25.1").state, "ready");
  assert.equal(node("26.15.1").state, "unverified");
  assert.match(node("26.15.1").detail, /tested on Node\.js 24/);
  assert.equal(node("20.11.0").state, "unavailable");
});

test("the security section reports administrator rights and who else can change NEXUS's files", () => {
  const rights = (r?: SetupInputs["rights"]) => item(r ? { rights: r } : {}, "security", "Running without administrator rights");
  assert.equal(rights({ state: "not-elevated", integrity: "medium" }).state, "ready");
  assert.equal(rights({ state: "elevated", integrity: "high" }).state, "unavailable");
  assert.equal(rights().state, "unverified");
  const files = (f?: SetupInputs["folders"]) => item(f ? { folders: f } : {}, "security", "Who can change NEXUS's files");
  assert.equal(files({ state: "private", others: [] }).state, "ready");
  assert.match(files({ state: "private", others: [] }).detail, /folders inside them were not read/);
  const shared = files({ state: "shared", others: ["NT AUTHORITY\\Authenticated Users"] });
  assert.equal(shared.state, "unavailable");
  assert.match(shared.detail, /Authenticated Users/);
  assert.match(shared.action!, /changes no permission/);
  const many = files({ state: "shared", others: Array.from({ length: 40 }, (_, i) => `account-${i}`) });
  assert.match(many.detail, /account-7 and 32 more/);
  assert.doesNotMatch(many.detail, /account-8\b/);
  assert.equal(files({ state: "unknown", others: [], reason: "this is checked on Windows only" }).state, "unverified");
  assert.match(files({ state: "unknown", others: [], reason: "this is checked on Windows only" }).detail, /Windows only/);
  assert.equal(files().state, "unverified");
});

test("the credential line is blocked and says what is missing", () => {
  const line = (inputs: Partial<SetupInputs>) => item(inputs, "security", "Credential storage");
  const none = line({});
  assert.equal(none.state, "blocked");
  assert.match(none.detail, /no verified isolation/);
  assert.match(none.detail, /refused the stored credentials/);
  const confined = line({ backends: [backend()] });
  assert.equal(confined.state, "blocked");
  assert.doesNotMatch(confined.detail, /no verified isolation/);
  assert.match(confined.detail, /refused the stored credentials/);
});

test("a browser is ready only when its files were checked; otherwise it says what was not", () => {
  const found = (integrity: "as installed" | "not checked", managed = true) => items(buildSetupReport({ ...bare, browser: { name: managed ? "Configured browser" : "Google Chrome", version: "1.2.3.4", managed, integrity } }), "browser")[0]!;
  assert.equal(found("as installed").state, "ready");
  assert.match(found("as installed").detail, /1\.2\.3\.4.*not been started/s);
  assert.equal(found("not checked").state, "unverified");
  assert.match(found("not checked", false).detail, /installed Google Chrome.*not checked/s);
  const none = items(buildSetupReport({ ...bare, browserWhy: "no browser is set up for NEXUS" }), "browser")[0]!;
  assert.equal(none.state, "unavailable");
  assert.match(none.detail, /no browser is set up for NEXUS/);
  assert.match(none.action!, /tools\/browser\.ts/);
  // Review E recheck: such a step is not started and waits; it does not end up blocked.
  assert.match(none.usable!, /waits and is not started/);
  assert.doesNotMatch(none.usable!, /blocked/);
});

test("the components, the default team and the first project are explained, and simulated work is never called ready", () => {
  assert.equal(item({ git: "Found on this computer." }, "components", "Git").state, "ready");
  assert.equal(item({ database: "SQLite, built into Node.js." }, "components", "Records database").state, "ready");
  const team = item({ team: [{ role: "Architect", model: "Model A", provider: "Provider A", effort: "Medium", note: null }, { role: "Reviewer", model: "Model B", provider: "Provider B", effort: null, note: "It can draw paid usage credits." }] }, "team", "Default team");
  assert.equal(team.state, "simulated");
  assert.match(team.detail, /Architect: Model A \(Provider A\), medium effort\. Reviewer: Model B \(Provider B\)\. It can draw paid usage credits\./);
  assert.match(team.detail, /none is called and nothing is billed/);
  const project = (inputs: Partial<SetupInputs>) => items(buildSetupReport({ ...bare, ...inputs }), "project")[0]!;
  assert.equal(project({}).state, "simulated");
  assert.equal(project({ mode: "operational", auth: unregistered }).state, "unavailable");
  assert.equal(project({ mode: "operational", auth: registered }).state, "ready");
  const approval = (inputs: Partial<SetupInputs>) => item(inputs, "approvals", "Your approval");
  assert.equal(approval({}).state, "simulated");
  assert.equal(approval({ mode: "operational", auth: unregistered }).state, "unavailable");
  assert.equal(approval({ mode: "operational", auth: registered }).state, "ready");
  // In the order the workflow has them: the owner approves the plan before anything is built, and accepts at the end.
  assert.match(item({}, "approvals", "How work is checked").detail, /architect.*you approve the plan.*implementer.*reviewer.*architect.*you accept or reject/is);
  assert.match(project({}).detail, /New assignment.*Start assignment/s);
  assert.equal(item({}, "approvals", "How work is checked").state, "simulated");
});

test("with local execution off, the guide says how to switch it on for the mode in use, and that isolation was not looked at", () => {
  assert.match(item({}, "workspace", "Workspace folder").action!, /npm run ui:execution/);
  assert.match(item({ mode: "operational", auth: registered }, "workspace", "Workspace folder").action!, /npm start/);
  assert.match(item({}, "isolation", "Isolation backends").detail, /Not looked at/);
  assert.equal(items(buildSetupReport({ ...bare, execution: { workspaceRoot: "workspaces" }, backends: [backend()] }), "isolation").some((i) => i.label === "Isolation backends"), false);
});

test("operational is never taken to mean live, with provider connections off or on", () => {
  // Simulation is no part of the application. Without provider connections no role can work, and it says so (it no longer says a script plays
  // them). With them, a model is called only through a connection the owner chose and consented to, and a role without one is Not configured.
  const off = item({ mode: "operational", auth: registered }, "environment", "Operational mode").detail;
  assert.match(off, /Provider connections are off in this start, so no role can work and no AI model is called\. Start NEXUS with: npm start/);
  assert.doesNotMatch(off, /scripted|simulated|stand-in/i);
  const withProviders = item({ mode: "operational", auth: registered, providers: [{ name: "A connection", ready: false, detail: "needs your consent" }] }, "environment", "Operational mode").detail;
  assert.match(withProviders, /A role calls an AI model only through the provider and model that you chose for it on its own panel and gave your consent to/);
  assert.match(withProviders, /A role with no connection is Not configured: it runs nothing/);
  assert.doesNotMatch(withProviders, /scripted stand-in/, "it no longer says a script plays the other roles: none does");
  assert.match(item({}, "environment", "Demonstration mode").action!, /npm start/);
});

test("the application's setup guide calls nothing simulated or scripted, and a start with no connection says what to do", () => {
  // The application as it is used: the owner signed in, provider connections on. No item is in the "simulated" state and no sentence offers scripted agents.
  const product = buildSetupReport({ ...bare, mode: "operational", auth: registered, providersOn: true, execution: { workspaceRoot: "workspaces" }, backends: [backend()],
    limits: { memoryMb: 512, processes: 8, cpuPercent: 50, durationMs: 60_000, diskMb: 256, projects: 2 } });
  const all = product.sections.flatMap((s) => s.items);
  for (const i of all) {
    assert.notEqual(i.state, "simulated", i.label);
    assert.doesNotMatch([i.detail, i.action ?? "", i.usable ?? ""].join(" "), /simulat|scripted|stand-in|fixed script/i, i.label);
  }
  const none = items(product, "providers");
  assert.deepEqual(none.map((i) => [i.label, i.state]), [["Provider connections", "unavailable"]]);
  assert.match(none[0]!.action!, /Press the configuration button/);
  assert.match(items(product, "team")[0]!.detail, /A role with none shows Not configured and runs nothing/);
  // The synthetic test and demonstration environment is unchanged: it still says what it is.
  assert.equal(item({}, "providers", "AI providers").state, "simulated");
});

test("an older Node.js can be answered with NEXUS's own copy", () => {
  assert.match(item({ nodeVersion: "24.12.0" }, "environment", "Node.js").action!, /own copy.*docs\/install\.md/);
});
