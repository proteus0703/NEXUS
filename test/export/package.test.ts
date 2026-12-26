// The evidence package of one project: complete where the record is, honest where it is not, and nothing of anyone else.
// Agents are simulated; every secret, path and name below is invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openDb, allRows } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { NexusError } from "../../src/errors.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { buildEvidencePackage, type EvidenceOptions, type ExecutionSource } from "../../src/export/package.ts";
import { hostRights } from "../../src/host/elevation.ts";
import { answer } from "../../testkit/rig.ts";
import { SyntheticAuthenticator, SYNTHETIC_OWNER } from "../../testkit/synthetic.ts";
import { AGENTS, fixedClock } from "../../testkit/world.ts";
import { unzip } from "./helpers.ts";

const fake = (...parts: string[]): string => parts.join("");
const KEY = fake("sk-", "ant-", "Q".repeat(32));
const ACCESS = "accesskeyvalue0123456789";
const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

/** Two projects with their own markers; each goes through a failed review, a correction, assessment and acceptance. */
async function world() {
  const db = openDb(":memory:");
  const reviewed = new Set<string>();
  const reviewer = new SimulatedReviewer(AGENTS.reviewer, {
    override: (req) => {
      if (req.step !== "INDEPENDENT_REVIEW" || reviewed.has(req.projectId)) return undefined;
      reviewed.add(req.projectId);
      const mark = req.projectId === "ALPHA" ? "ALPHAMARK" : "BRAVOMARK";
      return {
        status: "completed", turns: 1, output: {
          schema: "nexus.review-findings/1", assignmentId: req.assignmentId, sessionId: req.sessionId, candidateId: req.input.candidateId, verdict: "fail",
          checks: req.input.requirements.map((q) => ({ requirementId: q.id, result: q.id === "R-1" ? "unmet" as const : "met" as const, method: "Simulated.", evidence: [{ kind: "log" as const, ref: "simulated review" }] })),
          findings: [{ id: "F-1", severity: "blocking", requirementIds: ["R-1"], description: `${mark} finding <img src=x onerror=alert(1)> key ${KEY} in C:\\Users\\zquill\\secret\\a.txt, access ${ACCESS}, seen by zquill`, evidence: [{ kind: "note", ref: "note:1" }] }],
        },
      };
    },
  });
  const engine = new Engine({ db, now: fixedClock(), authenticator: new SyntheticAuthenticator(), agents: [new SimulatedArchitect(AGENTS.architect), new SimulatedImplementer(AGENTS.implementer), reviewer] });
  for (const [id, mark] of [["ALPHA", "ALPHAMARK"], ["BRAVO", "BRAVOMARK"]] as const) {
    engine.registerProject({ id, name: `${mark} <script>alert(1)</script>`, workspaceRoot: `C:/synthetic/${mark}-folder` });
    engine.freezeRequirements(id, [{ id: "R-1", text: `${mark} greets.` }]);
    engine.freezeRequirements(id, [{ id: "R-1", text: `${mark} greets politely.` }, { id: "R-2", text: `${mark} exits.` }]);
    const a = engine.createAssignment(id, { title: `${mark} work`, agents: AGENTS }).id;
    engine.start(id, a);
    await engine.runToWait(id, a);
    answer(engine, id, a);
    await engine.runToWait(id, a);
    answer(engine, id, a);
  }
  return { db, engine };
}

const build = (db: ReturnType<typeof openDb>, extra: Partial<EvidenceOptions> = {}) =>
  buildEvidencePackage({ db, projectId: "ALPHA", now: () => new Date("2026-12-19T12:00:00Z"), secrets: [ACCESS], userNames: ["zquill"], ...extra });

function open(db: ReturnType<typeof openDb>, extra: Partial<EvidenceOptions> = {}) {
  const made = build(db, extra);
  const files = unzip(made.bytes);
  const text = (name: string): string => files.get(name)!.toString("utf8");
  return { ...made, files, html: text("report.html"), data: JSON.parse(text("evidence.json")), everything: [...files.values()].map((f) => f.toString("utf8")).join("\n") };
}

test("the manifest holds the SHA-256 of every file and has its own digest; it says it is not a signature", async () => {
  const { db } = await world();
  const p = open(db);
  assert.equal(p.fileName, "nexus-evidence-ALPHA-20261219T120000Z.zip");
  const listed = JSON.parse(p.files.get("manifest.json")!.toString("utf8"));
  assert.deepEqual(listed.files.map((f: { path: string }) => f.path).sort(), [...p.files.keys()].filter((n) => !n.startsWith("manifest.")).sort());
  for (const f of listed.files) {
    assert.equal(f.sha256, sha256(p.files.get(f.path)!), f.path);
    assert.equal(f.bytes, p.files.get(f.path)!.length, f.path);
  }
  const digest = sha256(p.files.get("manifest.json")!);
  assert.equal(p.manifest.digest, digest);
  assert.equal(p.files.get("manifest.sha256")!.toString("utf8"), `${digest}  manifest.json\n`);
  assert.match(listed.note, /not a signature/i);
  assert.match(p.html, /not a signature/i);
});

test("it records requirements and their versions, plans, implementations, review, correction, approvals and history", async () => {
  const { db } = await world();
  const { data, html } = open(db);
  assert.equal(data.project.id, "ALPHA");
  assert.deepEqual(data.requirements.map((s: { version: number }) => s.version), [1, 2]);
  assert.equal(data.requirements[1].digestCheck, "matches");
  assert.deepEqual(data.requirements[1].changes, { added: ["R-2"], removed: [], changed: ["R-1"] });
  const a = data.assignments[0];
  assert.equal(a.id, "A-1");
  assert.equal(a.state, "ACCEPTED");
  assert.equal(a.plan.tasks.length, 2);
  assert.equal(a.implementations.length, 2);
  for (const c of a.implementations) {
    assert.match(c.fingerprint, /^sha256:[0-9a-f]{64}$/);
    assert.equal(c.digestCheck, "matches");
    assert.ok(c.summary && c.changes.length === 1);
  }
  assert.equal(a.findings.length, 2, "the Reviewer's finding and the Architect's judgement of it");
  assert.equal(a.findings[0].severity, "blocking");
  assert.deepEqual(a.reviews.map((r: { verdict: string }) => r.verdict), ["fail", "pass"]);
  assert.equal(a.corrections.length, 1);
  assert.equal(a.corrections[0].fromCandidate, "A-1:c1");
  assert.equal(a.corrections[0].resultingCandidate, "A-1:c2");
  assert.equal(a.corrections[0].responses[0].response, "fixed");
  assert.deepEqual(a.assessments.map((x: { overall: string }) => x.overall), ["fail", "pass"]);
  assert.deepEqual(a.approvals.map((r: { requestedDecision: string; status: string }) => [r.requestedDecision, r.status]), [["approve_requirements", "approved"], ["accept_candidate", "approved"]]);
  assert.deepEqual(a.decisions.map((d: { phase: string }) => d.phase), ["decision", "decision", "confirmation"]);
  assert.ok(a.transitions.some((t: { event: string }) => t.event === "OWNER_ACCEPTED"));
  assert.ok(data.knownLimitations.length > 3);
  const limits = data.knownLimitations.join(" ");
  assert.doesNotMatch(limits, /NEXUS-05|no operating-system isolation/i, "the built-in list describes the product as it is now");
  assert.doesNotMatch(`${limits} ${html}`, /\([LNR]\d{1,2}[,)]|NEXUS-\d/, "no number from an internal record reaches an export (review E, E-10)");
  assert.match(limits, /virtual machine or container/);
  assert.match(limits, /only from inside the program/);
  assert.match(limits, /full rights of the Windows user/);
  assert.doesNotMatch(limits, /browser has no processor, memory or process limit/);
  assert.match(limits, /Where Windows held the browser to limits on memory, processor time and processes, its record says so/);
  for (const heading of ["Requirements", "Plan", "Implementations", "Review", "Corrections", "Approvals", "History", "Known limitations", "Not in this package"]) assert.ok(html.includes(heading), heading);
});

test("simulated agents and synthetic approvals are labelled as such", async () => {
  const { db } = await world();
  const { data, html } = open(db);
  const a = data.assignments[0];
  assert.ok(a.runs.every((r: { simulated: boolean }) => r.simulated === true));
  assert.equal(data.simulation.simulatedRuns, data.simulation.totalRuns);
  assert.equal(data.simulation.syntheticDecisions, data.simulation.totalDecisions);
  assert.match(html, /SIMULATED/);
  assert.match(html, /SYNTHETIC/);
});

test("nothing of another project, no token, key, credential, host path or user name appears anywhere", async () => {
  const { db } = await world();
  const { everything, html } = open(db);
  assert.ok(everything.includes("ALPHAMARK"));
  assert.doesNotMatch(everything, /BRAVO/);
  for (const bad of [KEY, ACCESS, "zquill", SYNTHETIC_OWNER, "synthetic-owner", "C:/synthetic", "C:\\\\", "C:\\Users"]) assert.ok(!everything.includes(bad), bad);
  const hashes = allRows<{ h: string }>(db, "SELECT confirmation_hash h FROM approval_requests WHERE confirmation_hash IS NOT NULL");
  assert.ok(hashes.length > 0);
  for (const { h } of hashes) assert.ok(!everything.includes(h), "confirmation hash");
  assert.match(everything, /owner-1/, "actors are still told apart");
  assert.ok(!html.includes("<script"), "no script");
  assert.ok(!html.includes("<img src=x"), "values are escaped");
  assert.ok(html.includes("&lt;script&gt;"));
  assert.doesNotMatch(html, /(src|href)\s*=\s*["']?(https?:|\/\/)/i);
});

test("one assignment can be chosen: the others of the project stay out", async () => {
  const { db, engine } = await world();
  engine.createAssignment("ALPHA", { title: "SECONDMARK follow-up", agents: AGENTS });
  assert.equal(open(db).data.assignments.length, 2);
  const one = open(db, { assignmentId: "A-1" });
  assert.deepEqual(one.data.assignments.map((a: { id: string }) => a.id), ["A-1"]);
  assert.doesNotMatch(one.everything, /SECONDMARK/);
  assert.equal(one.fileName, "nexus-evidence-ALPHA-A-1-20261219T120000Z.zip");
});

test("an unknown project, assignment or time zone is refused", async () => {
  const { db } = await world();
  const code = (c: string) => (e: unknown) => e instanceof NexusError && e.code === c;
  assert.throws(() => build(db, { projectId: "NOPE" }), code("PROJECT_NOT_FOUND"));
  assert.throws(() => build(db, { assignmentId: "A-9" }), code("ASSIGNMENT_NOT_FOUND"));
  assert.throws(() => build(db, { timeZone: "Mars/Olympus" }), code("INVALID_INPUT"));
});

test("timestamps are UTC with an explicit zone; a chosen time zone is shown beside them", async () => {
  const { db } = await world();
  const { data, html } = open(db);
  const stamps: string[] = [];
  const walk = (v: unknown, key: string): void => {
    if (typeof v === "string" && (key === "at" || key.endsWith("At"))) stamps.push(v);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(data, "");
  assert.ok(stamps.length > 20);
  for (const s of stamps) assert.match(s, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.match(html, /UTC/);
  const zoned = open(db, { timeZone: "Asia/Tokyo" });
  assert.equal(zoned.data.timeZone.shownAlsoIn, "Asia/Tokyo");
  assert.match(zoned.html, /Asia\/Tokyo/);
  assert.match(zoned.html, /2026-12-19 21:00:00/);
  assert.match(zoned.html, /2026-12-19T12:00:00\.000Z/);
});

test("what is not recorded is listed as missing, never filled in", async () => {
  const { db, engine } = await world();
  engine.registerProject({ id: "EMPTY", name: "empty", workspaceRoot: "C:/synthetic/empty-folder" });
  const items = (projectId: string) => open(db, { projectId }).data.missing.map((m: { item: string }) => m.item);
  assert.deepEqual(items("EMPTY"), ["requirements", "assignments", "execution records", "test results", "git references", "screenshots"]);
  assert.deepEqual(items("ALPHA"), ["execution records", "test results", "git references", "screenshots"]);
  engine.createAssignment("ALPHA", { title: "not started", agents: AGENTS });
  const second = open(db, { assignmentId: "A-2" }).data;
  for (const item of ["architect plan (A-2)", "implementation (A-2)", "independent review (A-2)", "owner decisions (A-2)"]) assert.ok(second.missing.some((m: { item: string }) => m.item === item), item);
  assert.equal(second.assignments[0].plan, null);
});

test("size limits are applied and stated", async () => {
  const { db } = await world();
  const p = open(db, { limits: { maxTextLength: 40, maxItems: 3 } });
  assert.equal(p.data.assignments[0].transitions.length, 3);
  assert.ok(p.data.truncations.some((t: { what: string }) => /transitions/.test(t.what)));
  assert.ok(p.data.assignments[0].findings[0].description.length <= 60);
  assert.ok(p.data.truncations.some((t: { what: string }) => /long text/.test(t.what)));
  assert.match(p.html, /Truncated/);
});

// ---- execution evidence ----------------------------------------------------------------------------------

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("not-a-real-picture")]);

function source(db: ReturnType<typeof openDb>): ExecutionSource {
  const run = allRows<{ id: string }>(db, "SELECT id FROM agent_runs WHERE project_id='ALPHA' AND step='IMPLEMENTATION'")[0]!.id;
  const other = allRows<{ id: string }>(db, "SELECT id FROM agent_runs WHERE project_id='BRAVO' AND step='IMPLEMENTATION'")[0]!.id;
  const root = "E:\\somewhere\\var\\exec";
  const item = (id: string, kind: "screenshot" | "command", label: string, data: Buffer, runId = run) => ({
    id, kind, label, data, file: `evidence/ALPHA/${runId}/${id}.${kind === "screenshot" ? "png" : "txt"}`, sha256: sha256(data), bytes: data.length, createdAt: "2026-12-19T11:00:00.000Z",
  });
  const items = [
    item("EVD-test", "command", "node-test test/greet.test.js", Buffer.from(`node-test test/greet.test.js\noutcome: succeeded, exit code 0\n--- stdout ---\nok at ${root}\\workspaces\\ALPHA\\src\\greet.js\nAPI_KEY=${fake("zz", "topsecretvalue")}\nℹ tests 2\nℹ pass 2\nℹ fail 0\n--- stderr ---\n\n`)),
    item("EVD-git", "command", "git commit", Buffer.from("git commit\noutcome: succeeded, exit code 0\n--- stdout ---\n[main (root-commit) 1a2b3c4] Implement the greeting page\n 2 files changed\n--- stderr ---\n\n")),
    item("EVD-shot", "screenshot", "reviewer: phone width", PNG),
    item("EVD-gone", "command", "node-script x.js", Buffer.from("x")),
    item("EVD-fake", "screenshot", "not a picture", Buffer.from("<html>")),
    item("EVD-orphan", "command", "BRAVOMARK stray", Buffer.from("BRAVOMARK"), other),
  ];
  const record = (id: string, runId: string, assignmentId: string, summary: string) => ({
    id, projectId: "ALPHA", assignmentId, runId, role: "implementer" as const, kind: "process" as const, summary, outcome: "succeeded",
    startedAt: "2026-12-19T11:00:00.000Z", endedAt: "2026-12-19T11:00:01.000Z", pid: 4242,
  });
  return {
    host: {
      root,
      records: ({ projectId } = {}) => (projectId === "ALPHA" ? [record("EXR-1", run, "A-1", "node-test test/greet.test.js"), record("EXR-2", "", "", `workspace ${root}\\workspaces\\ALPHA`), record("EXR-3", other, "A-1", "BRAVOMARK stray")] : []),
      evidence: (projectId) => (projectId === "ALPHA" ? items.map(({ data: _data, ...rest }) => rest) : []),
      readEvidence: (_projectId, id) => {
        if (id === "EVD-gone") throw new NexusError("PATH_REFUSED", "the evidence file at E:\\somewhere\\x has been altered since it was recorded");
        const found = items.find((i) => i.id === id)!;
        const { data, ...rest } = found;
        return { item: rest, data };
      },
    },
  };
}

test("execution records, test results, git references and screenshots of this project's runs are included", async () => {
  const { db } = await world();
  const p = open(db, { executionService: source(db), includeScreenshots: true });
  const x = p.data.execution;
  assert.deepEqual(x.records.map((r: { id: string }) => r.id), ["EXR-1", "EXR-2"]);
  assert.match(x.records[1].summary, /^workspace <execution-root>/);
  assert.deepEqual(x.testResults.map((t: Record<string, unknown>) => [t.command, t.outcome, t.exitCode, t.tests, t.passed, t.failed]), [["node-test test/greet.test.js", "succeeded", 0, 2, 2, 0]]);
  assert.deepEqual(x.gitReferences.map((g: Record<string, unknown>) => [g.branch, g.commit, g.subject]), [["main", "1a2b3c4", "Implement the greeting page"]]);
  const byId = new Map(x.evidence.map((e: { id: string }) => [e.id, e]));
  const text = byId.get("EVD-test") as { path: string; alteredByRedaction: boolean; sha256AsRecorded: string | null };
  assert.equal(text.alteredByRedaction, true);
  assert.equal(text.sha256AsRecorded, null, "a hash of the unredacted text would let a guess at the secret be checked");
  assert.ok(!p.files.get(text.path)!.toString().includes("topsecretvalue"));
  assert.ok(!p.everything.includes("somewhere"));
  const shot = byId.get("EVD-shot") as { path: string; sha256AsRecorded: string };
  assert.ok(p.files.get(shot.path)!.equals(PNG));
  assert.equal(shot.sha256AsRecorded, sha256(PNG));
  assert.match(p.html, new RegExp(`data:image/png;base64,${PNG.toString("base64").slice(0, 20)}`));
  assert.equal((byId.get("EVD-gone") as { path: null }).path, null);
  assert.equal((byId.get("EVD-fake") as { path: null }).path, null);
  assert.ok(p.data.missing.some((m: { item: string }) => m.item === "evidence EVD-gone"));
  assert.doesNotMatch(p.everything, /BRAVO/);
  assert.ok(!p.data.missing.some((m: { item: string }) => m.item === "screenshots"));
});

test("evidence beyond the size limits is left out or cut, and the package says so", async () => {
  const { db } = await world();
  const few = open(db, { executionService: source(db), limits: { maxEvidenceFiles: 1 } });
  assert.equal([...few.files.keys()].filter((n) => n.startsWith("evidence/")).length, 1);
  assert.ok(few.data.truncations.some((t: { what: string }) => /evidence/.test(t.what)));
  const cut = open(db, { executionService: source(db), includeScreenshots: true, limits: { maxTextFileBytes: 64, maxScreenshotBytes: 8 } });
  for (const [name, data] of cut.files) if (name.startsWith("evidence/")) assert.ok(data.length <= 64 + 80, name);
  assert.ok(![...cut.files.keys()].some((n) => n.endsWith(".png")));
  assert.match(cut.html, /Truncated/);
});

// NEXUS-07 (R11): a picture cannot be scanned, so it is not passed on unless someone asks for it.
test("screenshots are left out unless asked for, and are not reported as missing", async () => {
  const { db } = await world();
  for (const includeScreenshots of [undefined, false, "yes" as unknown as boolean]) {
    const p = open(db, { executionService: source(db), includeScreenshots });
    assert.ok(![...p.files.keys()].some((n) => n.endsWith(".png")), `no picture file with ${includeScreenshots}`);
    assert.doesNotMatch(p.html, /data:image/);
  }
  const p = open(db, { executionService: source(db) });
  const shot = p.data.execution.evidence.find((e: { id: string }) => e.id === "EVD-shot");
  assert.equal(shot.path, null);
  assert.equal(shot.sha256AsRecorded, null);
  assert.match(shot.note, /left out: screenshots are included only when asked for/);
  assert.deepEqual([p.data.screenshots.included, p.data.screenshots.inPackage, p.data.screenshots.leftOut], [false, 0, 1]);
  assert.ok(p.data.excluded.some((x: string) => /^1 screenshot\(s\) were recorded and left out/.test(x)));
  assert.ok(!p.data.missing.some((m: { item: string }) => m.item === "screenshots"), "recorded and left out is not the same as never recorded");
  assert.match(p.data.knownLimitations.join(" "), /Screenshots are not scanned or redacted/);
});

test("screenshots that were asked for are included, and the package says plainly that nothing in them was checked", async () => {
  const { db } = await world();
  const p = open(db, { executionService: source(db), includeScreenshots: true });
  assert.deepEqual([p.data.screenshots.included, p.data.screenshots.inPackage, p.data.screenshots.leftOut], [true, 1, 0]);
  assert.match(p.data.screenshots.statement, /NOT scanned/);
  assert.match(p.html, /<p class="banner">SCREENSHOTS: 1 screenshot\(s\)[^<]*NOT scanned/);
  assert.doesNotMatch(open(db).html, /SCREENSHOTS:/, "with none in it there is nothing to warn of");
});

// NEXUS-07 (R14): the package says which rights NEXUS had, and does not guess.
test("the package says which rights and which Node.js NEXUS had when it was made", async () => {
  const { db } = await world();
  const high = open(db, { host: { state: "elevated", integrity: "high" } });
  assert.deepEqual([high.data.host.administratorRights, high.data.host.integrity, high.data.host.nodeVersion], ["elevated", "high", process.versions.node]);
  assert.match(high.data.host.statement, /was running with administrator rights \(integrity level high\)/);
  assert.match(high.data.host.statement, /does not say what rights NEXUS had when the recorded work was done/);
  assert.match(high.html, /<p class="banner">ADMINISTRATOR RIGHTS:/);
  const plain = open(db, { host: { state: "not-elevated", integrity: "medium" } });
  assert.match(plain.html, /without administrator rights \(integrity level medium\)/);
  assert.doesNotMatch(plain.html, /ADMINISTRATOR RIGHTS:/);
  const unlooked = open(db);
  assert.equal(unlooked.data.host.administratorRights, "unknown", "nothing has looked in this process yet");
  assert.match(unlooked.html, /was not determined/);
});

test("what NEXUS already found about its rights is used when the caller gives none", async () => {
  const { db } = await world();
  const found = await hostRights();
  assert.equal(open(db).data.host.administratorRights, found.state);
});

test("each program's record says what held it", async () => {
  const { db } = await world();
  const given = source(db);
  const enforces = { filesystem: "application", network: "application", memory: "os", cpu: "os", processes: "os", duration: "application", output: "application", disk: "application", cleanup: "os" } as const;
  const usage = (backend: "windows-job" | "node-permission", privileges: "os" | "none") => ({ backend, enforces: { ...enforces, privileges }, limits: { memoryMb: 1, cpuPercent: 1, processes: 1, durationMs: 1, outputBytes: 1, diskMb: 1 }, wallMs: 1, outputBytes: 0 });
  const records = given.host.records({ projectId: "ALPHA" });
  const p = open(db, { executionService: { host: { ...given.host, records: () => [{ ...records[0]!, usage: usage("windows-job", "os") }, { ...records[0]!, id: "EXR-9", usage: usage("node-permission", "none") }, records[1]!] } } });
  assert.deepEqual(p.data.execution.records.map((r: { heldBy: { backend: string; enforces: { privileges: string } } | null }) => r.heldBy && [r.heldBy.backend, r.heldBy.enforces.privileges]), [["windows-job", "os"], ["node-permission", "none"], null]);
  assert.match(p.html, /windows-job: no administrator rights, enforced by the operating system/);
  assert.match(p.html, /node-permission: the rights NEXUS had/);
});

// NEXUS-07 (R13): nothing here is tamper evidence by itself, and the package must not read as if it were.
test("the package says what its digests can and cannot show, and what would show more", async () => {
  const { db } = await world();
  const p = open(db);
  const note = JSON.parse(p.files.get("manifest.json")!.toString("utf8")).note as string;
  assert.match(note, /by someone who did not also rewrite this manifest/);
  assert.match(note, /not a signature/);
  assert.match(p.html, /agrees with the digest stored beside it: that finds damage, not a deliberate change/);
  assert.match(p.html, /keep the SHA-256 of manifest\.json in a place NEXUS and the programs it runs cannot write/);
  assert.match(p.html, /not that the record it was made from was never altered/);
  assert.match(p.html, /no other file/);
});
