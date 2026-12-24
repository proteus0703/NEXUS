// NEXUS-09 (R-B3, D9): a role set to a provider connection that could be charged runs only on the owner's recorded choice,
// and a changed connection is not that choice. SYNTHETIC: the connection's billing is scripted; nothing is charged.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer, type UiServer } from "../../src/ui/server.ts";
import type { Connection } from "../../src/capabilities/connection.ts";
import { cleanupScratch, raw, scratchDir } from "../ui/harness.ts";

const open: Array<{ env: DemoEnv; server: UiServer; dir: string }> = [];
after(async () => {
  for (const o of open) { await o.server.close(); await o.env.closeExecution(); o.env.close(); rmSync(o.dir, { recursive: true, force: true }); }
  await cleanupScratch();
});

const PROJECT = "P-consent";
async function start() {
  const dir = scratchDir();
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const service = env.providers!;
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: service, requireAccessKey: true });
  open.push({ env, server, dir });
  const root = env.execution!.createWorkspace(PROJECT);
  env.engine.registerProject({ id: PROJECT, name: "Consent", workspaceRoot: root, config: {} });
  /** The stand-in as if it were billed by `billing`; `more` changes its configuration. */
  const billed = (billing: Connection["billingAllowed"], more: Partial<Connection> = {}) => {
    const find = Object.getPrototypeOf(service).find.bind(service) as typeof service.find;
    service.find = (id) => { const found = find(id); return found && { ...found, connection: { ...found.connection, billingAllowed: billing, ...more } }; };
  };
  const post = async (route: string, body: unknown) => {
    const r = await raw(server.port, "POST", `/api/${route}`, { headers: { "content-type": "application/json", "x-nexus-ui-token": server.token }, body: JSON.stringify(body) });
    return { status: r.status, body: r.json as { error?: { message: string } } };
  };
  const why = () => service.blocker(PROJECT, "architect", "CONN-standin") ?? "";
  return { env, service, billed, post, why };
}

test("setting a role to a chargeable connection records the owner's choice; without it, or after a change, the role waits", async () => {
  const s = await start();
  s.billed(["api-key"]);
  s.service.setRole(PROJECT, "architect", "CONN-standin");
  assert.match(s.why(), /could be charged .*no decision of yours is recorded/, "a setting made without the choice permits nothing");

  assert.equal((await s.post("provider-role", { projectId: PROJECT, role: "architect", connectionId: "CONN-standin" })).status, 200);
  assert.doesNotMatch(s.why(), /could be charged/);

  s.billed(["api-key"], { model: "another-model" });
  assert.match(s.why(), /could be charged/, "the choice was of the connection as it was");

  s.billed(["api-key"]);
  s.service.setRole(PROJECT, "architect", null);
  s.service.setRole(PROJECT, "architect", "CONN-standin");
  assert.match(s.why(), /could be charged/, "taking the role away forgets the choice");
});

test("a local connection, and a subscription's allowance, ask for no charging decision", async () => {
  const s = await start();
  for (const billing of [["local"], ["subscription"]] as Connection["billingAllowed"][]) {
    s.billed(billing);
    s.service.setRole(PROJECT, "architect", "CONN-standin");
    assert.doesNotMatch(s.why(), /could be charged/, billing.join());
  }
});

test("a check of a chargeable connection runs only when the charge is accepted", async () => {
  const s = await start();
  s.billed(["api-key"]);
  const noted: unknown[] = [];
  const note = s.service.store.noteCheckCost.bind(s.service.store);
  s.service.store.noteCheckCost = (id, cost) => { noted.push([id, cost]); note(id, cost); };
  const refused = await s.post("provider-check", { id: "CONN-standin" });
  assert.notEqual(refused.status, 200);
  assert.match(refused.body.error!.message, /may be charged/);
  assert.deepEqual(noted, [], "nothing was started");
  assert.equal((await s.post("provider-check", { id: "CONN-standin", acceptCharges: true })).status, 200);
  // NEXUS-15C, F3: the stand-in says it is local, which this connection is not approved for: the check is ended at that report, as a run is.
  assert.equal(noted.length, 1, "the check was started, and what it cost, known or not, is noted against the connection's limit");
});
