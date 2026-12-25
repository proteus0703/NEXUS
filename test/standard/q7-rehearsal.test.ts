// Q7 rehearsal: one assignment with all three roles on Claude Code connections of their own, made with the role defaults and consented to in one
// act each, through the real engine, execution service, provider service, native adapter and supervision.
// SYNTHETIC: the "program" is a stand-in in this process. It answers from the arguments and the task it is started with, as the vendor's program
// is documented to; it writes placeholder files, not a calculator. No vendor program is started, no model is called, nothing leaves this computer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NativeLauncher, NativeProcess } from "../../src/adapters/claude-code/native-adapter.ts";
import { runAll } from "../../src/cleanup.ts";
import { openDb } from "../../src/db.ts";
import { currentDelegation, delegationDisclosureDigest, permissions } from "../../src/delegation.ts";
import { Engine } from "../../src/engine.ts";
import { ExecutionService } from "../../src/execution/service.ts";
import { USE_DEFAULTS } from "../../src/providers/catalogue.ts";
import { PROGRAM_TURN_LIMIT } from "../../src/registry.ts";
import { PROMPT_TOOL_FULL } from "../../src/runner/prompts.ts";
import { providerHooks, ProviderService } from "../../src/runner/service.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { standardDisclosureDigest, STANDARD_DISCLOSURE } from "../../src/standard/disclosure.ts";
import { runHooks } from "../../src/workspace/limits.ts";
import { answer } from "../../testkit/rig.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { AGENTS } from "../../testkit/world.ts";

/** The requirements of Q7, word for word as the owner's instructions give them (NEXUS-Q7-INSTRUCTIONS.md). */
export const Q7_REQUIREMENTS = [
  "src/calculator.js holds the arithmetic, with no use of the page: addition, subtraction, multiplication and division of two decimal numbers, and a calculator state that takes key presses (digits, decimal point, the four operators, equals, clear, backspace) and gives the text to display.",
  "A number may contain one decimal point at most. Clear resets everything. Backspace removes the last character typed of the number being entered.",
  "Division by zero does not throw and does not show Infinity or NaN: the display shows the message Cannot divide by zero, and the next digit or Clear starts again.",
  "src/index.html, src/styles.css and src/app.js are the calculator page, in plain HTML, CSS and JavaScript with no library, no framework and no build step. It works when src/index.html is opened directly from the folder in a browser, with no server.",
  "The page is responsive: usable from 320 pixels wide to a desktop window, with buttons large enough to touch, and it can be used from the keyboard.",
  "test/calculator.test.js tests the arithmetic and the key handling of src/calculator.js with Node's built-in test runner (node --test), including decimals, backspace, clear and division by zero. The tests pass with npm test, and need nothing installed.",
  "Only files under src/ and test/ are added or changed. package.json and README.md stay as they are.",
].map((text, i) => ({ id: `R-${i + 1}`, text }));

const P = "P-q7";
const ACK = { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase };
const arg = (args: string[], flag: string): string | undefined => { const at = args.indexOf(flag); return at < 0 ? undefined : args[at + 1]; };
interface Task { deliveryRequired?: boolean; step: string; role: string; ids: { assignmentId: string; sessionId: string; projectId: string }; requirements: Array<{ id: string }>; input: Record<string, unknown>; allowedPaths: string[] | null }

/** What the stand-in answers for a step: a document of the schema the task names, about the task's own ids. */
function documentFor(t: Task, verdict: "pass" | "fail", verification: readonly string[] = []): unknown {
  const evidence = [{ kind: "file", ref: "src/calculator.js" }];
  const candidateId = (t.input.candidateId ?? (t.input.candidate as { id?: string } | undefined)?.id) as string;
  switch (t.step) {
    case "ARCHITECTURE_ASSESSMENT":
      return { schema: "nexus.implementation-assignment/1", assignmentId: t.ids.assignmentId, projectId: t.ids.projectId, requirementsSnapshot: (({ id, version, digest }) => ({ id, version, digest }))(t.input.snapshot as { id: string; version: number; digest: string }), summary: "A calculator page and its arithmetic, with tests.",
        tasks: [{ id: "T1", description: "Arithmetic and key handling", requirementIds: ["R-1", "R-2", "R-3"] }, { id: "T2", description: "The page", requirementIds: ["R-4", "R-5"] }, { id: "T3", description: "Tests", requirementIds: ["R-6", "R-7"] }],
        workspace: { root: ".", allowedPaths: ["src", "test"] },
        ...(verification.length > 0 ? { verification: verification.map((command) => ({ command, why: "the tests" })) } : {}) };
    case "IMPLEMENTATION": case "CORRECTION":
      return { schema: "nexus.implementation-report/1", assignmentId: t.ids.assignmentId, sessionId: t.ids.sessionId, status: "completed", summary: "placeholder files written",
        changes: ["src/calculator.js", "src/index.html", "src/styles.css", "src/app.js", "test/calculator.test.js"].map((path) => ({ path, description: "placeholder" })),
        requirementCoverage: t.requirements.map((r) => ({ requirementId: r.id, status: "implemented", evidence })),
        ...(t.step === "CORRECTION" ? { findingResponses: ((t.input.blockingFindings ?? []) as Array<{ id: string }>).map((f) => ({ findingId: f.id, response: "fixed", rationale: "the message is shown in place of Infinity" })) } : {}), ...(t.deliveryRequired ? { delivery: { kind: "script", summary: "Stand-in delivery.", reach: "this-computer", prerequisites: [], install: [], launch: ["Run it."], use: ["Read its output."], limitations: [] } } : {}) };
    case "INDEPENDENT_REVIEW":
      return { schema: "nexus.review-findings/1", assignmentId: t.ids.assignmentId, sessionId: t.ids.sessionId, candidateId, verdict,
        findings: verdict === "pass" ? [] : [{ id: "F-1", severity: "blocking", requirementIds: ["R-3"], description: "division by zero shows Infinity", evidence }] };
    case "DELEGATION_DECISION":
      return { schema: "nexus.decision-result/1", assignmentId: t.ids.assignmentId, sessionId: t.ids.sessionId, candidateId,
        decisions: (t.input.requests as Array<{ id: string }>).map((r) => ({ requestId: r.id, decision: "refuse", reason: "the provider refuses it", instruction: "Leave the folder as it is and use the file tools." })) };
    default:
      return { schema: "nexus.verification-result/1", assignmentId: t.ids.assignmentId, sessionId: t.ids.sessionId, candidateId, overall: "pass", results: t.requirements.map((r) => ({ requirementId: r.id, result: "met", evidence })), ...(t.deliveryRequired ? { delivery: { result: "met", evidence } } : {}) };
  }
}

/** The stand-in program. It reports exactly what it was started with, uses the tools a role of its kind would, and for a builder writes files. */
function program(verdicts: Array<"pass" | "fail">, script: { verification?: readonly string[]; meddles?: boolean; leaves?: boolean; denials?: string[] } = {}) {
  const launches: Array<{ role: string; step: string; args: string[]; cwd: string; env: Record<string, string> }> = [];
  let writes = 0;
  const launcher: NativeLauncher = {
    launch(spec): NativeProcess {
      const t = JSON.parse(spec.input) as Task;
      launches.push({ role: t.role, step: t.step, args: spec.args, cwd: spec.cwd, env: spec.env });
      const sid = arg(spec.args, "--session-id")!;
      const model = arg(spec.args, "--model")!;
      const asks = arg(spec.args, "--permission-prompt-tool") !== undefined;
      const mode = arg(spec.args, "--permission-mode") === "manual" ? "default" : arg(spec.args, "--permission-mode");
      const line = (o: Record<string, unknown>) => JSON.stringify({ session_id: sid, ...o });
      const use = (name: string, n: number) => line({ type: "assistant", parent_tool_use_id: null, message: { id: `m${n}`, model, content: [{ type: "tool_use", id: `tu_${n}`, name, input: {} }] } });
      async function* out() {
        yield line({ type: "system", subtype: "init", model, claude_code_version: "2.1.354", apiKeySource: "none", permissionMode: mode,
          tools: [...arg(spec.args, "--tools")!.split(","), "StructuredOutput", ...(asks ? [PROMPT_TOOL_FULL] : [])], mcp_servers: asks ? [{ name: "nexus", status: "connected" }] : [], plugins: [] });
        yield use("Read", 1);
        yield use("Glob", 2);
        if (t.role === "implementer") {
          writes += 1;
          for (const dir of ["src", "test"]) mkdirSync(join(spec.cwd, dir), { recursive: true });
          for (const f of ["src/calculator.js", "src/index.html", "src/styles.css", "src/app.js", "test/calculator.test.js"]) writeFileSync(join(spec.cwd, f), `placeholder ${writes}, not a calculator\n`);
          yield use("Write", 3);
          yield use("Bash", 4);
        }
        if (t.role !== "implementer" && arg(spec.args, "--tools")!.split(",").includes("Bash")) yield use("Bash", 5);
        // Once: a review that is run again behaves.
        if (t.role === "reviewer" && (script.meddles || script.leaves) && !launches.slice(0, -1).some((l) => l.role === "reviewer")) writeFileSync(join(spec.cwd, "src", script.leaves ? "coverage.out" : "calculator.js"), "changed by the review\n");
        const doc = documentFor(t, t.step === "INDEPENDENT_REVIEW" ? verdicts.shift() ?? "pass" : "pass", script.verification);
        yield line({ type: "result", subtype: "success", is_error: false, num_turns: t.role === "implementer" ? PROGRAM_TURN_LIMIT - 12 : 6, result: JSON.stringify(doc), structured_output: doc, total_cost_usd: 0.02, permission_denials: t.role === "implementer" ? (script.denials ?? []).map((command, i) => ({ tool_name: "Bash", tool_use_id: `d${i}`, tool_input: { command } })) : [], usage: { input_tokens: 100, output_tokens: 50 } });
      }
      return { lines: out(), exited: Promise.resolve({ code: 0, signal: null }), kill: async () => {} };
    },
  };
  return { launcher, launches };
}

function world(verdicts: Array<"pass" | "fail">, script: { verification?: readonly string[]; meddles?: boolean; leaves?: boolean; denials?: string[] } = {}) {
  const t = tempDir("q7-");
  const db = openDb(join(t.dir, "nexus.db"));
  const execution = new ExecutionService({ db, root: join(t.dir, "exec") });
  const stand = program(verdicts, script);
  mkdirSync(join(t.dir, "provider"), { recursive: true });
  const providers = new ProviderService({
    db, dir: join(t.dir, "provider"), execution, authenticator: new SyntheticAuthenticator(), standInProviders: true, nativeLauncher: stand.launcher,
    environment: () => ({ PATH: "C:\\bin", USERPROFILE: join(t.dir, "home"), ProgramFiles: join(t.dir, "programs") }), rights: async () => ({ state: "not-elevated", integrity: null, reason: "" }), askProgram: async () => ({ code: 1, out: "" }),
  });
  const simulated = [new SimulatedArchitect(AGENTS.architect, {}), new SimulatedImplementer(AGENTS.implementer, {}), new SimulatedReviewer(AGENTS.reviewer, {})];
  const engine = new Engine({ db, hooks: providerHooks(db, runHooks(db), providers, execution), authenticator: new SyntheticAuthenticator(), agents: providers.route(execution.route(simulated)) });
  // The disposable workspace as it is prepared for Q7: a README and a package.json whose test script is Node's own runner. Nothing of a calculator.
  const root = execution.host.createWorkspace(P, {
    "README.md": "# q7-calculator\n", "package.json": JSON.stringify({ name: "q7-calculator", version: "0.0.1", private: true, scripts: { test: "node --test" } }) + "\n",
  });
  engine.registerProject({ id: P, name: "Q7 calculator", workspaceRoot: root });
  engine.freezeRequirements(P, Q7_REQUIREMENTS);
  // Three connections, each as the form makes it from "what it is for": the role defaults, the reasoning setting left to NEXUS.
  const made = (name: string, use: "reads" | "builds") => {
    const d = USE_DEFAULTS["claude-code"]![use];
    const id = providers.saveConnection(SYNTHETIC_OWNER, { name, providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "automatic", tools: [], nativeTools: d.nativeTools, permissionMode: d.permissionMode, acceptCharges: true }).id;
    providers.consent(SYNTHETIC_OWNER, id, { acknowledgement: ACK, runs: 5, days: 1 });
    return id;
  };
  const ids = { architect: made("Q7 Architect", "reads"), implementer: made("Q7 Implementer", "builds"), reviewer: made("Q7 Reviewer", "reads") };
  for (const role of ["architect", "implementer", "reviewer"] as const) providers.setRole(P, role, ids[role]);
  const left = (id: string) => providers.describe([], null).connections.find((c) => c.id === id)!.consent!.runsLeft;
  return { db, home: join(t.dir, "home"), engine, providers, root, ids, left, ...stand, close: () => runAll(() => providers.close(), () => execution.close(), () => db.close(), t.cleanup) };
}

test("Q7 rehearsal: plan, owner's approval, build, review, verification and the owner's acceptance, each role on its own Claude Code connection, in four launches", async () => {
  const w = world(["pass"]);
  try {
    const a = w.engine.createAssignment(P, { title: "calculator", agents: AGENTS });
    w.engine.start(P, a.id);
    let s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "REQUIREMENTS_APPROVAL", s.blockReason ?? "");
    assert.deepEqual(s.plan!.workspace.allowedPaths, ["src", "test"]);
    assert.equal(w.launches.length, 1, "the plan is one launch, and nothing more starts before the owner approves it");
    assert.equal(existsSync(join(w.root, "src", "calculator.js")), false);

    answer(w.engine, P, a.id);
    s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "AWAITING_OWNER_APPROVAL", s.blockReason ?? "");
    assert.deepEqual(w.launches.map((l) => [l.role, l.step]), [["architect", "ARCHITECTURE_ASSESSMENT"], ["implementer", "IMPLEMENTATION"], ["reviewer", "INDEPENDENT_REVIEW"], ["architect", "ARCHITECT_ASSESSMENT"]]);
    assert.deepEqual([w.left(w.ids.architect), w.left(w.ids.implementer), w.left(w.ids.reviewer)], [3, 4, 4], "each launch used one run of its own connection's consent");

    // How each role was started: the readers cannot write and ask nobody; the builder may write and test, and asks the owner for the rest.
    const [plan, build, review] = w.launches as [typeof w.launches[0], typeof w.launches[0], typeof w.launches[0]];
    for (const l of [plan, review]) {
      assert.equal(arg(l.args, "--tools"), "Read,Glob,Grep");
      assert.equal(arg(l.args, "--permission-mode"), "dontAsk");
      assert.match(arg(l.args, "--disallowedTools") ?? "", /Edit/);
      assert.equal(arg(l.args, "--permission-prompt-tool"), undefined);
    }
    assert.equal(arg(build.args, "--tools"), "Read,Glob,Grep,Edit,Write,Bash");
    assert.equal(arg(build.args, "--allowedTools"), "Read,Glob,Grep,Edit,Write,Bash(npm test:*),Bash(node --test:*)");
    assert.equal(arg(build.args, "--permission-mode"), "manual");
    assert.ok(arg(build.args, "--permission-prompt-tool"), "the builder's prompts come to the owner in NEXUS");
    for (const l of w.launches) {
      assert.equal(arg(l.args, "--max-turns"), String(PROGRAM_TURN_LIMIT));
      assert.equal(l.cwd, w.root);
      assert.ok(arg(l.args, "--json-schema"), `${l.step} is given the shape of its document`);
      assert.equal(arg(l.args, "--model"), "claude-sonnet-5-5");
    }
    // The reasoning setting was left to NEXUS: it names one for every launch, and records which.
    assert.deepEqual(w.launches.map((l) => arg(l.args, "--effort")), ["medium", "medium", "medium", "medium"]);
    assert.deepEqual(readdirSync(join(w.root, "src")).sort(), ["app.js", "calculator.js", "index.html", "styles.css"]);
    const runs = w.providers.store.runs();
    assert.deepEqual(runs.map((r) => [r.role, r.status]), [["architect", "completed"], ["implementer", "completed"], ["reviewer", "completed"], ["architect", "completed"]]);

    answer(w.engine, P, a.id);
    assert.equal(w.engine.get(P, a.id)!.state, "ACCEPTED");
    assert.equal(w.launches.length, 4, "the owner's acceptance starts nothing");
  } finally { await w.close(); }
});

test("Q7 rehearsal: a failed review brings one correction and one more review by itself, six launches in all, within the consents given", async () => {
  const w = world(["fail", "pass"]);
  try {
    const a = w.engine.createAssignment(P, { title: "calculator", agents: AGENTS });
    w.engine.start(P, a.id);
    await w.engine.runToWait(P, a.id);
    answer(w.engine, P, a.id);
    const s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "AWAITING_OWNER_APPROVAL", s.blockReason ?? "");
    assert.deepEqual(w.launches.map((l) => l.step), ["ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "INDEPENDENT_REVIEW", "CORRECTION", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT"]);
    assert.deepEqual([w.left(w.ids.architect), w.left(w.ids.implementer), w.left(w.ids.reviewer)], [3, 3, 3]);
  } finally { await w.close(); }
});

test("only a delegated assignment's Implementer is started to return to the project folder; every other run is started as before", async () => {
  const folder = "CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR";
  for (const delegated of [false, true]) {
    const w = world(["pass"]);
    try {
      w.engine.delegationContext = (projectId) => w.providers.delegationContext(projectId);
      const a = w.engine.createAssignment(P, { title: "calculator", agents: AGENTS });
      w.engine.start(P, a.id);
      await w.engine.runToWait(P, a.id);
      if (delegated) w.providers.setDelegation(P, a.id, { classes: ["read"], disclosure: delegationDisclosureDigest(), by: "owner" });
      answer(w.engine, P, a.id);
      await w.engine.runToWait(P, a.id);
      assert.deepEqual(w.launches.map((l) => [l.role, l.env[folder]]), [["architect", undefined], ["implementer", delegated ? "1" : undefined], ["reviewer", undefined], ["architect", undefined]]);
      // And the desk judges a request under the delegation only for a run that was started that way.
      const built = w.providers.store.runs().find((r) => r.role === "implementer")!.runId;
      w.providers.setUnattended(P, a.id, true);
      const connection = w.providers.find(w.ids.implementer)!.connection;
      for (const [runId, allowed] of [[built, delegated], ["RUN-not-started", false]] as const) {
        const port = w.providers.prompts.port({ projectId: P, assignmentId: a.id, runId, role: "implementer" }, connection, new AbortController().signal, { answers: true });
        const reply = await port.call("approve", { tool_name: "Bash", input: { command: "ls src" } });
        assert.equal((JSON.parse(reply.content) as { behavior: string }).behavior, allowed ? "allow" : "deny", `${delegated} ${runId}`);
      }
    } finally { await w.close(); }
  }
});

test("a run started while the user's settings set the folder variable otherwise is not judged under the delegation, also after they are gone", async () => {
  const w = world(["pass"]);
  try {
    w.engine.delegationContext = (projectId) => w.providers.delegationContext(projectId);
    const a = w.engine.createAssignment(P, { title: "calculator", agents: AGENTS });
    w.engine.start(P, a.id);
    await w.engine.runToWait(P, a.id);
    w.providers.setDelegation(P, a.id, { classes: ["read"], disclosure: delegationDisclosureDigest(), by: "owner" });
    const settings = join(w.home, ".claude", "settings.json");
    mkdirSync(join(w.home, ".claude"), { recursive: true });
    writeFileSync(settings, JSON.stringify({ env: { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "0" } }));
    answer(w.engine, P, a.id);
    await w.engine.runToWait(P, a.id);
    rmSync(settings);
    w.providers.setUnattended(P, a.id, true);
    const runId = w.providers.store.runs().find((r) => r.role === "implementer")!.runId;
    const port = w.providers.prompts.port({ projectId: P, assignmentId: a.id, runId, role: "implementer" }, w.providers.find(w.ids.implementer)!.connection, new AbortController().signal, { answers: true });
    const reply = await port.call("approve", { tool_name: "Bash", input: { command: "ls src" } });
    assert.equal((JSON.parse(reply.content) as { behavior: string }).behavior, "deny");
  } finally { await w.close(); }
});

const TESTS = "node --test test/calculator.test.js";
/** Planned, delegated as given, built, and run on to where it waits. */
async function delegatedRun(w: ReturnType<typeof world>, classes: string[] | null) {
  w.engine.delegationContext = (projectId) => w.providers.delegationContext(projectId);
  const a = w.engine.createAssignment(P, { title: "calculator", agents: AGENTS });
  w.engine.start(P, a.id);
  await w.engine.runToWait(P, a.id);
  if (classes) w.providers.setDelegation(P, a.id, { classes, disclosure: delegationDisclosureDigest(), by: "owner" });
  answer(w.engine, P, a.id);
  await w.engine.runToWait(P, a.id);
  return a.id;
}
const launchOf = (w: ReturnType<typeof world>, role: string, step: string) => w.launches.find((l) => l.role === role && l.step === step)!;

test("LQ-2 and LQ-4: where the owner delegated verification, the Reviewer and the Architect may run exactly the plan's test commands, and nothing else", async () => {
  const w = world(["pass"], { verification: [TESTS, "node -e 1"] });
  try {
    const id = await delegatedRun(w, ["verify"]);
    assert.equal(w.engine.get(P, id)!.state, "AWAITING_OWNER_APPROVAL", w.engine.get(P, id)!.blockReason ?? "");
    for (const [role, step] of [["reviewer", "INDEPENDENT_REVIEW"], ["architect", "ARCHITECT_ASSESSMENT"]] as const) {
      const l = launchOf(w, role, step);
      assert.ok(arg(l.args, "--tools")!.split(",").includes("Bash"), role);
      assert.ok(!arg(l.args, "--allowedTools")!.includes("Bash"), "every command is put to NEXUS");
      assert.ok(!arg(l.args, "--disallowedTools")!.split(",").includes("Bash"));
      for (const writing of ["Write", "Edit"]) assert.ok(arg(l.args, "--disallowedTools")!.split(",").includes(writing), writing);
      assert.ok(arg(l.args, "--permission-prompt-tool"), role);
      assert.equal(l.env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR, "1");
      const task = launchOf(w, role, step);
      assert.ok(task);
    }
    assert.ok(!arg(launchOf(w, "architect", "ARCHITECTURE_ASSESSMENT").args, "--tools")!.includes("Bash"), "nothing is verified while planning");
    const run = w.providers.store.runs().find((r) => r.role === "reviewer")!;
    const port = w.providers.prompts.port({ projectId: P, assignmentId: id, runId: run.runId, role: "reviewer" }, w.providers.find(w.ids.reviewer)!.connection, new AbortController().signal, { answers: true });
    const ask = async (tool_name: string, input: Record<string, unknown>) => (JSON.parse((await port.call("approve", { tool_name, input })).content) as { behavior: string }).behavior;
    assert.equal(await ask("Bash", { command: TESTS }), "allow");
    for (const command of ["node -e 1", `${TESTS} --test-reporter-destination=src/app.js`, `${TESTS}; del src`, "node --test src/calculator.js", "npm install"]) {
      assert.equal(await ask("Bash", { command }), "deny", command);
    }
    assert.equal(await ask("Write", { file_path: "src/app.js" }), "deny");
    w.providers.setDelegation(P, id, null);
    assert.equal(await ask("Bash", { command: TESTS }), "deny", "taken back");
  } finally { await w.close(); }
});

test("LQ-2: without that delegation a Reviewer is started as before, with nothing that runs anything", async () => {
  for (const classes of [null, ["read"]]) {
    const w = world(["pass"], { verification: [TESTS] });
    try {
      await delegatedRun(w, classes);
      const l = launchOf(w, "reviewer", "INDEPENDENT_REVIEW");
      assert.equal(arg(l.args, "--tools"), "Read,Glob,Grep");
      assert.ok(arg(l.args, "--disallowedTools")!.split(",").includes("Bash"));
      assert.equal(arg(l.args, "--permission-prompt-tool"), undefined);
    } finally { await w.close(); }
  }
});

test("LQ-2: a review during which the candidate changed is not accepted", async () => {
  const w = world(["pass"], { verification: [TESTS], meddles: true });
  try {
    const id = await delegatedRun(w, ["verify"]);
    assert.equal(w.engine.get(P, id)!.state, "BLOCKED");
    assert.match(w.engine.get(P, id)!.blockReason ?? "", /CANDIDATE_CHANGED/);
  } finally { await w.close(); }
});

test("V-1: the review during which a file changed is itself refused, and putting the file back does not bring it back to life", async () => {
  const w = world(["pass", "pass"], { verification: [TESTS], meddles: true });
  try {
    const id = await delegatedRun(w, ["verify"]);
    const review = () => w.providers.store.runs().filter((r) => r.role === "reviewer");
    assert.deepEqual(review().map((r) => [r.status, r.code]), [["blocked", "CANDIDATE_CHANGED"]]);
    assert.match(w.engine.get(P, id)!.blockReason ?? "", /src\/calculator\.js/);
    assert.match(w.engine.approvals.openRequest(P, id)!.payload.summary, /1 attempt/);
    writeFileSync(join(w.root, "src", "calculator.js"), "placeholder 1, not a calculator\n");
    answer(w.engine, P, id);
    await w.engine.runToWait(P, id);
    assert.equal(w.launches.filter((l) => l.role === "reviewer").length, 2, "reviewed again");
    assert.equal(w.engine.get(P, id)!.state, "AWAITING_OWNER_APPROVAL", w.engine.get(P, id)!.blockReason ?? "");
  } finally { await w.close(); }
});

test("V-6: a file the test run leaves is named, and NEXUS removes nothing", async () => {
  const w = world(["pass"], { verification: [TESTS], leaves: true });
  try {
    const id = await delegatedRun(w, ["verify"]);
    assert.match(w.engine.get(P, id)!.blockReason ?? "", /src\/coverage\.out.*removes nothing/s);
    assert.ok(existsSync(join(w.root, "src", "coverage.out")));
  } finally { await w.close(); }
});

test("V-2: delegated verification ends with any change to the Implementer's, the Reviewer's or the Architect's provider configuration", async () => {
  for (const changed of ["implementer", "reviewer", "architect"] as const) {
    const w = world(["pass"], { verification: [TESTS] });
    try {
      const id = await delegatedRun(w, ["verify"]);
      const runId = w.providers.store.runs().find((r) => r.role === "reviewer")!.runId;
      const ask = async () => {
        const port = w.providers.prompts.port({ projectId: P, assignmentId: id, runId, role: "reviewer" }, w.providers.find(w.ids.reviewer)!.connection, new AbortController().signal, { answers: true });
        return (JSON.parse((await port.call("approve", { tool_name: "Bash", input: { command: TESTS } })).content) as { behavior: string }).behavior;
      };
      assert.equal(await ask(), "allow", changed);
      const d = USE_DEFAULTS["claude-code"]![changed === "implementer" ? "builds" : "reads"];
      w.providers.saveConnection(SYNTHETIC_OWNER, { id: w.ids[changed], name: `Q7 ${changed}`, providerId: "claude-code", modelId: "claude-opus-5-6", effort: "automatic", tools: [], nativeTools: d.nativeTools, permissionMode: d.permissionMode, acceptCharges: true });
      assert.equal(await ask(), "deny", changed);
    } finally { await w.close(); }
  }
});

test("restored settings do not revive a delegation: a change ends it until the owner consents again", async () => {
  for (const changed of ["implementer", "reviewer", "architect"] as const) {
    for (const how of ["settings", "choice"] as const) {
      const w = world(["pass"], { verification: [TESTS] });
      try {
        const id = await delegatedRun(w, ["read", "verify"]);
        const d = USE_DEFAULTS["claude-code"]![changed === "implementer" ? "builds" : "reads"];
        const save = (modelId: string) => w.providers.saveConnection(SYNTHETIC_OWNER, { id: w.ids[changed], name: `Q7 ${changed}`, providerId: "claude-code", modelId, effort: "automatic", tools: [], nativeTools: d.nativeTools, permissionMode: d.permissionMode, acceptCharges: true });
        const original = "claude-sonnet-5-5";
        if (how === "settings") { save("claude-opus-5-6"); save(original); } else { w.providers.setRole(P, changed, null); w.providers.setRole(P, changed, w.ids[changed]); }
        const now = currentDelegation(w.db, P, id);
        const label = `${changed} ${how}`;
        // The Implementer's delegation goes whole; the others' only the verification they were part of.
        if (changed === "implementer") assert.equal(now, null, label);
        else assert.deepEqual(now?.classes, ["read"], label);
      } finally { await w.close(); }
    }
  }
});

test("renaming a connection changes nothing that was delegated", async () => {
  const w = world(["pass"], { verification: [TESTS] });
  try {
    const id = await delegatedRun(w, ["read", "verify"]);
    const d = USE_DEFAULTS["claude-code"]!.builds;
    w.providers.saveConnection(SYNTHETIC_OWNER, { id: w.ids.implementer, name: "Another name", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "automatic", tools: [], nativeTools: d.nativeTools, permissionMode: d.permissionMode, acceptCharges: true });
    assert.deepEqual(currentDelegation(w.db, P, id)?.classes, ["read", "verify"]);
  } finally { await w.close(); }
});

const REMOVE = "rm -rf build";
const decisions = (w: ReturnType<typeof world>) => w.launches.filter((l) => l.step === "DELEGATION_DECISION").length;
test("LQ-6: what the provider's own program refused goes to the Architect once, and never to an allowance", async () => {
  const w = world(["pass"], { denials: [REMOVE, "docker login -p hunter2 reg.test"] });
  try {
    const id = await delegatedRun(w, ["read"]);
    assert.equal(w.engine.get(P, id)!.state, "AWAITING_OWNER_APPROVAL", w.engine.get(P, id)!.blockReason ?? "");
    assert.equal(decisions(w), 1, "the same refusal in the continuation is not put to the Architect again");
    const seen = permissions(w.db, P, id);
    assert.ok(seen.some((r) => r.command === REMOVE && r.disposition === "ARCHITECT_REFUSED"));
    assert.ok(!JSON.stringify(seen).includes("hunter2"), "no credential is kept");
    assert.ok(seen.some((r) => r.masked && r.disposition === "REFUSED"));
    assert.equal(w.engine.escalatedCommands(P, id).length, 0);
  } finally { await w.close(); }
});

test("LQ-6: without a delegation a provider's refusal is kept for the owner to read, and no model is asked about it", async () => {
  const w = world(["pass"], { denials: [REMOVE] });
  try {
    const id = await delegatedRun(w, null);
    assert.equal(decisions(w), 0);
    assert.deepEqual(permissions(w.db, P, id).map((r) => [r.command, r.disposition]), [[REMOVE, "REFUSED"]]);
  } finally { await w.close(); }
});

test("continuity: across a correction the assessment is told what each Implementer run really changed, what was there before, and what was not recorded", async () => {
  const w = world(["fail", "pass"]);
  try {
    const id = await delegatedRun(w, null);
    assert.equal(w.engine.get(P, id)!.state, "AWAITING_OWNER_APPROVAL", w.engine.get(P, id)!.blockReason ?? "");
    const row = w.db.prepare("SELECT input_json FROM agent_runs WHERE step='ARCHITECT_ASSESSMENT' ORDER BY rowid DESC LIMIT 1").get() as { input_json: string };
    const told = (JSON.parse(row.input_json) as { record: { recorded: { baseline: { files: number; kind: string }; runs: Array<{ ref: string; step: string; tools?: unknown }> };
      untrusted: { baselineFiles: string[]; changedFiles: Array<{ ref: string; added: string[]; changed: string[] }> } } }).record;
    assert.deepEqual([...told.untrusted.baselineFiles].sort(), ["README.md", "package.json"]);
    assert.deepEqual([told.recorded.baseline.files, told.recorded.baseline.kind], [2, "original: before the first Implementer run"]);
    const [built, fixed] = ["IMPLEMENTATION", "CORRECTION"].map((s) => told.recorded.runs.find((x) => x.step === s)!);
    const [first, second] = [built!, fixed!].map((x) => told.untrusted.changedFiles.find((f) => f.ref === x.ref)!);
    assert.ok(first!.added.some((f) => f.endsWith("calculator.js")), JSON.stringify(first));
    assert.ok(second!.changed.length + second!.added.length > 0, JSON.stringify(second));
    assert.ok(![...first!.changed, ...second!.changed].includes("package.json"));
    assert.ok(built!.tools !== undefined);
  } finally { await w.close(); }
});
