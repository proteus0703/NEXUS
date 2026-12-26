// The stand-in provider screen (NEXUS-07), rendered into a fake DOM from what a real demonstration with providers
// answers. SYNTHETIC: the provider is NEXUS's own program and no model is called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ProviderService } from "../../src/runner/service.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { installFakeDom, byClass, byTag, textOf, FakeElement } from "../../testkit/fakedom.ts";
import { providerRunsSheet } from "../../ui/public/providers-runs.js";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { cleanupScratch, scratchDir } from "./harness.ts";

installFakeDom();
const open: Array<{ env: DemoEnv; dir: string }> = [];
after(async () => {
  for (const { env, dir } of open) { await env.closeExecution(); env.close(); rmSync(dir, { recursive: true, force: true }); }
  await cleanupScratch();
});

const PROJECT = "P-screen";

/** A demonstration with a project of its own whose Architect is set to the stand-in. `ready` approves it and runs the plan. */
async function world(ready = false) {
  const dir = scratchDir();
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  open.push({ env, dir });
  const service = env.providers!;
  const root = env.execution!.createWorkspace(PROJECT);
  env.engine.registerProject({ id: PROJECT, name: "Screen project", workspaceRoot: root, config: { runTimeoutMs: 180_000 } });
  env.engine.freezeRequirements(PROJECT, [{ id: "R-1", text: "greet(name) returns a greeting that contains the name." }]);
  service.setRole(PROJECT, "architect", "CONN-standin");
  if (ready) {
    await service.check("CONN-standin");
    const asked = service.requestApproval(env.credential, "CONN-standin", 7);
    service.confirmApproval(env.credential, "CONN-standin", asked.configuration);
    const id = env.engine.createAssignment(PROJECT, { title: "greet()", agents: { architect: "arch-sim", implementer: "impl-sim", reviewer: "rev-sim" } }).id;
    env.engine.start(PROJECT, id);
    await env.engine.runToWait(PROJECT, id);
  }
  const projects = () => env.engine.registry.listProjects().map((p) => ({ id: p.id, name: p.name }));
  /** As the server answers: through JSON, so that the screen sees only what would be sent. */
  const get = async (path: string): Promise<unknown> => {
    const url = new URL(path, "http://nexus.invalid");
    const value = url.pathname === "/api/provider-run" ? service.runDetail(url.searchParams.get("id")!) : service.describe(projects(), url.searchParams.get("project"));
    return JSON.parse(JSON.stringify(value)) as unknown;
  };
  return { env, service, get };
}
type World = Awaited<ReturnType<typeof world>>;

function screen(w: World, mode: "normal" | "expert" = "normal", projectId: string | null = PROJECT, view?: "providers" | "runs") {
  const asked: string[] = [];
  const posts: Array<[string, Record<string, unknown>]> = [];
  const draft: Record<string, unknown> = {};
  let pending: Array<Promise<unknown>> = [];
  const shows: string[] = [];
  const build = providerRunsSheet((path: string) => { asked.push(path); const p = w.get(path); pending.push(p); return p; }, view);
  const ui = {
    draft, projectId, preferences: { mode }, redraw: () => {}, show: (name: string) => { shows.push(name); },
    post: async (path: string, body: Record<string, unknown>) => { posts.push([path, body]); return { projectId: "P-new" }; },
  } as never;
  const render = () => build(ui);
  /** Draws, waits for what was asked of the server, and draws again. */
  const settle = async () => {
    render();
    // A refusal is the screen's to show: here it is only waited for.
    while (pending.length) { const all = pending; pending = []; await Promise.allSettled(all); await new Promise((r) => setImmediate(r)); }
    return render();
  };
  return { asked, posts, draft, render, settle, shows, build };
}
const button = (nodes: unknown, name: string): FakeElement => {
  const found = byTag(nodes, "button").find((b) => b.textContent === name || b.getAttribute("aria-label") === name);
  assert.ok(found, `button ${name}; have ${byTag(nodes, "button").map((b) => b.getAttribute("aria-label") ?? b.textContent).join(" | ")}`);
  return found;
};
const card = (nodes: unknown, name: string): FakeElement => {
  const found = byClass(nodes, "standin-connection").find((c) => textOf(c).includes(name));
  assert.ok(found, `connection ${name}`);
  return found;
};
const tick = () => new Promise((r) => setImmediate(r));

test("it asks the server for the selected project, says so meanwhile, and labels everything synthetic", async () => {
  const s = screen(await world());
  const first = s.render();
  assert.match(textOf(first.body), /Reading/);
  assert.deepEqual(s.asked, [`/api/providers?project=${PROJECT}`]);
  s.render();
  assert.equal(s.asked.length, 1, "drawing again does not ask again");
  const { title, body } = await s.settle();
  assert.match(title, /synthetic/i);
  assert.match(textOf(body), /SYNTHETIC: a program of NEXUS's own stands in for a provider/);
});

test("Normal mode: what is missing, why, what to do, who can, and what still works", async () => {
  const s = screen(await world());
  const { body } = await s.settle();
  const c = card(body, "Stand-in, build and check");
  const text = textOf(c);
  assert.match(text, /SYNTHETIC/);
  assert.match(text, /Configuration required/);
  assert.match(text, /5 of 9 checks are not met/);
  for (const title of ["Provider sign-in", "Model", "Only NEXUS's tools", "Billing source", "Your approval"]) assert.ok(text.includes(title), title);
  assert.match(text, /not checked/);
  assert.match(text, /Run the connection check/);
  assert.match(text, /Who: NEXUS, when you run the check/);
  assert.match(text, /Who: you/);
  assert.match(text, /Architect of "Screen project" does not run/);
  assert.doesNotMatch(text, /Live execution/, "a check that passes is not listed in Normal mode");
  assert.doesNotMatch(text, /synthetic-process|[0-9a-f]{64}/, "no identifiers or digests in Normal mode");
});

test("Expert mode adds every check, the full configuration and its digest", async () => {
  const w = await world();
  const s = screen(w, "expert");
  const { body } = await s.settle();
  const text = textOf(card(body, "Stand-in, build and check"));
  assert.match(text, /Live execution/);
  assert.match(text, /synthetic-process/);
  assert.match(text, /synthetic-model-1/);
  assert.match(text, /list_files, read_file, write_file, run_tests/);
  // What it asks NEXUS to run is held like the other programs of a run (src/isolation/policy.ts).
  assert.match(text, /On Windows the operating system holds their administrator rights, memory, processor and processes, and stops their writing except into folders marked low integrity;/);
  assert.doesNotMatch(text, /holds what they write/, "it does not keep one run's writes out of another low-integrity folder");
  assert.match(text, /their reading of files and their network are restricted only from inside the program, not by the operating system/);
  assert.doesNotMatch(text, /own, not held by the operating system/);
  assert.ok(text.includes(w.service.describe([], null).connections[0]!.configuration), "the whole digest");
});

test("consent is one act: what it is for is shown, no length or number of runs is asked, and one button gives it", async () => {
  const w = await world();
  await w.service.check("CONN-standin");
  const s = screen(w);
  let c = card((await s.settle()).body, "build and check");
  assert.doesNotMatch(textOf(c), /Confirm the approval|Ask to approve/);
  assert.match(textOf(c), /Tools it may ask NEXUS for: list_files, read_file, write_file, run_tests/);
  assert.match(textOf(c), /Billing: local/);
  assert.match(textOf(c), /until you take it back or change the connection/);
  assert.equal(byTag(c, "button").some((x) => /runs?$|days?$/.test(x.textContent)), false, "no number of runs and no length is asked");
  button(c, "Give consent for Stand-in, build and check").click();
  await tick();
  assert.deepEqual(s.posts.at(-1), ["/api/provider-consent", { id: "CONN-standin" }]);
  button(c, "Run the check").click();
  assert.deepEqual(s.posts.at(-1), ["/api/provider-check", { id: "CONN-standin" }]);
});

test("NEXUS-15: a consent that holds is shown with its end, and is taken back with one button", async () => {
  const w = await world(true);
  const s = screen(w);
  const c = card((await s.settle()).body, "build and check");
  assert.match(textOf(c), /Ready/);
  assert.match(textOf(c), /You consented to this connection as it is now, until \d{4}-\d\d-\d\d \d\d:\d\d UTC\./);
  button(c, "Take back consent for Stand-in, build and check").click();
  assert.deepEqual(s.posts.at(-1), ["/api/provider-consent-withdraw", { id: "CONN-standin" }]);
});

test("each role is set or cleared, and the example project can be made", async () => {
  const w = await world();
  const s = screen(w);
  const { body } = await s.settle();
  button(body, "Implementer: use Stand-in, build and check").click();
  assert.deepEqual(s.posts.at(-1), ["/api/provider-role", { projectId: PROJECT, role: "implementer", connectionId: "CONN-standin" }]);
  assert.equal(button(body, "Architect: use Stand-in, build and check").getAttribute("aria-pressed"), "true");
  button(body, "Architect: use no connection").click();
  assert.deepEqual(s.posts.at(-1), ["/api/provider-role", { projectId: PROJECT, role: "architect", connectionId: null }]);
  button(body, "Create the stand-in's example project").click();
  await tick();
  const [route, sent] = s.posts.at(-1)!;
  assert.equal(route, "/api/project-create");
  assert.equal(sent.workspace, "new");
  assert.match(String(sent.requirements), /greet\(name\)/);
  await s.settle();
  assert.equal(s.asked.at(-1), "/api/providers?project=P-new", "the new project is the one shown");
});

test("when reading again fails, what is still shown is said to be out of date", async () => {
  const w = await world();
  let refuse = false;
  const s = screen({ ...w, get: async (path: string) => { if (refuse) throw new Error("gone"); return w.get(path); } });
  let body = (await s.settle()).body;
  assert.doesNotMatch(textOf(body), /out of date/);
  refuse = true;
  button(body, "Refresh").click();
  body = (await s.settle()).body;
  assert.match(textOf(body), /out of date/);
  assert.match(textOf(body), /Stand-in, build and check/, "what was read before is still there");
});

test("a project without a workspace says why no role can be set", async () => {
  const w = await world();
  const s = screen(w, "normal", "DEMO-1");
  const { body } = await s.settle();
  assert.match(textOf(body), /needs a workspace/);
  assert.equal(button(body, "Architect: use Stand-in, build and check").disabled, true);
});

test("runs, usage and tool requests are shown; Expert mode adds the token events", async () => {
  const w = await world(true);
  for (const mode of ["normal", "expert"] as const) {
    const s = screen(w, mode);
    let body = (await s.settle()).body;
    assert.match(textOf(body), /1 run\b/);
    assert.match(textOf(body), /tokens/);
    assert.match(textOf(body), /made up by the stand-in/);
    assert.match(textOf(body), /completed/);
    button(body, "Show what it did").click();
    body = (await s.settle()).body;
    assert.match(textOf(body), /list_files/);
    assert.equal(/issued/.test(textOf(body)), mode === "expert", mode);
  }
});

test("totals that leave out runs without a report say so", async () => {
  const w = await world(true);
  assert.doesNotMatch(textOf((await screen(w).settle()).body), /reported no usage/);
  const store = w.service.store;
  store.beginRun({ runId: "RUN-silent", projectId: PROJECT, assignmentId: "A-1", sessionId: "S-1", role: "architect", step: "ARCHITECTURE_ASSESSMENT", connectionId: "CONN-standin", configuration: "c" });
  store.finishRun("RUN-silent", { status: "cancelled", code: "CANCELLED", reason: "the run was cancelled", turns: 0, usage: { reports: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: null } });
  assert.match(textOf((await screen(w).settle()).body), /1 run reported no usage, so these totals leave it out/);
});

test("the matrix shows each state in words, explains all six, and calls no vendor supported", async () => {
  const s = screen(await world());
  const { body } = await s.settle();
  const legend = byClass(body, "state-legend")[0]!;
  for (const state of ["supported", "documented", "experimentally verified", "simulated", "unavailable", "unauthorized"]) assert.match(textOf(legend), new RegExp(`\\b${state}\\b`), state);
  const vendors = byClass(body, "vendor");
  assert.equal(vendors.length, 5);
  for (const v of vendors) {
    const states = byClass(v, "support").map((x) => x.textContent);
    assert.equal(states.length, 9, "one for each capability");
    assert.ok(!states.includes("supported"), "nothing of a vendor is supported");
  }
  assert.ok(byClass(body, "nexus-part").every((p) => byClass(p, "support")[0]!.textContent === "supported"));
  // What has been run live is no longer denied above the table.
  assert.doesNotMatch(textOf(body), /None has been run|did is under the project's runs/);
  assert.match(textOf(body), /observed when this version was qualified, on the developer's computer/);
});

test("each connection says what each role can use of it and what it has used", async () => {
  const s = screen(await world(true));
  const { body } = await s.settle();
  const full = textOf(card(body, "Stand-in, build and check"));
  assert.match(full, /Reviewer: list_files, read_file, run_tests/);
  assert.match(textOf(card(body, "Stand-in, read and check only")), /Implementer: not usable.*write_file/);
  assert.match(full, /Used by 1 run so far/);
});

test("the owner fills in a connection of their own, and what is posted is what was chosen; the vendor is offered only as Standard Mode", async () => {
  const w = await world();
  const s = screen(w);
  let { body } = await s.settle();
  assert.ok(button(body, "Provider: Claude Code"), "the vendor's program is offered, as a Standard Mode connection only");
  const name = byTag(body, "input").find((i) => i.getAttribute("aria-label") === "Name of the connection")!;
  name.value = "Mine";
  name.dispatch("input");
  button(body, "Model: Stand-in model 2, with reasoning settings").click();
  body = s.render().body;
  button(body, "Reasoning: high").click();
  // NEXUS-15: the owner says what it is for, and need not know a tool's name. A new connection starts as one that reads.
  assert.equal(byTag(body, "button").some((b) => /^Tool: /.test(b.textContent)), false, "tool names are Expert mode's");
  assert.equal(button(body, "For reading: an Architect or a Reviewer").getAttribute("aria-pressed"), "true");
  button(body, "Save the connection").click();
  assert.deepEqual(s.posts.at(-1), ["/api/provider-connection-save", { name: "Mine", providerId: "nexus-standin", modelId: "synthetic-model-2", effort: "high", tools: ["list_files", "read_file"] }]);
  button(body, "For building: an Implementer").click();
  body = s.render().body;
  assert.match(textOf(body), /It may read and write the project's files and run its tests\./);
  button(body, "Save the connection").click();
  assert.deepEqual(s.posts.at(-1)![1].tools, ["list_files", "read_file", "write_file", "run_tests"]);
  // The vendor's program, set up the same way: its own tools by rule, and the mode that asks for an Implementer.
  button(body, "Provider: Claude Code").click();
  body = s.render().body;
  assert.match(textOf(body), /For anything else it asks you, here in NEXUS/);
  button(body, "Model: Claude Sonnet 5.5").click();
  button(s.render().body, "I accept that it uses my subscription's allowance").click();
  button(s.render().body, "Save the connection").click();
  assert.deepEqual(s.posts.at(-1)![1], { name: "Mine", providerId: "claude-code", modelId: "claude-sonnet-5-5", tools: [], acceptCharges: true,
    nativeTools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash(npm test:*)", "Bash(node --test:*)"], permissionMode: "default" });
  assert.match(textOf(body), /OpenAI Codex: Codex was not found on this computer/, "what is not installed is said, not offered");
});

test("Expert mode: each tool and a model that is not in the list can be named by hand; the page says what was found on this computer", async () => {
  const w = await world();
  const s = screen(w, "expert");
  let { body } = await s.settle();
  button(body, "Tool: git_status").click();
  body = s.render().body;
  button(body, "Save the connection").click();
  assert.deepEqual(s.posts.at(-1)![1].tools, ["list_files", "read_file", "git_status"]);
  button(body, "Provider: Claude Code").click();
  body = s.render().body;
  const typed = byTag(body, "input").find((i) => i.getAttribute("aria-label") === "Another model, by the provider's own name for it")!;
  typed.value = "claude-opus-9";
  typed.dispatch("input");
  button(s.render().body, "Save the connection").click();
  assert.deepEqual([s.posts.at(-1)![1].modelId, s.posts.at(-1)![1].customModel], ["claude-opus-9", true]);
  assert.match(textOf(body), /Unavailable Claude Code NEXUS has not looked for it yet\. Press Look for providers\./);
  button(body, "Look for providers").click();
  assert.deepEqual(s.posts.at(-1), ["/api/provider-discover", {}]);
});

test("only a connection the owner made offers to be changed or removed", async () => {
  const w = await world();
  w.service.saveConnection(w.env.credential, { name: "Mine", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["read_file"] });
  const s = screen(w);
  const { body } = await s.settle();
  assert.equal(byTag(card(body, "Stand-in, build and check"), "button").some((b) => /Change|Remove/.test(b.textContent)), false);
  const mine = card(body, "Mine");
  button(mine, "Remove Mine").click();
  assert.equal(s.posts.at(-1)![0], "/api/provider-connection-remove");
  button(mine, "Change Mine").click();
  const again = s.render().body;
  assert.equal(byTag(again, "input").find((i) => i.getAttribute("aria-label") === "Name of the connection")!.value, "Mine");
  button(again, "Save the connection").click();
  assert.equal(s.posts.at(-1)![1].id, w.service.store.savedConnections()[0]!.connection.id);
});

test("changing an older connection that has no reasoning setting does not give it one", async () => {
  const w = await world();
  w.service.saveConnection(w.env.credential, { name: "Older", providerId: "nexus-standin", modelId: "synthetic-model-2", tools: ["read_file"] });
  // As it was saved before NEXUS-10: without a setting.
  const [made] = w.service.store.savedConnections();
  const { effort: _given, ...connection } = made!.connection;
  w.service.store.saveConnection({ ...made!, connection });
  const s = screen(w);
  button(card((await s.settle()).body, "Older"), "Change Older").click();
  let body = s.render().body;
  assert.equal(button(body, "Reasoning: as saved, none").getAttribute("aria-pressed"), "true");
  assert.equal(button(body, "Reasoning: automatic").getAttribute("aria-pressed"), "false");
  button(body, "Save the connection").click();
  assert.equal("effort" in s.posts.at(-1)![1], false);
  w.service.saveConnection(w.env.credential, s.posts.at(-1)![1]);
  assert.equal(w.service.store.savedConnections()[0]!.connection.effort, undefined);
  body = s.render().body;
  button(body, "Reasoning: automatic").click();
  body = s.render().body;
  button(body, "Save the connection").click();
  assert.equal(s.posts.at(-1)![1].effort, "automatic");
});

test("NEXUS-15: every way a run can end without completing is said in plain words, with what to do", async () => {
  const { runWords } = await import("../../ui/public/providers-runs.js");
  const source = (await import("node:fs")).readFileSync(new URL("../../src/providers/supervise.ts", import.meta.url), "utf8");
  const codes = [...source.slice(source.indexOf("export type RunCode"), source.indexOf("export interface RunReport")).matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]!).filter((c) => c !== "COMPLETED");
  assert.ok(codes.length >= 20, "the list is read from the supervisor itself");
  for (const code of codes) {
    const w = runWords(code);
    assert.notEqual(w.what, "The run did not complete.", `${code} has words of its own`);
    assert.doesNotMatch(`${w.what} ${w.todo}`, /[A-Z]{3,}_[A-Z]/, `${code}: no code in the words`);
    assert.ok(w.todo.length > 10);
  }
  assert.deepEqual(runWords("SOMETHING_NEW"), { what: "The run did not complete.", todo: "Read the detail below." });
});

// The consent of a real connection is posted with no run count and no end; the model list says how NEXUS knows of each model.
test("a real connection's consent posts no run count and no end; suggested models are called suggestions, and a typed one unverified", async () => {
  const w = await world();
  const { id } = w.service.saveConnection(w.env.credential, { name: "One call", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read"], permissionMode: "dontAsk", acceptCharges: true });
  const s = screen(w, "expert");
  let body = (await s.settle()).body;
  let c = card(body, "One call");
  button(c, "I understand and accept these risks").click();
  c = card(s.render().body, "One call");
  button(c, "Give consent for One call").click();
  await tick();
  const [route, sent] = s.posts.at(-1)!;
  assert.deepEqual([route, sent.id, sent.runs, sent.days], ["/api/provider-consent", id, undefined, undefined]);
  // The editor: how NEXUS knows of the models it offers for this provider.
  button(body, "Provider: Claude Code").click();
  body = s.render().body;
  assert.match(textOf(body), /Suggested: names from the vendor's documentation\. NEXUS has not seen that your account offers them/);
  assert.match(textOf(body), /Claude Code has no documented way to list the models of your account, so none is found here\./);
  assert.match(textOf(body), /a model typed by hand, by the provider's own name for it\. Unverified/);
  assert.doesNotMatch(textOf(body), /Found: the provider listed these on this computer/, "nothing was found for it, and nothing is said to have been");
});

// NEXUS-15C, second delta, F3: the last run of a consent is in flight. The page is drawn from what the server answers then.
test("NEXUS-15C F3: while the one consented run is in flight the card still offers to take the consent back; taking it back stops the operation, and the card then offers consent again", async () => {
  const dir = scratchDir();
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true, standInProviders: true });
  open.push({ env, dir });
  mkdirSync(join(dir, "f3"), { recursive: true });
  // Ollama's stand-in: it answers what it is and has, and then never answers the model's turn until it is told to stop.
  let asked = 0;
  let aborted = 0;
  const service = new ProviderService({
    db: env.db, dir: join(dir, "f3"), execution: env.execution!, authenticator: new SyntheticAuthenticator(), standInProviders: true,
    askProgram: async () => ({ code: 1, out: "" }), rights: async () => ({ state: "not-elevated", integrity: null, reason: "" }),
    ollama: (path, _body, signal) => path === "/api/version" ? Promise.resolve({ status: 200, json: { version: "0.12.6" } })
      : path === "/api/tags" ? Promise.resolve({ status: 200, json: { models: [{ name: "qwen3:8b", details: { family: "qwen3", parameter_size: "8.2B" } }] } })
      : path === "/api/show" ? Promise.resolve({ status: 200, json: {} })
      : new Promise((_resolve, reject) => { asked += 1; signal.addEventListener("abort", () => { aborted += 1; reject(new Error("stopped")); }, { once: true }); }),
  });
  try {
    await service.discover();
    const id = service.saveConnection(SYNTHETIC_OWNER, { name: "One and only", providerId: "ollama", modelId: "qwen3:8b", tools: ["list_files", "read_file"] }).id;
    service.consent(SYNTHETIC_OWNER, id, { runs: 1, days: 1 });
    const w = { env, service, get: async (_path: string): Promise<unknown> => JSON.parse(JSON.stringify(service.describe([], null))) as unknown } as unknown as World;
    const s = screen(w, "expert", null);
    let c = card((await s.settle()).body, "One and only");
    assert.match(textOf(c), /1 run left/);

    // The one operation the consent allows starts, and uses it.
    const outcome = service.check(id).then(() => "completed", (e: { code?: string }) => e.code ?? "error");
    for (let i = 0; i < 200 && asked === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(asked, 1, "the model was asked, and has not answered");
    const model = service.describe([], null).connections.find((x) => x.id === id)!;
    assert.deepEqual([model.consent?.runsLeft, model.consent?.holds, model.inFlight], [0, false, 1], "nothing is left of the consent, and one operation is in flight");

    // The refreshed card: what is running is said, and the way to stop it is there.
    button(s.render().body, "Refresh").click();
    c = card((await s.settle()).body, "One and only");
    assert.doesNotMatch(textOf(c), /You consented to this connection as it is now/);
    assert.match(textOf(c), /A run or a check is in progress on this connection\. It used the last run of your consent\. Taking the consent back tells it to stop\./);
    button(c, "Take back consent for One and only").click();
    assert.deepEqual(s.posts.at(-1), ["/api/provider-consent-withdraw", { id }]);

    // What the route does with it, and how the operation ended.
    assert.deepEqual(service.withdrawConsent(SYNTHETIC_OWNER, id), { stopped: 1 });
    assert.equal(await outcome, "NOT_APPROVED", "the check ended as stopped, and recorded nothing");
    assert.equal(aborted, 1, "the request that was waiting was ended");
    const after = service.describe([], null).connections.find((x) => x.id === id)!;
    assert.deepEqual([after.consent, after.inFlight, after.readiness.ready], [null, 0, false]);
    button(s.render().body, "Refresh").click();
    c = card((await s.settle()).body, "One and only");
    assert.doesNotMatch(textOf(c), /in progress on this connection/);
    assert.equal(byTag(c, "button").some((x) => x.getAttribute("aria-label") === "Take back consent for One and only"), false, "with nothing running and no consent there is nothing to take back");
    assert.ok(button(c, "Give consent for One and only"));
  } finally { service.close(); }
});

// Operational provider UI consolidation: one reading of the provider record, drawn as two screens. Providers sets things up; Provider runs
// shows what happened. SYNTHETIC: the "programs" asked for their version are stand-ins, and nothing is run.
async function operationalWorld(codexLogin: { code: number; out: string } = { code: 1, out: "Not logged in" }) {
  const dir = scratchDir();
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true, standInProviders: true });
  open.push({ env, dir });
  mkdirSync(join(dir, "op"), { recursive: true });
  const service = new ProviderService({
    db: env.db, dir: join(dir, "op"), execution: env.execution!, authenticator: new SyntheticAuthenticator(), standInProviders: true, operational: true,
    rights: async () => ({ state: "not-elevated", integrity: null, reason: "" }),
    // Claude Code is found; Codex is found and not signed in; Ollama does not answer.
    askProgram: async (program, args) => (program === "claude" ? { code: 0, out: "2.1.354 (Claude Code)" } : args[0] === "--version" ? { code: 0, out: "codex-cli 0.99.1" } : codexLogin),
    ollama: async () => { throw new Error("nothing answers"); },
  });
  const root = env.execution!.createWorkspace("P-op");
  env.engine.registerProject({ id: "P-op", name: "Operational project", workspaceRoot: root });
  await service.discover();
  const live = service.saveConnection(SYNTHETIC_OWNER, { name: "My Claude", providerId: "claude-code", modelId: "claude-sonnet-5-5", tools: [], nativeTools: ["Read", "Glob", "Grep"], permissionMode: "dontAsk", acceptCharges: true }).id;
  const projects = [{ id: "P-op", name: "Operational project" }];
  const get = async (path: string): Promise<unknown> => {
    const url = new URL(path, "http://nexus.invalid");
    return JSON.parse(JSON.stringify(url.pathname === "/api/provider-run" ? service.runDetail(url.searchParams.get("id")!) : service.describe(projects, url.searchParams.get("project")))) as unknown;
  };
  return { env, service, get, live, close: () => service.close() };
}
const headings = (nodes: unknown): string[] => byTag(nodes, "h3").map((h) => h.textContent);

test("consolidation: Providers shows what is on this computer in four plain states, the real connections, and asks for a connection for each role", async () => {
  const w = await operationalWorld();
  try {
    const s = screen(w as unknown as World, "normal", "P-op", "providers");
    const drawn = await s.settle();
    assert.equal(drawn.title, "Providers");
    assert.deepEqual(headings(drawn.body), ["Providers", "Your connections", "Which connection each role uses"], "setting up, and nothing of the history");
    const text = textOf(drawn.body);
    assert.match(text, /Available Claude Code Claude Code 2\.1\.354 is installed/);
    assert.match(text, /Disconnected OpenAI Codex Codex 0\.99\.1 is installed, not signed in/, "found, and not usable as it is");
    assert.match(text, /Unavailable Ollama \(models on this computer\) Ollama did not answer on this computer/);
    for (const planned of ["Google (Antigravity CLI, Gemini CLI)", "GitHub Copilot", "Azure OpenAI", "DeepSeek", "OpenRouter", "LM Studio", "Custom OpenAI-compatible endpoint"]) {
      assert.ok(text.includes(`Not implemented ${planned} NEXUS does not have it yet. It cannot be connected or chosen.`), planned);
    }
    assert.doesNotMatch(text, /simulated\)|demo account|Simulation\./, "nothing of the demonstration's catalogue");
    assert.match(text, /A role calls an AI model only through a connection you made here and consented to/);
    // The owner's own connection is a card. Simulation is no part of the application: no stand-in is listed, folded away or offered, in Expert mode either.
    assert.ok(card(drawn.body, "My Claude"));
    assert.equal(byTag(drawn.body, "details").some((d) => /^Scripted stand-ins/.test(textOf(d))), false);
    assert.doesNotMatch(text, /stand-in|simulat|scripted|synthetic/i, "the Providers screen has no word of simulation");
    const expert = await screen(w as unknown as World, "expert", "P-op", "providers").settle();
    assert.doesNotMatch(textOf(expert.body), /stand-in|simulat|scripted|synthetic/i);
    assert.equal(byTag(expert.body, "button").some((b) => /NEXUS stand-in|Stand-in,/.test(b.getAttribute("aria-label") ?? b.textContent)), false);
    // A new connection is made of a real provider only.
    assert.ok(button(drawn.body, "Provider: Claude Code"));
    assert.equal(byTag(drawn.body, "button").some((b) => /^Provider: NEXUS stand-in/.test(b.textContent)), false);
    assert.equal(byTag(drawn.body, "button").some((b) => /^Provider: OpenAI Codex|^Provider: Ollama/.test(b.textContent)), true, "what is installed can be set up; its state says what is missing");
    // Every role says it is not configured, and asks.
    for (const role of ["Architect", "Implementer", "Reviewer"]) {
      assert.equal(button(drawn.body, `${role}: use no connection`).textContent, "Not configured");
      assert.equal(button(drawn.body, `${role}: use no connection`).getAttribute("aria-pressed"), "true");
      assert.ok(text.includes(`Choose a connection for the ${role}. Nothing runs for this role until you do.`));
    }
    assert.match(text, /A role with no connection runs nothing, and no script plays it/);
    assert.equal(byTag(drawn.body, "button").some((b) => /: use Stand-in/.test(b.getAttribute("aria-label") ?? "")), false, "a stand-in is not a choice for a role");
    button(drawn.body, "Architect: use My Claude").click();
    assert.deepEqual(s.posts.at(-1), ["/api/provider-role", { projectId: "P-op", role: "architect", connectionId: w.live }]);
    assert.doesNotMatch(text, /Usage and runs|What is known about each provider/);
  } finally { w.close(); }
});

test("consolidation: Provider runs shows history, usage and diagnostics from the same reading, and sets nothing up", async () => {
  const w = await operationalWorld();
  try {
    const setup = screen(w as unknown as World, "normal", "P-op", "providers");
    await setup.settle();
    const s = screen(w as unknown as World, "normal", "P-op", "runs");
    const drawn = await s.settle();
    assert.equal(drawn.title, "Provider runs");
    assert.deepEqual(headings(drawn.body), ["Usage and runs of Operational project", "What is known about each provider"]);
    assert.deepEqual(s.asked, setup.asked, "both screens read the same record, by the same request");
    const names = byTag(drawn.body, "button").map((b) => b.getAttribute("aria-label") ?? b.textContent);
    assert.equal(names.some((n) => /Give consent|Save the connection|use no connection|Look for providers|Take back consent|: use /.test(n)), false, names.join(" | "));
    assert.match(textOf(drawn.body), /Each role is configured from its own panel\./);
    button(drawn.body, "Open Providers").click();
    assert.deepEqual(s.shows, ["providers"]);
  } finally { w.close(); }
});

test("consolidation: a demonstration keeps its one stand-in screen, and its roles still fall back to the script", async () => {
  const w = await world();
  const drawn = await screen(w).settle();
  assert.match(drawn.title, /^Provider runs/);
  assert.equal(button(drawn.body, "Architect: use no connection").textContent, "No connection");
  assert.match(textOf(drawn.body), /A role without one runs as before\./);
  assert.equal((await w.get("/api/providers") as { operational: boolean }).operational, false);
  assert.deepEqual(w.service.unconfiguredRoles(PROJECT), [], "outside operational use nothing is asked for");
});

// Provider UI targeted corrections, U2: Codex on an API key is not shown as Available. NEXUS runs Codex on a ChatGPT sign-in only.
test("U2: Codex signed in with an API key reads Disconnected, with what to do; signed in with ChatGPT it reads Available", async () => {
  const key = await operationalWorld({ code: 0, out: "Logged in using an API key - sk-proj-***" });
  try {
    const drawn = await screen(key as unknown as World, "normal", "P-op", "providers").settle();
    const text = textOf(drawn.body);
    assert.match(text, /Disconnected OpenAI Codex Codex 0\.99\.1 is installed, signed in with an API key\. NEXUS runs Codex only on a ChatGPT sign-in \(your plan's allowance\) and refuses a run that would be charged to a key, so Codex cannot be used as it is\. In a terminal run: codex logout, then codex login, and choose Sign in with ChatGPT\. Then press Look for providers\./);
    assert.doesNotMatch(text, /Available OpenAI Codex/);
    const model = await key.get("/api/providers") as { catalogue: { providers: Array<{ id: string; state: string }> } };
    assert.equal(model.catalogue.providers.find((p) => p.id === "codex")!.state, "disconnected");
    // The enforcement at a run is what it was: a Codex connection is approved for a subscription only.
    const id = key.service.saveConnection(SYNTHETIC_OWNER, { name: "My Codex", providerId: "codex", modelId: key.service.catalogue().models.find((m) => m.providerId === "codex")!.id, tools: [], nativeTools: ["ReadOnlyCommand"], permissionMode: "dontAsk", acceptCharges: true }).id;
    assert.deepEqual(key.service.offered(id).connection.billingAllowed, ["subscription"]);
  } finally { key.close(); }
  const plan = await operationalWorld({ code: 0, out: "Logged in using ChatGPT" });
  try {
    assert.match(textOf((await screen(plan as unknown as World, "normal", "P-op", "providers").settle()).body), /Available OpenAI Codex Codex 0\.99\.1 is installed, signed in with ChatGPT/);
  } finally { plan.close(); }
});

// U1, on the page: the selector of a role whose connection was removed.
test("U1: the role selector shows a role whose connection was removed as Not configured, and says the connection was removed", async () => {
  const w = await operationalWorld();
  try {
    w.service.setRole("P-op", "reviewer", w.live);
    w.service.removeConnection(SYNTHETIC_OWNER, w.live);
    const drawn = await screen(w as unknown as World, "normal", "P-op", "providers").settle();
    assert.equal(button(drawn.body, "Reviewer: use no connection").getAttribute("aria-pressed"), "true");
    assert.ok(textOf(drawn.body).includes("The connection the Reviewer used was removed. Choose another. Nothing runs for this role until you do."));
    assert.equal(byTag(drawn.body, "button").some((b) => b.getAttribute("aria-label") === "Reviewer: use My Claude"), false, "what was removed is not offered");
    assert.deepEqual(w.service.unconfiguredRoles("P-op"), ["architect", "implementer", "reviewer"]);
  } finally { w.close(); }
});

// Provider dialog scroll regression (owner-observed at 8ab405b): the open dialog was rebuilt at every regular update of the page, which put
// it back at its top. The regular update now looks again quietly and redraws only when something shown has changed.
test("scroll regression: the regular update redraws the provider dialog only when what it shows has changed, and keeps the form and open sections", async () => {
  const w = await operationalWorld();
  try {
    const s = screen(w as unknown as World, "normal", "P-op", "providers");
    await s.settle();
    // The owner opens the editor and types a name.
    const open = (s.draft.open ?? (s.draft.open = new Set<string>())) as Set<string>;
    open.add("make-connection");
    const form = { name: "Half typed", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "", tools: [] };
    s.draft.form = form;
    let redraws = 0;
    const ui = { draft: s.draft, projectId: "P-op", redraw: () => { redraws += 1; } };
    const shown = s.draft.data;
    for (let i = 0; i < 3; i++) assert.equal(await s.build.poll(ui), false, "nothing changed: nothing is redrawn");
    assert.equal(redraws, 0);
    assert.equal(s.draft.data, shown, "what is shown is the same object: nothing was replaced");
    assert.equal(s.asked.length, 4, "it did look again each time");
    // Something changes on the server (a role is given a connection): the next update shows it, once.
    w.service.setRole("P-op", "architect", w.live);
    assert.equal(await s.build.poll(ui), true);
    assert.equal(redraws, 1);
    assert.equal((s.draft.data as { project: { roles: { architect: string } } }).project.roles.architect, w.live, "live status is still shown");
    assert.equal(await s.build.poll(ui), false);
    // What the owner had open and typed is where it was.
    assert.equal(s.draft.form, form);
    assert.equal(form.name, "Half typed");
    assert.ok(open.has("make-connection"));
    const drawn = s.render();
    assert.ok(byTag(drawn.body, "details").some((d) => /Make a connection of your own/.test(textOf(d)) && (d as unknown as { open?: boolean }).open === true), "the editor is still open");
    // A reading the owner asked for meanwhile wins over a quiet one that started before it.
    const quiet = s.build.poll(ui);
    s.draft.asked = Number(s.draft.asked) + 1;
    w.service.setRole("P-op", "architect", null);
    assert.equal(await quiet, false, "the older quiet reading is thrown away");
    // While a reading is under way, no second one is started.
    s.draft.loading = true;
    const before = s.asked.length;
    assert.equal(await s.build.poll(ui), false);
    assert.equal(s.asked.length, before);
  } finally { w.close(); }
});

test("AE-3: a run shows its commands, what came of them, its tests, what was deleted, and whose word each is", async () => {
  const w = await world(true);
  const run = w.service.store.runs()[0]!;
  const activity = {
    runId: run.runId, projectId: PROJECT, assignmentId: run.assignmentId, role: "implementer", step: "IMPLEMENTATION", provider: "claude-code", model: "m", omitted: 3, omittedByTool: { Grep: 3 },
    calls: [{ n: 1, tool: "Bash", command: "node --test", result: "error", exit: 1, tests: { tests: 3, pass: 2, fail: 1 }, output: "boom", outputCut: true }, { n: 2, tool: "Read", path: "src/a.js", result: "not reported" }],
    artifacts: { authorisedBy: "owner: artifact folders var", removed: [{ path: "var/x.exe", sha256: "a".repeat(64), bytes: 3 }], kept: [{ path: "var/y", why: "it was there before the run" }] },
  };
  w.env.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)").run(`run_activity:${run.runId}`, JSON.stringify(activity));
  const s = screen(w);
  button((await s.settle()).body, "Show what it did").click();
  const said = textOf((await s.settle()).body);
  for (const part of ["node --test", "exit 1", "2 passed", "1 failed", "boom", "cut", "src/a.js", "not reported", "var/x.exe", "var/y", "it was there before the run", "3 not kept", "Grep", "NEXUS did not watch"]) assert.ok(said.includes(part), part);
});
