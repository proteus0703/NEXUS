// The first-run setup (owner assignment, 2026-12-24), the server's side: what is looked for on this computer and how, what
// is remembered of the wizard, and that only a new installation is taken into it. No provider program is run for real and
// no model is called; disposable data, synthetic password.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { OPERATIONAL_ROOT } from "../../src/ui/confine.ts";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { readPreferences, writePreferences } from "../../src/ui/preferences.ts";
import { installedPrograms } from "../../src/providers/installed.ts";
import { localFiles } from "../../src/host/local-files.ts";
import { hasCode } from "../../testkit/helpers.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { cleanupScratch, raw } from "./harness.ts";

// Every drive letter as this computer's own: shares are still refused by their form.
const here = localFiles(new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZ"), "C:");
const KDF = { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 };
const PASSWORD = randomBytes(18).toString("base64url");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
after(cleanupScratch);

/** A home folder with the named files in it, standing for a computer. */
function computer(files: string[]) {
  const t = tempDir("pc-");
  cleanups.push(t.cleanup);
  for (const f of files) { mkdirSync(dirname(join(t.dir, f)), { recursive: true }); writeFileSync(join(t.dir, f), "MZ"); }
  const env = { USERPROFILE: join(t.dir, "home"), LOCALAPPDATA: join(t.dir, "local"), APPDATA: join(t.dir, "roaming"), ProgramFiles: join(t.dir, "pf"), PATH: join(t.dir, "bin") };
  return { dir: t.dir, env };
}
const found = (list: ReturnType<typeof installedPrograms>) => list.filter((p) => p.at !== null).map((p) => p.id);

test("programs are found by file in their known places, supported ones told from the rest", () => {
  const pc = computer(["home/.local/bin/claude.exe", "local/Programs/Ollama/ollama.exe", "local/Programs/LM Studio/LM Studio.exe", "home/gpt4all/bin/chat.exe", "bin/llama-server.exe", "roaming/npm/gemini.cmd"]);
  const list = installedPrograms(pc.env, null, here);
  assert.deepEqual(found(list).sort(), ["claude-code", "gemini-cli", "gpt4all", "llama-cpp", "lm-studio", "ollama"]);
  assert.deepEqual(list.filter((p) => p.supported).map((p) => p.id), ["claude-code", "codex", "ollama"]);
  assert.equal(list.find((p) => p.id === "codex")!.at, null);
});

test("nothing is found on a computer with none, and a folder is not searched into", () => {
  const pc = computer(["elsewhere/deep/inside/codex.exe", "bin/chat.exe"]);
  assert.deepEqual(found(installedPrograms(pc.env, null, here)), []);
  assert.deepEqual(found(installedPrograms(pc.env, join(pc.dir, "elsewhere"), here)), [], "only the folder itself");
  assert.deepEqual(found(installedPrograms(pc.env, join(pc.dir, "elsewhere", "deep", "inside"), here)), ["codex"]);
});

test("a folder that is not a full path on this computer is refused, a network share above all", () => {
  const pc = computer([]);
  for (const folder of ["\\\\server\\share", "//server/share", "relative\\folder", "\\rooted", join(pc.dir, "absent")]) {
    assert.throws(() => installedPrograms(pc.env, folder, here), hasCode("INVALID_INPUT"), folder);
  }
});

async function installation(opts: { project?: boolean; claude?: boolean } = {}) {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
  const auth = openOwnerAuth({ dir, kdf: KDF });
  const asked: string[] = [];
  const env = createOperationalEnv({
    dir, auth, delayMs: 0, execution: true, providers: true,
    programs: { askProgram: async (program, args) => { asked.push(`${program} ${args.join(" ")}`); return opts.claude && program === "claude" ? { code: 0, out: "2.1.354 (Claude Code)" } : { code: 1, out: "" }; }, ollama: async () => { asked.push("ollama"); throw new Error("not running"); } },
  });
  // Registered before anything that can fail, so that a failed start leaves no folder behind.
  let close = async (): Promise<void> => {};
  cleanups.push(async () => { await close(); await env.closeExecution(); env.close(); auth.close(); rmSync(dir, { recursive: true, force: true }); });
  if (opts.project) env.engine.registry.registerProject({ id: "P-kept", name: "Kept", workspaceRoot: join(dir, "kept") });
  const server = await createUiServer({ engine: env.engine, db: env.db, auth, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  close = () => server.close();
  const headers: Record<string, string> = { "content-type": "application/json", "x-nexus-ui-token": server.token };
  const post = async (path: string, body: unknown) => {
    const r = await raw(server.port, "POST", path, { headers, body: JSON.stringify(body) });
    return { status: r.status, body: r.json as { ok: boolean; result: { token: string; id: string; projectId: string; found: unknown; installed: Array<{ id: string }> }; error?: { code: string } } };
  };
  const register = async () => { const r = await post("/api/auth/register", { password: PASSWORD }); assert.equal(r.status, 200, JSON.stringify(r.body)); headers["x-nexus-session"] = r.body.result.token; };
  return { env, post, register, asked };
}

test("creating the owner password on a new installation opens the setup; nothing is looked for by itself", async () => {
  const i = await installation();
  assert.equal(readPreferences(i.env.db).onboarding, undefined);
  await i.register();
  assert.deepEqual(readPreferences(i.env.db).onboarding, { status: "open", stage: 0, skipped: [] });
  assert.deepEqual(i.asked, []);
});

test("an installation that already has a project is not taken into the setup when a password is made for it again", async () => {
  const i = await installation({ project: true });
  await i.register();
  assert.equal(readPreferences(i.env.db).onboarding, undefined);
});

test("the scan looks for the programs and runs no model; a bad folder is refused; signed in only", async () => {
  const i = await installation();
  assert.equal((await i.post("/api/onboarding-scan", {})).status, 401);
  await i.register();
  const r = await i.post("/api/onboarding-scan", {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(Array.isArray(r.body.result.found));
  assert.ok(r.body.result.installed.some((p: { id: string }) => p.id === "lm-studio"));
  assert.ok(i.asked.every((a) => a === "ollama" || /^(claude|codex) (--version|login status)$/.test(a)), i.asked.join());
  const bad = await i.post("/api/onboarding-scan", { folder: "\\\\server\\share" });
  assert.equal(bad.body.error?.code, "INVALID_INPUT");
});

test("a default team's connection is made and set on a new project by the routes used by hand, with no run and no consent implied", async () => {
  const i = await installation({ claude: true });
  await i.register();
  await i.post("/api/onboarding-scan", {});
  const saved = await i.post("/api/provider-connection-save", { name: "Default reader", providerId: "claude-code", modelId: "claude-opus-5-6", effort: "automatic", tools: [], nativeTools: ["Read", "Glob", "Grep"], permissionMode: "dontAsk", acceptCharges: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const made = await i.post("/api/project-create", { name: "First", requirements: "It works.", workspace: "new" });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const set = await i.post("/api/provider-role", { projectId: made.body.result.projectId, role: "architect", connectionId: saved.body.result.id });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  const model = i.env.providers!.describe([{ id: made.body.result.projectId, name: "First" }], made.body.result.projectId);
  assert.equal(model.project!.roles.architect, saved.body.result.id);
  assert.equal(model.connections.find((c) => c.id === saved.body.result.id)!.consent?.holds ?? false, false);
  assert.ok(i.asked.every((a) => a === "ollama" || /--version|login status/.test(a)), i.asked.join());
});

test("what the wizard and the default team remember is checked field by field", async () => {
  const i = await installation();
  const db = i.env.db;
  writePreferences(db, { onboarding: { status: "later", stage: 2, skipped: [1] }, defaultTeam: { architect: "CONN-1", reviewer: "CONN-2" } });
  assert.deepEqual(readPreferences(db).onboarding, { status: "later", stage: 2, skipped: [1] });
  assert.deepEqual(readPreferences(db).defaultTeam, { architect: "CONN-1", reviewer: "CONN-2" });
  for (const bad of [{ onboarding: { status: "forced", stage: 0, skipped: [] } }, { onboarding: { status: "open", stage: 4, skipped: [] } }, { onboarding: { status: "open", stage: 0, skipped: [9] } },
    { defaultTeam: { owner: "CONN-1" } }, { defaultTeam: { architect: "a b" } }, { defaultTeam: "CONN-1" }]) {
    assert.throws(() => writePreferences(db, bad), hasCode("INVALID_INPUT"), JSON.stringify(bad));
  }
  writePreferences(db, { defaultTeam: {} });
  assert.deepEqual(readPreferences(db).defaultTeam, {});
});
