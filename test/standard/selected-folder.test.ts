// Requirement A, end to end: a whole assignment in an existing codebase the owner selected, with a separate blueprint folder, through the real
// engine, execution service, provider service, native adapter and supervision.
// SYNTHETIC: the "program" is a stand-in in this process, as in the Q7 rehearsal. No vendor program is started, no model is called.
import { simulatedChecks } from "../../src/simulated.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NativeLauncher, NativeProcess } from "../../src/adapters/claude-code/native-adapter.ts";
import { runAll } from "../../src/cleanup.ts";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { ExecutionService } from "../../src/execution/service.ts";
import { USE_DEFAULTS } from "../../src/providers/catalogue.ts";
import { BLUEPRINT_LIMITS, readBlueprintDocs, saveBlueprint, type BlueprintDocs } from "../../src/runner/blueprint.ts";
import { PROMPT_TOOL_FULL } from "../../src/runner/prompts.ts";
import { providerHooks, ProviderService } from "../../src/runner/service.ts";
import { providerTask } from "../../src/runner/task.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { standardDisclosureDigest, STANDARD_DISCLOSURE } from "../../src/standard/disclosure.ts";
import { runHooks } from "../../src/workspace/limits.ts";
import { answer } from "../../testkit/rig.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { UiActions, type Body, type RouteName } from "../../src/ui/actions.ts";
import { buildAssignmentModel } from "../../src/ui/readmodel.ts";
import { Scheduler } from "../../src/workspace/scheduler.ts";
import { DEMO_MARKER_KEY } from "../../src/ui/confine.ts";
import { cleanupScratch, scratchDir } from "../ui/harness.ts";
import { after } from "node:test";
import { AGENTS } from "../../testkit/world.ts";

after(cleanupScratch);
const P = "P-own";
const ACK = { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase };
const arg = (args: string[], flag: string): string | undefined => { const at = args.indexOf(flag); return at < 0 ? undefined : args[at + 1]; };
interface Task { deliveryRequired?: boolean; step: string; role: string; ids: { assignmentId: string; sessionId: string; projectId: string }; requirements: Array<{ id: string }>; input: Record<string, unknown>; allowedPaths: string[] | null; blueprint?: BlueprintDocs }

function documentFor(t: Task): unknown {
  const evidence = [{ kind: "file", ref: "src/added.js" }];
  const candidateId = (t.input.candidateId ?? (t.input.candidate as { id?: string } | undefined)?.id) as string;
  switch (t.step) {
    case "ARCHITECTURE_ASSESSMENT":
      return { schema: "nexus.implementation-assignment/1", assignmentId: t.ids.assignmentId, projectId: t.ids.projectId, requirementsSnapshot: (({ id, version, digest }) => ({ id, version, digest }))(t.input.snapshot as { id: string; version: number; digest: string }), summary: "One file is added.",
        tasks: [{ id: "T1", description: "Add the file", requirementIds: ["R-1"] }], workspace: { root: ".", allowedPaths: ["src"] } };
    case "IMPLEMENTATION": case "CORRECTION":
      return { schema: "nexus.implementation-report/1", assignmentId: t.ids.assignmentId, sessionId: t.ids.sessionId, status: "completed", summary: "one file added",
        changes: [{ path: "src/added.js", description: "added" }], requirementCoverage: t.requirements.map((r) => ({ requirementId: r.id, status: "implemented", evidence })), ...(t.deliveryRequired ? { delivery: { kind: "script", summary: "Stand-in delivery.", reach: "this-computer", prerequisites: [], install: [], launch: ["Run it."], use: ["Read its output."], limitations: [] } } : {}) };
    case "VERIFICATION_BRIEFING":
      return { schema: "nexus.review-brief/1", assignmentId: t.ids.assignmentId, sessionId: t.ids.sessionId, candidateId, instructions: "Verify every requirement." };
    case "INDEPENDENT_REVIEW":
      return { schema: "nexus.review-findings/1", assignmentId: t.ids.assignmentId, sessionId: t.ids.sessionId, candidateId, verdict: "pass", findings: [], checks: simulatedChecks(t.requirements, []) };
    default:
      return { schema: "nexus.verification-result/1", assignmentId: t.ids.assignmentId, sessionId: t.ids.sessionId, candidateId, overall: "pass", results: t.requirements.map((r) => ({ requirementId: r.id, result: "met", evidence })), ...(t.deliveryRequired ? { delivery: { result: "met", evidence } } : {}) };
  }
}

/** The stand-in program: it reports what it was started with, and as the builder adds one file where it was started. */
function program() {
  const launches: Array<{ role: string; step: string; args: string[]; cwd: string; task: Task; env: Record<string, string> }> = [];
  const launcher: NativeLauncher = {
    launch(spec): NativeProcess {
      const t = JSON.parse(spec.input) as Task;
      launches.push({ role: t.role, step: t.step, args: spec.args, cwd: spec.cwd, task: t, env: spec.env });
      // What a program leaves in its temporary folder is not a change to the work.
      writeFileSync(join(spec.env.TEMP!, "scratch.tmp"), "temporary");
      const sid = arg(spec.args, "--resume") ?? arg(spec.args, "--session-id")!;
      const model = arg(spec.args, "--model")!;
      const asks = arg(spec.args, "--permission-prompt-tool") !== undefined;
      const mode = arg(spec.args, "--permission-mode") === "manual" ? "default" : arg(spec.args, "--permission-mode");
      const line = (o: Record<string, unknown>) => JSON.stringify({ session_id: sid, ...o });
      const use = (name: string, n: number) => line({ type: "assistant", parent_tool_use_id: null, message: { id: `m${n}`, model, content: [{ type: "tool_use", id: `tu_${n}`, name, input: {} }] } });
      async function* out() {
        yield line({ type: "system", subtype: "init", model, claude_code_version: "2.1.354", apiKeySource: "none", permissionMode: mode,
          tools: [...arg(spec.args, "--tools")!.split(","), "StructuredOutput", ...(asks ? [PROMPT_TOOL_FULL] : [])], mcp_servers: asks ? [{ name: "nexus", status: "connected" }] : [], plugins: [] });
        yield use("Read", 1);
        if (t.role === "implementer") {
          writeFileSync(join(spec.cwd, "src", "added.js"), "export const added = true;\n");
          yield use("Write", 2);
        }
        const doc = documentFor(t);
        yield line({ type: "result", subtype: "success", is_error: false, num_turns: 4, result: JSON.stringify(doc), structured_output: doc, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } });
      }
      return { lines: out(), exited: Promise.resolve({ code: 0, signal: null }), kill: async () => {} };
    },
  };
  return { launcher, launches };
}

/** Every file under `root` with its bytes and its time of last change. */
function everything(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const visit = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name), rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) { found.set(`${rel}/`, "folder"); visit(full, `${rel}/`); }
      else found.set(rel, `${readFileSync(full).toString("hex")} @${statSync(full).mtimeMs}`);
    }
  };
  visit(root, "");
  return found;
}

async function world() {
  const t = tempDir("own-");
  // The owner's existing codebase, with its repository and its installed dependencies, and their documents beside it.
  const codebase = join(t.dir, "Projects", "my-app");
  mkdirSync(join(codebase, "src"), { recursive: true });
  mkdirSync(join(codebase, ".git", "refs"), { recursive: true });
  mkdirSync(join(codebase, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(codebase, "package.json"), "{ \"name\": \"my-app\" }\n");
  writeFileSync(join(codebase, "src", "index.js"), "export const one = 1;\n");
  writeFileSync(join(codebase, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(codebase, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  const docs = join(t.dir, "Documents", "my-app-blueprint");
  mkdirSync(join(docs, "design"), { recursive: true });
  writeFileSync(join(docs, "requirements.md"), "# Requirements\nThe app adds a file.\n");
  writeFileSync(join(docs, "design", "plan.txt"), "Keep src/index.js as it is.\n");
  writeFileSync(join(docs, "diagram.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));

  // In a disposable folder the server's gate accepts, so that its routes can be asked too.
  const home = scratchDir();
  mkdirSync(home, { recursive: true });
  const db = openDb(join(home, "nexus.db"));
  db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(DEMO_MARKER_KEY, "{}");
  const execution = new ExecutionService({ db, root: join(t.dir, "exec") });
  const stand = program();
  mkdirSync(join(t.dir, "provider"), { recursive: true });
  const providers = new ProviderService({
    db, dir: join(t.dir, "provider"), execution, authenticator: new SyntheticAuthenticator(), standInProviders: true, nativeLauncher: stand.launcher,
    environment: () => ({ PATH: "C:\\bin" }), rights: async () => ({ state: "not-elevated", integrity: null, reason: "" }), askProgram: async () => ({ code: 1, out: "" }),
  });
  const simulated = [new SimulatedArchitect(AGENTS.architect, {}), new SimulatedImplementer(AGENTS.implementer, {}), new SimulatedReviewer(AGENTS.reviewer, {})];
  const engine = new Engine({ db, hooks: providerHooks(db, runHooks(db), providers, execution), authenticator: new SyntheticAuthenticator(), agents: providers.route(execution.route(simulated)) });
  const root = await execution.useSelectedFolder(P, codebase);
  engine.registerProject({ id: P, name: "My app", workspaceRoot: root });
  engine.freezeRequirements(P, [{ id: "R-1", text: "src/added.js is added. Nothing else changes." }]);
  saveBlueprint(db, P, docs);
  const made = (name: string, use: "reads" | "builds") => {
    const d = USE_DEFAULTS["claude-code"]![use];
    const id = providers.saveConnection(SYNTHETIC_OWNER, { name, providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "automatic", tools: [], nativeTools: d.nativeTools, permissionMode: d.permissionMode, acceptCharges: true }).id;
    providers.consent(SYNTHETIC_OWNER, id, { acknowledgement: ACK, runs: 5, days: 1 });
    return id;
  };
  const ids = { architect: made("Architect", "reads"), implementer: made("Implementer", "builds"), reviewer: made("Reviewer", "reads") };
  for (const role of ["architect", "implementer", "reviewer"] as const) providers.setRole(P, role, ids[role]);
  return { db, dir: t.dir, engine, providers, execution, root, codebase, docs, ...stand, close: () => runAll(() => providers.close(), () => execution.close(), () => db.close(), t.cleanup) };
}

test("a whole assignment runs in the owner's existing codebase: every role is started in that folder, with its own access, and the blueprint goes to the Architect and the Reviewer only", async () => {
  const w = await world();
  try {
    const before = everything(w.codebase);
    const documents = everything(w.docs);
    assert.equal(w.launches.length, 0, "choosing the folders started nothing");
    assert.deepEqual(everything(w.codebase), before, "and wrote nothing");

    const a = w.engine.createAssignment(P, { title: "add a file", agents: AGENTS });
    w.engine.start(P, a.id);
    let s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "REQUIREMENTS_APPROVAL", s.blockReason ?? "");
    assert.equal(s.plan!.workspace.root.toLowerCase(), w.codebase.toLowerCase(), "the plan is for the owner's folder");
    assert.deepEqual(new Map([...everything(w.codebase)].filter(([path]) => !path.startsWith(".nexus/"))), before, "planning changed nothing of the work");
    answer(w.engine, P, a.id);
    s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "AWAITING_OWNER_APPROVAL", s.blockReason ?? "");
    assert.deepEqual(w.launches.map((l) => [l.role, l.step]), [["architect", "ARCHITECTURE_ASSESSMENT"], ["implementer", "IMPLEMENTATION"], ["architect", "VERIFICATION_BRIEFING"], ["reviewer", "INDEPENDENT_REVIEW"], ["architect", "ARCHITECT_ASSESSMENT"]]);

    // Working directory: the folder the owner selected, for every role. Never a folder of NEXUS's own.
    for (const l of w.launches) assert.equal(l.cwd, w.root, `${l.step} is started in the selected folder`);
    assert.deepEqual(readdirSync(join(w.dir, "exec", "workspaces")), [], "no workspace of NEXUS's own stands in for it");
    // Role access, as the provider enforces it: the readers have no writing tool, the builder has.
    const [plan, build, review, verify] = w.launches as [typeof w.launches[0], typeof w.launches[0], typeof w.launches[0], typeof w.launches[0]];
    for (const l of [plan, review, verify]) {
      assert.equal(arg(l.args, "--tools"), "Read,Glob,Grep");
      assert.equal(arg(l.args, "--permission-mode"), "dontAsk");
      assert.match(arg(l.args, "--disallowedTools") ?? "", /Edit/);
    }
    assert.equal(arg(build.args, "--tools"), "Read,Glob,Grep,Edit,Write,Bash");
    assert.equal(arg(build.args, "--permission-mode"), "manual");
    for (const l of w.launches) assert.equal(l.args.includes("--add-dir"), false, "no role is given another folder");
    // The provider is not told where the folder is.
    for (const l of w.launches) assert.equal(JSON.stringify(l.task).toLowerCase().includes(w.codebase.toLowerCase().replaceAll("\\", "\\\\")), false);

    // Blueprint: handed to the Architect and the Reviewer, with what was left out named; not to the Implementer.
    for (const l of [plan, review, verify]) {
      // AO-6: a continued conversation that was given the documents is not sent them again while they are unchanged.
      if (arg(l.args, "--resume") !== undefined && typeof l.task.blueprint === "string") { assert.match(l.task.blueprint, /given earlier/, l.step); continue; }
      assert.deepEqual(l.task.blueprint!.files, [{ path: "design/plan.txt", text: "Keep src/index.js as it is.\n" }, { path: "requirements.md", text: "# Requirements\nThe app adds a file.\n" }], l.step);
      assert.deepEqual(l.task.blueprint!.leftOut, [{ path: "diagram.png", why: "not a text document NEXUS hands over (by its file type)" }]);
      assert.match(l.task.blueprint!.note, /read them, and change none of them/);
      // D3: one entry was not handed over, so the task itself says it is not the whole blueprint.
      assert.equal(l.task.blueprint!.complete, false);
      assert.equal(l.task.blueprint!.enumerationComplete, true);
      assert.match(l.task.blueprint!.note, /THIS IS NOT THE WHOLE BLUEPRINT: do not take what is here for all of it, and say in your answer what you could not see\./);
      assert.equal(JSON.stringify(l.task.blueprint).includes("Documents"), false, "where the blueprint folder is, is not said");
    }
    assert.equal(build.task.blueprint, undefined, "the Implementer gets the requirements and the approved plan");
    assert.deepEqual(build.task.requirements.map((r) => r.id), ["R-1"]);
    assert.deepEqual(build.task.allowedPaths, ["src"]);
    assert.deepEqual(everything(w.docs), documents, "no blueprint document was changed");
    // LQ-4: every role is told what a dot in recorded output stands for, and no role is told where the folder is.
    for (const l of w.launches) {
      assert.match((l.task as unknown as { instructions: string }).instructions, /recorded by NEXUS, "\." stands for the selected project's root folder/, l.step);
      assert.equal(JSON.stringify(l.task).includes(JSON.stringify(w.dir).slice(1, -1)), false, `${l.step} is given no path of this computer`);
    }

    // The original files, the repository and the dependencies are as they were; the one new file is where the plan allowed.
    const after = everything(w.codebase);
    assert.match(after.get("src/added.js") ?? "", new RegExp(`^${Buffer.from("export const added = true;\n").toString("hex")} `));
    after.delete("src/added.js");
    // Besides it, only NEXUS's own storage folder is new, with nothing left in it of the runs that ended.
    const stored = [...after.keys()].filter((path) => path.startsWith(".nexus/"));
    assert.ok(stored.length > 0 && !stored.some((path) => /\.tmp$|snapshot/.test(path)), stored.join(", "));
    for (const path of stored) after.delete(path);
    assert.deepEqual(after, before);
    for (const l of w.launches) assert.ok(l.env.TEMP!.startsWith(join(w.root, ".nexus", "temp")), l.env.TEMP);
    assert.deepEqual(w.providers.store.runs().map((r) => [r.role, r.status]), [["architect", "completed"], ["implementer", "completed"], ["architect", "completed"], ["reviewer", "completed"], ["architect", "completed"]]);
    // Accepted through the server's own route, which then builds the delivery folder by itself.
    const actions = new UiActions(w.engine, w.db, SYNTHETIC_OWNER, new Scheduler(w.engine), w.execution, w.providers);
    const act = async (route: RouteName, body: Body) => actions.handle(route, body) as Promise<Record<string, unknown>>;
    const req = w.engine.approvals.openRequest(P, a.id)!;
    const asked = { requestId: req.id, projectId: P, assignmentId: a.id, requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision };
    assert.equal(w.execution.delivered(P), null, "nothing is delivered before it is accepted");
    if ((await act("decision", { ...asked, verdict: "approve" })).outcome === "awaiting_confirmation") await act("confirm", asked);
    assert.equal(w.engine.get(P, a.id)!.state, "ACCEPTED");
    assert.equal(w.execution.delivered(P)?.state, "complete", w.execution.delivered(P)?.problem);
    const h = w.engine.history(P, a.id)!;
    const c = h.candidates.find((x) => x.id === h.assignment.currentCandidateId)!;
    const unchanged = () => w.providers.workspaceAsLeftBy(P, h.runs.filter((r) => r.step === "ARCHITECT_ASSESSMENT").at(-1)!.id, true);
    const delivered = await w.execution.deliver(P, "My app", { assignmentId: a.id, candidateId: c.id, unchanged });
    assert.equal(delivered!.state, "complete", delivered!.problem);
    assert.deepEqual(Object.keys(delivered!.files).sort(), ["package.json", "src/added.js", "src/index.js"]);
    assert.equal(readFileSync(join(w.root, "My app_Complete", "src", "added.js"), "utf8"), "export const added = true;\n");
    assert.equal(w.launches.length, 5, "no model was called to deliver");
    // The same through the server's own routes, which choose what the folder is held against from the record.
    assert.equal(((await act("project-deliver", { projectId: P, assignmentId: a.id })).delivered as { state: string }).state, "complete");
    assert.equal(w.launches.length, 5);
    const report = await act("project-storage", { projectId: P }) as unknown as { purge: { files: Array<{ path: string; bytes: number }> } };
    assert.deepEqual(report.purge.files.map((f) => f.path), [".nexus/temp", ".nexus/cache", ".nexus/runs"].filter((p) => existsSync(join(w.root, p))));
    await assert.rejects(act("project-purge", { projectId: P, files: [{ path: ".nexus/temp", bytes: 1 }] }), /look at it again/);
    const purged = await act("project-purge", { projectId: P, files: report.purge.files }) as unknown as { kept: unknown[]; removed: unknown[] };
    assert.deepEqual([purged.kept, purged.removed.length], [[], report.purge.files.length]);
    const phases = w.engine.approvals.decisionLog(P).map((r) => r.phase).filter((p) => /purge/.test(p));
    assert.deepEqual(phases.slice(-2), ["purge of development files confirmed", "development files purged"]);
    assert.equal(existsSync(join(w.root, ".nexus", "temp")), false);
    assert.ok(existsSync(join(w.root, "My app_Complete", "src", "added.js")) && existsSync(join(w.root, ".git", "HEAD")));
    writeFileSync(join(w.root, "src", "index.js"), "export const one = 2;\n");
    assert.match((await w.execution.deliver(P, "My app", { assignmentId: a.id, candidateId: c.id, unchanged }))!.problem!, /no longer holds what was verified/);
    assert.equal(readFileSync(join(w.root, "My app_Complete", "src", "index.js"), "utf8"), "export const one = 1;\n", "what was delivered stays");
  } finally { await w.close(); }
});

test("a blueprint folder that is not there stops the Architect's run before anything starts, and a project folder that is not there stops every run: nothing stands in", async () => {
  const w = await world();
  try {
    renameSync(w.docs, `${w.docs}-moved`);
    const a = w.engine.createAssignment(P, { title: "add a file", agents: AGENTS });
    w.engine.start(P, a.id);
    let s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "BLOCKED");
    assert.match(s.blockReason ?? "", /BLUEPRINT_UNAVAILABLE: The blueprint folder of this project cannot be read\. There is no folder at .*my-app-blueprint\./);
    assert.equal(w.launches.length, 0, "the program was not started without the documents");
    renameSync(`${w.docs}-moved`, w.docs);

    // The project folder gone: refused in the owner's words, and no run in any other folder.
    const b = w.engine.createAssignment(P, { title: "second", agents: AGENTS });
    renameSync(w.codebase, `${w.codebase}-moved`);
    w.engine.start(P, b.id);
    s = await w.engine.runToWait(P, b.id);
    assert.equal(s.state, "BLOCKED");
    assert.match(s.blockReason ?? "", /There is no folder at .*my-app\. It may have been moved, renamed or deleted\./);
    assert.equal(w.launches.length, 0);
    assert.equal(existsSync(w.codebase), false, "nothing was made in its place");
    assert.equal(w.execution.host.workspaceOf(P), w.root, "the record still names the folder the owner chose");
    assert.match(w.execution.describe(P, false).project!.problem ?? "", /There is no folder at/);
    renameSync(`${w.codebase}-moved`, w.codebase);
    assert.equal(w.execution.describe(P, false).project!.problem, null);
    assert.equal(w.execution.describe(P, false).project!.selected, true);
    assert.equal(w.execution.describe(P, false).project!.workspace, w.root, "shown by its full path");
  } finally { await w.close(); }
});

test("the blueprint documents are bounded, and what is not handed over is named", () => {
  const t = tempDir("bp-");
  try {
    const docs = join(t.dir, "docs");
    mkdirSync(join(docs, ".git"), { recursive: true });
    mkdirSync(join(docs, "a", "b"), { recursive: true });
    writeFileSync(join(docs, ".git", "HEAD.md"), "not read");
    writeFileSync(join(docs, "big.md"), "x".repeat(300));
    writeFileSync(join(docs, "one.md"), "1".repeat(60));
    writeFileSync(join(docs, "two.md"), "2".repeat(60));
    writeFileSync(join(docs, "binary.txt"), Buffer.from([65, 0, 66]));
    writeFileSync(join(docs, "a", "b", "deep.md"), "deep");
    const read = readBlueprintDocs(docs, { ...BLUEPRINT_LIMITS, maxFileBytes: 100, maxTotalBytes: 100, maxDepth: 2 });
    assert.deepEqual(read.files.map((f) => f.path), ["one.md"]);
    assert.deepEqual(read.leftOut.map((l) => [l.path, l.why.split(" ").slice(0, 2).join(" ")]), [[".git/", "version-control data,"], ["a/b/", "folders nested"], ["big.md", "larger than"], ["binary.txt", "not text"], ["two.md", "the documents"]]);
    assert.match(read.note, /1 document\(s\) are given in full; 5 entries were not handed over/);
    assert.equal(read.complete, false);
    assert.equal(read.enumerationComplete, false, "a folder below the depth limit was not listed");
    assert.match(read.note, /THIS IS NOT THE WHOLE BLUEPRINT, and not everything in the folder was even listed/);
    // A folder that is handed over whole says so, and only then.
    const whole = join(t.dir, "whole");
    mkdirSync(whole);
    writeFileSync(join(whole, "all.md"), "all");
    const all = readBlueprintDocs(whole);
    assert.deepEqual([all.complete, all.enumerationComplete, all.leftOut.length], [true, true, 0]);
    assert.match(all.note, /This is the whole folder\.$/);
    assert.doesNotMatch(all.note, /NOT THE WHOLE/);
    // The task itself: for the Architect and the Reviewer, not for the Implementer, whatever is passed.
    const req = (step: string, role: string) => ({ step, role, maxTurns: 5, projectId: "P", assignmentId: "A", sessionId: "S", input: {}, context: { requirements: [], allowedPaths: [], workspaceRoot: "C:/x" } }) as never;
    assert.ok(JSON.parse(providerTask(req("ARCHITECTURE_ASSESSMENT", "architect"), true, read)).blueprint);
    assert.ok(JSON.parse(providerTask(req("INDEPENDENT_REVIEW", "reviewer"), true, read)).blueprint);
    assert.equal(JSON.parse(providerTask(req("IMPLEMENTATION", "implementer"), true, read)).blueprint, undefined);
    assert.equal(JSON.parse(providerTask(req("CORRECTION", "implementer"), true, read)).blueprint, undefined);
    assert.equal(JSON.parse(providerTask(req("ARCHITECTURE_ASSESSMENT", "architect"), true)).blueprint, undefined, "a project without a blueprint folder: the task is as it was");
  } finally { t.cleanup(); }
});

// LQ-2: work the owner does not want finished can be ended where it stands, and then the project can be purged.
test("an assignment stopped by its run limit, or paused, is ended by the owner without another model call, and the project can then be purged", async () => {
  const w = await world();
  try {
    const actions = new UiActions(w.engine, w.db, SYNTHETIC_OWNER, new Scheduler(w.engine), w.execution, w.providers);
    const act = async (route: RouteName, body: Body) => actions.handle(route, body) as Promise<Record<string, unknown>>;
    const view = (id: string) => buildAssignmentModel({ engine: w.engine, db: w.db, inFlight: actions.inFlight, confirmable: actions.confirmable }, P, id);
    const storage = async () => await act("project-storage", { projectId: P }) as unknown as { purge: { files: Array<{ path: string; bytes: number }> } | null };
    const end = (assignmentId: string) => act("decision", { projectId: P, assignmentId, verdict: "reject" });

    const a = w.engine.createAssignment(P, { title: "add a file", agents: AGENTS });
    w.engine.setExecutionPolicy(SYNTHETIC_OWNER, P, { maxAgentRuns: 1 });
    w.engine.start(P, a.id);
    assert.equal((await w.engine.runToWait(P, a.id)).state, "REQUIREMENTS_APPROVAL");
    assert.equal(view(a.id)!.panels.control.controls.abandon, false, "a decision is waiting: it is answered with Approve or Reject");
    await assert.rejects(end(a.id), /decision is waiting/);
    answer(w.engine, P, a.id);
    const held = await w.engine.step(P, a.id);
    assert.match(held.deferred?.reason ?? "", /agent run limit of 1/);
    assert.equal(w.engine.approvals.openRequest(P, a.id), null, "nothing is asked: there was nothing to answer");
    assert.equal(view(a.id)!.panels.control.controls.abandon, true);
    assert.equal((await storage()).purge, null);
    await assert.rejects(act("project-purge", { projectId: P, files: [{ path: ".nexus/cache", bytes: 0 }] }), /accepted or rejected/);

    const b = w.engine.createAssignment(P, { title: "another", agents: AGENTS });
    w.engine.setExecutionPolicy(SYNTHETIC_OWNER, P, { maxAgentRuns: null });
    w.engine.start(P, b.id);
    assert.equal((await w.engine.runToWait(P, b.id)).state, "REQUIREMENTS_APPROVAL");
    const request = w.engine.approvals.openRequest(P, b.id)!;
    w.engine.pause(SYNTHETIC_OWNER, P, b.id);
    w.engine.setExecutionPolicy(SYNTHETIC_OWNER, P, { maxAgentRuns: 1 });
    const launched = w.launches.length;
    const before = everything(w.codebase);

    assert.deepEqual(await end(a.id), { outcome: "applied", verdict: "reject", state: "REJECTED" });
    assert.equal((await storage()).purge, null, "the other assignment has not ended");
    assert.deepEqual(await end(b.id), { outcome: "applied", verdict: "reject", state: "REJECTED" });
    assert.equal(w.engine.approvals.getRequest(request.id)!.status, "superseded", "the question it left is no longer asked, and was not answered");
    assert.equal(w.launches.length, launched, "no model was called");
    assert.deepEqual(everything(w.codebase), before, "no file was touched");
    const history = w.engine.history(P, a.id)!;
    assert.ok(history.runs.length === 1 && history.transitions.at(-1)!.event === "OWNER_ABANDONED", "the record says it was ended, not accepted");
    assert.equal(w.execution.delivered(P), null);
    assert.ok(w.engine.approvals.decisionLog(P, a.id).some((r) => r.phase === "assignment ended unfinished" && r.outcome === "accepted"));
    await assert.rejects(end(a.id), /already ended/);

    const offered = (await storage()).purge!;
    const purged = await act("project-purge", { projectId: P, files: offered.files }) as unknown as { kept: unknown[] };
    assert.deepEqual(purged.kept, []);
    assert.ok(existsSync(join(w.root, "src", "index.js")));
  } finally { await w.close(); }
});
