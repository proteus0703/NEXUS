// The first-run setup wizard, the page's side. It is drawn from the provider record the Providers screen reads and changes
// things only through the routes that screen uses: a connection, a consent, a role. No server and no model here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom, byClass, byTag, textOf } from "../../testkit/fakedom.ts";
import { billing, opensByItself, wizardSheet } from "../../ui/public/wizard.js";
import { providerRunsSheet } from "../../ui/public/providers-runs.js";
import { newProjectSheet, settingsSheet } from "../../ui/public/sheets.js";

installFakeDom();

const tick = () => new Promise((r) => setImmediate(r));
const provider = (id: string, name: string, state: string, extra: Record<string, unknown> = {}) => ({ id, adapterId: id, name, kind: id === "ollama" ? "mediated" : "native", state, stateDetail: `${name} is ${state}.`, unavailable: state === "available" ? null : "not found", program: id === "ollama" ? null : { location: "" }, permissionModes: ["dontAsk"], standardNote: [], modelListing: "none-documented", efforts: [], anyModel: true, signIn: "", ...extra });
const model = (providerId: string, id: string, billing: string, chargeable: boolean, efforts: string[] = []) => ({ providerId, id, name: id, efforts, billing, chargeable, source: "documented" });
const uses = {
  "claude-code": { reads: { tools: [], nativeTools: ["Read"], permissionMode: "dontAsk", says: "" }, builds: { tools: [], nativeTools: ["Read", "Edit"], permissionMode: "default", says: "" } },
  ollama: { reads: { tools: ["read_file"], says: "" }, builds: { tools: ["read_file", "write_file"], says: "" } },
};
function record(connections: unknown[] = []) {
  return {
    operational: true, connections, standardMode: { title: "Standard Mode", digest: "d", phrase: "I accept", limitations: [], recommendations: [], outOfScope: [] },
    catalogue: {
      providers: [provider("claude-code", "Claude Code", "available"), provider("codex", "OpenAI Codex", "unavailable"), provider("ollama", "Ollama", "available")],
      models: [model("claude-code", "claude-opus-5-6", "subscription", true, ["low", "high"]), model("ollama", "qwen", "local", false)],
      tools: ["read_file", "write_file"], uses, notImplemented: ["DeepSeek"],
    },
  };
}
const saved = (id: string, providerId: string, modelId: string, extra: Record<string, unknown> = {}) => ({
  id, name: `${id} name`, synthetic: false, values: { adapterId: providerId, model: modelId, tools: [], nativeTools: ["Read"], permissionMode: "dontAsk", execution: "native", transport: "live", billingAllowed: ["subscription"], runtime: "2.1.353" },
  readiness: { ready: false, steps: [] }, consent: null, approval: null, inFlight: 0, ...extra,
});
const installed = [
  { id: "claude-code", name: "Claude Code", supported: true, at: "C:\\a\\claude.exe" }, { id: "codex", name: "OpenAI Codex", supported: true, at: null }, { id: "ollama", name: "Ollama", supported: true, at: null },
  { id: "lm-studio", name: "LM Studio", supported: false, at: "C:\\b\\lms.exe" }, { id: "gpt4all", name: "GPT4All", supported: false, at: null },
];

function page(opts: { connections?: unknown[]; preferences?: Record<string, unknown>; data?: unknown } = {}) {
  const data = opts.data ?? record(opts.connections);
  const posts: Array<[string, any]> = [];
  const shown: unknown[] = [];
  let closed = 0;
  let next = 0;
  const preferences: Record<string, unknown> = { mode: "normal", onboarding: { status: "open", stage: 0, skipped: [] }, ...opts.preferences };
  const ui = {
    draft: {} as Record<string, unknown>, preferences, projectId: null, overview: { projects: [] },
    redraw: () => {}, close: () => { closed += 1; }, show: (name: string, draft?: unknown) => { shown.push([name, draft]); },
    save: (patch: Record<string, unknown>) => { Object.assign(preferences, patch); },
    post: async (path: string, body: unknown) => {
      posts.push([path, body]);
      if (path === "/api/onboarding-scan") return { installed, found: [] };
      if (path === "/api/provider-connection-save") return { id: `CONN-new-${++next}` };
      return { saved: true };
    },
  };
  const sheet = wizardSheet(async () => structuredClone(data), providerRunsSheet(async () => structuredClone(data), "consent"));
  const draw = async () => { sheet(ui as never); await tick(); const s = sheet(ui as never); await tick(); return s.body; };
  const buttons = async () => byTag(await draw(), "button");
  const click = async (words: RegExp) => {
    const found = (await buttons()).find((b) => words.test(b.getAttribute("aria-label") ?? b.textContent));
    assert.ok(found, `${words}: ${(await buttons()).map((b) => b.textContent).join(" | ")}`);
    found.click();
    await tick();
    await tick();
  };
  const pick = async (label: string, words: RegExp) => {
    const box = byClass(await draw(), "picker").find((p) => byClass(p, "picker-list")[0]!.getAttribute("aria-label") === label)!;
    assert.ok(box, label);
    const item = byClass(box, "picker-option").find((o) => words.test(textOf(o)));
    assert.ok(item, `${label} ${words}: ${textOf(byClass(box, "picker-option"))}`);
    item.click();
  };
  return { ui, preferences, posts, shown, draw, click, pick, text: async () => textOf(await draw()), closed: () => closed };
}
const onboarding = (p: ReturnType<typeof page>) => p.preferences.onboarding as { status: string; stage: number; skipped: number[] };

test("it opens by itself only where it was left open; an existing installation is offered what it was before", () => {
  const at = (p: Record<string, unknown>) => opensByItself(p as never);
  assert.equal(at({ onboarding: { status: "open", stage: 2, skipped: [] }, setupDismissed: true }), "wizard");
  assert.equal(at({ onboarding: { status: "later", stage: 1, skipped: [] } }), null);
  assert.equal(at({ onboarding: { status: "done", stage: 3, skipped: [] } }), null);
  assert.equal(at({}), "guide");
  assert.equal(at({ setupDismissed: true }), null);
});

test("opening it looks for nothing; the scan is the owner's press, with a folder where one is named", async () => {
  const p = page();
  assert.match(await p.text(), /calls no model/i);
  assert.deepEqual(p.posts, []);
  p.ui.draft.folder = "D:\\tools";
  await p.click(/^Scan this computer$/);
  assert.deepEqual(p.posts, [["/api/onboarding-scan", { folder: "D:\\tools" }]]);
});

test("after a scan each program is supported, connected, unavailable, discovered or unsupported, and never more", async () => {
  const p = page({ connections: [saved("C1", "ollama", "qwen", { consent: { holds: true }, readiness: { ready: true, steps: [] } })] });
  await p.click(/^Scan this computer$/);
  const rows = byClass(await p.draw(), "wizard-provider").map(textOf);
  const row = (name: string) => rows.find((r) => r.includes(name))!;
  assert.match(row("Claude Code"), /^Supported/);
  assert.match(row("OpenAI Codex"), /^Unavailable/);
  assert.match(row("Ollama"), /^Connected/);
  assert.match(row("LM Studio"), /^Discovered, unsupported/);
  assert.match(row("GPT4All"), /^Unsupported/);
  assert.doesNotMatch(row("LM Studio"), /Connected|ready/i);
});

test("before anything has been looked for, nothing is called unavailable", async () => {
  const data = record();
  for (const p of data.catalogue.providers) Object.assign(p, { found: null, state: "unavailable", unavailable: "not found", stateDetail: "NEXUS has not looked for it yet. Press Look for providers." });
  const rows = byClass(await page({ data }).draw(), "wizard-provider").map(textOf);
  assert.ok(rows.length === 3 && rows.every((r) => /^Not scanned yet/.test(r) && !/Look for providers/.test(r)), rows.join(" | "));
});

test("skipping is remembered, the setup resumes where it was, and Add later leaves it for Settings", async () => {
  const p = page();
  await p.click(/^Skip for now$/);
  assert.deepEqual(onboarding(p), { status: "open", stage: 1, skipped: [0] });
  await p.click(/^Skip for now$/);
  assert.deepEqual(onboarding(p), { status: "open", stage: 2, skipped: [0, 1] });
  await p.click(/^Add later$/);
  assert.deepEqual(onboarding(p), { status: "later", stage: 2, skipped: [0, 1] });
  assert.equal(p.closed(), 1);
  const again = page({ preferences: { onboarding: onboarding(p) } });
  assert.match(await again.text(), /Default engineering team/);
  for (const stage of [0, 1, 2]) {
    const each = page({ preferences: { onboarding: { status: "open", stage, skipped: [] } } });
    const names = byTag(await each.draw(), "button").map((b) => b.textContent);
    assert.ok(names.includes("Skip for now") && names.includes("Add later"), `stage ${stage}: ${names.join()}`);
  }
});

test("a missing provider is told how to be installed by its maker's own instructions, and nothing is installed", async () => {
  const p = page({ preferences: { onboarding: { status: "open", stage: 1, skipped: [] } } });
  const text = await p.text();
  assert.match(text, /developers\.openai\.com\/codex/);
  assert.match(text, /installs nothing/i);
  assert.ok(byTag(await p.draw(), "input").some((i) => i.getAttribute("aria-label") === "Program file of OpenAI Codex"));
  assert.deepEqual(p.posts, []);
});

test("the default team saves new connections through the usual route, shares one where two roles are alike, and edits none", async () => {
  const p = page({ preferences: { onboarding: { status: "open", stage: 2, skipped: [] } } });
  for (const role of ["Architect", "Reviewer"]) { await p.pick(`${role} provider`, /Ollama/); }
  await p.pick("Implementer provider", /Claude Code/);
  assert.match(await p.text(), /Runs on this computer: no charge/);
  assert.match(await p.text(), /Claude subscription.*refuses API-key/);
  const blocked = byTag(await p.draw(), "button").find((b) => b.textContent === "Save as my default team")!;
  assert.ok(blocked.getAttribute("disabled") !== null || (blocked as never as { disabled: boolean }).disabled, "a chargeable model has to be accepted first");
  await p.click(/^Implementer: I accept/);
  await p.click(/^Save as my default team$/);
  const saves = p.posts.filter(([path]) => path === "/api/provider-connection-save").map(([, body]) => body);
  assert.equal(saves.length, 2);
  assert.ok(saves.every((b) => !("id" in b)), "no saved connection is changed");
  assert.deepEqual(saves[0], { name: "Default reader: qwen", providerId: "ollama", modelId: "qwen", tools: ["read_file"] });
  assert.deepEqual(saves[1], { name: "Default builder: claude-opus-5-6", providerId: "claude-code", modelId: "claude-opus-5-6", effort: "automatic", tools: [], nativeTools: ["Read", "Edit"], permissionMode: "default", acceptCharges: true });
  assert.deepEqual(p.preferences.defaultTeam, { architect: "CONN-new-1", implementer: "CONN-new-2", reviewer: "CONN-new-1" });
  assert.ok(p.posts.every(([path]) => path !== "/api/provider-consent" && path !== "/api/provider-role"), "saving consents to nothing and sets no role");
});

test("a connection that already is what was chosen is used as it is, and its consent is asked for where it lacks one", async () => {
  const connections = [saved("C9", "claude-code", "claude-opus-5-6", { values: { ...saved("C9", "claude-code", "claude-opus-5-6").values, effort: "automatic" } })];
  const p = page({ connections, preferences: { onboarding: { status: "open", stage: 2, skipped: [] } } });
  await p.pick("Architect provider", /Claude Code/);
  await p.click(/^Architect: I accept/);
  await p.click(/^Save as my default team$/);
  assert.deepEqual(p.posts.filter(([path]) => path === "/api/provider-connection-save"), []);
  assert.deepEqual(p.preferences.defaultTeam, { architect: "C9" });
  await p.draw();
  assert.ok(byTag(await p.draw(), "button").some((b) => b.getAttribute("aria-label") === "Give consent for C9 name"), "the ordinary consent, here");
});

test("Ready lists what is set up and what is outstanding, and leads to the first project", async () => {
  const connections = [saved("C1", "ollama", "qwen", { consent: { holds: true }, readiness: { ready: true, steps: [] } })];
  const p = page({ connections, preferences: { onboarding: { status: "open", stage: 3, skipped: [1] }, defaultTeam: { architect: "C1" } } });
  const text = await p.text();
  assert.match(text, /Architect.*C1 name/);
  assert.match(text, /Implementer.*not chosen/i);
  assert.match(text, /Provider setup was skipped/);
  await p.click(/^Create your first project$/);
  assert.equal(onboarding(p).status, "done");
  assert.equal((p.shown[0] as unknown[])[0], "new-project");
});

test("Settings opens the wizard again, in the application only", () => {
  const ui = (operational: boolean) => ({ draft: {}, preferences: null, setup: null, operational, overview: { providerSetup: { operational } }, save: () => {}, redraw: () => {}, show: () => {} });
  const names = (u: unknown) => byTag(settingsSheet(u as never).body, "button").map((b) => b.textContent);
  assert.ok(names(ui(true)).includes("Open setup wizard"));
  assert.ok(!names(ui(false)).includes("Open setup wizard"));
});

test("a new project with a workspace is offered the default team, which is set role by role through the usual route", async () => {
  for (const [use, workspace, expected] of [[true, "new", 2], [false, "new", 0], [true, "", 0]] as const) {
    const posts: Array<[string, any]> = [];
    const chosen: string[] = [];
    const draft: Record<string, unknown> = { name: "N", requirements: "R", workspace, ...(use ? {} : { useTeam: false }) };
    const ui = {
      draft, operational: true, overview: { providerSetup: { operational: true } }, config: { presets: [] }, refusal: "",
      execution: { enabled: true, folders: [] }, preferences: { defaultTeam: { architect: "C1", reviewer: "C2" } },
      redraw: () => {}, close: () => {}, selectProject: (id: string) => chosen.push(id),
      post: async (path: string, body: unknown) => { posts.push([path, body]); return { projectId: "P-1" }; },
    };
    byTag(newProjectSheet(ui as never).body, "button").find((b) => b.textContent === "Create project")!.click();
    for (let i = 0; i < 5; i++) await tick();
    const roles = posts.filter(([path]) => path === "/api/provider-role");
    assert.equal(roles.length, expected, `${use} ${workspace}`);
    if (expected) assert.deepEqual(roles.map(([, b]) => b), [{ projectId: "P-1", role: "architect", connectionId: "C1" }, { projectId: "P-1", role: "reviewer", connectionId: "C2" }]);
    assert.deepEqual(chosen, ["P-1"]);
  }
});

const downOllama = (connections: unknown[]) => {
  const data = record(connections);
  Object.assign(data.catalogue.providers[2]!, { state: "unavailable", unavailable: "not running", stateDetail: "Ollama is not running." });
  return data;
};
const atTeam = (defaultTeam: Record<string, string>) => ({ onboarding: { status: "open", stage: 2, skipped: [] }, defaultTeam });

test("saving the team keeps a saved choice whose provider is away, or whose connection is gone, and says which", async () => {
  const p = page({ data: downOllama([saved("C1", "ollama", "qwen", { consent: { holds: true } })]), preferences: atTeam({ architect: "C1", reviewer: "GONE" }) });
  const text = await p.text();
  assert.match(text, /C1 name.*Ollama is not running/);
  assert.match(text, /saved connection has been removed/i);
  await p.pick("Implementer provider", /Claude Code/);
  await p.click(/^Implementer: I accept/);
  await p.click(/^Save as my default team$/);
  assert.deepEqual(p.preferences.defaultTeam, { architect: "C1", implementer: "CONN-new-1", reviewer: "GONE" });
});

test("a role is cleared only by choosing Not chosen, and the whole team can be cleared", async () => {
  const p = page({ data: downOllama([saved("C1", "ollama", "qwen")]), preferences: atTeam({ architect: "C1", reviewer: "GONE" }) });
  await p.pick("Reviewer provider", /Not chosen/);
  await p.click(/^Save as my default team$/);
  assert.deepEqual(p.preferences.defaultTeam, { architect: "C1" });
  await p.click(/^Clear the default team$/);
  assert.deepEqual(p.preferences.defaultTeam, {});
  assert.ok(!(await p.text()).includes("C1 name"), "the pickers are empty again");
  assert.deepEqual(p.posts, []);
});

test("Ready names a removed or unavailable default instead of calling it not chosen", async () => {
  const p = page({ data: downOllama([saved("C1", "ollama", "qwen")]), preferences: { onboarding: { status: "open", stage: 3, skipped: [] }, defaultTeam: { architect: "C1", reviewer: "GONE" } } });
  const text = await p.text();
  assert.match(text, /Architect.*C1 name.*unavailable/i);
  assert.match(text, /Reviewer.*removed/i);
});

test("before a project is created, a removed or unavailable default is named, and a removed one is not set", async () => {
  const posts: Array<[string, any]> = [];
  const data = downOllama([saved("C1", "ollama", "qwen")]);
  const ui = {
    draft: { name: "N", requirements: "R", workspace: "new" }, operational: true, overview: { providerSetup: { operational: true } }, config: { presets: [] }, refusal: "",
    execution: { enabled: true, folders: [] }, preferences: { defaultTeam: { architect: "C1", reviewer: "GONE" } },
    redraw: () => {}, close: () => {}, selectProject: () => {},
    post: async (path: string, body: unknown) => { posts.push([path, body]); return { projectId: "P-1" }; },
  };
  const get = async () => structuredClone(data);
  const create = () => byTag(newProjectSheet(ui as never, get).body, "button").find((b) => b.textContent === "Create project")!;
  const waiting = create();
  assert.ok((waiting as never as { disabled: boolean }).disabled || waiting.getAttribute("disabled") !== null, "not before the team is checked");
  await tick(); await tick();
  const text = textOf(newProjectSheet(ui as never, get).body);
  assert.match(text, /Architect.*C1 name.*unavailable/i);
  assert.match(text, /Reviewer.*removed.*not set/i);
  assert.equal(posts.length, 0);
  create().click();
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(posts.filter(([path]) => path === "/api/provider-role").map(([, b]) => b.role), ["architect"]);
});

test("subscription connections are said to refuse an API key, with what that check cannot undo", () => {
  const said = billing({ id: "claude-code" } as never, { chargeable: true } as never);
  assert.match(said, /refuses API-key/i);
  assert.match(said, /already sent/i);
  assert.doesNotMatch(said, /instead, each run is charged/i);
});

test("the native program is required, and it is said before the installation address", async () => {
  const data = record();
  Object.assign(data.catalogue.providers[0]!, { state: "unavailable", unavailable: "not found" });
  const text = await page({ data, preferences: { onboarding: { status: "open", stage: 1, skipped: [] } } }).text();
  for (const [shim, address] of [["claude.cmd", "code.claude.com"], ["codex.cmd", "developers.openai.com"]] as const) {
    assert.ok(text.indexOf(shim) >= 0 && text.indexOf(shim) < text.indexOf(address), `${shim}: ${text}`);
  }
});

test("what a scan asks each program is said as it is", async () => {
  const text = await page().text();
  assert.match(text, /Codex for its version and how it is signed in/);
  assert.match(text, /does not check whether Claude Code is signed in/i);
});
