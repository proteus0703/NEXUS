// Q8, as observed: a Codex Architect was started with the owner's own Codex configuration and account, so a browser-control MCP server and the account's
// connectors came with it, and it used one. A run is now started without them. SYNTHETIC: a scripted launcher; no program, model or network.
// What the installed program does with these options was checked separately (NEXUS-Q8-CODEX-ISOLATION-REVIEW.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { codexAdapter, codexArgs, codexItemTool } from "../../src/adapters/codex/adapter.ts";
import type { NativeLauncher } from "../../src/adapters/claude-code/native-adapter.ts";
import { nativeRulesFor, type Connection } from "../../src/capabilities/connection.ts";
import type { ProviderEvent, ToolPort } from "../../src/providers/types.ts";
import { standardDisclosureDigest } from "../../src/standard/disclosure.ts";

const j = (o: unknown): string => JSON.stringify(o);
const noTools: ToolPort = { definitions: () => [], call: async () => ({ ok: false, content: "" }) };
/** The values that follow each `flag` among the arguments. */
const after = (args: readonly string[], flag: string): string[] => args.flatMap((a, i) => (a === flag ? [args[i + 1]!] : []));
const DISABLED = ["apps", "plugins", "remote_plugin", "hooks", "memories", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "computer_use", "in_app_browser", "image_generation", "skill_mcp_dependency_install"];

async function launched(role: "architect" | "implementer" | "reviewer", nativeTools: string[], lines: string[] = [], rules: string | null = null) {
  const specs: Parameters<NativeLauncher["launch"]>[0][] = [];
  const launcher: NativeLauncher = {
    launch: (spec) => {
      specs.push(spec);
      const all = [j({ type: "thread.started", thread_id: "t" }), ...lines, j({ type: "item.completed", item: { id: "m", type: "agent_message", text: "{}" } }), j({ type: "turn.completed", usage: {} })];
      return { lines: (async function* () { yield* all; })(), exited: Promise.resolve({ code: 0, signal: null }), kill: async () => {} };
    },
  };
  const connection = { id: "CONN-x", adapterId: "codex", transport: "live", model: "gpt-x", runtime: "0.179.0", tools: [], billingAllowed: ["subscription"], programs: "native",
    isolationBackend: null, providerEgress: "unrestricted-accepted", execution: "native", nativeTools, riskDisclosure: standardDisclosureDigest(), permissionMode: "dontAsk" } as unknown as Connection;
  const env = { PATH: "C:\\bin", USERPROFILE: "C:\\Users\\owner", CODEX_HOME: "C:\\elsewhere", ["OPENAI_API" + "_KEY"]: "not-passed" };
  const adapter = codexAdapter({ launcher, rightsProblem: async () => null, rulesProblem: async (given, root) => { asked.push([Object.keys(given).sort(), root]); return rules; }, connection, role, workspaceRoot: "C:\\work\\project", timeoutMs: 60_000, envSource: () => env,
    ask: async (args) => (args[0] === "--version" ? { code: 0, out: "codex-cli 0.179.0" } : { code: 0, out: "Logged in using ChatGPT" }) });
  const events: ProviderEvent[] = [];
  const asked: [string[], string][] = [];
  for await (const e of adapter.start({ runId: "R", model: "gpt-x", effort: "medium", prompt: "p", signal: new AbortController().signal }, noTools).events) events.push(e);
  return { spec: specs[0]!, args: specs[0]?.args ?? [], events, specs, asked };
}

test("every role's run is started without the owner's configuration, rules, connectors, plugins or subagents", async () => {
  for (const role of ["architect", "implementer", "reviewer"] as const) {
    const { args } = await launched(role, ["ReadOnlyCommand", "Edit", "Mcp"]);
    assert.equal(args[0], "exec", role);
    for (const flag of ["--ignore-user-config", "--no-subagents"]) assert.ok(args.includes(flag), `${role}: ${flag}`);
    assert.equal(args.includes("--ignore-rules"), false, "Codex's own restrictive rules stay in force (CI-F1)");
    assert.deepEqual(after(args, "--disable"), DISABLED, role);
    assert.deepEqual(after(args, "--enable"), [], role);
    // Nothing on the command line brings a server, a plugin, another profile or a way past the sandbox.
    for (const a of args) assert.doesNotMatch(a, /^(mcp_servers|plugins|apps|profiles?)\.|^--(profile|trust|add-dir|subagents|cloud|remote|dangerously|approve-for-me)/, role);
  }
});

test("the sandbox of each role, the approval policy, the model and the reasoning effort are as before", async () => {
  for (const [role, rules, sandbox] of [["architect", ["ReadOnlyCommand", "Edit"], "read-only"], ["reviewer", ["ReadOnlyCommand"], "read-only"], ["implementer", ["ReadOnlyCommand", "Edit"], "workspace-write"]] as const) {
    const { args } = await launched(role, [...rules]);
    assert.deepEqual([after(args, "--sandbox"), after(args, "--cd"), after(args, "--model"), args.at(-1)], [[sandbox], ["C:\\work\\project"], ["gpt-x"], "-"], role);
    const set = after(args, "-c");
    assert.ok(set.includes('approval_policy="never"') && set.includes('model_reasoning_effort="medium"'), role);
    // The owner's file named the Windows sandbox. Without it Codex rejects every command, so it is named here.
    assert.ok(set.includes('windows.sandbox="elevated"'), role);
  }
});

test("web search is switched off unless the connection approves it", () => {
  const off = codexArgs({ model: "m", sandbox: "read-only", cwd: "x" });
  assert.ok(after(off, "-c").includes('web_search="disabled"'));
  assert.equal(after(codexArgs({ model: "m", sandbox: "read-only", cwd: "x", web: true }), "-c").some((v) => v.startsWith("web_search")), false);
});

test("sign-in is left where it is, and an MCP call that happens all the same is still reported", async () => {
  const r = await launched("architect", ["ReadOnlyCommand"], [j({ type: "item.started", item: { id: "i", type: "mcp_tool_call" } })]);
  assert.deepEqual(Object.keys(r.spec.env).sort(), ["PATH", "USERPROFILE"], "the program finds its own sign-in; no key and no other home is given");
  assert.deepEqual(r.events.filter((e) => e.type === "foreign-tool"), [{ type: "foreign-tool", name: "Mcp", callId: "i", input: {} }]);
  assert.equal(codexItemTool("mcp_tool_call", "read-only"), "Mcp");
});

// CI-F2: what is switched on at launch is what the supervisor will allow that role, from one connection shared by all three.
test("web search is switched on only for a role the supervisor lets use it", async () => {
  const shared = ["ReadOnlyCommand", "Edit", "WebSearch"];
  for (const role of ["architect", "reviewer", "implementer"] as const) {
    const off = after((await launched(role, shared)).args, "-c").includes('web_search="disabled"');
    assert.equal(off, !nativeRulesFor(shared, role).includes("WebSearch"), role);
    assert.equal(off, role !== "implementer", role);
    assert.ok(after((await launched(role, ["ReadOnlyCommand"])).args, "-c").includes('web_search="disabled"'), `${role} without the rule`);
  }
});

test("a rule that would widen the sandbox stops the run before the program is given the task", async () => {
  const r = await launched("architect", ["ReadOnlyCommand"], [], "a rule in default.rules would let a command out");
  assert.equal(r.specs.length, 0, "nothing is launched");
  assert.deepEqual(r.events.map((e) => [e.type, (e as { reason?: string }).reason]), [["failed", "the program was not started: a rule in default.rules would let a command out"]]);
  assert.deepEqual(r.asked, [[["PATH", "USERPROFILE"], "C:\\work\\project"]], "judged for the environment and folder the program would have");
});
