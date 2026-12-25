// Q8, as observed: a live Architect returned its requirement snapshot's digest with one character wrong, and the plan was refused. The values NEXUS
// knows are now fixed in the schema the provider is given, so that a provider that enforces it cannot mistype them. Nothing returned is corrected,
// and the engine judges it as before. SYNTHETIC: a scripted launcher; no program is started, no model is called, no network is used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { documentSchemaForTask } from "../../src/adapters/claude-code/envelope.ts";
import { codexAdapter } from "../../src/adapters/codex/adapter.ts";
import { ANSWER_SCHEMA_FILE, type NativeLauncher } from "../../src/adapters/claude-code/native-adapter.ts";
import type { AgentRequest } from "../../src/agents.ts";
import type { Connection } from "../../src/capabilities/connection.ts";
import type { ProviderEvent, ToolPort } from "../../src/providers/types.ts";
import { parseAssignmentText } from "../../src/requirements.ts";
import { providerTask } from "../../src/runner/task.ts";
import { standardDisclosureDigest } from "../../src/standard/disclosure.ts";
import { AGENTS } from "../../testkit/world.ts";
import { answer, rig } from "../../testkit/rig.ts";

const j = (o: unknown): string => JSON.stringify(o);
type Js = Record<string, unknown>;
const noTools: ToolPort = { definitions: () => [], call: async () => ({ ok: false, content: "" }) };
const WORKSPACE = "C:\\work\\project";

/** The tasks NEXUS really writes for one assignment with requirements of its own, by step. */
async function tasks() {
  const r = rig();
  const a = r.engine.createAssignment(r.projectId, { title: "Text Analyzer", agents: AGENTS, requirements: parseAssignmentText("Count the words.") });
  const seen: AgentRequest[] = [];
  for (const agent of [r.architect, r.implementer]) {
    const run = agent.run.bind(agent);
    agent.run = (req) => { seen.push(req); return run(req); };
  }
  r.engine.start(r.projectId, a.id);
  await r.engine.runToWait(r.projectId, a.id);
  answer(r.engine, r.projectId, a.id); // the plan is approved
  await r.engine.step(r.projectId, a.id);
  const of = (step: string): string => providerTask(seen.find((x) => x.step === step)!, true);
  const snapshot = r.engine.registry.getSnapshot(r.projectId, r.engine.get(r.projectId, a.id)!.snapshotId)!;
  return { plan: of("ARCHITECTURE_ASSESSMENT"), implementation: of("IMPLEMENTATION"), snapshot, projectId: r.projectId, assignmentId: a.id };
}

function codexRig(said: string) {
  const seen: { args: string[]; input: string; answerSchema: string | undefined }[] = [];
  const launcher: NativeLauncher = {
    launch: (spec) => {
      seen.push({ args: spec.args, input: spec.input ?? "", answerSchema: spec.answerSchema });
      const lines = [j({ type: "thread.started", thread_id: "t" }), j({ type: "item.completed", item: { id: "m", type: "agent_message", text: said } }), j({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })];
      return { lines: (async function* () { yield* lines; })(), exited: Promise.resolve({ code: 0, signal: null }), kill: async () => {} };
    },
  };
  const connection = { id: "CONN-x", adapterId: "codex", transport: "live", model: "default", runtime: "0.179.0", tools: [], billingAllowed: ["subscription"], programs: "native",
    isolationBackend: null, providerEgress: "unrestricted-accepted", execution: "native", nativeTools: ["ReadOnlyCommand"], riskDisclosure: standardDisclosureDigest(), permissionMode: "dontAsk" } as unknown as Connection;
  const adapter = codexAdapter({ launcher, rightsProblem: async () => null, rulesProblem: async () => null, connection, role: "architect", workspaceRoot: WORKSPACE, timeoutMs: 60_000, envSource: () => ({ PATH: "C:\\bin" }),
    ask: async (args) => (args[0] === "--version" ? { code: 0, out: "codex-cli 0.179.0" } : { code: 0, out: "Logged in using ChatGPT" }) });
  const run = async (prompt: string): Promise<ProviderEvent[]> => {
    const out: ProviderEvent[] = [];
    for await (const e of adapter.start({ runId: "R", model: "default", prompt, signal: new AbortController().signal }, noTools).events) out.push(e);
    return out;
  };
  return { run, seen };
}

/** What OpenAI's strict structured output asks of every part of a schema. */
function assertStrict(node: Js, at: string): void {
  assert.equal(node.const, undefined, `${at}: a fixed value is a single-value enum`);
  assert.equal(typeof node.type, "string", `${at}: has a type`);
  if (node.type === "array") assertStrict(node.items as Js, `${at}[]`);
  if (node.type !== "object") return;
  assert.equal(node.additionalProperties, false, at);
  const properties = node.properties as Record<string, Js>;
  assert.deepEqual([...(node.required as string[])].sort(), Object.keys(properties).sort(), `${at}: every property is required`);
  for (const [name, child] of Object.entries(properties)) assertStrict(child, `${at}.${name}`);
}

test("the Architect's Codex run is given a strict schema that fixes the ids and the snapshot of its own task, for the program to read", async () => {
  const t = await tasks();
  const c = codexRig("{}");
  await c.run(t.plan);
  const [launch] = c.seen;
  const schema = JSON.parse(launch!.answerSchema!) as Js;
  assertStrict(schema, "plan");
  const props = schema.properties as Record<string, Js>;
  const fixed = (node: Js) => node.enum;
  assert.deepEqual([fixed(props.schema!), fixed(props.projectId!), fixed(props.assignmentId!)], [["nexus.implementation-assignment/1"], [t.projectId], [t.assignmentId]]);
  const snap = (props.requirementsSnapshot!.properties) as Record<string, Js>;
  assert.deepEqual([fixed(snap.id!), fixed(snap.version!), fixed(snap.digest!)], [[t.snapshot.id], [t.snapshot.version], [t.snapshot.digest]]);
  assert.ok(launch!.input.includes(j(schema)), "the task text carries the same schema");
  assert.deepEqual(documentSchemaForTask(t.plan), schema, "as do providers given it by their own flag");
  assert.equal(launch!.args.at(-1), "-", "the task is still read from standard input");
  assert.equal(launch!.args[launch!.args.indexOf("--output-schema") + 1], ANSWER_SCHEMA_FILE, "the launcher puts the file's path here");
});

test("other steps and a connection check are given no output schema: theirs is not fit for strict output", async () => {
  const t = await tasks();
  for (const prompt of [t.implementation, j({ step: "PROBE" }), "not a task", j({ answer: "nexus.implementation-assignment/1", input: {} })]) {
    const c = codexRig("{}");
    await c.run(prompt);
    assert.deepEqual([c.seen[0]!.args.includes("--output-schema"), c.seen[0]!.answerSchema], [false, undefined], prompt.slice(0, 60));
  }
});

test("a digest the provider returns wrong is passed on as it is", async () => {
  const t = await tasks();
  const wrong = t.snapshot.digest.slice(0, -1) + (t.snapshot.digest.endsWith("0") ? "1" : "0");
  const said = { requirementsSnapshot: { id: t.snapshot.id, version: t.snapshot.version, digest: wrong } };
  const events = await codexRig(j(said)).run(t.plan);
  assert.deepEqual((events.at(-1) as { output: unknown }).output, said);
});

test("LQ-1 and LQ-4: the Codex Architect is told how to work in its sandbox on Windows, and asked for the commands that verify the work", { skip: process.platform !== "win32" }, async () => {
  const t = await tasks();
  const c = codexRig("{}");
  await c.run(t.plan);
  const input = c.seen[0]!.input;
  assert.match(input, /New-PSDrive -Name NX -PSProvider FileSystem -Root \(\[Environment\]::CurrentDirectory\)/);
  assert.match(input, /--preserve-symlinks --preserve-symlinks-main/);
  assert.match(input, /git -c safe\.directory=\*/);
  assert.match(input, /`verification`/);
  assert.ok(Object.keys((JSON.parse(c.seen[0]!.answerSchema!) as { properties: Record<string, unknown> }).properties).includes("verification"));
});
