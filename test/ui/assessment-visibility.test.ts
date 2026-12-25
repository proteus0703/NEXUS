// NXR-4: what the Architect said of each requirement is on the pages, in Normal and Expert, not only whether it was met. SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { conversationFor } from "../../ui/public/conversation.js";
import { buildAssignmentModel } from "../../src/ui/readmodel.ts";
import { SimulatedArchitect } from "../../src/simulated.ts";
import { exportConversation } from "../../ui/public/export.js";
import { buildEvidencePackage } from "../../src/export/package.ts";
import { unzip } from "../export/helpers.ts";
import { answer, rig } from "../../testkit/rig.ts";

const NOTE = "The inventory omits the composer's browser-local notes. Classify them.";
const DECIDE = "Say whether exporting notes stays in scope.";

test("the reasons, the references and what the owner is asked to decide are all shown and exported", async () => {
  const real = new SimulatedArchitect("real", { assessments: ["fail"] });
  const r = rig({ arch: { override: (q) => (q.step !== "ARCHITECT_ASSESSMENT" ? undefined : real.run(q).then((got) => {
    const doc = structuredClone(got.output) as { results: Array<{ evidence: unknown }>; ownerDecision?: string };
    doc.results[0]!.evidence = [{ kind: "file", ref: "PLAN.md:101-114" }, { kind: "note", ref: NOTE }];
    doc.ownerDecision = DECIDE;
    return { ...got, output: doc };
  })) } });
  const id = r.create().id;
  r.engine.start(r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  answer(r.engine, r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  const m = buildAssignmentModel({ engine: r.engine, db: r.db, inFlight: new Set<string>(), confirmable: () => true }, r.projectId, id)!;

  const [seen] = m.panels.reviewer.verification;
  assert.equal(seen!.results[0]!.evidence.map((e) => e.ref).join("|"), `PLAN.md:101-114|${NOTE}`);
  assert.equal(seen!.ownerDecision, DECIDE);
  assert.equal(m.panels.control.correctable, true);

  const items = conversationFor("architect", m, []);
  const said = items.map((i) => i.text).join("\n");
  assert.ok(said.includes(NOTE) && said.includes("PLAN.md:101-114") && said.includes(DECIDE), said);
  const { text } = exportConversation({ projectName: "p", assignmentTitle: "a", role: "architect", items, format: "md" });
  assert.ok(text.includes(NOTE) && text.includes(DECIDE));
  // The evidence package holds the same, whole.
  const html = unzip(buildEvidencePackage({ db: r.db, projectId: r.projectId }).bytes).get("report.html")!.toString("utf8");
  assert.ok(html.includes("PLAN.md:101-114") && html.includes("Classify them."), "the package shows the reasons");
  assert.match(html, /<th>For the owner to decide<\/th>/, "the assessment itself shows the decision asked for, not only the request made of it");
  // Expert mode draws the same records: its list of assessments shows the reasons too.
  assert.match(readFileSync(new URL("../../ui/public/expert.js", import.meta.url), "utf8"), /v\.results\.map\(.*x\.evidence/s);
});

test("the heading never says all requirements are met while one is not verified", async () => {
  for (const [results, heading] of [
    [["unverified", "met"], /\*\*Some requirements could not be verified\.\*\*/],
    [["unverified", "unmet"], /\*\*Some requirements are not met, and some could not be verified\.\*\*/],
  ] as const) {
    const real = new SimulatedArchitect("real", { assessments: ["fail"] });
    const r = rig({ arch: { override: (q) => (q.step !== "ARCHITECT_ASSESSMENT" ? undefined : real.run(q).then((got) => {
      const doc = structuredClone(got.output) as { results: Array<{ result: string; cause?: string }>; accessProblem?: string };
      results.forEach((result, i) => { doc.results[i]!.result = result; delete doc.results[i]!.cause; if (result === "unmet") doc.results[i]!.cause = "implementation"; });
      return { ...got, output: doc };
    })) } });
    const id = r.create().id;
    r.engine.start(r.projectId, id);
    await r.engine.runToWait(r.projectId, id);
    answer(r.engine, r.projectId, id);
    await r.engine.runToWait(r.projectId, id);
    const m = buildAssignmentModel({ engine: r.engine, db: r.db, inFlight: new Set<string>(), confirmable: () => true }, r.projectId, id)!;
    const said = conversationFor("architect", m, []).map((i) => i.text).join("\n");
    assert.match(said, heading);
    assert.doesNotMatch(said, /All requirements are met/);
  }
});

test("E-4: the heading says which it is: the delivery instructions, an access problem, or a cause nobody established", async () => {
  for (const [change, heading, never] of [
    [{ delivery: { result: "unverified" } }, /\*\*All requirements are met, but the delivery instructions could not be verified\.\*\*/, /Some requirements/],
    [{ result: { result: "unmet", cause: "operational" } }, /\*\*Some requirements could not be verified\.\*\*[\s\S]*access or a tool stood in the way/, /is not met\./],
    [{ result: { result: "unmet" } }, /\*\*Some requirements were reported not met, with no established cause\.\*\*/, /is not met\./],
  ] as const) {
    const real = new SimulatedArchitect("real", { assessments: ["fail"] });
    const r = rig({ arch: { override: (q) => (q.step !== "ARCHITECT_ASSESSMENT" ? undefined : real.run(q).then((got) => {
      const doc = structuredClone(got.output) as { results: Array<{ result: string; cause?: string }>; delivery?: unknown };
      doc.results.forEach((x) => { x.result = "met"; delete x.cause; });
      if ("result" in change) Object.assign(doc.results[0]!, change.result);
      if ("delivery" in change) doc.delivery = { ...change.delivery, evidence: [{ kind: "note", ref: "not looked at" }] };
      return { ...got, output: doc };
    })) } });
    if ("delivery" in change) r.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?, 'true')").run(`delivery_required:${r.projectId}/A-1`);
    const id = r.create().id;
    r.engine.start(r.projectId, id);
    await r.engine.runToWait(r.projectId, id);
    answer(r.engine, r.projectId, id);
    await r.engine.runToWait(r.projectId, id);
    const m = buildAssignmentModel({ engine: r.engine, db: r.db, inFlight: new Set<string>(), confirmable: () => true }, r.projectId, id)!;
    const said = conversationFor("architect", m, []).map((i) => i.text).join("\n");
    assert.match(said, heading);
    assert.doesNotMatch(said, never);
  }
});
