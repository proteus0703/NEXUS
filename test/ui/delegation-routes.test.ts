// NXR-1/2 and T-1: delegation and its neighbours on the pages' own routes, the rendered Expert view, the refusal count and what a server
// error says. SYNTHETIC: no program is started and no model is called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { PROMPT_TOOL } from "../../src/runner/prompts.ts";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { describeFailure } from "../../src/ui/diagnostics.ts";
import { buildAssignmentModel } from "../../src/ui/readmodel.ts";
import { SimulatedArchitect } from "../../src/simulated.ts";
import type { AssignmentModel } from "../../src/ui/model.ts";
import { byTag, installFakeDom, textOf } from "../../testkit/fakedom.ts";
import { answer, rig } from "../../testkit/rig.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

const dirs = new Set<string>();
after(async () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); await cleanupScratch(); });
const said = (reply: { content: string }) => (JSON.parse(reply.content) as { behavior: string }).behavior;

test("delegating, the record of requests, the refusal count and a server error, through the routes", async (t) => {
  const dir = scratchDir();
  dirs.add(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  try {
    const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
    const post = (route: string, body: unknown) => raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) });
    const done = async (route: string, body: unknown) => { const r = await post(route, body); assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.json)}`); return (r.json as { result: Record<string, string> }).result; };

    const { projectId } = await done("project-create", { name: "Delegated", requirements: "A thing.", workspace: "new" });
    const { id: saved } = await done("provider-connection-save", { name: "Asks me", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read", "Edit", "Bash(npm test:*)"], permissionMode: "default", acceptCharges: true });
    await done("provider-role", { projectId, role: "implementer", connectionId: saved, acceptCharges: true });
    const { assignmentId } = await done("assignments", { projectId, title: "Work", requirements: "Do the thing." });
    const model = async () => ((await raw(server.port, "GET", `/api/assignment?project=${projectId}&id=${assignmentId}`, { headers })).json as { result: AssignmentModel }).result;
    const before = (await model()).panels.control.delegation!;
    assert.equal(before.offered, false, "there is no plan yet");
    assert.ok(before.disclosure.lines.some((l) => /can do anything that account can/.test(l)));
    env.engine.start(projectId!, assignmentId!);
    await env.engine.step(projectId!, assignmentId!);

    const delegate = (over: Record<string, unknown>) => post("assignment-delegate", { projectId, assignmentId, on: true, classes: ["git-read"], disclosure: before.disclosure.digest, ...over });
    assert.notEqual((await delegate({ disclosure: "sha256:old" })).status, 200);
    assert.notEqual((await delegate({ classes: ["anything"] })).status, 200);
    assert.equal((await delegate({})).status, 200);
    assert.equal((await model()).panels.control.delegation!.on, true);

    const connection = env.providers!.find(saved!)!.connection;
    const port = env.providers!.prompts.port({ projectId: projectId!, assignmentId: assignmentId!, runId: "RUN-away", role: "implementer" }, connection, new AbortController().signal, { answers: true });
    await done("assignment-unattended", { projectId, assignmentId, on: true });
    assert.equal(said(await port.call(PROMPT_TOOL, { tool_name: "Bash", input: { command: "curl --token abcd1234 x" } })), "deny");
    const asked = (await model()).panels.control.delegation!.requests;
    assert.deepEqual(asked.map((r) => [r.command, r.disposition]), [["curl --token … x", "WAITING"]]);
    assert.notEqual((await post("assignment-allow-escalated", { projectId, assignmentId })).status, 200, "nothing has been escalated");
    await done("assignment-delegate", { projectId, assignmentId, on: false });
    assert.equal((await model()).panels.control.delegation!.on, false);

    // The route's success, for both owner actions on findings and permissions: the engine's own checks are tested on the engine.
    const calls: unknown[][] = [];
    for (const name of ["correctFromAssessment", "allowEscalated"] as const) t.mock.method(env.engine, name, (...args: unknown[]) => { calls.push([name, args[1], args[2]]); return { state: "CORRECTION" }; });
    assert.equal((await done("assignment-correct", { projectId, assignmentId })).state, "CORRECTION");
    assert.equal((await done("assignment-allow-escalated", { projectId, assignmentId, commands: ["sha256:one"] })).state, "CORRECTION");
    assert.deepEqual(calls, [["correctFromAssessment", projectId, assignmentId], ["allowEscalated", projectId, assignmentId]]);

    // What was refused while nobody was to be asked is counted.
    await done("assignment-unattended", { projectId, assignmentId, on: true });
    env.providers!.store.beginRun({ runId: "RUN-counted", projectId: projectId!, assignmentId: assignmentId!, sessionId: "SESS-x", role: "implementer", step: "IMPLEMENTATION", connectionId: saved!, configuration: "sha256:x" });
    await env.providers!.prompts.port({ projectId: projectId!, assignmentId: assignmentId!, runId: "RUN-counted", role: "implementer" }, connection, new AbortController().signal, { answers: true }).call(PROMPT_TOOL, { tool_name: "Bash", input: { command: "git push" } });
    assert.equal((await model()).panels.control.unattended!.refused, 1);

    const logged: string[] = [];
    t.mock.method(console, "error", (line: string) => { logged.push(line); });
    t.mock.method(env.providers!, "setUnattended", () => { throw new RangeError("secret C:\\Users\\someone"); });
    const broken = await post("assignment-unattended", { projectId, assignmentId, on: true });
    assert.equal(broken.status, 500);
    const message = JSON.stringify(broken.json);
    assert.match(message, /internal error \(reference [0-9a-f]{8}: RangeError at /);
    assert.equal(/someone|secret/.test(message + logged.join()), false);
  } finally { await server.close(); await env.closeExecution(); env.close(); }
});

test("T-1: the Expert view, rendered, holds each requirement's reasons and what the owner is asked to decide", async () => {
  const real = new SimulatedArchitect("real", { assessments: ["fail"] });
  const r = rig({ arch: { override: (q) => (q.step !== "ARCHITECT_ASSESSMENT" ? undefined : real.run(q).then((got) => ({ ...got, output: { ...(got.output as object), ownerDecision: "Decide." } }))) } });
  const id = r.create().id;
  r.engine.start(r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  answer(r.engine, r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  installFakeDom();
  const { renderExpert } = await import("../../ui/public/expert.js");
  const m = buildAssignmentModel({ engine: r.engine, db: r.db, inFlight: new Set<string>(), confirmable: () => true }, r.projectId, id)!;
  const shown = textOf(renderExpert("reviewer", m, { openDetails: new Set<string>(), live: false, local: false } as never));
  assert.match(shown, /R-1: note: simulated-verification:R-1/);
  assert.match(shown, /For you to decide: Decide\./);
});

test("N6-1: a location is NEXUS's own, also where the folder it is installed in has src or spaces in its path", () => {
  const e = new Error("x");
  e.stack = "Error: x\n    at a (file:///C:/src/My%20Name/nexus/src/export/report.ts:3:1)\n    at b (C:\\src\\My Name\\nexus\\src\\ui\\server.ts:9:2)\n    at c (file:///C:/src/My%20Name/other/x.ts:1:1)";
  assert.deepEqual(describeFailure(e, "C:/src/My Name/nexus/").at, ["src/export/report.ts:3", "src/ui/server.ts:9"]);
});

test("the page block offers the disclosure and the forms, lists what became of each request, and sends exactly what was ticked", async () => {
  installFakeDom();
  const { delegationNodes } = await import("../../ui/public/normal.js");
  const sent: unknown[][] = [];
  const g = { offered: true, on: false, disclosure: { lines: ["Read this."], digest: "sha256:d" }, forms: [{ id: "git-read", name: "git status", granted: false, judged: false }, { id: "npm-script", name: "npm run", granted: false, judged: true }],
    commands: ["node a.js"], requests: [{ at: "t", command: "npm i", disposition: "ESCALATED", why: "needs you" }], allowable: [{ digest: "d1", command: "npm i", script: null, refused: false }, { digest: "d2", command: "npm run x", script: "node x.js", refused: true }] };
  const d = { assignment: { projectId: "P", id: "A" }, gate: { ok: true } };
  const ui = { openDetails: new Set<string>(), exclusive: false, delegate: (...a: unknown[]) => sent.push(a), allowEscalated: (commands: string[]) => sent.push(["allow", commands]) };
  const node = delegationNodes(g, d as never, ui as never);
  const shown = textOf(node);
  for (const part of ["Read this.", "node a.js", "npm i: Needs you (needs you)", "(runs: node x.js) - the Architect refused this", "Allow the ticked commands"]) assert.ok(shown.includes(part), part);
  const box = byTag(node, "input").at(-1);
  (box as unknown as { checked: boolean }).checked = true;
  box!.dispatch("change");
  for (const b of byTag(node, "button")) b.click();
  assert.deepEqual(sent, [["allow", ["d1"]], [true, ["npm-script"], "sha256:d"]]);
});
