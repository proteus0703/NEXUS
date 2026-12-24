// NEXUS-14 Q5 on the pages: a provider's own permission prompt that waits is on the overview, the owner answers it through the page's
// route, and a connection can be saved in the mode that asks. SYNTHETIC: no program is started and no model is called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { promptLine } from "../../ui/public/view.js";
import { PROMPT_TOOL } from "../../src/runner/prompts.ts";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import type { ProvidersModel } from "../../src/runner/model.ts";
import type { Overview } from "../../src/ui/model.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

const dirs = new Set<string>();
after(async () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); await cleanupScratch(); });

test("the owner is told what asks, for which project, how long is left, and that silence refuses", () => {
  const p = { tool: "Bash", role: "implementer", cut: false };
  const at = 41_500;
  assert.equal(promptLine(p, "Tally", at), "The provider's program (implementer of Tally) asks to use its own tool Bash. Answer within 42 s; no answer is a refusal.");
  assert.match(promptLine({ ...p, cut: true }, "Tally", at), /longer than is shown here\.$/);
  assert.match(promptLine(p, "Tally", -240_000), /within 0 s/);
});

test("the page offers the asking mode, shows what waits, and has a button to refuse and one to allow", () => {
  const read = (f: string) => readFileSync(new URL(`../../ui/public/${f}`, import.meta.url), "utf8");
  assert.match(read("providers-runs.js"), /\["dontAsk", "plan", "default"\]/);
  assert.equal(/not built yet/.test(read("providers-runs.js")), false);
  assert.match(read("index.html"), /id="prompt-banner"[^>]*role="alert"[^>]*hidden/);
  const app = read("app.js");
  assert.match(app, /\/api\/provider-prompt-answer", \{ id: p\.id, answer: verdict \}/);
  assert.match(app, /`Refuse \$\{p\.tool\}`/);
  assert.match(app, /`Allow \$\{p\.tool\} this once`/);
});

test("a waiting prompt is on the overview, only the owner's page can answer it, and the answer reaches the program", async () => {
  const dir = scratchDir();
  dirs.add(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  try {
    const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
    const post = (route: string, body: unknown, h: Record<string, string> = headers) => raw(server.port, "POST", `/api/${route}`, { headers: h, body: JSON.stringify(body) });
    const done = async (route: string, body: unknown) => { const r = await post(route, body); assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.json)}`); return (r.json as { result: Record<string, string> }).result; };
    const overview = async () => ((await raw(server.port, "GET", "/api/overview", { headers })).json as { result: Overview }).result;

    const { projectId: made } = await done("project-create", { name: "Q5 like", requirements: "A thing.", workspace: "new" });
    const projectId = made!;
    const { id: saved } = await done("provider-connection-save", { name: "Asks me", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read", "Edit", "Bash(npm test:*)"], permissionMode: "default", acceptCharges: true });
    const id = saved!;
    const providers = ((await raw(server.port, "GET", "/api/providers", { headers })).json as { result: ProvidersModel }).result;
    assert.equal(providers.connections.find((c) => c.id === id)!.values.permissionMode, "default", "the asking mode is saved as chosen");
    assert.equal((await overview()).providerPrompts, undefined, "nothing waits");

    const connection = env.providers!.find(id)!.connection;
    const run = new AbortController();
    const port = env.providers!.prompts.port({ projectId, assignmentId: "A-1", runId: "RUN-q5ui", role: "implementer" }, connection, run.signal, { answers: true });
    const ask = (command: string) => port.call(PROMPT_TOOL, { tool_name: "Bash", input: { command } });

    const first = ask("node --version");
    const [shown] = (await overview()).providerPrompts!;
    assert.equal(shown!.tool, "Bash");
    assert.equal(shown!.detail, "node --version");
    assert.equal(shown!.projectId, projectId);
    assert.equal((await post("provider-prompt-answer", { id: shown!.id, answer: "allow" }, { "content-type": "application/json" })).status === 200, false, "not without the page's key");
    assert.equal((await post("provider-prompt-answer", { id: shown!.id, answer: "maybe" })).status === 200, false);
    assert.equal((await overview()).providerPrompts!.length, 1, "a refused request answers nothing");
    assert.deepEqual(await done("provider-prompt-answer", { id: shown!.id, answer: "allow" }), { answered: "allow", tool: "Bash" });
    assert.equal(JSON.parse((await first).content).behavior, "allow");
    assert.equal((await post("provider-prompt-answer", { id: shown!.id, answer: "deny" })).status === 200, false, "answered once");

    const second = ask("git push");
    const [again] = (await overview()).providerPrompts!;
    await done("provider-prompt-answer", { id: again!.id, answer: "deny" });
    assert.equal(JSON.parse((await second).content).behavior, "deny");

    // While everything is halted nothing is allowed; a refusal still is.
    const third = ask("node --version");
    const [held] = (await overview()).providerPrompts!;
    await done("halt", { reason: "stop" });
    assert.equal((await post("provider-prompt-answer", { id: held!.id, answer: "allow" })).status === 200, false);
    await done("provider-prompt-answer", { id: held!.id, answer: "deny" });
    assert.equal(JSON.parse((await third).content).behavior, "deny");
    assert.equal((await overview()).providerPrompts, undefined);

    const calls = env.providers!.store.calls("RUN-q5ui").map((c) => `${c.tool}:${c.subject}:${c.outcome}:${c.code}`);
    assert.deepEqual(calls, ["approve:Bash:requested:", "approve:Bash:done:OWNER_ALLOWED", "approve:Bash:requested:", "approve:Bash:refused:OWNER_REFUSED", "approve:Bash:requested:", "approve:Bash:refused:OWNER_REFUSED"]);
  } finally { await server.close(); await env.closeExecution(); env.close(); }
});
