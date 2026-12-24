// A role change that is interrupted or has a write fail, at every persistent operation in turn. SYNTHETIC: a demonstration's owner and stand-ins;
// no vendor program is started and no model is called. The failure is injected in SQLite itself: each statement that writes and each commit is a
// point, failed once just before it happens and once just after.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { providerRole } from "../../src/runner/service.ts";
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
let close = async (): Promise<void> => {};
after(async () => { disarm(); StatementSync.prototype.run = realRun; DatabaseSync.prototype.exec = realExec; await close(); rmSync(dir, { recursive: true, force: true }); await cleanupScratch(); });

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
  const roleOf = (id: string) => providerRole(env.db, id, "architect");
  const asked = (id: string) => env.engine.stopGeneration(id);
  /** The connections of one project's Architect that can still be used, by the name NEXUS gave them. */
  const lineage = (name: string) => service.store.savedConnections().filter((c) => c.name.startsWith(`${name} - Architect`));
  const pending = () => env.db.prepare("SELECT count(*) n FROM meta WHERE key LIKE 'rolechange:%'").get()!.n;
  return { env, service, post, done, project, roleOf, asked, lineage, pending };
}
type World = Awaited<ReturnType<typeof start>>;

interface Scenario {
  /** Makes what is there before; returns the change to interrupt and what must hold of the result. */
  before(w: World, projectId: string, name: string): Promise<{ route: string; body: Record<string, unknown>; check(w: World): "original" | "replacement" }>;
}

/** Runs the change once for every point, both sides of it, and checks what a restart (or the next request) leaves. */
async function everyPoint(label: string, dies: boolean, scenario: Scenario): Promise<void> {
  disarm();
  await close();
  let w = await start();
  const unrelated = await w.project(`${label} unrelated`);
  const outcomes = new Set<string>();
  let n = 0;
  for (const when of ["before", "after"] as const) {
    for (let at = 1; ; at += 1) {
      const name = `${label}${(n += 1)}`;
      const projectId = await w.project(name);
      const change = await scenario.before(w, projectId, name);
      const [was, other] = [w.asked(projectId), w.asked(unrelated)];
      armed = { at, when, dies };
      seen = 0;
      const first = await w.post(change.route, change.body);
      const hit = seen >= at;
      disarm();
      if (dies) { await close(); w = await start(); }
      // Without a restart, the next change of any role completes or drops what was left.
      else if (hit) await w.done("provider-role", { projectId: unrelated, role: "reviewer", connectionId: null });
      const where = `${when} write ${at}`;
      assert.equal(w.pending(), 0, `${where}: nothing is left half done`);
      const outcome = change.check(w);
      outcomes.add(outcome);
      if (outcome === "replacement") assert.notEqual(w.asked(projectId), was, `${where}: what was asked under the old configuration is ended`);
      assert.equal(w.asked(unrelated), other, `${where}: another project is untouched`);
      if (!hit) { assert.equal(first.status, 200); assert.equal(outcome, "replacement"); break; }
      assert.notEqual(first.status, 200, where);
    }
  }
  assert.deepEqual([...outcomes].sort(), ["original", "replacement"], "both ways out were exercised");
  await close();
}

/** A role on a connection NEXUS made, with a total limit of 9 of which 2.5 is spent, consented to. */
const limited: Scenario = {
  async before(w, projectId, name) {
    const made = (await w.done("provider-role-configure", { projectId, role: "architect", providerId: "nexus-standin", modelId: "synthetic-model-2" })).connectionId as string;
    const saved = w.service.store.savedConnection(made)!;
    await w.done("provider-connection-save", { id: made, name: saved.name, providerId: "nexus-standin", modelId: saved.connection.model, tools: saved.connection.tools, limits: { maxTotalCostUsdEstimate: 9 } });
    const runId = `RUN-${name}`;
    w.service.store.beginRun({ runId, projectId, assignmentId: "A-1", sessionId: "S-1", role: "architect", step: "plan", connectionId: made, configuration: "c" });
    const usage = { reports: 1, inputTokens: 1, outputTokens: 1, costUsdEstimate: 2.5 };
    w.service.store.noteUsage(runId, usage);
    w.service.store.finishRun(runId, { status: "completed", code: "OK", reason: "", turns: 1, usage });
    await w.done("provider-check", { id: made });
    const a = await w.done("provider-approval-request", { id: made, days: 7 });
    await w.done("provider-approval-confirm", { id: made, configuration: a.configuration });
    return {
      route: "provider-role-configure", body: { projectId, role: "architect", providerId: "nexus-standin", modelId: "synthetic-model-1" },
      check(now) {
        const usable = now.lineage(name);
        assert.equal(usable.length, 1, `exactly one record holds the allowance: ${usable.map((c) => c.connection.id).join(", ")}`);
        const { connection } = usable[0]!;
        assert.equal(now.roleOf(projectId), connection.id, "and the role is on it");
        const consented = now.service.store.approvals(connection.id).some((x) => !x.revoked);
        if (connection.id === made) {
          assert.deepEqual([connection.limits, consented], [{ maxTotalCostUsdEstimate: 9 }, true], "the original is as it was");
          return "original";
        }
        assert.deepEqual([connection.model, connection.limits, consented], ["synthetic-model-1", { maxTotalCostUsdEstimate: 6.5 }, false]);
        return "replacement";
      },
    };
  },
};

test("a role change that stops at any write, then a restart: the original is as it was or the replacement is complete, never two allowances", async () => {
  await everyPoint("Crash", true, limited);
});

test("a write that fails while NEXUS goes on: the next change finishes or drops it", async () => {
  await everyPoint("Fault", false, limited);
});

test("a chargeable model: an interrupted change never leaves the role on it without the owner's recorded choice", async () => {
  await everyPoint("Charged", true, {
    async before(w, projectId, name) {
      const body = { projectId, role: "architect", providerId: "claude-code", acceptCharges: true };
      // No shipped model draws paid usage (a subscription is not that): one is listed as if it did, so that the recorded choice is written.
      const listed = w.service.catalogue.bind(w.service);
      w.service.catalogue = () => { const found = listed(); return { ...found, models: found.models.map((m) => (m.providerId === "claude-code" ? { ...m, billing: "usage-credits" as const } : m)) }; };
      const made = (await w.done("provider-role-configure", { ...body, modelId: "sonnet" })).connectionId as string;
      return {
        route: "provider-role-configure", body: { ...body, modelId: "opus" },
        check(now) {
          const usable = now.lineage(name);
          assert.equal(usable.length, 1);
          const id = usable[0]!.connection.id;
          assert.equal(now.roleOf(projectId), id);
          const choice = JSON.parse(now.env.db.prepare("SELECT value FROM meta WHERE key=?").get(`provider_chargeable:${projectId}:architect`)!.value as string) as { connectionId: string } | null;
          assert.equal(choice?.connectionId, id);
          return id === made ? "original" : "replacement";
        },
      };
    },
  });
});

test("assigning a saved connection by hand: the role never changes while what was asked for the old one stands", async () => {
  await everyPoint("Manual", true, {
    async before(w, projectId, name) {
      const save = async (suffix: string) => (await w.done("provider-connection-save", { name: `${name} ${suffix}`, providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["read_file"] })).id as string;
      const [one, two] = [await save("one"), await save("two")];
      await w.done("provider-role", { projectId, role: "architect", connectionId: one });
      return {
        route: "provider-role", body: { projectId, role: "architect", connectionId: two },
        check: (now) => { assert.ok([one, two].includes(now.roleOf(projectId)!)); return now.roleOf(projectId) === one ? "original" : "replacement"; },
      };
    },
  });
});
