// Operational mode: a real owner sign-in in front of everything, over a real loopback server. All agents stay simulated.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openOwnerAuth, type OwnerAuth } from "../../src/auth/service.ts";
import { OPERATIONAL_ROOT } from "../../src/ui/confine.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { createUiServer, type UiServer } from "../../src/ui/server.ts";
import type { DemoEnv } from "../../src/ui/demo-env.ts";
import { buildSetupReport } from "../../src/setup/report.ts";
import { raw } from "./harness.ts";

const open: Array<{ env: DemoEnv; server: UiServer; auth: OwnerAuth; dir: string }> = [];
after(async () => {
  for (const o of open) { await o.server.close(); o.env.close(); o.auth.close(); rmSync(o.dir, { recursive: true, force: true }); }
});

const PASSWORD = "synthetic-owner-passphrase-1";
/** What these tests read from the answers, whichever route gave them. */
interface Result {
  token: string; stepUp: string; projectId: string; assignmentId: string; outcome: string; mode: string & { syntheticOwner: boolean }; gate: { ok: boolean };
  panels: { control: { approval: { binding: { requestId: string } } } };
}
type Json = { ok: boolean; result: Result; error?: { code: string; message: string; action?: string; target?: string | null; digest?: string } };

async function start() {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
  const auth = openOwnerAuth({ dir });
  const env = createOperationalEnv({ dir, auth, delayMs: 0 });
  const server = await createUiServer({ engine: env.engine, db: env.db, auth, port: 0, scheduler: env.scheduler, requireAccessKey: true,
    setup: () => buildSetupReport({ mode: "operational", nodeVersion: process.versions.node, git: null, browser: null, execution: null, backends: [], providers: [], auth: { registered: auth.registered(), credentialStore: null }, limits: null }) });
  open.push({ env, server, auth, dir });
  let session = "";
  const headers = (extra: Record<string, string> = {}) => ({ "content-type": "application/json", "x-nexus-ui-token": server.token, ...(session ? { "x-nexus-session": session } : {}), ...extra });
  const get = async (path: string, extra?: Record<string, string>) => { const r = await raw(server.port, "GET", path, { headers: headers(extra) }); return { ...r, body: r.json as Json }; };
  const post = async (route: string, body: unknown, extra?: Record<string, string>) => { const r = await raw(server.port, "POST", `/api/${route}`, { headers: headers(extra), body: JSON.stringify(body) }); return { status: r.status, body: r.json as Json }; };
  const register = async () => { const r = await post("auth/register", { password: PASSWORD }); assert.equal(r.status, 200); session = r.body.result.token; };
  // The password, given for what a refusal asked about: its action and target (checked here) and its digest.
  const stepUp = async (action: string, target: string | null, asked: { body: Json }) => {
    assert.deepEqual([asked.body.error?.action, asked.body.error?.target ?? null], [action, target]);
    const r = await post("auth/step-up", { password: PASSWORD, action, target, digest: asked.body.error?.digest });
    assert.equal(r.status, 200);
    return { "x-nexus-step-up": r.body.result.stepUp as string };
  };
  return { env, server, get, post, register, stepUp, signOut: () => { session = ""; } };
}

test("without signing in nothing is readable, and nothing but an emergency halt changeable, even with the launcher key", async () => {
  const s = await start();
  for (const path of ["/api/overview", "/api/config", "/api/preferences", "/api/setup", "/api/execution", "/api/export?project=x"]) assert.equal((await s.get(path)).status, 401, path);
  assert.equal((await s.post("halt", {})).status, 401);
  await s.register();
  const overview = await s.get("/api/overview");
  assert.equal(overview.status, 200);
  assert.equal(overview.body.result.mode.syntheticOwner, false);
  assert.equal(overview.body.result.gate.ok, true);
  assert.equal((await s.get("/api/setup")).body.result.mode, "operational");
  s.signOut();
  assert.equal((await s.get("/api/overview")).status, 401);
});

test("final approval needs the password again, and is recorded with the owner's real assurance", async () => {
  const s = await start();
  await s.register();
  const projectId = (await s.post("project-create", { name: "Operational check", requirements: "It greets the user." })).body.result.projectId as string;
  const assignmentId = (await s.post("assignments", { projectId, title: "Greeting", requirements: "greet(name) returns a greeting." })).body.result.assignmentId as string;
  assert.equal((await s.post("start", { projectId, assignmentId })).status, 200);
  const binding = async () => {
    await s.post("run", { projectId, assignmentId });
    const model = (await s.get(`/api/assignment?project=${projectId}&id=${assignmentId}`)).body.result;
    return model.panels.control.approval.binding as { requestId: string };
  };
  assert.equal((await s.post("decision", { ...(await binding()), verdict: "approve" })).status, 200);
  const acceptance = await binding();
  const first = await s.post("decision", { ...acceptance, verdict: "approve" });
  assert.equal(first.body.result.outcome, "awaiting_confirmation");
  const refused = await s.post("confirm", acceptance);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error!.code, "STEP_UP_REQUIRED");
  assert.equal(refused.body.error!.action, "approval.confirm");
  const done = await s.post("confirm", acceptance, await s.stepUp("approval.confirm", acceptance.requestId, refused));
  assert.equal(done.status, 200);
  const recorded = s.env.db.prepare("SELECT * FROM decision_log ORDER BY seq DESC LIMIT 1").get() as Record<string, unknown>;
  assert.match(JSON.stringify(recorded), /authenticated/);
  assert.doesNotMatch(JSON.stringify(recorded), /synthetic/);
});

test("NEXUS-15: within a signed-in session an ordinary action asks for no password; what cannot be taken back still does", async () => {
  const s = await start();
  await s.register();
  assert.equal((await s.post("halt", {})).status, 200);
  // Clearing a halt can be undone by halting again: the signed-in owner is not asked again.
  assert.equal((await s.post("clear-halt", {})).status, 200);
  const projectId = (await s.post("project-create", { name: "Export check" })).body.result.projectId as string;
  assert.equal((await s.post("project-pause", { projectId })).status, 200);
  assert.equal((await s.post("project-resume", { projectId })).status, 200);
  // An export leaves NEXUS: it keeps its own confirmation.
  const exporting = await s.get(`/api/export?project=${projectId}`);
  assert.equal(exporting.body.error!.code, "STEP_UP_REQUIRED");
  assert.equal((await s.get(`/api/export?project=${projectId}`, await s.stepUp("evidence.export", projectId, exporting))).status, 200);
  // Each is on the audit trail as allowed by the session.
  const audit = (await s.get("/api/auth/security")).body.result as unknown as { recent: Array<{ event: string; detail: string | null }> };
  assert.ok(audit.recent.some((r) => r.event === "step-up.use" && /halt\.clear.*signed-in session/.test(r.detail ?? "")));
  s.signOut();
  assert.equal((await s.post("clear-halt", {})).status, 401, "without a session nothing is allowed");
});

test("B-3: delegating and allowing escalated commands ask for the password; taking a delegation back does not", async () => {
  const s = await start();
  await s.register();
  for (const [route, body] of [["assignment-delegate", { projectId: "P", assignmentId: "A-1", on: true }], ["assignment-allow-escalated", { projectId: "P", assignmentId: "A-1", commands: [] }]] as const) {
    const refused = await s.post(route, body);
    assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.action], [403, "STEP_UP_REQUIRED", "delegation.grant"], route);
  }
  const revoke = await s.post("assignment-delegate", { projectId: "P", assignmentId: "A-1", on: false });
  assert.notEqual(revoke.body.error?.code, "STEP_UP_REQUIRED");
});
