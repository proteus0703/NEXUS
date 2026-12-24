// A connection is ready only when every gate passes. Unknown is never ready; authentication or a model alone is never ready.
import { test } from "node:test";
import assert from "node:assert/strict";
import { configurationDigest, connectionReadiness, GATES, type ConnectionFacts, type GateId } from "../../src/capabilities/connection.ts";
import { backend, connection, facts, NOW } from "./kit.ts";

const c = connection();
const failing = (f: ConnectionFacts, conn = c): GateId[] => connectionReadiness(conn, f).gates.filter((g) => !g.passed).map((g) => g.id);
const nothing: ConnectionFacts = { backends: [], now: NOW };

test("with every gate satisfied a synthetic connection is ready", () => {
  const r = connectionReadiness(c, facts(c));
  assert.deepEqual(failing(facts(c)), []);
  assert.equal(r.ready, true);
  assert.equal(r.status, "Ready");
  assert.deepEqual(r.gates.map((g) => g.id), [...GATES]);
});

test("nothing known means not ready, and every gate that needs evidence says so", () => {
  const r = connectionReadiness(c, nothing);
  assert.equal(r.ready, false);
  assert.equal(r.status, "Configuration required");
  assert.deepEqual(failing(nothing), ["authentication", "model", "tool-mediation", "billing", "records", "owner-approval"]);
});

test("authentication alone, or a model alone, is never ready", () => {
  const all = facts(c);
  const auth = connectionReadiness(c, { ...nothing, authentication: all.authentication });
  assert.equal(auth.ready, false);
  assert.equal(auth.status, "Connected");
  assert.equal(connectionReadiness(c, { ...nothing, model: all.model }).ready, false);
  assert.equal(connectionReadiness(c, { ...nothing, authentication: all.authentication, model: all.model }).ready, false);
});

test("removing any one piece of evidence makes the connection not ready, naming that gate", () => {
  const without: Array<[keyof ConnectionFacts, GateId]> = [
    ["authentication", "authentication"], ["model", "model"], ["toolMediation", "tool-mediation"], ["billing", "billing"],
    ["records", "records"], ["approval", "owner-approval"],
  ];
  for (const [key, gate] of without) {
    const f = facts(c);
    delete f[key];
    assert.deepEqual(failing(f), [gate], key);
    assert.equal(connectionReadiness(c, f).ready, false, key);
  }
});

test("a failed check, or evidence that was only declared or documented, does not pass", () => {
  for (const patch of [{ result: "failed" as const }, { basis: "declared" as const }, { basis: "documented" as const }]) {
    for (const [key, gate] of [["authentication", "authentication"], ["toolMediation", "tool-mediation"], ["records", "records"]] as const) {
      const f = facts(c);
      assert.deepEqual(failing({ ...f, [key]: { ...f[key]!, ...patch } }), [gate], `${key} ${JSON.stringify(patch)}`);
    }
  }
});

test("evidence about another model does not pass the model gate", () => {
  const f = facts(c);
  assert.deepEqual(failing({ ...f, model: { ...f.model!, model: "claude-opus-5-5" } }), ["model"]);
});

test("billing must be known and allowed: unknown, API key and paid usage credits are refused", () => {
  for (const source of ["unknown", "api-key", "usage-credits", "cloud-provider", "local"] as const) {
    const f = facts(c);
    assert.deepEqual(failing({ ...f, billing: { ...f.billing!, source } }), ["billing"], source);
  }
  const never = connection({ billingAllowed: ["unknown"] });
  const f = facts(never);
  assert.deepEqual(failing({ ...f, billing: { ...f.billing!, source: "unknown" } }, never), ["billing"], "unknown cannot be allow-listed");
});

test("owner approval covers exactly one configuration, expires, and comes from the owner", () => {
  const f = facts(c);
  for (const changed of [connection({ model: "claude-opus-5-5" }), connection({ tools: [...c.tools, "delete_file"] }), connection({ runtime: "2.1.999" }), connection({ billingAllowed: ["subscription", "api-key"] })]) {
    assert.notEqual(configurationDigest(changed), configurationDigest(c));
    assert.ok(failing(f, changed).includes("owner-approval"), JSON.stringify(changed));
  }
  assert.deepEqual(failing({ ...f, approval: { ...f.approval!, expiresAt: "2026-12-19T11:59:59.000Z" } }), ["owner-approval"], "expired");
  assert.deepEqual(failing({ ...f, approval: { ...f.approval!, expiresAt: "whenever" } }), ["owner-approval"], "unreadable expiry");
  assert.deepEqual(failing({ ...f, approval: { ...f.approval!, by: "architect" as "owner" } }), ["owner-approval"]);
});

test("a connection that runs no programs cannot include a tool that runs them", () => {
  for (const tool of ["run_tests", "run_script"] as const) {
    const bad = connection({ tools: ["read_file", tool] });
    assert.deepEqual(failing(facts(bad), bad), ["isolation"], tool);
  }
});

test("running programs needs a ready, verified backend whose operating system enforces the boundary", () => {
  const p = connection({ programs: "isolated", isolationBackend: "wsl2-distro", tools: ["read_file", "run_tests"] });
  const f = (over = {}) => facts(p, { backends: [backend(over)] });
  assert.equal(connectionReadiness(p, f()).ready, true);
  assert.deepEqual(failing(facts(p), p), ["isolation", "network"], "no report for the backend");
  assert.deepEqual(failing(f({ state: "approval-required" }), p), ["isolation", "network"]);
  assert.deepEqual(failing(f({ state: "designed" }), p), ["isolation", "network"]);
  assert.deepEqual(failing(f({ verified: false }), p), ["isolation", "network"]);
  const enforces = backend().enforces;
  for (const g of ["filesystem", "memory", "processes", "cleanup"] as const) {
    assert.deepEqual(failing(f({ enforces: { ...enforces, [g]: "application" } }), p), ["isolation"], g);
  }
  for (const g of ["duration", "output"] as const) assert.deepEqual(failing(f({ enforces: { ...enforces, [g]: "none" } }), p), ["isolation"], g);
  assert.deepEqual(failing(f({ enforces: { ...enforces, network: "application" } }), p), ["network"]);
});

test("where the provider's own traffic may go must be declared", () => {
  const open = connection({ providerEgress: "undeclared" });
  assert.deepEqual(failing(facts(open), open), ["network"]);
});

test("a live connection is not ready without the owner's consent, however complete its evidence", () => {
  const live = connection({ transport: "live", adapterId: "claude-code" });
  const observed = (f: ConnectionFacts): ConnectionFacts => ({
    ...f, authentication: { ...f.authentication!, basis: "observed" }, model: { ...f.model!, basis: "observed" },
    toolMediation: { ...f.toolMediation!, basis: "observed" }, billing: { ...f.billing!, basis: "observed" }, records: { ...f.records!, basis: "observed" },
  });
  const r = connectionReadiness(live, observed(facts(live)));
  assert.equal(r.ready, false);
  assert.equal(r.status, "Restricted");
  assert.deepEqual(r.gates.filter((g) => !g.passed).map((g) => g.id), ["live-authorisation"]);
  assert.match(r.reason, /needs your consent to run/i);
});

test("synthetic evidence says nothing about a live connection: it is checked by the start of its own runs, and waits only for the owner's consent (NEXUS-15)", () => {
  const live = connection({ transport: "live", adapterId: "claude-code" });
  // NEXUS-15C, F6: NEXUS's own record is a local check that no run stands in for. It holds a live connection back like any other.
  assert.deepEqual(failing(facts(live), live), ["records", "live-authorisation"], "a record that was only checked by a stand-in does not count for a live connection");
  assert.deepEqual(failing({ ...facts(live), records: undefined }, live), ["records", "live-authorisation"], "nor does no check at all");
  const kept = { ...facts(live), records: { result: "passed" as const, basis: "observed" as const, detail: "an entry was written and read back" } };
  assert.deepEqual(failing(kept, live), ["live-authorisation"]);
  assert.match(connectionReadiness(live, kept).gates.find((g) => g.id === "model")!.detail, /unverified: checked when a run starts|last look|last run/);
});

// NEXUS-07: the stand-in provider runs the stand-in project's tests. No operating system confines them, so only a
// synthetic connection may say so, and the gate says what it rests on.
test("a synthetic connection may run programs of its own stand-in project, and says that only NEXUS confines them", () => {
  const stand = connection({ programs: "synthetic-fixtures", tools: ["list_files", "read_file", "write_file", "run_tests"] });
  const r = connectionReadiness(stand, facts(stand));
  assert.equal(r.ready, true, r.reason);
  for (const id of ["isolation", "network"] as const) {
    assert.match(r.gates.find((g) => g.id === id)!.detail, /application.*not by the operating system.*synthetic/, id);
    assert.match(r.gates.find((g) => g.id === id)!.detail, /^reading files and the network /, `${id}: writing and the caps are held on Windows`);
  }
});

test("a live connection can never rest on that", () => {
  const live = connection({ transport: "live", programs: "synthetic-fixtures", tools: ["read_file"] });
  const observed = facts(live, { backends: [backend()] });
  for (const e of [observed.authentication, observed.model, observed.toolMediation, observed.billing, observed.records]) e!.basis = "observed";
  assert.deepEqual(failing(observed, live), ["isolation", "network", "live-authorisation"]);
});
