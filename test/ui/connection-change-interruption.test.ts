// A change of an existing provider connection (edit, removal, consent taken back, program location) that is cut off or has a write fail, at every
// persistent operation in turn. What was consented or asked for the old configuration is never left usable for the new one. SYNTHETIC: a
// demonstration's owner and stand-ins; no vendor program is started and no model is called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { OPERATIONAL_ROOT } from "../../src/ui/confine.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { PASSWORD } from "../auth/operational-rig.ts";
import { STANDARD_DISCLOSURE, standardDisclosureDigest } from "../../src/standard/disclosure.ts";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

const realRun = StatementSync.prototype.run;
const realExec = DatabaseSync.prototype.exec;
let armed: { at: number; when: "before" | "after"; dies: boolean } | null = null;
let seen = 0;
let dead = false;
function point<T>(write: () => T): T {
  if (dead) throw new Error("injected: the process is gone");
  if (!armed) return write();
  seen += 1;
  if (seen !== armed.at) return write();
  const { when, dies } = armed;
  if (when === "after") write();
  if (dies) dead = true;
  throw new Error("injected: a persistent write failed");
}
StatementSync.prototype.run = function (this: StatementSync, ...args: unknown[]) { return point(() => Reflect.apply(realRun, this, args)); } as typeof realRun;
DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) { return sql === "COMMIT" ? point(() => realExec.call(this, sql)) : realExec.call(this, sql); };
const disarm = (): void => { armed = null; dead = false; };

const dir = scratchDir();
mkdirSync(OPERATIONAL_ROOT, { recursive: true });
// A real program's consent is a signed-in owner's to give: that case runs in an operational installation of its own.
const installation = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
let registered = false;
let close = async (): Promise<void> => {};
after(async () => { disarm(); StatementSync.prototype.run = realRun; DatabaseSync.prototype.exec = realExec; await close(); rmSync(dir, { recursive: true, force: true }); rmSync(installation, { recursive: true, force: true }); await cleanupScratch(); });

async function start() {
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  close = async () => { await server.close(); await env.closeExecution(); env.close(); close = async () => {}; };
  const post = async (route: string, body: unknown) => {
    const r = await raw(server.port, "POST", `/api/${route}`, { headers: { "content-type": "application/json", "x-nexus-ui-token": server.token }, body: JSON.stringify(body) });
    return { status: r.status, body: r.json as { result: Record<string, unknown>; error?: { message: string } } };
  };
  const done = async (route: string, body: unknown) => {
    const r = await post(route, body);
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body)}`);
    return r.body.result;
  };
  const service = env.providers!;
  const project = async (name: string): Promise<string> => (await done("project-create", { name, requirements: "greet(name) returns a greeting.", workspace: "new" })).projectId as string;
  const asked = (id: string) => env.engine.stopGeneration(id);
  const consented = (id: string) => service.store.approvals(id).some((x) => !x.revoked);
  const saved = (id: string) => service.store.savedConnection(id)?.connection ?? null;
  return { env, service, post, done, project, asked, consented, saved };
}
type World = Awaited<ReturnType<typeof start>>;

async function startOperational(): Promise<World> {
  const auth = openOwnerAuth({ dir: installation, kdf: { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 }, confirmEvery: true });
  const env = createOperationalEnv({ dir: installation, auth, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, auth, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  close = async () => { await server.close(); await env.closeExecution(); env.close(); auth.close(); close = async () => {}; };
  let session = "";
  const send = async (route: string, body: unknown, extra: Record<string, string> = {}) => {
    const r = await raw(server.port, "POST", `/api/${route}`, { headers: { "content-type": "application/json", "x-nexus-ui-token": server.token, ...(session ? { "x-nexus-session": session } : {}), ...extra }, body: JSON.stringify(body) });
    return { status: r.status, body: r.json as { result: Record<string, unknown>; error?: { message: string; code?: string; action?: string; target?: string | null; digest?: string } } };
  };
  session = (await send(registered ? "auth/login" : "auth/register", { password: PASSWORD })).body.result.token as string;
  registered = true;
  // The password is given with nothing armed: what is interrupted is the change itself.
  const post = async (route: string, body: unknown) => {
    const held = armed;
    armed = null;
    const first = await send(route, body);
    if (first.body.error?.code !== "STEP_UP_REQUIRED") { armed = held; return first; }
    const { action, target, digest } = first.body.error;
    const extra = { "x-nexus-step-up": (await send("auth/step-up", { password: PASSWORD, action, target, digest })).body.result.stepUp as string };
    armed = held;
    return send(route, body, extra);
  };
  const done = async (route: string, body: unknown) => {
    const r = await post(route, body);
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body)}`);
    return r.body.result;
  };
  const service = env.providers!;
  const project = async (name: string): Promise<string> => (await done("project-create", { name, requirements: "greet(name) returns a greeting.", workspace: "new" })).projectId as string;
  const asked = (id: string) => env.engine.stopGeneration(id);
  const consented = (id: string) => service.store.approvals(id).some((x) => !x.revoked);
  const saved = (id: string) => service.store.savedConnection(id)?.connection ?? null;
  return { env, service, post, done, project, asked, consented, saved };
}

/** A connection of the owner's on a project's three roles, consented to; another project on a connection of its own. */
async function pair(w: World, name: string, providerId: string, modelId: string) {
  const projectId = await w.project(name);
  // A vendor's program is set up from a role's own panel, with the permissions NEXUS gives it; the stand-in as a connection of the owner's.
  const id = providerId !== "nexus-standin"
    ? (await w.done("provider-role-configure", { projectId, role: "architect", providerId, modelId, acceptCharges: true })).connectionId as string
    : (await w.done("provider-connection-save", { name, providerId, modelId, tools: ["list_files", "read_file"] })).id as string;
  for (const role of ["architect", "implementer", "reviewer"]) await w.done("provider-role", { projectId, role, connectionId: id });
  if (providerId === "nexus-standin") await w.done("provider-check", { id });
  await w.done("provider-consent", { id, days: 7, runs: 5, acknowledgement: { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase } });
  assert.ok(w.consented(id), "consented before");
  return { projectId, id };
}

interface Operation {
  providerId: string; modelId: string;
  change(w: World, id: string, name: string): { route: string; body: Record<string, unknown> };
  /** Whether what the consent was given for is there any more. */
  applied(w: World, id: string): boolean;
}

async function everyPoint(label: string, dies: boolean, op: Operation, open: () => Promise<World> = start): Promise<void> {
  disarm();
  await close();
  let w = await open();
  // A project the change does not touch. A location is one setting for every connection to its provider, and an operational installation has no
  // second program here: that case watches a project with no connection, and what was asked for it.
  const other = op.providerId === "claude-code" ? { projectId: await w.project(`${label}-other`), id: null } : await pair(w, `${label}-other`, "nexus-standin", "synthetic-model-2");
  let n = 0;
  for (const when of ["before", "after"] as const) {
    for (let at = 1; ; at += 1) {
      const name = `${label}-${(n += 1)}`;
      // A location is one setting for every connection to its provider: those of earlier points are removed, so that every point interrupts the same
      // change. Left in place, each would add writes to it and the last point would never be reached.
      for (const o of w.service.all().filter((x) => x.connection.adapterId === "claude-code")) await w.done("provider-connection-remove", { id: o.connection.id });
      if (w.service.programLocation("claude-code") !== null) await w.done("provider-program-location", { providerId: "claude-code", path: "" });
      const { projectId, id } = await pair(w, name, op.providerId, op.modelId);
      const change = op.change(w, id, name);
      const [was, untouched] = [w.asked(projectId), w.asked(other.projectId)];
      assert.ok(at <= 100, `${label}: the change makes a bounded number of writes`);
      armed = { at, when, dies };
      seen = 0;
      const first = await w.post(change.route, change.body);
      const hit = seen >= at;
      disarm();
      if (dies) { await close(); w = await open(); }
      const where = `${label}, ${when} write ${at}`;
      const ended = w.asked(projectId) !== was;
      if (op.applied(w, id)) {
        assert.equal(w.consented(id), false, `${where}: the change is kept, so the consent given before it is not`);
        assert.ok(ended, `${where}: the change is kept, so what was asked before it is ended`);
      } else if (!w.consented(id)) assert.ok(ended, `${where}: consent is gone, so what was asked is ended`);
      if (other.id !== null) assert.ok(w.consented(other.id), `${where}: another connection keeps its consent`);
      assert.equal(w.asked(other.projectId), untouched, `${where}: another project is untouched`);
      if (!hit) { assert.equal(first.status, 200, `${where}: ${JSON.stringify(first.body)}`); assert.ok(op.applied(w, id), where); break; }
    }
  }
  await close();
}

const operations: Record<string, Operation> = {
  "a material edit": {
    providerId: "nexus-standin", modelId: "synthetic-model-2",
    change: (_w, id, name) => ({ route: "provider-connection-save", body: { id, name, providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["list_files", "read_file"] } }),
    applied: (w, id) => w.saved(id)?.model === "synthetic-model-1",
  },
  "a removal": {
    providerId: "nexus-standin", modelId: "synthetic-model-2",
    change: (_w, id) => ({ route: "provider-connection-remove", body: { id } }),
    applied: (w, id) => !w.service.store.savedConnections().some((c) => c.connection.id === id),
  },
  "consent taken back": {
    providerId: "nexus-standin", modelId: "synthetic-model-2",
    change: (_w, id) => ({ route: "provider-consent-withdraw", body: { id } }),
    applied: (w, id) => !w.consented(id),
  },
  "a program location": {
    providerId: "claude-code", modelId: "sonnet",
    change: (_w, _id, name) => {
      const file = join(dir, name, "claude.exe");
      rmSync(join(dir, name), { recursive: true, force: true });
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(file, "MZ: not a program; it is named and never run");
      return { route: "provider-program-location", body: { providerId: "claude-code", path: file } };
    },
    applied: (w) => w.service.programLocation("claude-code") !== null,
  },
};

for (const [label, op] of Object.entries(operations)) {
  test(`${label}, cut off at any write and restarted, leaves no old consent or request usable for the new configuration`, async () => { await everyPoint(`Crash ${label}`, true, op, label === "a program location" ? startOperational : start); });
  test(`${label}, with a write that fails while NEXUS goes on, leaves no old consent or request usable for the new configuration`, async () => { await everyPoint(`Fault ${label}`, false, op, label === "a program location" ? startOperational : start); });
}
