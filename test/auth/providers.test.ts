// The stand-in provider through a real operational server (NEXUS-07 wave 2): what approves or widens asks for the password,
// for exactly the values shown. SYNTHETIC provider, synthetic passwords; no model is called.
import { test, afterEach } from "node:test";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { closeRigs, operationalRig, type Rig } from "./operational-rig.ts";
import { stepUpFor } from "../../src/auth/step-up.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { ProviderService, recordNote, STANDIN_EXAMPLE, STANDIN_NOTE } from "../../src/runner/service.ts";
import { summariseExecution } from "../../src/runner/names.ts";
import { SyntheticAuthenticator } from "../../testkit/synthetic.ts";

const open: Array<() => void> = [];
afterEach(async () => { for (const close of open.splice(0)) close(); await closeRigs(); });

const rig = (): Promise<Rig> => operationalRig({ env: (dir, auth) => createOperationalEnv({ dir, auth, delayMs: 0, execution: true, providers: true, syntheticForTests: true }) });
// The application as the owner starts it: no synthetic provider is offered.
const productRig = async (): Promise<Rig> => { const r = await operationalRig({ env: (dir, auth) => createOperationalEnv({ dir, auth, delayMs: 0, execution: true, providers: true }) }); await r.signIn(); return r; };
const signedIn = async (): Promise<Rig> => { const r = await rig(); await r.signIn(); return r; };
const project = async (r: Rig): Promise<string> => (await r.perform("project-create", { name: STANDIN_EXAMPLE.name, requirements: STANDIN_EXAMPLE.requirements.join("\n"), workspace: "new" })).body.result.projectId;
const refused = (a: { status: number; body: { error?: { code: string; action?: string } } }, action: string) =>
  assert.deepEqual([a.status, a.body.error?.code, a.body.error?.action], [403, "STEP_UP_REQUIRED", action]);
const approvals = (r: Rig, id: string) => r.env.providers!.store.approvals(id);
const CONNECTION = "CONN-standin";

test("which provider routes ask for the password", () => {
  assert.deepEqual(stepUpFor("provider-approval-confirm", { id: CONNECTION }), { action: "connection.change", target: CONNECTION });
  assert.deepEqual(stepUpFor("provider-role", { projectId: "P-1", connectionId: CONNECTION }), { action: "team.change", target: "P-1" });
  // Looking, asking and taking back widen nothing and spend nothing.
  for (const route of ["provider-check", "provider-approval-request", "provider-approval-revoke"]) assert.equal(stepUpFor(route, { id: CONNECTION }), null, route);
});

test("without a session nothing about providers is read or changed", async () => {
  const r = await rig();
  for (const path of ["/api/providers", "/api/provider-run?id=run-1"]) {
    const a = await r.get(path);
    assert.deepEqual([a.status, a.body.error?.code], [401, "SIGN_IN_REQUIRED"], path);
  }
  for (const route of ["provider-check", "provider-approval-request", "provider-approval-confirm", "provider-approval-revoke", "provider-role"]) {
    const a = await r.post(route, { id: CONNECTION, days: 7, projectId: "P-1", role: "architect", connectionId: CONNECTION, configuration: "0".repeat(64), approvalId: "a" });
    assert.deepEqual([a.status, a.body.error?.code], [401, "SIGN_IN_REQUIRED"], route);
  }
});

test("a role is given a connection, or taken off it, only after the password and for what was shown", async () => {
  const r = await signedIn();
  const projectId = await project(r);
  const change = { projectId, role: "architect", connectionId: CONNECTION };
  refused(await r.post("provider-role", change), "team.change");
  assert.equal(r.env.providers!.roles(projectId).architect, null, "asking changes nothing");

  const asked = await r.confirmed("provider-role", change);
  const words = asked.summary.join("\n");
  for (const wanted of [/architect of project "Stand-in example \(SYNTHETIC\)"/, /"Stand-in, build and check" \(SYNTHETIC/, /no model is called/, /list_files, read_file, write_file, run_tests/, /separate program then runs on this computer/]) assert.match(words, wanted);
  refused(await r.post("provider-role", { ...change, role: "reviewer" }, asked.header), "team.change");
  refused(await r.post("provider-role", { ...change, connectionId: "CONN-standin-check" }, (await r.confirmed("provider-role", change)).header), "team.change");
  assert.equal((await r.post("provider-role", change, (await r.confirmed("provider-role", change)).header)).status, 200);
  assert.equal(r.env.providers!.roles(projectId).architect, CONNECTION);

  const off = await r.confirmed("provider-role", { ...change, connectionId: null });
  assert.match(off.summary.join("\n"), /back to its execution adapter/);
  assert.equal((await r.post("provider-role", { ...change, connectionId: null }, off.header)).status, 200);
  assert.equal(r.env.providers!.roles(projectId).architect, null);
});

test("an approval is confirmed only after the password, with every value of the connection said", async () => {
  const r = await signedIn();
  assert.equal((await r.post("provider-check", { id: CONNECTION })).status, 200, "a check asks for no password");
  const request = await r.post("provider-approval-request", { id: CONNECTION, days: 7 });
  assert.equal(request.status, 200, "asking for no password either");
  const confirm = { id: CONNECTION, configuration: request.body.result.configuration as string };

  refused(await r.post("provider-approval-confirm", confirm), "connection.change");
  assert.equal(approvals(r, CONNECTION).length, 0, "nothing is approved without the password");

  const asked = await r.confirmed("provider-approval-confirm", confirm);
  const words = asked.summary.join("\n");
  for (const wanted of [
    /Approve the provider connection "Stand-in, build and check" \(CONN-standin\)\. SYNTHETIC/, /Adapter: synthetic-process\./, /Transport: synthetic \(no vendor is contacted\)/,
    /Model: synthetic-model-1\./, /Version of the provider program: synthetic-1\./, /Reasoning effort: not set\./, /list_files, read_file, write_file, run_tests/,
    /Billing allowed: local\./, /What they read and their network are restricted only from inside the program, not by the operating system\./, /Isolation backend: none\./, /not restricted by the operating system, which you accept/,
    /Limits of one run: none\./, /The approval ends \d{4}-\d\d-\d\dT/, new RegExp(`Configuration ${confirm.configuration}`), /No role is set to it yet/,
  ]) assert.match(words, wanted);
  for (const secret of [r.server.token, asked.header["x-nexus-step-up"]!]) assert.ok(!words.includes(secret), "no secret in what is shown");

  // Asking again for another length of time changes what would be approved: the first confirmation does not fit it.
  await r.post("provider-approval-request", { id: CONNECTION, days: 31 });
  refused(await r.post("provider-approval-confirm", confirm, asked.header), "connection.change");
  assert.equal(approvals(r, CONNECTION).length, 0);

  const done = await r.perform("provider-approval-confirm", confirm);
  const recorded = approvals(r, CONNECTION);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.id, done.body.result.approvalId);
  assert.notEqual(recorded[0]!.assurance, "synthetic", "a real owner's approval is recorded as one");

  const revoked = await r.post("provider-approval-revoke", { id: CONNECTION, approvalId: done.body.result.approvalId });
  assert.equal(revoked.status, 200, "taking it back asks for no password");
  assert.equal(approvals(r, CONNECTION)[0]!.revoked, true);
});

test("an operational owner runs a stand-in step under their own approval", async () => {
  const r = await signedIn();
  const projectId = await project(r);
  await r.perform("provider-role", { projectId, role: "architect", connectionId: "CONN-standin-check" });
  await r.post("provider-check", { id: "CONN-standin-check" });
  const asked = await r.post("provider-approval-request", { id: "CONN-standin-check", days: 1 });
  await r.perform("provider-approval-confirm", { id: "CONN-standin-check", configuration: asked.body.result.configuration });
  const assignmentId = (await r.post("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." })).body.result.assignmentId;
  // Operational use: with two roles not configured the assignment does not start, and says which. No script plays them.
  const early = await r.post("start", { projectId, assignmentId });
  assert.equal(early.body.error?.code, "ROLE_NOT_CONFIGURED", JSON.stringify(early.body));
  assert.match(early.body.error!.message, /choose a provider connection for: Implementer, Reviewer\. Use the button on each role.s panel\. Nothing was started\./);
  assert.equal(r.env.engine.get(projectId, assignmentId)!.state, "ASSIGNED");
  const shown = (await r.get("/api/overview")).body.result as unknown as { providerSetup: { operational: boolean }; projects: Array<{ id: string; team: Record<string, { unconfigured?: boolean; modelName: string; problem: string | null }> }> };
  assert.deepEqual(shown.providerSetup, { operational: true });
  const team = shown.projects.find((p) => p.id === projectId)!.team;
  assert.deepEqual([team.architect!.unconfigured ?? false, team.implementer!.unconfigured, team.reviewer!.modelName], [false, true, "Not configured"]);
  assert.match(team.reviewer!.problem ?? "", /the Reviewer has no provider connection in this project\. Configure it with the button on its panel/);
  // (This rig asks for the synthetic provider, as only tests can: it stands in here for a real one.)
  await r.perform("provider-role", { projectId, role: "implementer", connectionId: "CONN-standin" });
  await r.perform("provider-role", { projectId, role: "reviewer", connectionId: "CONN-standin-check" });
  assert.equal((await r.post("start", { projectId, assignmentId })).status, 200);
  const stepped = await r.post("step", { projectId, assignmentId });
  assert.equal(stepped.status, 200, JSON.stringify(stepped.body));
  const runs = r.env.providers!.store.runs({ projectId });
  assert.deepEqual(runs.map((x) => [x.role, x.status]), [["architect", "completed"]], JSON.stringify(stepped.body));
  const read = await r.get(`/api/providers?project=${projectId}`);
  assert.equal(read.status, 200);
  assert.equal((await r.get(`/api/provider-run?id=${runs[0]!.runId}`)).status, 200);
  // Q7 recovery: whether the workspace is what a run left is read from the run's own digest, and from the workspace as it is now.
  const providers = r.env.providers!;
  const folder = r.env.execution!.host.workspaceOf(projectId)!;
  assert.equal(providers.workspaceAsLeftBy(projectId, runs[0]!.runId, true), true);
  assert.equal(providers.workspaceAsLeftBy(projectId, "RUN-unknown", true), false);
  assert.equal(providers.workspaceAsLeftBy("P-other", runs[0]!.runId, true), false);
  writeFileSync(join(folder, "added-since.txt"), "x");
  assert.equal(providers.workspaceAsLeftBy(projectId, runs[0]!.runId), true, "what the page reads is remembered for a few seconds");
  assert.equal(providers.workspaceAsLeftBy(projectId, runs[0]!.runId, true), false, "looked at afresh, a file added since is seen");
  rmSync(join(folder, "added-since.txt"));
  assert.equal(providers.workspaceAsLeftBy(projectId, runs[0]!.runId, true), true);
});

// NEXUS-09C.4 (owner decision F-6): settling an unknown cost is the owner's, with the password, for what was shown.
test("an unknown cost is settled only signed in and with the password, and is kept with who and why", async () => {
  const r = await signedIn();
  const { store } = r.env.providers!;
  store.holdCheck("CHK-x", CONNECTION, 0, true);
  store.endCheck("CHK-x", { ran: true, complete: false });
  const [found] = store.unknownCosts();
  assert.deepEqual(((await r.get("/api/providers")).body.result as unknown as { unsettledCosts: Array<{ ref: string }> }).unsettledCosts.map((u) => u.ref), [found!.ref]);
  const body = { kind: "check", ref: found!.ref, additionalUsd: 0.25, evidence: "statement (synthetic)", reason: "the check was cut off" };
  refused(await r.post("provider-cost-reconcile", body), "cost.reconcile");
  const { header, summary } = await r.confirmed("provider-cost-reconcile", body);
  for (const wanted of [/cost USD 0\.25 beyond/, /statement \(synthetic\)/, /cannot be changed or taken back/]) assert.match(summary.join("\n"), wanted);
  refused(await r.post("provider-cost-reconcile", { ...body, additionalUsd: 0 }, header), "cost.reconcile");
  assert.equal(store.unknownCosts().length, 1);
  assert.equal((await r.post("provider-cost-reconcile", body, (await r.confirmed("provider-cost-reconcile", body)).header)).status, 200);
  assert.deepEqual(store.reconciliations().map((x) => [x.ref, x.additionalUsd, x.assurance, x.reason]), [[found!.ref, 0.25, "authenticated", "the check was cut off"]]);
  assert.ok(store.decisions(CONNECTION).some((d) => d.action === "reconcile-cost" && d.outcome === "accepted"));
  // A correction upwards takes the password again, and a confirmation given before it is of no use after it.
  const more = { ...body, additionalUsd: 0.5, reason: "the statement had a second line" };
  refused(await r.post("provider-cost-reconcile", more), "cost.reconcile");
  const early = (await r.confirmed("provider-cost-reconcile", more)).header;
  const again = await r.confirmed("provider-cost-reconcile", more);
  assert.match(again.summary.join("\n"), /Add USD 0\.5 to the USD 0\.25 already recorded/);
  assert.equal((await r.post("provider-cost-reconcile", more, again.header)).status, 200);
  refused(await r.post("provider-cost-reconcile", more, early), "cost.reconcile");
  assert.deepEqual(store.reconciliations().map((x) => x.additionalUsd), [0.25, 0.5]);
  r.use("");
  assert.equal((await r.post("provider-cost-reconcile", body)).status, 401);
});

// NEXUS-10: how much effort runs may use is a decision about spending, so it asks for the password as limits do.
test("effort settings and an approval above the limit are saved only after the password, for what was shown", async () => {
  const r = await signedIn();
  const projectId = await project(r);
  const change = { projectId, ceiling: "low", economy: true };
  refused(await r.post("effort-settings", change), "limits.change");
  const asked = await r.confirmed("effort-settings", change);
  assert.match(asked.summary.join("\n"), /how much reasoning effort AUTO may use[\s\S]*"ceiling":"low"/);
  refused(await r.post("effort-settings", { ...change, ceiling: "xhigh" }, asked.header), "limits.change");
  assert.equal((await r.post("effort-settings", change, (await r.confirmed("effort-settings", change)).header)).status, 200);

  const made = await r.post("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  const escalate = { projectId, assignmentId: made.body.result.assignmentId as string, level: "xhigh" };
  refused(await r.post("effort-escalate", escalate), "limits.change");
  const words = (await r.confirmed("effort-escalate", escalate)).summary.join("\n");
  assert.match(words, /to use xhigh reasoning effort[\s\S]*No ceiling of yours is raised/);
});

// Operational provider UI consolidation: a role that loses its connection after the assignment started is not played by a script either.
test("operational: a step whose role has no connection is not started, uses no attempt, and says what to configure", async () => {
  const r = await signedIn();
  const projectId = await project(r);
  for (const role of ["architect", "implementer", "reviewer"]) await r.perform("provider-role", { projectId, role, connectionId: "CONN-standin-check" });
  const assignmentId = (await r.post("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." })).body.result.assignmentId;
  assert.equal((await r.post("start", { projectId, assignmentId })).status, 200);
  await r.perform("provider-role", { projectId, role: "architect", connectionId: null });
  const stepped = await r.post("step", { projectId, assignmentId });
  // As with every step that could not be started: the assignment waits, BLOCKED, for the owner; the attempt is not counted.
  const after = r.env.engine.get(projectId, assignmentId)!;
  assert.equal(after.state, "BLOCKED", JSON.stringify(stepped.body));
  assert.deepEqual(r.env.providers!.store.runs({ projectId }), [], "no provider run, and no script in its place");
  assert.match(JSON.stringify(after), /ROLE_NOT_CONFIGURED: the Architect has no provider connection in this project\. Configure it with the button on its panel\. Nothing was started\./);
  const marks = r.env.db.prepare("SELECT key FROM meta WHERE key LIKE 'run_unattempted%'").all();
  assert.equal(marks.length, 1, "recorded as never attempted");
});

// Provider UI targeted corrections, U1: a role whose connection was removed is unconfigured, everywhere, before anything is launched.
test("U1: removing an assigned connection leaves the role unconfigured in the selector, the overview, the start check and execution", async () => {
  const r = await signedIn();
  const providers = r.env.providers!;
  const projectId = await project(r);
  const own = async (name: string): Promise<string> => (await r.perform("provider-connection-save", { name, providerId: "claude-code", modelId: "claude-sonnet-5-5", tools: [], nativeTools: ["Read", "Glob", "Grep"], permissionMode: "dontAsk", acceptCharges: true })).body.result.id as string;
  const first = await own("Mine, first");
  await r.perform("provider-role", { projectId, role: "architect", connectionId: "CONN-standin-check" });
  await r.perform("provider-role", { projectId, role: "implementer", connectionId: first });
  await r.perform("provider-role", { projectId, role: "reviewer", connectionId: "CONN-standin-check" });
  assert.deepEqual(providers.unconfiguredRoles(projectId), []);
  const assignmentId = (await r.post("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." })).body.result.assignmentId;

  assert.equal((await r.perform("provider-connection-remove", { id: first })).status, 200);
  // What is stored is not rewritten; what is read of it says the role has no connection.
  assert.equal(providers.roles(projectId).implementer, null);
  assert.deepEqual(providers.lostRoles(projectId), { implementer: first });
  const page = (await r.get(`/api/providers?project=${projectId}`)).body.result as unknown as { connections: Array<{ id: string }>; project: { roles: Record<string, string | null>; lostRoles: Record<string, string> } };
  assert.equal(page.connections.some((c) => c.id === first), false);
  assert.deepEqual([page.project.roles.implementer, page.project.lostRoles.implementer], [null, first], "the selector shows Not configured, and why");
  const team = ((await r.get("/api/overview")).body.result as unknown as { projects: Array<{ id: string; team: Record<string, { unconfigured?: boolean; modelName: string; providerName: string; problem: string | null }> }> }).projects.find((p) => p.id === projectId)!.team;
  assert.deepEqual([team.implementer!.unconfigured, team.implementer!.modelName, team.implementer!.providerName], [true, "Not configured", "No provider"], "never shown as a stand-in");
  assert.match(team.implementer!.problem ?? "", /the connection chosen for the Implementer is not there any more/);

  // Start is refused before the Architect, or anybody, is launched.
  const early = await r.post("start", { projectId, assignmentId });
  assert.equal(early.body.error?.code, "ROLE_NOT_CONFIGURED", JSON.stringify(early.body));
  assert.match(early.body.error!.message, /choose a provider connection for: Implementer\. The connection chosen for the Implementer was removed\. Use the button on each role.s panel\. Nothing was started\./);
  assert.equal(r.env.engine.get(projectId, assignmentId)!.state, "ASSIGNED");
  assert.deepEqual(providers.store.runs({ projectId }), [], "no provider was launched");

  // Removed after the start: the step of that role is not started, and uses no attempt.
  const second = await own("Mine, second");
  await r.perform("provider-role", { projectId, role: "implementer", connectionId: "CONN-standin" });
  await r.perform("provider-role", { projectId, role: "architect", connectionId: second });
  assert.equal((await r.post("start", { projectId, assignmentId })).status, 200);
  assert.equal((await r.perform("provider-connection-remove", { id: second })).status, 200);
  const stepped = await r.post("step", { projectId, assignmentId });
  const after = r.env.engine.get(projectId, assignmentId)!;
  assert.equal(after.state, "ARCHITECTURE_ASSESSMENT", "the step waits: nothing ran and nothing moved");
  assert.deepEqual([stepped.body.result.ran, /the connection chosen for the Architect is not there any more \(CONN-[0-9a-f]+: removed, or not known to this version\)\. Configure it with the button on its panel\. Nothing was started\./.test(String(stepped.body.result.waiting))], [false, true], JSON.stringify(stepped.body));
  assert.deepEqual(providers.store.runs({ projectId }), [], "nothing was launched for the removed connection");
  // The removed connections' own history is still there.
  assert.equal(providers.store.savedConnection(first)!.removed, true);
  assert.equal(providers.store.savedConnection(second)!.removed, true);
});

// Simulation mode removed from the product: the application offers real providers only. NEXUS's scripted stand-ins are not listed, cannot be
// chosen, and nothing is played by a script; what was recorded with one earlier stays exactly as it was recorded.
interface Shown {
  operational: boolean;
  catalogue: { providers: Array<{ id: string; kind: string }>; models: Array<{ providerId: string }> };
  connections: Array<{ id: string }>;
  project: { roles: Record<string, string | null>; lostRoles: Record<string, string>; standInRoles?: string[]; runs: Array<{ runId: string; role: string; connectionId: string; status: string }> } | null;
}
const STANDIN = /stand-?in|simulat|synthetic|scripted/i;

test("the application offers no scripted stand-in: none is listed, none can be chosen for a role, and every role says Not configured", async () => {
  const r = await productRig();
  const projectId = await project(r);
  const shown = (await r.get(`/api/providers?project=${projectId}`)).body.result as unknown as Shown;
  assert.equal(shown.operational, true);
  assert.deepEqual(shown.catalogue.providers.filter((p) => p.kind === "standin"), [], "no stand-in provider to make a connection of");
  assert.ok(shown.catalogue.providers.length > 0 && shown.catalogue.providers.every((p) => p.kind === "native" || p.kind === "mediated"));
  assert.ok(shown.catalogue.models.every((m) => shown.catalogue.providers.some((p) => p.id === m.providerId)), "and none of its models");
  assert.deepEqual(shown.connections, [], "no connection comes with NEXUS: the owner makes each one, of a real provider");
  assert.deepEqual(shown.project!.roles, { architect: null, implementer: null, reviewer: null });
  // Neither stand-in can be chosen, with the password or without: to the application there is no such connection.
  for (const connectionId of ["CONN-standin", "CONN-standin-check"]) {
    const body = { projectId, role: "architect", connectionId };
    const a = await r.post("provider-role", body, (await r.confirmed("provider-role", body)).header);
    assert.equal(a.body.error?.code, "CONNECTION_NOT_FOUND", JSON.stringify(a.body));
    for (const route of ["provider-check", "provider-approval-request"]) assert.equal((await r.post(route, { id: connectionId, days: 1 })).body.error?.code, "CONNECTION_NOT_FOUND", route);
  }
  // A connection of the owner's own cannot be made of the stand-in provider either.
  const made = await r.post("provider-connection-save", { name: "Mine", providerId: "nexus-standin", modelId: "standin-1", uses: "reads" });
  assert.notEqual(made.status, 200, JSON.stringify(made.body));
  assert.deepEqual(r.env.providers!.all(), []);
  // The overview: three roles, each Not configured, none substituted. The assignment does not start and says which roles.
  const overview = (await r.get("/api/overview")).body.result as unknown as { mode: { notice: string }; projects: Array<{ id: string; team: Record<string, { unconfigured?: boolean; modelName: string; connectionName: string; problem: string | null }> }> };
  const team = overview.projects.find((p) => p.id === projectId)!.team;
  for (const role of ["architect", "implementer", "reviewer"]) {
    assert.deepEqual([team[role]!.unconfigured, team[role]!.modelName], [true, "Not configured"], role);
    assert.doesNotMatch(`${team[role]!.connectionName} ${team[role]!.problem ?? ""}`, STANDIN, role);
  }
  assert.doesNotMatch(overview.mode.notice, /SIMULATED/i);
  const assignmentId = (await r.post("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." })).body.result.assignmentId;
  const start = await r.post("start", { projectId, assignmentId });
  assert.equal(start.body.error?.code, "ROLE_NOT_CONFIGURED", JSON.stringify(start.body));
  assert.match(start.body.error!.message, /choose a provider connection for: Architect, Implementer, Reviewer\. Use the button on each role.s panel\. Nothing was started\./);
  assert.equal(r.env.engine.get(projectId, assignmentId)!.state, "ASSIGNED");
  assert.deepEqual(r.env.providers!.store.runs({ projectId }), []);
});

test("what a stand-in ran earlier stays on record as it was, and a role still set to one is Not configured and runs nothing", async () => {
  // An installation from before: a role was set to a scripted stand-in and ran a step with it.
  const r = await signedIn();
  const projectId = await project(r);
  for (const role of ["architect", "implementer", "reviewer"]) await r.perform("provider-role", { projectId, role, connectionId: "CONN-standin-check" });
  await r.post("provider-check", { id: "CONN-standin-check" });
  const asked = await r.post("provider-approval-request", { id: "CONN-standin-check", days: 1 });
  await r.perform("provider-approval-confirm", { id: "CONN-standin-check", configuration: asked.body.result.configuration });
  const assignmentId = (await r.post("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." })).body.result.assignmentId;
  assert.equal((await r.post("start", { projectId, assignmentId })).status, 200);
  assert.equal((await r.post("step", { projectId, assignmentId })).status, 200);
  const before = r.env.providers!.store.runs({ projectId });
  assert.deepEqual(before.map((x) => [x.role, x.connectionId, x.status]), [["architect", "CONN-standin-check", "completed"]]);
  const rows = (): string => JSON.stringify(r.env.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'prov_role:%' ORDER BY key").all());
  const stored = rows();

  // The same records, read by the application as the owner now starts it.
  const app = new ProviderService({ db: r.env.db, dir: dirname(r.env.dbPath), execution: r.env.execution!, authenticator: new SyntheticAuthenticator(), operational: true });
  open.push(() => app.close());
  const shown = app.describe([{ id: projectId, name: "p" }], projectId) as unknown as Shown;
  assert.deepEqual(shown.catalogue.providers.filter((p) => p.kind === "standin"), []);
  assert.deepEqual(shown.connections.filter((c) => c.id.startsWith("CONN-standin")), []);
  // The role is Not configured, in its own accurate words: nobody removed the stand-in, the application does not run it.
  assert.deepEqual(shown.project!.roles, { architect: null, implementer: null, reviewer: null });
  assert.deepEqual(shown.project!.standInRoles, ["architect", "implementer", "reviewer"]);
  assert.equal(shown.project!.lostRoles.architect, "CONN-standin-check");
  assert.match(app.startRefusal(projectId) ?? "", /choose a provider connection for: Architect, Implementer, Reviewer\. Use the button on each role.s panel/);
  assert.doesNotMatch(app.startRefusal(projectId) ?? "", /was removed/, "nobody removed it");
  assert.match(app.blocker(projectId, "implementer", "CONN-standin-check") ?? "", /the Implementer was set to a scripted stand-in \(CONN-standin-check\), which NEXUS no longer runs\. Configure it with the button on its panel\. Nothing was started\./);
  // The earlier run is listed as it was recorded: same run, same connection, same outcome. It is not renamed, and not counted as a real provider's.
  assert.deepEqual(shown.project!.runs.map((x) => [x.runId, x.role, x.connectionId, x.status]), before.map((x) => [x.runId, x.role, x.connectionId, x.status]));
  assert.deepEqual(app.runDetail(before[0]!.runId).run, r.env.providers!.runDetail(before[0]!.runId).run);
  const records = app.records(projectId)!;
  assert.deepEqual(records.live.configured, [], "a stand-in's run is not presented as a real provider's");
  assert.deepEqual([records.live.modelCalled, records.live.usageReported], [[], []]);
  assert.match(JSON.stringify(records), /CONN-standin-check/, "the record still names the stand-in it was made with");
  // S2: classed from the record: a historical stand-in run, though the stand-in is hidden from this catalogue.
  assert.deepEqual((shown.project as unknown as { execution: unknown }).execution, { classification: "synthetic", real: 0, synthetic: 1, unresolved: 0, shown: { modelCalled: 0, startedOnly: 0, startRefused: 0, unconfirmed: 0, notRequested: 0 } });
  assert.deepEqual((shown.project!.runs as unknown as Array<{ origin: string }>).map((x) => x.origin), ["synthetic"]);
  assert.equal(records.live.unresolved, undefined);
  // S3: the stand-in was retired, not removed, and nothing says the owner removed it.
  assert.equal(records.connections.find((c) => c.id === "CONN-standin-check")!.removed, false);
  const chip = app.showOnOverview({ projects: [{ id: projectId, team: { architect: {}, implementer: {}, reviewer: {} }, effort: { history: [] } }] } as never) as unknown as { projects: Array<{ team: Record<string, { connectionName: string; problem: string }> }> };
  assert.equal(chip.projects[0]!.team.architect!.connectionName, "was set to a scripted stand-in");
  assert.doesNotMatch(JSON.stringify(chip.projects[0]!.team), /removed/);
  assert.deepEqual(app.store.runs({ projectId }), before, "reading changed no run");
  assert.equal(rows(), stored, "and no stored choice: the owner chooses the role's connection, NEXUS does not");
});

// Simulation removal, corrections S1 to S3 (Astra's review of cf34fe8).
const SIMULATION = "SIMULATION_NOT_AVAILABLE";
const metaRows = (r: Rig): string => JSON.stringify(r.env.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'ws_%' OR key LIKE 'exec_role:%' OR key LIKE 'prov_role:%' ORDER BY key").all());
/** Posts, giving the password where the route asks for it. */
const sent = async (r: Rig, route: string, body: Record<string, unknown>) => {
  const first = await r.post(route, body);
  return first.body.error?.code === "STEP_UP_REQUIRED" ? r.post(route, body, await r.confirmRefused(first)) : first;
};

test("S1: the application's server refuses every legacy synthetic selection, before a password is asked and with nothing written", async () => {
  const r = await productRig();
  const projectId = await project(r);
  const stored = metaRows(r);
  const projects = r.env.engine.registry.listProjects().length;
  const choice = { providerId: "openai", connectionId: "openai-personal", modelId: "gpt-sim", effort: null };
  const legacy: Array<[string, Record<string, unknown>, RegExp]> = [
    ["team", { projectId, role: "architect", config: choice }, /^The earlier team configuration /],
    ["team", { projectId, team: { architect: choice, implementer: choice, reviewer: choice } }, /^The earlier team configuration /],
    ["preset-apply", { projectId, presetId: "any" }, /^A team preset /],
    ["preset-save", { name: "Mine", team: { architect: choice, implementer: choice, reviewer: choice } }, /^A team preset /],
    ["preset-remove", { id: "any" }, /^A team preset /],
    ["connection-test", { providerId: "openai", method: "sign-in", fields: {} }, /^A simulated connection /],
    ["connection-save", { providerId: "openai", name: "OpenAI (mine)", method: "sign-in", fields: {} }, /^A simulated connection /],
    ["connection-remove", { id: "openai-personal" }, /^A simulated connection /],
    ["execution-role", { projectId, role: "implementer", adapter: "fixture" }, /^Choosing an execution adapter /],
    ["execution-role", { projectId, role: "implementer", adapter: "simulated" }, /^Choosing an execution adapter /],
    ["execution-role", { projectId, role: "implementer", environment: "windows-native" }, /^Choosing an execution adapter /],
    ["project-create", { name: "Greeting", requirements: "", workspace: "new", testApp: true }, /^The built-in greeting test application /],
    ["project-create", { name: "With a preset", requirements: "One.", presetId: "any" }, /^A team preset /],
  ];
  for (const [route, body, what] of legacy) {
    // One request, with no password given: the answer is the refusal itself, not a request to confirm.
    const a = await r.post(route, body);
    assert.deepEqual([a.status, a.body.error?.code], [409, SIMULATION], `${route} ${JSON.stringify(body)}: ${JSON.stringify(a.body)}`);
    assert.match(a.body.error!.message, what, route);
    assert.match(a.body.error!.message, /is part of NEXUS's internal test environment and cannot be used here\. Each role works through the provider chosen for it on its own panel\.$/, route);
  }
  assert.equal(metaRows(r), stored, "no connection, team, preset, adapter or role was written");
  assert.equal(r.env.engine.registry.listProjects().length, projects, "and no project was made");
  // Beneath the routes: the execution service refuses the same, whoever calls it.
  assert.throws(() => r.env.execution!.setRole(projectId, "implementer", { adapter: "fixture" }), { code: SIMULATION });
  assert.throws(() => r.env.execution!.useFixtures(projectId), { code: SIMULATION });
  // What an earlier version stored is left as it is, and is not run by a fixed script: nothing waits on a browser for it.
  r.env.db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(`exec_role:${projectId}:implementer`, JSON.stringify({ adapter: "fixture", environment: "windows-native" }));
  assert.equal(r.env.execution!.roleSettings(projectId, "implementer").adapter, "fixture", "the stored choice is still there");
  assert.equal(r.env.execution!.unready(projectId, "A-1", "implementer"), null);
  // What the server sends has nothing of them to choose from.
  const config = (await r.get("/api/config")).body.result as unknown as { providers: unknown[]; connections: unknown[]; presets: unknown[]; limits: unknown };
  assert.deepEqual([config.providers, config.connections, config.presets], [[], [], []]);
  assert.ok(config.limits, "the limits are still sent");
  const local = (await r.get(`/api/execution?project=${projectId}`)).body.result as unknown as { adapters: Array<{ id: string; selectable: boolean }> };
  assert.ok(local.adapters.length > 0 && local.adapters.every((x) => x.selectable === false), JSON.stringify(local.adapters));
  // Ordinary work is untouched: an access restriction, a project and a workspace are still accepted.
  assert.equal((await sent(r, "execution-role", { projectId, role: "reviewer", browser: false })).status, 200);
  assert.equal((await sent(r, "project-create", { name: "Another", requirements: "One.", workspace: "new", presetId: "", testApp: false })).status, 200);
});

test("S1: the internal test environment keeps what the application refuses", async () => {
  // Asked for by tests only (syntheticForTests): the fixed scripts and the greeting application are still there to test with.
  const r = await signedIn();
  const projectId = await project(r);
  const set = await sent(r, "execution-role", { projectId, role: "implementer", adapter: "fixture" });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(r.env.execution!.roleSettings(projectId, "implementer").adapter, "fixture");
  const made = await sent(r, "project-create", { name: "Greeting", requirements: "", workspace: "new", testApp: true });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const config = (await r.get("/api/config")).body.result as unknown as { providers: unknown[]; connections: unknown[] };
  assert.ok(config.providers.length > 0 && config.connections.length > 0);
  const local = (await r.get(`/api/execution?project=${projectId}`)).body.result as unknown as { adapters: Array<{ selectable: boolean }> };
  assert.ok(local.adapters.some((x) => x.selectable));
});

test("S2: each recorded run is classed from its own record and its connection's, not from what is offered now, and an unknown one is never real", async () => {
  const r = await productRig();
  const projectId = await project(r);
  const providers = r.env.providers!, store = providers.store;
  const usage = { reports: 1, inputTokens: 10, outputTokens: 5, costUsdEstimate: 0.01 };
  const ran = (runId: string, connectionId: string, code?: string) => {
    store.beginRun({ runId, projectId, assignmentId: "A-1", sessionId: `S-${runId}`, role: "implementer", step: "IMPLEMENTATION", connectionId, configuration: "sha256:test" });
    store.record({ runId, seq: 0, tool: "run", subject: connectionId, inputSha256: "", outcome: "requested", code: "", at: "2026-12-20T10:00:00.000Z" });
    if (code !== undefined) store.record({ runId, seq: 1, tool: "run", subject: "Read", inputSha256: "", outcome: "done", code, at: "2026-12-20T10:00:01.000Z" });
    store.finishRun(runId, { status: "completed", code: "", reason: "", turns: 1, usage });
  };
  const summary = () => (providers.describe([{ id: projectId, name: "p" }], projectId) as unknown as { project: { execution: Record<string, unknown>; runs: Array<{ runId: string; origin: string }> } }).project;
  assert.deepEqual(summary().execution, { classification: "none", real: 0, synthetic: 0, unresolved: 0, shown: { modelCalled: 0, startedOnly: 0, startRefused: 0, unconfirmed: 0, notRequested: 0 } });

  // 1. A stand-in's run. The stand-in is hidden from this application (not offered, not in its catalogue), and is still known for what it was.
  ran("RUN-standin", "CONN-standin");
  assert.equal(providers.find("CONN-standin"), undefined, "hidden from what is offered");
  assert.equal(providers.originOf({ runId: "RUN-standin", connectionId: "CONN-standin" }), "synthetic");
  assert.deepEqual(summary().execution, { classification: "synthetic", real: 0, synthetic: 1, unresolved: 0, shown: { modelCalled: 0, startedOnly: 0, startRefused: 0, unconfirmed: 0, notRequested: 0 } });
  // 2. A connection on no record at all, and nothing a vendor's program wrote: not classified. It is not taken for a real provider's.
  ran("RUN-unknown", "CONN-nowhere");
  assert.equal(providers.originOf({ runId: "RUN-unknown", connectionId: "CONN-nowhere" }), "unresolved");
  assert.deepEqual(summary().execution, { classification: "unresolved", real: 0, synthetic: 1, unresolved: 1, shown: { modelCalled: 0, startedOnly: 0, startRefused: 0, unconfirmed: 0, notRequested: 0 } });
  let records = providers.records(projectId)!;
  assert.deepEqual(records.live.configured, [], "nothing unknown is set up as a real connection");
  assert.deepEqual([records.live.modelCalled, records.live.usageReported, records.live.unresolved], [[], [], ["RUN-unknown"]]);
  assert.match(records.note, /^Not classified: for 1 run\(s\) \(RUN-unknown\) the connection is on no record that says what it was\. They are not counted as a real provider's and not as the stand-in's/);
  // 3. A connection on no record, whose run carries a row only a vendor's own program writes: the run's own evidence shows a real program.
  ran("RUN-native", "CONN-forgotten", "native:Read");
  assert.equal(providers.originOf({ runId: "RUN-native", connectionId: "CONN-forgotten" }), "real");
  assert.deepEqual(summary().execution, { classification: "unresolved", real: 1, synthetic: 1, unresolved: 1, shown: { modelCalled: 1, startedOnly: 0, startRefused: 0, unconfirmed: 0, notRequested: 0 } });
  assert.deepEqual(Object.fromEntries(summary().runs.map((x) => [x.runId, x.origin])), { "RUN-standin": "synthetic", "RUN-unknown": "unresolved", "RUN-native": "real" });
  records = providers.records(projectId)!;
  assert.deepEqual([records.live.modelCalled, records.live.unresolved], [["RUN-native"], ["RUN-unknown"]]);
  assert.deepEqual(records.live.usageReported.map((u) => u.runId), ["RUN-native"], "only the real run's usage is a vendor's");
  // The overview carries the same summary to the page, for the export's wording.
  const overview = (await r.get("/api/overview")).body.result as unknown as { projects: Array<{ id: string; execution?: unknown }> };
  assert.deepEqual(overview.projects.find((p) => p.id === projectId)!.execution, { classification: "unresolved", real: 1, synthetic: 1, unresolved: 1, shown: { modelCalled: 1, startedOnly: 0, startRefused: 0, unconfirmed: 0, notRequested: 0 } });
  // The stored runs are as they were written.
  assert.deepEqual(store.runs({ projectId }).map((x) => [x.runId, x.connectionId, x.status, x.usage]), [["RUN-standin", "CONN-standin", "completed", usage], ["RUN-unknown", "CONN-nowhere", "completed", usage], ["RUN-native", "CONN-forgotten", "completed", usage]]);
});

test("S2: a record without unclassified runs reads as it always did, and real with stand-in is mixed", () => {
  assert.deepEqual(summariseExecution([]), { classification: "none", real: 0, synthetic: 0, unresolved: 0, shown: { modelCalled: 0, startedOnly: 0, startRefused: 0, unconfirmed: 0, notRequested: 0 } });
  assert.equal(summariseExecution(["real", "real"]).classification, "real");
  assert.equal(summariseExecution(["synthetic"]).classification, "synthetic");
  assert.deepEqual(summariseExecution(["real", "synthetic", "synthetic"], ["requested-not-started"]), { classification: "mixed", real: 1, synthetic: 2, unresolved: 0, shown: { modelCalled: 0, startedOnly: 0, startRefused: 1, unconfirmed: 0, notRequested: 0 } });
  assert.equal(summariseExecution(["real", "unresolved"]).classification, "unresolved", "one run that cannot be told, and the whole is not called real");
  const none = { configured: [], requestedNotStarted: [], unconfirmed: [], startedOnly: [], modelCalled: [], usageReported: [] };
  assert.equal(recordNote(none), STANDIN_NOTE);
  assert.doesNotMatch(recordNote({ ...none, unresolved: ["RUN-x"] }), /^SYNTHETIC: a program of NEXUS's own stands in/);
});
