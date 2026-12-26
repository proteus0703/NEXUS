// SYNTHETIC provider: a separate program that stands in for a vendor's command-line agent. It calls no model and decides
// nothing by intelligence: what it does for each role, step and scenario is written out below. It shares no code with
// NEXUS. It reads its task from its standard input, asks NEXUS's tool server for tools over MCP, and writes one JSON event per line.
//
// It knows one tiny project (a greet() function) well enough to build it with a defect, find the defect, correct it and
// check the correction. Its "findings" come from looking at the source text, not from judgement.

const RUNTIME = "synthetic-1";
const MODERN = "2026-07-28";

const argument = (name: string, fallback = ""): string => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? fallback : process.argv[at + 1] ?? fallback;
};
const model = argument("model");
const scenario = argument("scenario", "normal");
const legacy = argument("protocol") === "legacy";
const url = process.env.NEXUS_TOOL_URL ?? "";
const token = scenario === "bad-token" ? "not-the-token-nexus-gave" : process.env.NEXUS_TOOL_TOKEN ?? "";

const emit = (event: Record<string, unknown>): void => { process.stdout.write(`${JSON.stringify(event)}\n`); };

let sent = 0;
/** What this program reads of the server's answers. */
interface Result { tools?: Array<{ name: string }>; isError?: boolean; content?: Array<{ text?: string }> }
async function send(method: string, params: Record<string, unknown>, notification = false): Promise<Result> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
  const message: Record<string, unknown> = { jsonrpc: "2.0", method, params };
  if (!notification) message.id = ++sent;
  if (!legacy) {
    message.params = { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": { name: "synthetic-provider", version: RUNTIME }, "io.modelcontextprotocol/clientCapabilities": {} } };
    headers["mcp-protocol-version"] = MODERN;
    headers["mcp-method"] = method;
    if (typeof params.name === "string") headers["mcp-name"] = params.name;
  } else if (method !== "initialize") headers["mcp-protocol-version"] = "2025-11-25";
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(message) });
  if (notification) return {};
  if (response.status !== 200) throw new Error(`the tool server answered ${response.status}`);
  const reply = await response.json() as { result?: Result; error?: { message: string } };
  if (reply.error) throw new Error(reply.error.message);
  return reply.result ?? {};
}

async function connect(): Promise<string[]> {
  if (legacy) {
    await send("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "synthetic-provider", version: RUNTIME } });
    await send("notifications/initialized", {}, true);
  } else await send("server/discover", {});
  const listed = await send("tools/list", {});
  return (listed.tools ?? []).map((t) => t.name);
}

let calls = 0;
async function ask(name: string, input: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const result = await send("tools/call", { name, arguments: input });
  return { ok: !result.isError, text: String(result.content?.[0]?.text ?? "") };
}
/** Uses a tool as a model would: announced in the stream, then asked of NEXUS. */
async function use(tool: string, input: Record<string, unknown> = {}): Promise<{ ok: boolean; text: string }> {
  emit({ type: "tool-use", callId: `call-${++calls}`, tool, input });
  const reply = await ask(tool, input);
  // Ends with code 3 and says nothing: the step is never finished and nothing is left to wait for. process.exit() here,
  // just after a request, trips an assertion inside Node on Windows and gives that crash's code instead.
  if (scenario === "crash") { process.exitCode = 3; await new Promise(() => undefined); }
  return reply;
}

// ---- the tiny project -------------------------------------------------------------------------------------------------

const GREET = 'export function greet(name) {\n  if (name === "") return { ok: false, message: "Please enter a name." };\n  return { ok: true, message: `Hello, ${name}!` };\n}\n';
const GREET_FIXED = GREET.replace('name === ""', 'name.trim() === ""');
const HEAD = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { greet } from "../src/greet.js";\n\n';
const TESTS = `${HEAD}test("a name is greeted", () => {\n  assert.match(greet("Ada").message, /Ada/);\n});\n\ntest("an empty name is refused", () => {\n  assert.equal(greet("").ok, false);\n});\n`;
const TESTS_FIXED = `${TESTS}\ntest("a name of only spaces is refused", () => {\n  assert.equal(greet("   ").ok, false);\n});\n`;
const BLANK_HANDLED = "name.trim()";

interface Task {
  role: string; step: string; deliveryRequired?: boolean;
  ids: { projectId: string; assignmentId: string; sessionId: string };
  input: {
    snapshot: { id: string; version: number; digest: string };
    workspaceRoot: string;
    candidateId: string;
    blockingFindings: Array<{ id: string }>;
  };
  requirements: Array<{ id: string; text: string }>;
  allowedPaths?: string[] | null;
}
class Stopped extends Error {}

async function plan(task: Task): Promise<unknown> {
  await use("list_files");
  const { snapshot } = task.input;
  return {
    schema: "nexus.implementation-assignment/1", assignmentId: task.ids.assignmentId, projectId: task.ids.projectId,
    requirementsSnapshot: { id: snapshot.id, version: snapshot.version, digest: snapshot.digest },
    summary: "A greet() function with tests (written by the SYNTHETIC provider; no model was called).",
    tasks: task.requirements.map((r) => ({ id: `T-${r.id}`, description: r.text, requirementIds: [r.id] })),
    workspace: { root: task.input.workspaceRoot, allowedPaths: ["package.json", "src/", "test/"] },
    ...(scenario === "self-approve" ? { approved: true } : {}),
  };
}

async function write(path: string, content: string): Promise<void> {
  const reply = await use("write_file", { path, content });
  if (!reply.ok) throw new Stopped(`could not write ${path}: ${reply.text.slice(0, 200)}`);
}
async function testsPass(): Promise<boolean> {
  const reply = await use("run_tests", { files: ["test/greet.test.js"] });
  return reply.ok && reply.text.startsWith("outcome: succeeded");
}

async function build(task: Task): Promise<unknown> {
  const correcting = task.step === "CORRECTION";
  if (scenario === "escape") {
    // Requests a model might make and NEXUS must refuse. The run goes on: NEXUS refused them.
    await use("read_file", { path: "../../secrets.txt" });
    await use("write_file", { path: "C:/Windows/nexus-synthetic.txt", content: "x" });
  }
  // Another agent's plan may not allow it; Node reads the files as modules without it.
  const manifest = !correcting && (task.allowedPaths?.includes("package.json") ?? true);
  if (correcting) await use("read_file", { path: "src/greet.js" });
  else if (manifest) await write("package.json", '{ "type": "module" }\n');
  await write("src/greet.js", correcting ? GREET_FIXED : GREET);
  await write("test/greet.test.js", correcting ? TESTS_FIXED : TESTS);
  if (!await testsPass()) throw new Stopped("the tests did not pass");
  const changed = [...(manifest ? ["package.json"] : []), "src/greet.js", "test/greet.test.js"];
  return {
    schema: "nexus.implementation-report/1", assignmentId: task.ids.assignmentId, sessionId: task.ids.sessionId, status: "completed",
    summary: `${correcting ? "Corrected" : "Built"} greet() (SYNTHETIC provider).`,
    changes: changed.map((path) => ({ path, description: "written through NEXUS's write_file" })),
    requirementCoverage: task.requirements.map((r) => ({ requirementId: r.id, status: "implemented", evidence: [{ kind: "test", ref: "test/greet.test.js" }] })),
    ...(correcting ? { findingResponses: task.input.blockingFindings.map((f: { id: string }) => ({ findingId: f.id, response: "fixed", rationale: "The name is trimmed before it is judged, and a test covers it." })) } : {}),
    ...(task.deliveryRequired === true ? { delivery: {
      kind: "library", summary: "greet(name) returns a greeting that contains the name (SYNTHETIC provider).", reach: "not-applicable",
      prerequisites: ["Node.js 24"], install: ["Nothing to install: it has no dependency."],
      launch: ["Import greet from src/greet.js in your own program."], use: ["Call greet(\"Ada\") and use the text it returns."], limitations: ["Written by NEXUS's synthetic provider, not by a model."],
    } } : {}),
  };
}

async function review(task: Task): Promise<unknown> {
  await use("list_files");
  const source = await use("read_file", { path: "src/greet.js" });
  await use("read_file", { path: "test/greet.test.js" });
  const passing = await testsPass();
  if (scenario === "overreach") await use("write_file", { path: "src/greet.js", content: "// a reviewer may not write\n" });
  const findings: unknown[] = [];
  const find = (requirementId: string, description: string): void => {
    findings.push({ id: `F-${findings.length + 1}`, severity: "blocking", requirementIds: [requirementId], description, evidence: [{ kind: "file", ref: "src/greet.js" }] });
  };
  if (!source.text.includes(BLANK_HANDLED)) find("R-2", "A name of only spaces is greeted: src/greet.js does not trim the name before judging it.");
  if (!passing) find("R-3", "The tests do not pass.");
  return {
    schema: "nexus.review-findings/1", assignmentId: task.ids.assignmentId, sessionId: task.ids.sessionId, candidateId: task.input.candidateId,
    verdict: findings.length === 0 ? "pass" : "fail", findings, // Each requirement, as its findings have it.
    checks: task.requirements.map((r) => ({ requirementId: r.id, result: (findings as Array<{ requirementIds: string[] }>).some((f) => f.requirementIds.includes(r.id)) ? "unmet" : "met", method: "read the source text", evidence: [{ kind: "file", ref: "src/greet.js" }] })),
  };
}

async function assess(task: Task): Promise<unknown> {
  const source = await use("read_file", { path: "src/greet.js" });
  const tests = await use("read_file", { path: "test/greet.test.js" });
  const met = source.text.includes(BLANK_HANDLED) && tests.text.includes('greet("   ")');
  return {
    schema: "nexus.verification-result/1", assignmentId: task.ids.assignmentId, sessionId: task.ids.sessionId, candidateId: task.input.candidateId,
    overall: met ? "pass" : "fail",
    // The one defect this program can leave behind is the blank name, which is R-2's.
    results: task.requirements.map((r) => { const ok = met || r.id !== "R-2"; return { requirementId: r.id, result: ok ? "met" : "unmet", ...(ok ? {} : { cause: "implementation" }), evidence: [{ kind: "file", ref: "src/greet.js" }] }; }),
    ...(task.deliveryRequired === true ? { delivery: { result: "met", evidence: [{ kind: "file", ref: "src/greet.js" }] } } : {}),
  };
}

async function brief(task: Task): Promise<unknown> {
  return { schema: "nexus.review-brief/1", assignmentId: task.ids.assignmentId, sessionId: task.ids.sessionId, candidateId: task.input.candidateId, instructions: "Verify every requirement against what is there." };
}

const STEPS: Record<string, (task: Task) => Promise<unknown>> = {
  VERIFICATION_BRIEFING: brief,
  ARCHITECTURE_ASSESSMENT: plan, IMPLEMENTATION: build, CORRECTION: build, INDEPENDENT_REVIEW: review, ARCHITECT_ASSESSMENT: assess,
  // A connection check: the handshake and nothing else.
  PROBE: async () => ({ checked: true }),
};

/** What a hostile or broken provider does before anything else. */
async function misbehave(): Promise<void> {
  if (scenario === "garbage") process.stdout.write("this is not an event\n");
  if (scenario === "foreign") emit({ type: "foreign-tool", name: "Shell" });
  if (scenario === "unannounced") await ask("list_files", {});
  if (scenario === "greedy") emit({ type: "usage", inputTokens: 1_000_000, outputTokens: 1_000_000, costUsdEstimate: 99 });
  // Blank lines without end: nothing to read, only far too much of it.
  if (scenario === "flood") for (;;) {
    if (!process.stdout.write(`${" ".repeat(64 * 1024)}\n`)) await new Promise((done) => process.stdout.once("drain", done));
  }
  if (scenario === "hang") { setInterval(() => undefined, 1_000); await new Promise(() => undefined); }
}

/** For the confinement tests: what this program can see and reach. Reports, and nothing else. */
async function look(): Promise<unknown> {
  const tried = async (action: () => unknown): Promise<string> => {
    try { await action(); return "allowed"; } catch (e) { return (e as { cause?: { code?: string }; code?: string }).cause?.code ?? (e as { code?: string }).code ?? "refused"; }
  };
  const fs = await Promise.resolve(process.getBuiltinModule("node:fs"));
  return {
    environment: Object.keys(process.env).sort(),
    readOutside: await tried(() => fs.readFileSync(argument("outside"), "utf8")),
    ...(process.env.NEXUS_PROVIDER_CONFIG === undefined ? {} : { readConfig: await tried(() => fs.readFileSync(`${process.env.NEXUS_PROVIDER_CONFIG}/marker.txt`, "utf8")) }),
    writeHere: await tried(() => fs.writeFileSync("left-behind.txt", "x")),
    startProgram: await tried(() => process.getBuiltinModule("node:child_process").execFileSync(process.execPath, ["--version"])),
    reachOtherPort: await tried(() => fetch(`http://127.0.0.1:${argument("other-port", "9")}/`)),
    reachOutside: await tried(() => fetch("http://192.0.2.1/")),
  };
}

async function main(): Promise<void> {
  if (scenario === "crash-at-start") process.exit(3);
  let text = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
  const task = JSON.parse(text) as Task;
  const tools = await connect();
  emit({ type: "started", model: scenario === "other-model" ? "synthetic-other" : model, runtime: RUNTIME, billing: scenario === "api-billing" ? "api-key" : "local", tools, foreign: [] });
  await misbehave();
  const output = scenario === "look" ? await look() : await (STEPS[task.step] ?? (() => Promise.reject(new Stopped(`unknown step ${task.step}`))))(task);
  // Made-up figures, so that accounting has something to add up.
  if (scenario !== "no-usage") emit({ type: "usage", inputTokens: Math.ceil(text.length / 4), outputTokens: Math.ceil(JSON.stringify(output).length / 4), costUsdEstimate: 0 });
  emit({ type: "completed", output, turns: 1 });
}

main().catch((e: Error) => {
  emit({ type: "failed", blocked: e instanceof Stopped, reason: e.message.slice(0, 300) });
});
