// NXR-6: an export of a project with a standing consent, which has no end date, is made; and a failure NEXUS did not expect says where it
// happened without saying what it was working on. SYNTHETIC: no program is started and no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { buildEvidencePackage } from "../../src/export/package.ts";
import { recordNote, type ProviderRecords } from "../../src/runner/service.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { UNTIL_REVOKED } from "../../src/capabilities/connection.ts";
import { describeFailure } from "../../src/ui/diagnostics.ts";
import { SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { AGENTS, fixedClock } from "../../testkit/world.ts";
import { unzip } from "./helpers.ts";

test("a consent with no end is written as such, with a time zone as the page always gives one", () => {
  const db = openDb(":memory:");
  const engine = new Engine({ db, now: fixedClock(), authenticator: new SyntheticAuthenticator(), agents: [new SimulatedArchitect(AGENTS.architect), new SimulatedImplementer(AGENTS.implementer), new SimulatedReviewer(AGENTS.reviewer, {})] });
  engine.registerProject({ id: "P1", name: "P1", workspaceRoot: "C:/synthetic/P1" });
  engine.freezeRequirements("P1", [{ id: "R-1", text: "It greets." }]);
  const live = { configured: ["CONN-1"], requestedNotStarted: [], unconfirmed: [], startedOnly: [], modelCalled: [], usageReported: [] };
  const approval = { id: "APR-1", configuration: "sha256:x", by: "owner-1", assurance: "password", approvedAt: "2026-12-24T19:00:00.000Z", expiresAt: UNTIL_REVOKED, revoked: false };
  const records = { note: recordNote(live), live, roles: { architect: null, implementer: null, reviewer: "CONN-1" }, connections: [{ id: "CONN-1", name: "c", configuration: "sha256:x", values: {}, approvals: [approval], decisions: [] }], runs: [], usage: { runs: 0, reports: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: null } } as unknown as ProviderRecords;
  const made = buildEvidencePackage({ db, projectId: "P1", timeZone: "Europe/Skopje", providerSource: { records: () => records } });
  const html = unzip(made.bytes).get("report.html")!.toString("utf8");
  assert.match(html, /until taken back/);
  assert.match(html, /2026-12-24 20:00:00/, "a date is still shown in the zone too");
});

test("an unexpected failure is described by its kind and its place in NEXUS, never by its message", () => {
  const secret = "C:\\Users\\someone\\secret-token-value";
  let caught: unknown;
  try { new Intl.DateTimeFormat("en-GB", { timeZone: "UTC" }).format(new Date(secret)); } catch (e) { caught = e; }
  (caught as Error).stack = `RangeError: ${secret}\n    at clock (file:///C:/Users/someone/nexus/src/export/report.ts:34:41)\n    at x (file:///C:/Users/someone/nexus/src/ui/server.ts:293:5)`;
  const d = describeFailure(caught, "C:/Users/someone/nexus");
  assert.equal(d.kind, "RangeError");
  assert.deepEqual(d.at, ["src/export/report.ts:34", "src/ui/server.ts:293"]);
  assert.match(d.reference, /^[0-9a-f]{8}$/);
  assert.equal(JSON.stringify(d).includes("someone"), false);
});
