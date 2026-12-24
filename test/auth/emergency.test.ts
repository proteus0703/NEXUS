// "Immediate emergency halt, never behind a password" (NEXUS-07): also for an owner whose session has ended or who is
// locked out. The launcher's key is still needed, the halt is all that can be done with it, and lifting it needs sign-in.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { closeRigs, operationalRig, PASSWORD, type Rig } from "./operational-rig.ts";
import { raw } from "../ui/harness.ts";
import { unzip } from "../export/helpers.ts";
import { buildEvidencePackage } from "../../src/export/package.ts";

afterEach(closeRigs);

/** Registered, with work to halt, and then signed out. */
async function signedOut(): Promise<Rig & { at: { projectId: string; assignmentId: string } }> {
  const r = await operationalRig();
  await r.signIn();
  const projectId = (await r.post("project-create", { name: "Running" })).body.result.projectId;
  const at = { projectId, assignmentId: (await r.post("assignments", { projectId, title: "Work", requirements: "greet(name) returns a greeting." })).body.result.assignmentId as string };
  await r.post("start", at);
  assert.equal((await r.post("auth/logout", {})).status, 200);
  assert.equal((await r.post("halt", {})).status, 401, "the ordinary halt still needs a session");
  return Object.assign(r, { at });
}
const stops = (r: Rig) => r.auth.auditLog().filter((row) => row.event === "halt.signed-out").length;

test("with the launcher's key and no session, work can be halted at once, and the record says it was not a signed-in owner", async () => {
  const r = await signedOut();
  const done = await r.post("emergency-halt", {});
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(r.env.engine.haltInfo()?.by, "halt-without-sign-in");
  assert.equal(r.env.engine.get(r.at.projectId, r.at.assignmentId)!.state, "HALTED");
  assert.equal(stops(r), 1);
  // Asking again stops nothing further and adds nothing to the record, however often it comes.
  for (let i = 0; i < 3; i++) assert.equal((await r.post("emergency-halt", {})).status, 200);
  assert.equal(stops(r), 1);
});

test("nothing else can be done with it: clearing the halt needs sign-in and the password", async () => {
  const r = await signedOut();
  await r.post("emergency-halt", {});
  assert.equal((await r.post("clear-halt", {})).status, 401);
  await r.signIn("auth/login");
  const refused = await r.post("clear-halt", {});
  assert.equal(refused.body.error?.code, "STEP_UP_REQUIRED");
  assert.match(refused.body.error!.summary!.join("\n"), /without signing in/);
  assert.equal((await r.post("clear-halt", {}, await r.confirmRefused(await r.post("clear-halt", {})))).status, 200);
  assert.equal(r.env.engine.haltInfo(), null);
});

test("it works while wrong passwords have sign-in locked", async () => {
  const r = await signedOut();
  for (let i = 0; i < 5; i++) await r.post("auth/login", { password: "synthetic-wrong-passphrase" });
  assert.equal((await r.post("auth/login", { password: PASSWORD })).status, 429);
  assert.equal((await r.post("emergency-halt", {})).status, 200);
  assert.ok(r.env.engine.haltInfo());
});

test("without the launcher's key, or from another origin, nothing is halted; no text of the caller's is kept", async () => {
  const r = await signedOut();
  const send = (headers: Record<string, string | undefined>, body = "{}", method = "POST") => {
    const all: Record<string, string> = { "content-type": "application/json", "x-nexus-ui-token": r.server.token };
    for (const [k, v] of Object.entries(headers)) if (v === undefined) delete all[k]; else all[k] = v;
    return raw(r.server.port, method, "/api/emergency-halt", { headers: all, body });
  };
  assert.equal((await send({ "x-nexus-ui-token": undefined })).status, 403);
  assert.equal((await send({ "x-nexus-ui-token": "0".repeat(64) })).status, 403);
  assert.equal((await send({ origin: "http://evil.test" })).status, 403);
  assert.equal((await send({ "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await send({ host: "evil.test" })).status, 403);
  assert.equal((await send({ "content-type": "text/plain" })).status, 415);
  assert.notEqual((await send({}, "", "GET")).status, 200);
  assert.equal(r.env.engine.haltInfo(), null);
  assert.equal((await send({}, JSON.stringify({ reason: "call this number" }))).status, 200);
  assert.doesNotMatch(r.env.engine.haltInfo()!.reason, /call this number/);
});

test("the grant behind it is accepted once, and by nothing that asks for a fresh confirmation", async () => {
  const r = await signedOut();
  const grant = r.auth.stopGrant(true);
  const principal = r.auth.authenticator.authenticate(grant) as { id: string; stepUp: unknown };
  assert.deepEqual([principal.id, principal.stepUp], ["halt-without-sign-in", null]);
  assert.equal(r.auth.authenticator.authenticate(grant), null);
});

test("that grant says it rests on the launcher's key alone, and halting is all it does wherever it arrives", async () => {
  const r = await signedOut();
  const grant = () => r.auth.stopGrant(false);
  assert.equal((r.auth.authenticator.authenticate(grant()) as { assurance: string }).assurance, "launcher-key");
  for (const use of [
    () => r.env.engine.pause(grant(), r.at.projectId, r.at.assignmentId),
    () => r.env.engine.pauseAll(grant()),
    () => r.env.engine.haltProject(grant(), r.at.projectId, "other"),
    () => r.env.engine.clearHalt(grant()),
    () => r.env.engine.approvals.submitDecision(grant(), {}),
  ]) assert.throws(use, { code: "PRINCIPAL_NOT_PERMITTED" });
  assert.equal(r.env.engine.haltInfo(), null);
  r.env.engine.halt(grant(), "still works");
  assert.ok(r.env.engine.haltInfo());
});

test("an evidence package does not show a halt given without signing in as the owner's act", async () => {
  const r = await signedOut();
  await r.post("emergency-halt", {});
  await r.signIn("auth/login");
  assert.equal((await r.post("clear-halt", {}, await r.confirmRefused(await r.post("clear-halt", {})))).status, 200);
  const pack = buildEvidencePackage({ db: r.env.db, projectId: r.at.projectId });
  const model = JSON.parse(unzip(pack.bytes).get("evidence.json")!.toString("utf8")) as { assignments: Array<{ transitions: Array<{ event: string; by: string }> }> };
  const transitions = model.assignments[0]!.transitions;
  assert.equal(transitions.find((t) => t.event === "HALT")!.by, "halt given without signing in");
  assert.match(transitions.find((t) => t.event === "CLEAR_HALT")!.by, /^owner-\d+$/, "what the signed-in owner did keeps its label");
});
