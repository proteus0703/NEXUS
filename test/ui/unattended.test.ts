// NXR-1: an assignment can be left unattended. What was not approved beforehand is then refused at once, without asking; nothing more is allowed
// than before. And NXR-5 on the pages' routes. SYNTHETIC: no program is started and no model is called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { PromptDesk, PROMPT_TOOL } from "../../src/runner/prompts.ts";
import { providerTask } from "../../src/runner/task.ts";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import type { AgentRequest } from "../../src/agents.ts";
import type { Connection } from "../../src/capabilities/connection.ts";
import type { Owner } from "../../src/execution/types.ts";
import type { AssignmentModel, Overview } from "../../src/ui/model.ts";
import { sink } from "../providers/kit.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

const dirs = new Set<string>();
after(async () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); await cleanupScratch(); });

const OWNER: Owner = { projectId: "P1", assignmentId: "A1", runId: "RUN-away", role: "implementer" };
const CONNECTION = { id: "CONN-ask", adapterId: "claude-code", execution: "native", nativeTools: ["Read", "Edit", "Bash(npm test:*)"], permissionMode: "default" } as unknown as Connection;
const bash = (command: string) => ({ tool_name: "Bash", input: { command } });
const said = (reply: { content: string }) => JSON.parse(reply.content) as { behavior: string; message?: string };
const tick = () => new Promise<void>((r) => setImmediate(r));

test("while an assignment is unattended a request is refused at once: nothing waits for the owner and nothing is allowed", async () => {
  const s = sink();
  let away = true;
  const desk = new PromptDesk({ record: s.record, waitMs: 60_000, unattended: (p, a) => away && p === "P1" && a === "A1" });
  const port = desk.port(OWNER, CONNECTION, new AbortController().signal, { answers: true });
  const reply = said(await port.call(PROMPT_TOOL, bash("rm -rf .")));
  assert.equal(reply.behavior, "deny");
  assert.match(reply.message!, /owner is away/);
  assert.equal(desk.pending().length, 0);
  assert.deepEqual(s.records.map((r) => [r.outcome, r.code]), [["requested", ""], ["refused", "UNATTENDED"]]);
  // A role that only reads, and a tool the connection does not name, are refused for their own reasons as before.
  assert.equal(said(await desk.port({ ...OWNER, role: "reviewer" }, CONNECTION, new AbortController().signal, { answers: true }).call(PROMPT_TOOL, bash("x"))).message, "NEXUS: this role only reads: it is not given a tool that writes, runs or reaches out.");

  // Another assignment is still asked about.
  away = false;
  const asked = port.call(PROMPT_TOOL, bash("node -v"));
  for (let i = 0; i < 200 && desk.pending().length === 0; i++) await tick();
  assert.equal(desk.pending().length, 1);
  // Leaving while something waits refuses it.
  desk.refuseWaiting("P1", "A1");
  assert.equal(said(await asked).behavior, "deny");
  assert.equal(desk.pending().length, 0);
});

test("the Implementer is told what runs without asking, and that the owner is away", () => {
  const req = { step: "IMPLEMENTATION", role: "implementer", runId: "R", sessionId: "S", projectId: "P", assignmentId: "A", maxTurns: 5, input: { workspace: { root: "x", allowedPaths: [] } }, context: { requirements: [], allowedPaths: [] } } as unknown as AgentRequest;
  const attended = providerTask(req, true, null, { approved: ["Read", "Bash(npm test:*)"], unattended: false });
  assert.match(attended, /approved beforehand: Read, Bash\(npm test:\*\)/);
  assert.match(attended, /Grep and Glob/);
  assert.equal(/owner is away/.test(attended), false);
  assert.match(providerTask(req, true, null, { approved: ["Read"], unattended: true }), /owner is away/);
});

test("the owner switches it on through the page's route, sees what was refused, and switches it off again", async () => {
  const dir = scratchDir();
  dirs.add(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  try {
    const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
    const post = (route: string, body: unknown, h: Record<string, string> = headers) => raw(server.port, "POST", `/api/${route}`, { headers: h, body: JSON.stringify(body) });
    const done = async (route: string, body: unknown) => { const r = await post(route, body); assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.json)}`); return (r.json as { result: Record<string, string> }).result; };
    const get = async <T>(path: string) => ((await raw(server.port, "GET", path, { headers })).json as { result: T }).result;

    const { projectId } = await done("project-create", { name: "Away", requirements: "A thing.", workspace: "new" });
    const { id: saved } = await done("provider-connection-save", { name: "Asks me", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read", "Edit", "Bash(npm test:*)"], permissionMode: "default", acceptCharges: true });
    await done("provider-role", { projectId, role: "implementer", connectionId: saved, acceptCharges: true });
    const { assignmentId } = await done("assignments", { projectId, title: "Work", requirements: "Do the thing." });
    const model = () => get<AssignmentModel>(`/api/assignment?project=${projectId}&id=${assignmentId}`);
    assert.deepEqual((await model()).panels.control.unattended, { on: false, refused: 0 });

    assert.equal((await post("assignment-unattended", { projectId, assignmentId, on: true }, { "content-type": "application/json" })).status === 200, false, "not without the page's key");
    assert.equal((await post("assignment-unattended", { projectId, assignmentId, on: "yes" })).status === 200, false);

    const port = env.providers!.prompts.port({ projectId: projectId!, assignmentId: assignmentId!, runId: "RUN-away", role: "implementer" }, env.providers!.find(saved!)!.connection, new AbortController().signal, { answers: true });
    const waiting = port.call(PROMPT_TOOL, bash("git push"));
    await done("assignment-unattended", { projectId, assignmentId, on: true });
    assert.equal(said(await waiting).behavior, "deny", "what already waited is refused");
    assert.equal(said(await port.call(PROMPT_TOOL, bash("git push"))).behavior, "deny");
    assert.equal((await get<Overview>("/api/overview")).providerPrompts, undefined);
    assert.equal((await model()).panels.control.unattended!.on, true);

    await done("assignment-unattended", { projectId, assignmentId, on: false });
    assert.equal((await model()).panels.control.unattended!.on, false);
    assert.ok(env.engine.approvals.decisionLog(projectId!, assignmentId).some((d) => d.phase === "permission requests refused without asking"), "the choice is on record");

    // There is nothing to correct in an assignment that has not been assessed.
    assert.equal((await post("assignment-correct", { projectId, assignmentId })).status === 200, false);
  } finally { await server.close(); await env.closeExecution(); env.close(); }
});

test("the pages offer both: not asking for an assignment, and sending an assessment's findings to the Implementer", () => {
  const read = (f: string) => readFileSync(new URL(`../../ui/public/${f}`, import.meta.url), "utf8");
  assert.match(read("app.js"), /\/api\/assignment-unattended/);
  assert.match(read("app.js"), /\/api\/assignment-correct/);
  assert.match(read("normal.js"), /Do not ask me; refuse instead/);
  assert.match(read("normal.js"), /Send these findings to the Implementer/);
});
