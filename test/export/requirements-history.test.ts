// What an evidence package calls a change of requirements: a snapshot is compared only with the one it replaced, in the same
// assignment's history or in the project's own. Snapshots of one project are numbered together, so two assignments' alternate.
// SYNTHETIC agents and owner; no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAssignmentText } from "../../src/requirements.ts";
import { buildEvidencePackage } from "../../src/export/package.ts";
import { rig, type Rig } from "../../testkit/rig.ts";
import { SYNTHETIC_OWNER } from "../../testkit/synthetic.ts";
import { AGENTS } from "../../testkit/world.ts";
import { unzip } from "./helpers.ts";

interface Version {
  version: number; snapshotId: string; comparedWith: string | null; usedBy: string[]; digestCheck: string;
  changes: { added: string[]; removed: string[]; changed: string[] } | null;
}

function exported(r: Rig, assignmentId?: string): { versions: Version[]; html: string } {
  const files = unzip(buildEvidencePackage({ db: r.db, projectId: r.projectId, ...(assignmentId ? { assignmentId } : {}), now: () => new Date("2026-12-24T12:00:00Z") }).bytes);
  return { versions: (JSON.parse(files.get("evidence.json")!.toString("utf8")) as { requirements: Version[] }).requirements, html: files.get("report.html")!.toString("utf8") };
}
const of = (text: string) => parseAssignmentText(text);
const make = (r: Rig, text?: string) => r.engine.createAssignment(r.projectId, { title: "work", agents: AGENTS, ...(text ? { requirements: of(text) } : {}) }).id;
const revise = (r: Rig, id: string, text: string) => r.engine.reviseRequirements(SYNTHETIC_OWNER, r.projectId, id, { requirements: text ? of(text) : [] });
const seen = (versions: Version[]) => versions.map((v) => [v.snapshotId, v.comparedWith, v.changes]);
const none = { added: [], removed: [], changed: [] };

// P-1:S1 is the project's own (the rig freezes it).
test("two assignments' requirements are not compared with each other, however they alternate", () => {
  const r = rig();
  const a = make(r, "Count the words.\n\nCount the lines."); // S2
  const b = make(r, "Draw a chart."); // S3
  revise(r, a, "Count the words only."); // S4 replaces S2
  revise(r, b, "Draw a bar chart.\n\nLabel its axes."); // S5 replaces S3
  const { versions, html } = exported(r);
  assert.deepEqual(seen(versions), [
    ["P-1:S1", null, null],
    ["P-1:S2", null, null],
    ["P-1:S3", null, null],
    ["P-1:S4", "P-1:S2", { added: [], removed: ["AR-2"], changed: ["AR-1"] }],
    ["P-1:S5", "P-1:S3", { added: ["AR-2"], removed: [], changed: ["AR-1"] }],
  ]);
  assert.match(html, /Since version 2: added none; removed AR-2; changed AR-1\./);
  assert.match(html, /Since version 3: added AR-2; removed none; changed AR-1\./);
  assert.deepEqual(versions.map((v) => v.digestCheck), Array(5).fill("matches"));
});

test("a single assignment's export compares along its own history", () => {
  const r = rig();
  const a = make(r, "Count the words."); // S2
  make(r, "Draw a chart."); // S3
  revise(r, a, "Count the lines."); // S4
  const { versions } = exported(r, a);
  assert.deepEqual(seen(versions).at(-1), ["P-1:S4", "P-1:S2", { added: [], removed: [], changed: ["AR-1"] }]);
  assert.deepEqual(seen(versions)[2], ["P-1:S3", null, null]);
});

test("a revision that takes an assignment's own requirements away is still a revision of it", () => {
  const r = rig();
  const a = make(r, "Count the words."); // S2
  make(r, "Draw a chart."); // S3
  revise(r, a, ""); // S4: the project's alone
  assert.deepEqual(seen(exported(r).versions).at(-1), ["P-1:S4", "P-1:S2", { added: [], removed: ["AR-1"], changed: [] }]);
});

test("the project's own requirements are compared with the project's earlier ones, past an assignment's snapshots", () => {
  const r = rig();
  const before = r.engine.registry.getSnapshot(r.projectId, "P-1:S1")!.requirements;
  make(r, "Count the words."); // S2
  r.engine.freezeRequirements(r.projectId, [...before, { id: "R-9", text: "Keep a log." }]); // S3
  const last = seen(exported(r).versions).at(-1);
  assert.deepEqual(last, ["P-1:S3", "P-1:S1", { ...none, added: ["R-9"] }]);
});
