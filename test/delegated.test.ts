// NXR-1/2: unattended work goes on within what the owner delegated, the Architect decides between runs, and only what is beyond that
// reaches the owner. SYNTHETIC: the stand-in agents ask for permissions through NEXUS's own desk; no program is started.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decide, delegationDisclosureDigest, grantDelegation, permissions, recordPermission, revokeDelegation, type CommandForm } from "../src/delegation.ts";
import { PromptDesk } from "../src/runner/prompts.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { stepUpFor, needsPasswordEachTime } from "../src/auth/step-up.ts";
import type { Db } from "../src/db.ts";
import type { AgentRequest } from "../src/agents.ts";
import type { Connection } from "../src/capabilities/connection.ts";
import { answer, rig, SYNTHETIC_OWNER } from "../testkit/rig.ts";
import { tempDir } from "../testkit/tmp.ts";
import { plainRepository } from "../testkit/repo.ts";

const scratch = tempDir("delegated-");
after(scratch.cleanup);
const places = { homes: [join(scratch.dir, "no-home")], managed: join(scratch.dir, "no-managed") };
const CONNECTION = { id: "CONN-1", adapterId: "claude-code", execution: "native", permissionMode: "default", nativeTools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash(npm test:*)"] } as unknown as Connection;
const decisionsOf = (got: string | ((command: string) => string)) => (q: AgentRequest) => {
  assert.equal(q.step, "DELEGATION_DECISION");
  const input = q.input as { candidateId: string; sessionId: string; requests: Array<{ id: string; command: string; decidable: boolean }> };
  return { status: "completed" as const, turns: 1, output: {
    schema: "nexus.decision-result/1", assignmentId: q.assignmentId, sessionId: q.sessionId, candidateId: input.candidateId,
    // "refuse:<instruction>" is a refusal that says how to go on instead.
    decisions: input.requests.map((r) => {
      const [decision, ...instead] = (typeof got === "function" ? got(r.command) : got).split(":");
      return { requestId: r.id, decision: decision!, reason: "stand-in", ...(instead.length ? { instruction: instead.join(":") } : {}) };
    }),
  } };
};

const spoilt = <T extends { output: { candidateId: string; decisions: Array<{ requestId: string }> } }>(got: T, what?: string): T => {
  if (what === "candidateId") got.output.candidateId = "A-1:c99";
  if (what === "requestId") got.output.decisions[0]!.requestId = "REQ-000000000000";
  return got;
};
interface Script { asks: Array<Array<string | [string, Record<string, unknown>]>>; decide?: string | ((command: string) => string); classes?: CommandForm[]; capabilities?: string[]; during?: (db: Db, projectId: string, assignmentId: string) => void; onRoot?: (root: string) => void; onEngine?: (engine: ReturnType<typeof rig>["engine"]) => void; spoil?: string; failFirstReview?: boolean }
/** One assignment run unattended under a delegation; `asks[n]` is what the Implementer's n-th run asks to run. */
async function unattended(s: Script) {
  const root = join(scratch.dir, `w${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "build.mjs"), "// x\n");
  plainRepository(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { build: "node src/build.mjs", lint: "node src/build.mjs --lint" } }));
  const answers: Array<{ command: string; behavior: string }> = [];
  const seen: AgentRequest[] = [];
  let runs = 0;
  let db!: Parameters<typeof decide>[0];
  const desk = new PromptDesk({
    record: () => undefined, unattended: () => true,
    rule: (owner, _c, tool, input) => decide(db, { projectId: owner.projectId, assignmentId: owner.assignmentId, configuration: "sha256:c", folderFixed: true, places, tool, input }),
    note: (owner, r) => recordPermission(db, owner.projectId, owner.assignmentId, r),
  });
  const plan = new SimulatedArchitect("real", {});
  const work = new SimulatedImplementer("real", {});
  const review = new SimulatedReviewer("real", { verdicts: ["fail", "pass"] });
  const r = rig({
    ...(s.failFirstReview ? { rev: { override: (q: AgentRequest) => review.run(q) } } : {}),
    arch: { override: (q) => q.step === "ARCHITECTURE_ASSESSMENT"
      ? plan.run(q).then((got) => ({ ...got, output: { ...(got.output as object), capabilities: (s.capabilities ?? []).map((command) => ({ command, why: "x" })) } }))
      : q.step === "DELEGATION_DECISION" ? (seen.push(q), s.during?.(db, q.projectId, q.assignmentId), Promise.resolve(spoilt(decisionsOf(s.decide ?? "allow")(q), s.spoil))) : undefined },
    impl: { override: async (q) => {
      seen.push(q);
      const port = desk.port({ projectId: q.projectId, assignmentId: q.assignmentId, runId: q.runId, role: "implementer" }, CONNECTION, new AbortController().signal, { answers: true });
      for (const ask of s.asks[runs++] ?? []) {
        const [tool, input] = typeof ask === "string" ? ["Bash", { command: ask }] : ask;
        const command = typeof ask === "string" ? ask : tool;
        const reply = await port.call("approve", { tool_name: tool, input });
        answers.push({ command, behavior: (JSON.parse(reply.content) as { behavior: string }).behavior });
      }
      return work.run(q);
    } },
  });
  db = r.db;
  r.engine.setWorkspaceRoot(r.projectId, root);
  s.onRoot?.(root);
  s.onEngine?.(r.engine);
  r.engine.delegationContext = () => ({ configuration: "sha256:c", folderFixed: true, places });
  const id = r.create().id;
  r.engine.start(r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  answer(r.engine, r.projectId, id);
  grantDelegation(db, { projectId: r.projectId, assignmentId: id, configuration: "sha256:c", classes: s.classes ?? [], disclosure: delegationDisclosureDigest(), by: "owner", at: "2026-12-24T00:00:00Z" });
  await r.engine.runToWait(r.projectId, id);
  const now = () => r.engine.history(r.projectId, id)!.assignment;
  const events = () => r.engine.history(r.projectId, id)!.transitions.map((t) => t.event);
  return { root, r, id, answers, seen, now, events, records: () => permissions(db, r.projectId, id), runs: () => runs };
}

test("a command listed in the approved plan runs without the owner or a model being asked", async () => {
  const u = await unattended({ capabilities: ["npm run build"], asks: [["npm run build"]] });
  assert.deepEqual(u.answers, [{ command: "npm run build", behavior: "allow" }]);
  assert.equal(u.now().state, "AWAITING_OWNER_APPROVAL", "only the final acceptance is left to the owner");
  assert.equal(u.events().includes("DECISIONS_REQUESTED"), false);
  assert.deepEqual(u.records().map((x) => [x.command, x.disposition]), [["npm run build", "ALLOWED"]]);
});

test("the Architect decides between runs; what it allows is then run by a continuation, without repeating the work", async () => {
  const u = await unattended({ classes: ["npm-script"], asks: [["npm run lint"], ["npm run lint"]] });
  assert.deepEqual(u.answers.map((a) => a.behavior), ["deny", "allow"]);
  assert.equal(u.now().state, "AWAITING_OWNER_APPROVAL");
  assert.deepEqual(u.events().filter((e) => e.startsWith("DECISIONS")), ["DECISIONS_REQUESTED", "DECISIONS_GRANTED"]);
  assert.equal(u.now().correctionCycle, 0, "a continuation is not a correction");
  assert.deepEqual(u.seen.map((q) => q.step), ["IMPLEMENTATION", "DELEGATION_DECISION", "CORRECTION"], "the implementation is not run again");
  const asked = u.seen[1]!.input as { requests: Array<{ command: string; script: string; decidable: boolean }> };
  assert.deepEqual(asked.requests.map((r) => [r.command, r.script, r.decidable]), [["npm run lint", "node src/build.mjs --lint", true]]);
});

test("the Architect cannot allow what was not delegated: it goes to the owner, with the command and the reason", async () => {
  const u = await unattended({ classes: ["npm-script"], asks: [["npm install left-pad"]] });
  assert.equal(u.now().state, "BLOCKED");
  assert.equal(u.records()[0]!.disposition, "ESCALATED");
  const open = u.r.engine.approvals.openRequest(u.r.projectId, u.id)!;
  assert.match(open.payload.summary, /npm install left-pad/);
  answer(u.r.engine, u.r.projectId, u.id);
  await u.r.engine.runToWait(u.r.projectId, u.id);
  assert.equal(u.now().state, "AWAITING_OWNER_APPROVAL", "the owner can continue without it");
  assert.equal(u.runs(), 1);
});

test("the owner can allow an escalated command, which is then run by a continuation", async () => {
  const u = await unattended({ classes: [], asks: [["npm install left-pad"], ["npm install left-pad"]] });
  u.r.engine.allowEscalated(SYNTHETIC_OWNER, u.r.projectId, u.id, u.r.engine.escalatedCommands(u.r.projectId, u.id).map((x) => x.digest));
  await u.r.engine.runToWait(u.r.projectId, u.id);
  assert.deepEqual(u.answers.map((a) => a.behavior), ["deny", "allow"]);
  assert.equal(u.now().state, "AWAITING_OWNER_APPROVAL");
});

test("what cannot be carried out by allowing it is not offered to the owner to allow", async () => {
  const u = await unattended({ classes: [], asks: [["npm install x"]] });
  const [first] = u.records();
  assert.ok(first!.escalation);
  recordPermission(u.r.db, u.r.projectId, u.id, { ...first!, seq: 99, tool: "PowerShell", command: "Get-Item x", digest: "sha256:other", disposition: "ESCALATED" });
  assert.deepEqual(u.r.engine.escalatedCommands(u.r.projectId, u.id).map((r) => r.command), ["npm install x"]);
});

test("refused by the Architect stays refused, and nothing goes round again for it", async () => {
  const u = await unattended({ classes: ["npm-script"], decide: "refuse", asks: [["npm run lint"]] });
  assert.equal(u.now().state, "AWAITING_OWNER_APPROVAL");
  assert.deepEqual(u.events().filter((e) => e.startsWith("DECISIONS")), ["DECISIONS_REQUESTED", "DECISIONS_CLOSED"]);
  assert.equal(u.runs(), 1);
});

test("consultations are not counted against a fixed number: each that allows something is followed by the run it allowed", async () => {
  const u = await unattended({ classes: ["npm-script", "node-file"], asks: [["npm run lint"], ["node --check src/build.mjs"], ["node --test src/build.mjs"]] });
  assert.equal(u.now().state, "AWAITING_OWNER_APPROVAL", u.now().blockReason ?? "");
  assert.equal(u.seen.filter((q) => q.step === "DELEGATION_DECISION").length, 3);
});

test("a halt while a decision waits stops it, and the delegation does not come back", async () => {
  const u = await unattended({ capabilities: ["npm run build"], asks: [["npm run build"]] });
  u.r.engine.haltProject(SYNTHETIC_OWNER, u.r.projectId, "stop");
  u.r.engine.clearProjectHalt(SYNTHETIC_OWNER, u.r.projectId);
  assert.equal(decide(u.r.db, { projectId: u.r.projectId, assignmentId: u.id, configuration: "sha256:c", folderFixed: true, places, tool: "Bash", input: { command: "npm run build" } }).kind, "none");
});

test("at the desk: a delegation never widens a reading role, an ended run or the connection's tools, and with the owner there they are still asked", async () => {
  const u = await unattended({ capabilities: ["npm run build"], asks: [[]] });
  const at = { projectId: u.r.projectId, assignmentId: u.id, runId: "RUN-x" };
  const desk = new PromptDesk({ record: () => undefined, waitMs: 60_000,
    rule: (owner, _c, tool, input) => decide(u.r.db, { projectId: owner.projectId, assignmentId: owner.assignmentId, configuration: "sha256:c", folderFixed: true, places, tool, input }) });
  const ask = (role: "implementer" | "reviewer", command: string, signal = new AbortController().signal, connection = CONNECTION) =>
    desk.port({ ...at, role }, connection, signal, { answers: true }).call("approve", { tool_name: "Bash", input: { command } }).then((r) => JSON.parse(r.content) as { behavior: string });
  assert.equal((await ask("implementer", "npm run build")).behavior, "allow");
  assert.equal(desk.pending().length, 0);
  assert.equal((await ask("reviewer", "npm run build")).behavior, "deny");
  assert.equal((await ask("implementer", "npm run build", AbortSignal.abort())).behavior, "deny");
  assert.equal((await ask("implementer", "npm run build", undefined, { ...CONNECTION, nativeTools: ["Read"] })).behavior, "deny");
  const waiting = ask("implementer", "npm install x");
  for (let i = 0; i < 200 && desk.pending().length === 0; i++) await new Promise<void>((r) => setImmediate(r));
  assert.equal(desk.pending().length, 1, "what was not delegated is put to the owner who is there");
  desk.refuseWaiting(at.projectId, at.assignmentId);
  assert.equal((await waiting).behavior, "deny");
});

const reGrant = (classes: CommandForm[]) => (db: Db, projectId: string, assignmentId: string) => { grantDelegation(db, { projectId, assignmentId, configuration: "sha256:c", classes, disclosure: delegationDisclosureDigest(), by: "owner", at: "2026-12-24T01:00:00Z" }); };

test("B-1: an allow is judged against the envelope as it stands when it is applied: narrowed, the command goes to the owner", async () => {
  const u = await unattended({ classes: ["npm-script"], during: reGrant([]), asks: [["npm run lint"], ["npm run lint"]] });
  assert.equal(u.now().state, "BLOCKED");
  assert.equal(u.runs(), 1, "nothing ran it");
  assert.equal(u.records()[0]!.disposition, "ESCALATED");
});

test("B-1: an allow is refused when the script, the connection or the folder is no longer what was judged, or the envelope was taken back", async () => {
  const changes: Array<(u: { root: string }, db: Db, p: string, a: string) => void> = [
    (u) => writeFileSync(join(u.root, "package.json"), JSON.stringify({ scripts: { lint: "node other.mjs" } })),
    (_u, db, p, a) => revokeDelegation(db, p, a),
  ];
  for (const change of changes) {
    let root = "";
    const u = await unattended({ classes: ["npm-script"], asks: [["npm run lint"], ["npm run lint"]], during: (db, p, a) => change({ root: root }, db, p, a), onRoot: (r) => { root = r; } });
    assert.equal(u.now().state, "BLOCKED");
    assert.equal(u.runs(), 1);
  }
  for (const context of [null, { configuration: "sha256:other", folderFixed: true, places }, { configuration: "sha256:c", folderFixed: false, places }]) {
    let engine!: Awaited<ReturnType<typeof unattended>>["r"]["engine"];
    const u = await unattended({ classes: ["npm-script"], asks: [["npm run lint"], ["npm run lint"]], onEngine: (e) => { engine = e; }, during: () => { engine.delegationContext = () => context; } });
    assert.equal(u.now().state, "BLOCKED", JSON.stringify(context));
    assert.equal(u.runs(), 1);
  }
});

test("B-2: a command asked twice in one run is decided once, run once and not asked about again", async () => {
  const u = await unattended({ classes: ["npm-script"], asks: [["npm run lint", "npm run lint"], ["npm run lint"]] });
  assert.equal(u.now().state, "AWAITING_OWNER_APPROVAL");
  assert.equal(u.seen.filter((q) => q.step === "DELEGATION_DECISION").length, 1);
  assert.equal(u.runs(), 2);
  assert.equal(u.records().some((x) => x.disposition === "WAITING"), false);
});

test("B-3: granting and allowing take the password each time; taking a delegation back never does", () => {
  for (const [route, body] of [["assignment-delegate", { on: true, assignmentId: "A-1" }], ["assignment-allow-escalated", { assignmentId: "A-1" }]] as const) {
    const need = stepUpFor(route, body);
    assert.deepEqual(need, { action: "delegation.grant", target: "A-1" });
    assert.equal(needsPasswordEachTime(need!.action), true);
  }
  assert.equal(stepUpFor("assignment-delegate", { on: false, assignmentId: "A-1" }), null);
});

test("with nothing for the Architect to decide, it is not called", async () => {
  const u = await unattended({ classes: ["npm-script"], asks: [["docker login -p hunter2 reg.test"]] });
  assert.equal(u.now().state, "BLOCKED");
  assert.equal(u.seen.some((q) => q.step === "DELEGATION_DECISION"), false);
});

test("what the Architect allowed is run first; then what it could not allow is put to the owner", async () => {
  const u = await unattended({ classes: ["npm-script"], asks: [["npm run lint", "npm install x"], ["npm run lint"]] });
  assert.deepEqual(u.answers.map((a) => a.behavior), ["deny", "deny", "allow"]);
  assert.equal(u.now().state, "BLOCKED");
  assert.deepEqual(u.r.engine.escalatedCommands(u.r.projectId, u.id).map((x) => x.command), ["npm install x"]);
});

test("the owner allows only what they pick, and what they went on without is never offered or judged again", async () => {
  const u = await unattended({ classes: [], asks: [["npm install a", "npm install b"], ["npm install a"]] });
  const offered = u.r.engine.escalatedCommands(u.r.projectId, u.id);
  assert.deepEqual(offered.map((x) => x.command), ["npm install a", "npm install b"]);
  assert.throws(() => u.r.engine.allowEscalated(SYNTHETIC_OWNER, u.r.projectId, u.id, []), /choose/);
  assert.throws(() => u.r.engine.allowEscalated(SYNTHETIC_OWNER, u.r.projectId, u.id, ["sha256:else"]), /choose/);
  u.r.engine.allowEscalated(SYNTHETIC_OWNER, u.r.projectId, u.id, [offered[0]!.digest]);
  await u.r.engine.runToWait(u.r.projectId, u.id);
  assert.deepEqual(u.answers.map((a) => a.behavior), ["deny", "deny", "allow"]);
  assert.equal(u.now().state, "AWAITING_OWNER_APPROVAL");
  const b = decide(u.r.db, { projectId: u.r.projectId, assignmentId: u.id, configuration: "sha256:c", folderFixed: true, places, tool: "Bash", input: { command: "npm install b" } });
  assert.notEqual(b.kind, "allow");

  const v = await unattended({ classes: ["npm-script"], decide: "escalate", asks: [["npm run lint"]] });
  answer(v.r.engine, v.r.projectId, v.id);
  assert.deepEqual(v.r.engine.escalatedCommands(v.r.projectId, v.id), []);
  assert.equal(decide(v.r.db, { projectId: v.r.projectId, assignmentId: v.id, configuration: "sha256:c", folderFixed: true, places, tool: "Bash", input: { command: "npm run lint" } }).kind, "declined", "gone on without: not put to anyone again");
});

test("a decision that names other requests or another candidate changes nothing", async () => {
  for (const spoil of ["requestId", "candidateId"]) {
    const u = await unattended({ classes: ["npm-script"], asks: [["npm run lint"], ["npm run lint"]], spoil });
    assert.equal(u.now().state, "BLOCKED", spoil);
    assert.equal(u.runs(), 1);
  }
});

test("an L01-style documentation assignment is inspected, written, reviewed and corrected without the owner being asked", async () => {
  const look: Array<string | [string, Record<string, unknown>]> = [
    ["Read", { file_path: "src/build.mjs" }], ["Grep", { pattern: "x", path: "src" }], ["Glob", { pattern: "**/*.md" }],
    "ls src", "grep -n \"x\" src/build.mjs | head -20", "cat package.json | wc -l", "git status --short", "git log --oneline -5", "git ls-files src | sort | uniq -c", "npm run build",
  ];
  const u = await unattended({ classes: ["read", "git-read"], capabilities: ["npm run build"], asks: [look, look], failFirstReview: true });
  assert.equal(u.now().state, "AWAITING_OWNER_APPROVAL");
  assert.equal(u.now().correctionCycle, 1);
  assert.deepEqual(u.answers.filter((a) => a.behavior !== "allow"), []);
  assert.deepEqual(u.events().filter((e) => e.startsWith("DECISIONS")), []);
  assert.equal(u.runs(), 2, "one implementation and one correction, nothing repeated");
});

const RECURSIVE = "rm -rf build";
test("LQ-6: a refused operation goes back to the Implementer with the Architect's safer way, and the owner carries nothing between them", async () => {
  const u = await unattended({ classes: ["read"], decide: "refuse:List the folder first with ls, and leave it in place.", asks: [[RECURSIVE], ["ls src"]] });
  assert.equal(u.now().state, "AWAITING_OWNER_APPROVAL", "only the final acceptance is left to the owner");
  assert.deepEqual(u.answers.map((a) => a.behavior), ["deny", "allow"]);
  assert.deepEqual(u.events().filter((e) => e.startsWith("DECISIONS")), ["DECISIONS_REQUESTED", "DECISIONS_GRANTED"]);
  assert.equal(u.now().correctionCycle, 0);
  const told = (u.seen.at(-1)!.input as { blockingFindings: Array<{ description: string }> }).blockingFindings;
  assert.match(told[0]!.description, /rm -rf build.*refused.*List the folder first with ls.*gives no permission/s);
  assert.equal(decide(u.r.db, { projectId: u.r.projectId, assignmentId: u.id, configuration: "sha256:c", folderFixed: true, places, tool: "Bash", input: { command: RECURSIVE } }).kind, "declined");
});

test("LQ-6: the alternative is checked like anything else, and where there is none within the delegation the owner is asked", async () => {
  const u = await unattended({ classes: ["read"], decide: (command) => (command === RECURSIVE ? "refuse:Remove the folder from inside its parent." : "escalate"), asks: [[RECURSIVE], ["rm -r build"]] });
  assert.deepEqual(u.answers.map((a) => a.behavior), ["deny", "deny"], "the instruction allowed nothing");
  assert.equal(u.now().state, "BLOCKED");
  assert.deepEqual(u.r.engine.escalatedCommands(u.r.projectId, u.id).map((x) => x.command).sort(), ["rm -r build", RECURSIVE], "with what the Architect refused, for the owner to see otherwise");
});

test("LQ-6: instructions do not go round for ever", async () => {
  const u = await unattended({ classes: ["read"], decide: "refuse:Try another way.", asks: [["rm -rf a"], ["rm -rf b"], ["rm -rf c"], ["rm -rf d"]] });
  assert.equal(u.now().state, "BLOCKED");
  assert.equal(u.seen.filter((q) => q.step === "DELEGATION_DECISION").length, 2);
  assert.equal(u.runs(), 3);
});
