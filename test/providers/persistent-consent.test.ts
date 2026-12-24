// Consent lasts until it is taken back or the connection changes. One given earlier with an end or a number of runs keeps both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { UNTIL_REVOKED, stillRuns, type Connection } from "../../src/capabilities/connection.ts";
import { LiveAdmissions, type Admission } from "../../src/providers/admission.ts";

const c = { id: "C", adapterId: "ollama", transport: "live", execution: "nexus", programs: "none", model: "m", billingAllowed: ["local"] } as unknown as Connection;

function held(kept: Admission[] = [], now = "2027-01-01T00:00:00.000Z") {
  let clock = now;
  let stored: Admission[] = kept;
  const keep = { load: () => structuredClone(stored), save: (all: Admission[]) => { stored = structuredClone(all); } };
  return { make: () => new LiveAdmissions(() => clock, keep), later: (s: string) => { clock = s; }, stored: () => stored };
}

test("a new consent has no end and no number of runs, and survives a restart until it is taken back", () => {
  const h = held();
  h.make().grant(c, null, UNTIL_REVOKED, "owner");
  h.later("2037-01-01T00:00:00.000Z");
  const a = h.make();
  for (let i = 0; i < 600; i++) assert.notEqual(a.consume(c), null);
  assert.deepEqual([a.current(c)?.runsLeft, a.current(c)?.expiresAt], [null, UNTIL_REVOKED]);
  a.revoke(c.id);
  assert.equal(h.make().current(c), null);
});

test("a change of the connection ends it", () => {
  const a = held().make();
  a.grant(c, null, UNTIL_REVOKED, "owner");
  assert.equal(a.current({ ...c, model: "another" } as Connection), null);
});

test("what was given with limits keeps them: nothing becomes unlimited", () => {
  const given = held();
  given.make().grant(c, 1, "2027-01-02T00:00:00.000Z", "owner");
  const a = given.make();
  assert.notEqual(a.consume(c), null);
  assert.equal(a.consume(c), null, "used up stays used up");
  const dated = held();
  dated.make().grant(c, 5, "2027-01-02T00:00:00.000Z", "owner");
  dated.later("2027-01-03T00:00:00.000Z");
  assert.equal(dated.make().current(c), null, "ended stays ended");
});

test("a kept record that lacks an end or a count is not a consent", () => {
  const h = held();
  h.make().grant(c, null, UNTIL_REVOKED, "owner");
  const whole = h.stored()[0]!;
  for (const broken of [{ ...whole, expiresAt: undefined }, { ...whole, runsLeft: undefined }, { ...whole, expiresAt: "" }]) {
    assert.equal(held([broken as unknown as Admission]).make().current(c), null, JSON.stringify(broken));
  }
});

test("only the one marker means no end", () => {
  const now = "2027-01-01T00:00:00.000Z";
  assert.equal(stillRuns(UNTIL_REVOKED, now), true);
  for (const other of ["", "never", "2026-01-01T00:00:00.000Z"]) assert.equal(stillRuns(other, now), false, other);
});
