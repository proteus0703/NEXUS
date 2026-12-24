// NORMAL mode rendering into a fake DOM: conversations, the control centre, and above all the approval boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom, byClass, byTag, findAll, textOf, FakeElement } from "../../testkit/fakedom.ts";
import { controlData, renderControl, renderThread } from "../../ui/public/normal.js";
import { buildAssignmentModel, buildOverview } from "../../src/ui/readmodel.ts";
import type { DemoEnv } from "../../src/ui/demo-env.ts";
import { cleanupScratch, demoEnv } from "./harness.ts";

installFakeDom();
after(cleanupScratch);

const context = (env: DemoEnv) => ({ engine: env.engine, db: env.db, inFlight: new Set<string>(), confirmable: () => true });
const data = (env: DemoEnv, id: string) => controlData(buildAssignmentModel(context(env), "DEMO-1", id)!, buildOverview(context(env)));
function ui(exclusive = false) {
  const calls: string[] = [];
  return { calls, openDetails: new Set<string>(), exclusive, decide: (a: string) => { calls.push(a); }, open: (p: string, a: string) => { calls.push(`${p}/${a}`); } };
}
const buttons = (nodes: unknown) => byTag(nodes, "button");
const labelled = (nodes: unknown, label: string): FakeElement => {
  const b = buttons(nodes).find((x) => x.textContent === label);
  assert.ok(b, `button ${label}; have ${buttons(nodes).map((x) => x.textContent).join(" | ")}`);
  return b;
};

test("a thread distinguishes owner, agent, handover, system and note messages, and renders code blocks", () => {
  const item = (kind: "owner" | "agent" | "handover" | "system" | "note", text: string) => ({ key: kind, at: "2026-12-18T00:00:00.000Z", kind, from: "architect" as const, title: "T", text, tone: "" as const });
  const nodes = renderThread([item("owner", "o"), item("agent", "**a**\n\n```ts\nconst x = 1;\n```"), item("handover", "h"), item("system", "s"), item("note", "n")], { label: "Working", tone: "working", busy: true }, "empty");
  for (const k of ["owner", "agent", "handover", "system", "note", "typing"]) assert.equal(byClass(nodes, `msg-${k}`).length, 1, k);
  assert.ok(byClass(nodes, "msg-handover")[0]!.className.split(" ").includes("from-architect"), "a handover carries its sender's colour");
  assert.equal(textOf(byTag(nodes, "code")), "const x = 1;");
  assert.equal(byTag(nodes, "strong").length, 1);
  assert.match(textOf(renderThread([], { label: "Idle", tone: "idle", busy: false }, "Nothing here yet.")), /Nothing here yet/);
});

test("agent text can only ever become text", () => {
  const nodes = renderThread([{ key: "k", at: "t", kind: "agent", from: "reviewer", title: "Reviewer", text: "<img src=x onerror=alert(1)> [x](javascript:alert(1))", tone: "" }], { label: "Idle", tone: "idle", busy: false }, "");
  assert.equal(byTag(nodes, "img").length + byTag(nodes, "a").length + byTag(nodes, "script").length, 0);
  assert.match(textOf(nodes), /<img src=x onerror=alert\(1\)>/);
});

test("a pending approval is shown first, says it is synthetic, explains what is being approved, and is actionable", async () => {
  const env = await demoEnv();
  const u = ui();
  const { decision, body } = renderControl(data(env, "A-1"), u);
  const card = textOf(decision);
  assert.match(card, /Your decision is needed/);
  assert.match(card, /SYNTHETIC OWNER - demonstration only, not authentication/);
  assert.match(card, /What you are approving/);
  assert.match(card, /The tool prints a greeting to standard output\./);
  labelled(decision, "Approve").click();
  labelled(decision, "Reject").click();
  assert.deepEqual(u.calls, ["approve", "reject"]);
  assert.equal(buttons(body).filter((b) => /^(Approve|Reject|Accept)/.test(b.textContent)).length, 0, "decisions are offered in one place only");
  env.close();
});

test("acceptance stays a two-step decision with the same rules as EXPERT mode", async () => {
  const env = await demoEnv();
  const first = ui();
  labelled(renderControl(data(env, "A-2"), first).decision, "Accept, step 1 of 2").click();
  assert.deepEqual(first.calls, ["approve"]);
  assert.equal(env.engine.get("DEMO-1", "A-2")!.state, "AWAITING_OWNER_APPROVAL", "rendering and clicking a callback accept nothing");
  const req = env.engine.approvals.openRequest("DEMO-1", "A-2")!;
  env.engine.approvals.submitDecision(env.credential, { requestId: req.id, projectId: "DEMO-1", assignmentId: "A-2", requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision, verdict: "approve" });
  const second = ui();
  const nodes = renderControl(data(env, "A-2"), second).decision;
  labelled(nodes, "Step 2 of 2: confirm acceptance").click();
  assert.deepEqual(second.calls, ["confirm"]);
  env.close();
});

test("decision buttons are disabled while a request is in flight or when the gate is closed", async () => {
  const env = await demoEnv();
  for (const b of buttons(renderControl(data(env, "A-1"), ui(true)).decision)) assert.equal(b.disabled, true, b.textContent);
  const d = data(env, "A-1");
  d.gate = { ok: false, reasons: ["the database does not carry the disposable-demonstration marker"] };
  const closed = renderControl(d, ui()).decision;
  for (const b of buttons(closed)) assert.equal(b.disabled, true, b.textContent);
  assert.match(textOf(closed), /marker/);
  env.close();
});

test("other waiting decisions can be opened, and identifiers stay inside expandable evidence", async () => {
  const env = await demoEnv();
  const u = ui();
  const { decision, body } = renderControl(data(env, "A-3"), u);
  assert.equal(buttons(decision).filter((b) => /^(Approve|Reject|Accept)/.test(b.textContent)).length, 0);
  const others = byClass(body, "waiting-item");
  assert.equal(others.length, 3);
  buttons(others[1])[0]!.click();
  assert.deepEqual(u.calls, ["DEMO-1/A-2"]);
  const full = renderControl(data(env, "A-2"), ui());
  const visible: string[] = [];
  const walk = (n: unknown): void => {
    if (n instanceof FakeElement) { if (n.tagName !== "details") n.children.forEach(walk); } else if (Array.isArray(n)) n.forEach(walk);
    else visible.push(textOf(n));
  };
  walk([full.decision, full.body]);
  assert.doesNotMatch(visible.join(" "), /sha256:|RUN-|REQ-|SESS-|AWAITING_|_APPROVAL/);
  assert.match(textOf(full.body), /sha256:/, "the evidence is still there when expanded");
  assert.equal(findAll(full.body, (e) => e.tagName === "table").length, 0);
  env.close();
});
