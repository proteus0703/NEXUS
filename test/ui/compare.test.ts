// NEXUS-06, Stream G item A: two screenshots side by side, which was taken earlier and which later, which agent took each and
// which candidate it shows, at full resolution, and one image saved. Only what the record says is shown: a screenshot's
// label is text an agent chose, so nothing is inferred from it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom, byClass, byTag, textOf, FakeElement } from "../../testkit/fakedom.ts";
import { describedShot, metadataOf, screenshotFacts, screenshotName } from "../../ui/public/execution.js";
import { compareSheet, evidenceSheet, localCard } from "../../ui/public/execution-view.js";
import { setTimeZone } from "../../ui/public/dom.js";
import { SHEETS } from "../../ui/public/sheets.js";

installFakeDom();
after(() => setTimeZone("local"));

const shot = (id: string, runId: string, createdAt: string, label: string, more: Record<string, unknown> = {}) => ({ id, kind: "screenshot", label, bytes: 10, createdAt, runId, ...more });
const record = (runId: string, role: string, assignmentId = "A-1") => ({ id: `rec-${runId}`, projectId: "P", assignmentId, runId, role, kind: "browser", summary: "", outcome: "done", startedAt: "2026-12-19T10:00:00.000Z", endedAt: null, pid: null });
const run = (id: string, role: string) => ({ id, role });
const model = {
  panels: {
    architect: { runs: [] },
    implementer: { runs: [run("RUN-i", "implementer"), run("RUN-c", "implementer")], candidates: [{ id: "CAND-1", ordinal: 1, digest: "sha256:aaaaaaaaaaaaaaaa", runId: "RUN-i" }, { id: "CAND-2", ordinal: 2, digest: "sha256:bbbbbbbbbbbbbbbb", runId: "RUN-c" }] },
    reviewer: { runs: [run("RUN-r", "reviewer")], verdicts: [{ runId: "RUN-r", candidateId: "CAND-1" }], verification: [] },
    control: { assignment: { id: "A-1", title: "Greeting page" } },
  },
};

test("who took a screenshot and which candidate it shows come from the runs on record", () => {
  const records = [record("RUN-i", "implementer"), record("RUN-r", "reviewer")];
  const built = screenshotFacts(shot("e1", "RUN-i", "2026-12-19T10:00:00.000Z", "x"), records as never, [model] as never);
  assert.deepEqual([built.role, built.assignmentId, built.candidate?.ordinal, built.viewport], ["implementer", "A-1", 1, null]);
  const reviewed = screenshotFacts(shot("e2", "RUN-r", "2026-12-19T10:00:00.000Z", "x"), records as never, [model] as never);
  assert.deepEqual([reviewed.role, reviewed.candidate?.ordinal], ["reviewer", 1]);
  // Records are capped: the run itself still says whose it was.
  const older = screenshotFacts(shot("e3", "RUN-c", "2026-12-19T10:00:00.000Z", "x"), [], [model] as never);
  assert.deepEqual([older.role, older.assignmentId, older.candidate?.ordinal], ["implementer", "A-1", 2]);
});

test("what is not on record is not recorded, whatever the label claims; metadata the server adds is used", () => {
  const unknown = screenshotFacts(shot("e", "RUN-?", "2026-12-19T10:00:00.000Z", "reviewer: candidate 2 at 390x844"), [], []);
  assert.deepEqual(unknown, { role: null, assignmentId: null, candidate: null, viewport: null });
  const told = screenshotFacts(shot("e", "RUN-?", "2026-12-19T10:00:00.000Z", "x", { role: "reviewer", viewport: { width: 390, height: 844 }, candidateId: "CAND-2" }), [], [model] as never);
  assert.deepEqual([told.role, told.viewport, told.candidate?.ordinal], ["reviewer", "390 \u00d7 844", 2]);
});

test("a downloaded image gets a safe name of its own", () => {
  assert.equal(screenshotName("DEMO-LOCAL-1", { id: "EV-AB12", label: "Reviewer: phone width ../..\\<x>" }), "nexus-demo-local-1-reviewer-phone-width-x-ev-ab12.png");
});

const SHOTS = [
  shot("late", "RUN-r", "2026-12-19T10:05:00.000Z", "reviewer: a name was submitted"),
  shot("early", "RUN-i", "2026-12-19T10:00:00.000Z", "implementer: greeting after implementation"),
];
function sheetUi(evidence: unknown[], draft: Record<string, unknown>) {
  const calls: unknown[][] = [];
  const ui = {
    draft, calls,
    execution: { enabled: true, project: { id: "P", evidence, records: [record("RUN-i", "implementer"), record("RUN-r", "reviewer")] } },
    overview: { projects: [{ id: "P", assignments: [{ id: "A-1", title: "Greeting page" }] }] },
    picture: (_p: string, id: string, label: string) => { const i = new FakeElement("img"); i.setAttribute("data-evidence", id); i.setAttribute("alt", label); return i as unknown as Node; },
    assignmentOf: async (p: string, a: string) => { calls.push(["assignment", p, a]); return model; },
    download: (p: string, id: string, name: string) => { calls.push(["download", p, id, name]); },
    show: (name: string, d: unknown) => { calls.push(["show", name, d]); },
    redraw: () => { calls.push(["redraw"]); },
  };
  return ui;
}
const settle = () => new Promise((r) => setImmediate(r));
const named = (nodes: unknown, name: string) => byTag(nodes, "button").filter((b) => (b.getAttribute("aria-label") ?? b.textContent).startsWith(name));

test("the two chosen screenshots stand side by side, earlier one first, each with its agent, candidate, time and viewport", async () => {
  setTimeZone("Europe/Paris");
  const ui = sheetUi(SHOTS, { projectId: "P", first: "late", second: "early" });
  const sheet = compareSheet(ui as never);
  await settle();
  const columns = byClass(sheet.body, "compare-side");
  assert.equal(columns.length, 2);
  // Only the times are known: two screenshots of different pages or widths are not the before and after of one change (NEXUS-07).
  assert.deepEqual(columns.map((c) => byTag(c, "h3")[0]!.textContent), ["Earlier", "Later"]);
  assert.deepEqual(columns.map((c) => byTag(c, "button").map((b) => b.getAttribute("aria-label")).filter((n) => n?.startsWith("Download"))[0]), ["Download the earlier screenshot", "Download the later screenshot"]);
  assert.deepEqual(columns.map((c) => byTag(c, "img")[0]!.getAttribute("data-evidence")), ["early", "late"]);
  const [before, afterward] = columns.map(textOf);
  assert.match(before!, /Implementer/);
  assert.match(before!, /Candidate 1/);
  assert.match(before!, /2026-12-19 11:00:00 UTC\+01:00/);
  assert.match(before!, /Viewport\s*not recorded/);
  assert.match(before!, /Greeting page/);
  assert.match(afterward!, /Reviewer/);
  assert.deepEqual(ui.calls.filter((c) => c[0] === "assignment"), [["assignment", "P", "A-1"]], "each assignment is asked for once");

  named(columns[0], "Full resolution")[0]!.click();
  assert.deepEqual(ui.calls.at(-1), ["show", "evidence", { projectId: "P", id: "early", kind: "screenshot", label: "implementer: greeting after implementation", actual: true, back: { projectId: "P", first: "late", second: "early" } }]);
  named(columns[1], "Download")[0]!.click();
  assert.deepEqual(ui.calls.at(-1), ["download", "P", "late", "nexus-p-reviewer-a-name-was-submitted-late.png"]);
});

test("the newest two are offered first, either can be changed, and the same one twice is refused in words", async () => {
  const ui = sheetUi(SHOTS, { projectId: "P" });
  const sheet = compareSheet(ui as never);
  assert.deepEqual([ui.draft.first, ui.draft.second], ["early", "late"]);
  const pickers = byClass(sheet.body, "picker");
  assert.deepEqual(pickers.map((p) => byTag(p, "button")[0]!.getAttribute("aria-label")!.split(":")[0]), ["First screenshot", "Second screenshot"]);
  byClass(pickers[0], "picker-option").find((o) => o.textContent.includes("reviewer: a name"))!.click();
  assert.equal(ui.draft.first, "late");
  assert.match(textOf(compareSheet(ui as never).body), /Choose two different screenshots/);
  assert.match(textOf(compareSheet(sheetUi([SHOTS[0]], { projectId: "P" }) as never).body), /Two screenshots are needed/);
  assert.equal(SHEETS.compare, compareSheet);
});

test("one screenshot can be downloaded and leads back to the comparison it came from", () => {
  const back = { projectId: "P", first: "early", second: "late" };
  const ui = sheetUi(SHOTS, { projectId: "P", id: "late", kind: "screenshot", label: "reviewer: a name was submitted", back });
  const sheet = evidenceSheet(ui as never);
  named(sheet.body, "Download")[0]!.click();
  assert.deepEqual(ui.calls.at(-1), ["download", "P", "late", "nexus-p-reviewer-a-name-was-submitted-late.png"]);
  named(sheet.body, "Back to comparison")[0]!.click();
  assert.deepEqual(ui.calls.at(-1), ["show", "compare", back]);
});

test("the project's card offers a comparison only once there are two screenshots", () => {
  const offered = (evidence: unknown[]) => {
    const opened: string[] = [];
    const view = {
      openDetails: new Set(["local"]), post: async () => ({}), picture: () => new FakeElement("img") as unknown as Node,
      openEvidence: () => {}, openAccess: () => {}, openSettings: () => {}, openCompare: () => { opened.push("compare"); },
      model: { enabled: true, project: { id: "P", evidence, records: [], running: [], processes: [], workspace: "w", roles: Object.fromEntries(["architect", "implementer", "reviewer"].map((r) => [r, { adapter: "fixture", status: "Ready", reason: "" }])) } },
    };
    const card = localCard(view as never);
    named(card, "Compare screenshots")[0]?.click();
    return opened.length;
  };
  assert.equal(offered([SHOTS[0]]), 0);
  assert.equal(offered(SHOTS), 1);
});

// The browser writes a note beside every screenshot it takes (schema nexus.screenshot-metadata/1).
const note = (id: string, runId: string, createdAt: string, label: string) => ({ id, kind: "note", label: `metadata: ${label}`, bytes: 400, createdAt, runId });
const written = (bytes: number, more: Record<string, unknown> = {}) => JSON.stringify({ schema: "nexus.screenshot-metadata/1", screenshot: { bytes, label: "x" }, owner: { assignmentId: "A-1", role: "reviewer" }, candidate: null, viewport: { width: 360, height: 740, deviceScaleFactor: 1 }, ...more });

test("a screenshot's note is found by its run and name, and one of two with the same name gets its own", () => {
  const first = shot("s1", "RUN-r", "2026-12-19T10:00:00.000Z", "page");
  const second = shot("s2", "RUN-r", "2026-12-19T10:00:05.000Z", "page");
  const items = [note("n2", "RUN-r", "2026-12-19T10:00:05.100Z", "page"), second, note("n0", "RUN-other", "2026-12-19T10:00:00.050Z", "page"), note("n1", "RUN-r", "2026-12-19T10:00:00.100Z", "page"), first];
  assert.equal(metadataOf(first, items)?.id, "n1");
  assert.equal(metadataOf(second, items)?.id, "n2");
  assert.equal(metadataOf(shot("s3", "RUN-r", "2026-12-19T10:00:00.000Z", "elsewhere"), items), undefined);
});

test("what the note records is used; one that is unreadable or about another image is not", () => {
  const item = shot("s", "RUN-r", "2026-12-19T10:00:00.000Z", "x");
  const told = screenshotFacts(describedShot(item, written(10)), [], [model] as never);
  assert.deepEqual([told.role, told.assignmentId, told.viewport], ["reviewer", "A-1", "360 \u00d7 740"]);
  assert.equal(describedShot(item, written(10, { candidate: "CAND-2" })).candidateId, "CAND-2");
  assert.equal(screenshotFacts(describedShot(item, written(10, { candidate: "sha256:bbbbbbbbbbbbbbbb" })), [], [model] as never).candidate?.ordinal, 2);
  for (const text of [null, "not json", "null", written(11), JSON.stringify({ schema: "other", viewport: { width: 1, height: 1 } })]) assert.deepEqual(describedShot(item, text), item);
});

test("the comparison reads each screenshot's note and shows its viewport", async () => {
  const evidence = [...SHOTS, note("n-late", "RUN-r", "2026-12-19T10:05:00.100Z", "reviewer: a name was submitted")];
  const ui = { ...sheetUi(evidence, { projectId: "P" }), evidenceText: async (_p: string, id: string) => (id === "n-late" ? written(10) : null) };
  const sheet = compareSheet(ui as never);
  await settle();
  const [before, afterward] = byClass(sheet.body, "compare-side").map(textOf);
  assert.match(before!, /Viewport\s*not recorded/);
  assert.match(afterward!, /Viewport\s*360 \u00d7 740/);
});
