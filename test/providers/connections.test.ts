// Approving a provider connection, checking it, and explaining why it is or is not ready. The provider is the SYNTHETIC
// program; the owner is a synthetic credential that proves nothing about a person.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { runAll } from "../../src/cleanup.ts";
import type { Connection } from "../../src/capabilities/connection.ts";
import { GATES } from "../../src/capabilities/connection.ts";
import type { Assurance } from "../../src/assignments.ts";
import { ProcessSupervisor } from "../../src/execution/process.ts";
import { ProviderConnections, type ConnectionsOptions } from "../../src/runner/connections.ts";
import { SYNTHETIC_ADAPTER, SYNTHETIC_MODEL, SYNTHETIC_RUNTIME, syntheticAdapter } from "../../src/runner/process-adapter.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { SYNTHETIC_AGENT, SYNTHETIC_OWNER, SYNTHETIC_OWNER_2, SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { connection, scripted } from "./kit.ts";

const NOW = "2026-12-19T12:00:00.000Z";
const NEXT_WEEK = "2026-12-26T12:00:00.000Z";
const stand = (patch: Partial<Connection> = {}): Connection => connection({
  adapterId: SYNTHETIC_ADAPTER, model: SYNTHETIC_MODEL, runtime: SYNTHETIC_RUNTIME, billingAllowed: ["local"],
  tools: ["list_files", "read_file", "write_file", "run_tests"], programs: "synthetic-fixtures", ...patch,
});

interface Rig { book: ProviderConnections; store: ProviderStore; supervisor: ProcessSupervisor; clock: { now: string } }
async function rig(body: (r: Rig) => Promise<void>, options: { scenario?: string; adapter?: ConnectionsOptions["adapter"] } = {}): Promise<void> {
  const t = tempDir("conn-");
  const supervisor = new ProcessSupervisor();
  const clock = { now: NOW };
  const store = new ProviderStore(join(t.dir, "providers.db"), () => clock.now);
  const book = new ProviderConnections({
    store, authenticator: new SyntheticAuthenticator(), now: () => clock.now,
    adapter: options.adapter ?? ((owner) => syntheticAdapter({
      supervisor, owner, folder: join(t.dir, "check"), timeoutMs: 30_000, ...(options.scenario === undefined ? {} : { scenario: options.scenario }),
    })),
  });
  try { await body({ book, store, supervisor, clock }); }
  finally { await runAll(() => supervisor.terminateAll(), () => store.close(), t.cleanup); }
}
const approve = (book: ProviderConnections, c: Connection, expiresAt = NEXT_WEEK) => {
  const asked = book.requestApproval(SYNTHETIC_OWNER, c, expiresAt);
  return book.confirmApproval(SYNTHETIC_OWNER, c, asked.token);
};
const failing = (book: ProviderConnections, c: Connection): string[] => book.readiness(c).gates.filter((g) => !g.passed).map((g) => g.id);
const code = (name: string) => (e: unknown) => (e as { code?: string }).code === name;

test("a check by the separate program and the owner's approval make exactly that configuration ready", async () => {
  await rig(async ({ book, store }) => {
    const c = stand();
    assert.deepEqual(failing(book, c), ["authentication", "model", "tool-mediation", "billing", "owner-approval"]);
    await book.check(c);
    assert.deepEqual(failing(book, c), ["owner-approval"]);
    const approvalId = approve(book, c).approvalId;
    const ready = book.readiness(c);
    assert.equal(ready.ready, true, ready.reason);
    assert.equal(store.approvals(c.id)[0]!.id, approvalId);
    assert.equal(book.facts(c).records!.basis, "observed");
    assert.equal(book.facts(c).authentication!.basis, "synthetic", "nothing was authenticated");

    const changed = stand({ tools: ["list_files", "read_file"] });
    assert.deepEqual(failing(book, changed), ["authentication", "model", "tool-mediation", "billing", "owner-approval"], "another configuration starts from nothing");
  });
});

test("approval takes the owner twice, for the same configuration, and every refusal is recorded", async () => {
  await rig(async ({ book, store }) => {
    const c = stand();
    for (const who of [undefined, "guess", SYNTHETIC_AGENT]) {
      assert.throws(() => book.requestApproval(who, c, NEXT_WEEK), code(who === SYNTHETIC_AGENT ? "PRINCIPAL_NOT_PERMITTED" : "UNAUTHENTICATED"));
    }
    const asked = book.requestApproval(SYNTHETIC_OWNER, c, NEXT_WEEK);
    assert.equal(book.readiness(c).gates.find((g) => g.id === "owner-approval")!.passed, false, "asking is not approving");
    assert.throws(() => book.confirmApproval(SYNTHETIC_OWNER_2, c, asked.token), code("CONFIRMATION_INVALID"), "another owner cannot confirm it");
    assert.throws(() => book.confirmApproval(SYNTHETIC_OWNER, stand({ runtime: "synthetic-2" }), asked.token), code("CONFIRMATION_INVALID"));
    assert.throws(() => book.confirmApproval(SYNTHETIC_OWNER, c, "not-the-token"), code("CONFIRMATION_INVALID"));
    book.confirmApproval(SYNTHETIC_OWNER, c, asked.token);
    assert.throws(() => book.confirmApproval(SYNTHETIC_OWNER, c, asked.token), code("CONFIRMATION_INVALID"), "once");
    assert.deepEqual(store.decisions(c.id).map((d) => `${d.action} ${d.outcome} ${d.code}`), [
      "request-approval rejected UNAUTHENTICATED", "request-approval rejected UNAUTHENTICATED", "request-approval rejected PRINCIPAL_NOT_PERMITTED",
      "request-approval accepted ", "confirm-approval rejected CONFIRMATION_INVALID", "confirm-approval rejected CONFIRMATION_INVALID",
      "confirm-approval rejected CONFIRMATION_INVALID", "confirm-approval accepted ", "confirm-approval rejected CONFIRMATION_INVALID",
    ]);
  });
});

test("an approval runs out, is bounded, and can be taken back", async () => {
  await rig(async ({ book, clock }) => {
    const c = stand();
    for (const bad of [NOW, "2026-12-18T00:00:00.000Z", "2027-03-01T00:00:00.000Z", "next week"]) {
      assert.throws(() => book.requestApproval(SYNTHETIC_OWNER, c, bad), code("INVALID_INPUT"), bad);
    }
    const asked = book.requestApproval(SYNTHETIC_OWNER, c, NEXT_WEEK);
    clock.now = "2026-12-19T12:06:00.000Z";
    assert.throws(() => book.confirmApproval(SYNTHETIC_OWNER, c, asked.token), code("CONFIRMATION_INVALID"), "a confirmation does not wait for ever");

    const { approvalId } = approve(book, c);
    await book.check(c);
    assert.equal(book.readiness(c).ready, true);
    clock.now = NEXT_WEEK;
    assert.deepEqual(failing(book, c), ["owner-approval"]);
    clock.now = NOW;
    assert.throws(() => book.revoke("guess", c, approvalId, "x"), code("UNAUTHENTICATED"));
    book.revoke(SYNTHETIC_OWNER, c, approvalId, "not wanted");
    assert.deepEqual(failing(book, c), ["owner-approval"]);
  });
});

test("a live connection can be neither checked nor approved, and nothing is started for it", async () => {
  for (const [transport, adapterTransport] of [["live", "live"], ["live", "synthetic"], ["synthetic", "live"]] as const) {
    const adapter = scripted([], adapterTransport, SYNTHETIC_ADAPTER);
    await rig(async ({ book }) => {
      const live = stand({ transport, programs: "none", tools: ["read_file"] });
      await assert.rejects(book.check(live), code("LIVE_NOT_AUTHORISED"), `${transport} connection, ${adapterTransport} adapter`);
      assert.equal(adapter.starts, 0);
      if (transport === "live") {
        assert.throws(() => approve(book, live), code("LIVE_NOT_AUTHORISED"));
        assert.ok(failing(book, live).includes("live-authorisation"));
      }
    }, { adapter: () => adapter });
  }
});

for (const [scenario, gate] of [["other-model", "model"], ["api-billing", "billing"], ["foreign", "tool-mediation"], ["unannounced", "tool-mediation"], ["crash-at-start", "authentication"]] as const) {
  test(`a check that finds something wrong (${scenario}) leaves the ${gate} gate failed`, async () => {
    await rig(async ({ book, supervisor }) => {
      const c = stand();
      await book.check(c);
      approve(book, c);
      assert.ok(failing(book, c).includes(gate), failing(book, c).join(", "));
      assert.equal(supervisor.list().length, 0);
    }, { scenario });
  });
}

test("the explanation says, gate by gate, what is missing and who can do something about it", async () => {
  await rig(async ({ book }) => {
    const before = book.explain(stand());
    assert.equal(before.ready, false);
    assert.deepEqual(before.steps.map((s) => s.gate), [...GATES]);
    const by = Object.fromEntries(before.steps.map((s) => [s.gate, s]));
    assert.equal(by["owner-approval"]!.who, "owner");
    assert.match(by["owner-approval"]!.next!, /give your consent/i);
    assert.equal(by.model!.who, "nexus");
    assert.equal(by.records!.next, null, "a passed gate asks for nothing");
    assert.ok(before.steps.every((s) => s.title.length > 0 && s.detail.length > 0));

    const live = book.explain(stand({ transport: "live", programs: "none", tools: ["read_file"] }));
    const authorised = live.steps.find((s) => s.gate === "live-authorisation")!;
    // NEXUS-15: a live connection that runs no programs waits for the owner's consent, and says how to give it.
    assert.equal(authorised.who, "owner");
    assert.match(authorised.next!, /Give your consent.*take it back/i);
    assert.doesNotMatch(JSON.stringify(live), /ready to use|activate/i);
  });
});

test("a check runs the program as configured, its reasoning setting included", async () => {
  const asked: Array<string | undefined> = [];
  const real = scripted([]);
  await rig(async ({ book }) => {
    await book.check(stand({ effort: "high" }));
    await book.check(stand());
    assert.deepEqual(asked, ["high", undefined]);
  }, { adapter: () => ({ id: SYNTHETIC_ADAPTER, transport: "synthetic", start: (request, tools) => { asked.push(request.effort); return real.start(request, tools); } }) });
});

test("only the synthetic test owner approves without a password, whatever other kinds of sign-in there are", async () => {
  const t = tempDir("conn-assure-");
  const store = new ProviderStore(join(t.dir, "providers.db"), () => NOW);
  // A kind of sign-in this code has not heard of, as a later layer might add for a grant that may only halt.
  const authenticator = { authenticate: () => ({ kind: "owner" as const, id: "owner", assurance: "stop-only" as Assurance }) };
  const book = new ProviderConnections({ store, authenticator, now: () => NOW, adapter: () => scripted([]) });
  try {
    const c = stand();
    const asked = book.requestApproval("grant", c, NEXT_WEEK);
    assert.throws(() => book.confirmApproval("grant", c, asked.token), code("STEP_UP_REQUIRED"));
    assert.equal(store.approvals(c.id).length, 0);
  } finally { store.close(); t.cleanup(); }
});

test("a signed-in owner gives the password again to approve a connection; a session or a stop-only grant is not enough", async () => {
  let given: string | null = null;
  const t = tempDir("conn-step-");
  const store = new ProviderStore(join(t.dir, "providers.db"), () => NOW);
  // The shape the sign-in layer gives for a signed-in owner: authenticated, with what the password was just given for.
  const authenticator = { authenticate: () => { const p = { kind: "owner" as const, id: "owner", assurance: "authenticated" as const, stepUp: given }; return p; } };
  const book = new ProviderConnections({ store, authenticator, now: () => NOW, adapter: () => scripted([]) });
  try {
    const c = stand();
    const asked = book.requestApproval("session", c, NEXT_WEEK);
    for (const wrong of [null, "limits.change"]) {
      given = wrong;
      assert.throws(() => book.confirmApproval("session", c, asked.token), code("STEP_UP_REQUIRED"));
    }
    assert.equal(store.approvals(c.id).length, 0);
    assert.deepEqual(store.decisions(c.id).filter((d) => d.outcome === "rejected").map((d) => d.code), ["STEP_UP_REQUIRED", "STEP_UP_REQUIRED"]);
    given = "connection.change";
    const { approvalId } = book.confirmApproval("session", c, asked.token);
    // Taking an approval back only narrows what can happen, so it asks for nothing more.
    given = null;
    book.revoke("session", c, approvalId, "no longer wanted");
    assert.equal(store.activeApproval(c.id, asked.configuration, NOW), undefined);
  } finally { store.close(); t.cleanup(); }
});

test("the grant that may only halt neither asks for an approval nor takes one back", async () => {
  const t = tempDir("conn-halt-");
  const store = new ProviderStore(join(t.dir, "providers.db"), () => NOW);
  const authenticator = { authenticate: () => ({ kind: "owner" as const, id: "halt-without-sign-in", assurance: "launcher-key" as Assurance }) };
  const book = new ProviderConnections({ store, authenticator, now: () => NOW, adapter: () => scripted([]) });
  try {
    assert.throws(() => book.requestApproval("grant", stand(), NEXT_WEEK), code("PRINCIPAL_NOT_PERMITTED"));
    assert.throws(() => book.revoke("grant", stand(), "APR-none", "why"), code("PRINCIPAL_NOT_PERMITTED"));
  } finally { store.close(); t.cleanup(); }
});
