// NEXUS-14: the launcher of the vendor's program, shown with a stand-in program (Node running a small script) through the real process supervisor.
// No vendor program is started, no model is called, no network is used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { ANSWER_SCHEMA_FILE } from "../../src/adapters/claude-code/native-adapter.ts";
import { fileURLToPath } from "node:url";
import { runAll } from "../../src/cleanup.ts";
import { ProcessSupervisor } from "../../src/execution/process.ts";
import type { Owner } from "../../src/execution/types.ts";
import { TREE_NOT_ENDED } from "../../src/execution/process.ts";
import { findProgram, settle, supervisorLauncher } from "../../src/runner/native-launcher.ts";
import { tempDir } from "../../testkit/tmp.ts";

const SCRIPT = fileURLToPath(new URL("../fixtures/stream-child.mjs", import.meta.url));
const owner: Owner = { projectId: "P1", assignmentId: "A-1", runId: "RUN-launch", role: "implementer" };
const drain = async (it: AsyncIterable<string>): Promise<string[]> => { const out: string[] = []; for await (const l of it) out.push(l); return out; };
const spec = (mode: string, extra: Partial<{ timeoutMs: number; signal: AbortSignal; input: string; cwd: string; env: Record<string, string> }> = {}) => ({
  executable: "claude" as const, args: [SCRIPT, mode, "--flag"], env: { SystemRoot: process.env.SystemRoot ?? "C:\\Windows", PATH: "C:\\x", ONLY: "this" }, cwd: process.cwd(),
  input: "the task", timeoutMs: 20_000, signal: new AbortController().signal, ...extra,
});
const launcher = (sup = new ProcessSupervisor()) => ({ sup, l: supervisorLauncher({ supervisor: sup, owner, program: () => process.execPath }) });

test("the program gets the task on standard input, exactly the given environment and folder, and its output arrives line by line to the last unterminated one", async () => {
  const { sup, l } = launcher();
  const p = l.launch(spec("echo"));
  const got = await drain(p.lines);
  const seen = JSON.parse(got[0]!) as { input: string; env: string[]; argv: string[] };
  assert.equal(seen.input, "the task");
  assert.deepEqual(seen.argv, ["--flag"], "the task is not on the command line");
  assert.ok(seen.env.includes("ONLY") && !seen.env.includes("ANTHROPIC_API_KEY"), "only what it was given");
  assert.equal((await p.exited).code, 0);
  assert.equal(sup.list().length, 0, "nothing is left running");
  const big = launcher().l.launch(spec("lines"));
  const lines = await drain(big.lines);
  assert.equal(lines.length, 2001);
  assert.equal(lines[1999], "line 1999");
  assert.equal(lines[2000], "tail");
});

test("the schema of an answer is a file for the run: outside the project, its path where the adapter asked for it, and gone afterwards", async (c) => {
  const { dir, cleanup } = tempDir("schema-file-");
  c.after(cleanup);
  const script = join(dir, "read.cjs");
  mkdirSync(join(dir, "project"));
  writeFileSync(script, 'const p = process.argv[2]; console.log(JSON.stringify({ path: p, text: require("node:fs").readFileSync(p, "utf8") })); process.exit(Number(process.argv[3]))');
  for (const code of [0, 3]) {
    const p = launcher().l.launch({ ...spec("unused"), args: [script, ANSWER_SCHEMA_FILE, String(code)], env: { ...spec("unused").env, TEMP: dir }, cwd: join(dir, "project"), answerSchema: '{"type":"object"}' });
    const got = JSON.parse((await drain(p.lines))[0]!) as { path: string; text: string };
    assert.equal(got.text, '{"type":"object"}');
    assert.ok(!resolve(got.path).toLowerCase().startsWith(resolve(dir, "project").toLowerCase() + sep), "not in the working folder");
    assert.equal((await p.exited).code, code);
    assert.equal(existsSync(got.path), false, "removed once the program has ended");
  }
  assert.throws(() => launcher().l.launch({ ...spec("unused"), answerSchema: "{}" }), /no temporary folder/, "nothing is started without somewhere to put it");
});

// DB-F1: what is inside a folder is decided by path components, so a child whose name only begins with two dots is inside it.
test("a folder of the project whose name begins with two dots is the project's: no schema is written there and nothing is started", (c) => {
  const { dir, cleanup } = tempDir("contain-");
  c.after(cleanup);
  const project = join(dir, "project");
  const inside = [project, join(project, "plain"), join(project, "..schemas"), join(project, "..."), join(project, "..schemas", "deeper")];
  for (const d of inside) mkdirSync(d, { recursive: true });
  const via = join(dir, "via");
  symlinkSync(join(project, "..schemas"), via, "junction");
  let started = 0;
  const l = supervisorLauncher({ supervisor: { start: () => { started += 1; throw new Error("started"); } } as unknown as ProcessSupervisor, owner, program: () => process.execPath });
  for (const temp of [...inside, via]) {
    assert.throws(() => l.launch({ ...spec("unused"), cwd: project, env: { TEMP: temp }, answerSchema: "{}" }), /no temporary folder/, temp);
    assert.deepEqual(readdirSync(temp).filter((n) => n.startsWith("nexus-answer-schema-")), [], temp);
  }
  assert.equal(started, 0, "refused before the provider is started");
});

test("a temporary folder beside or above the project is outside it, whatever its name begins with, and is left clean", async (c) => {
  const { dir, cleanup } = tempDir("contain-");
  c.after(cleanup);
  const project = join(dir, "project");
  mkdirSync(project);
  const script = join(dir, "read.cjs");
  writeFileSync(script, "console.log(process.argv[2])");
  for (const temp of [join(dir, "..schemas"), join(dir, "project-temp"), join(dir, "..project"), dir]) {
    mkdirSync(temp, { recursive: true });
    const p = launcher().l.launch({ ...spec("unused"), args: [script, ANSWER_SCHEMA_FILE], cwd: project, env: { ...spec("unused").env, TEMP: temp }, answerSchema: "{}" });
    const path = (await drain(p.lines))[0]!;
    assert.equal((await p.exited).code, 0, temp);
    assert.ok(resolve(path).startsWith(resolve(temp) + sep), temp);
    assert.deepEqual(readdirSync(temp).filter((n) => n.startsWith("nexus-answer-schema-")), [], temp);
  }
});

test("a program in a folder of the project that begins with two dots is not run; one in a folder beside the project is", { skip: process.platform !== "win32" }, (c) => {
  const { dir, cleanup } = tempDir("contain-");
  c.after(cleanup);
  const project = join(dir, "project"), planted = join(project, "..tools"), beside = join(dir, "..tools");
  for (const d of [planted, beside]) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "claude.exe"), "MZ x"); }
  assert.throws(() => findProgram({ PATH: planted }, project), /inside the project folder/);
  assert.throws(() => findProgram({}, project, "claude", join(planted, "claude.exe")), /inside the project folder/, "nor when the owner named it");
  assert.equal(findProgram({ PATH: `${planted};${beside}` }, project), join(beside, "claude.exe"));
});

test("a program that exits badly, is stopped by the owner, runs too long, or floods its output is ended and says how", async () => {
  const bad = launcher().l.launch(spec("fail"));
  await drain(bad.lines);
  assert.equal((await bad.exited).code, 3);

  const stop = new AbortController();
  const { sup, l } = launcher();
  const hung = l.launch(spec("hang", { signal: stop.signal }));
  const first = hung.lines[Symbol.asyncIterator]();
  assert.equal((await first.next()).value, "started");
  assert.equal(sup.list({ runId: "RUN-launch" }).length, 1, "it is owned and counted like any process, so the halt can reach it");
  stop.abort("owner stop");
  const gone = await hung.exited;
  assert.equal(gone.code, null);
  assert.match(gone.signal ?? "", /cancelled|terminated/);
  assert.equal(sup.list().length, 0);

  const slow = launcher().l.launch(spec("hang", { timeoutMs: 600 }));
  await drain(slow.lines);
  assert.match((await slow.exited).signal ?? "", /timeout/);

  const halted = launcher();
  const h = halted.l.launch(spec("hang"));
  await (h.lines[Symbol.asyncIterator]()).next();
  await halted.sup.terminate({ runId: "RUN-launch" }, "emergency halt");
  assert.equal((await h.exited).code, null, "the supervisor's own stop, which the halt uses, ends it");

  const killed = launcher();
  const k = killed.l.launch(spec("hang"));
  await (k.lines[Symbol.asyncIterator]()).next();
  await k.kill();
  assert.equal(killed.sup.list().length, 0, "kill ends it");

  const flood = launcher().l.launch(spec("flood"));
  void drain(flood.lines).catch(() => {});
  const f = await flood.exited;
  assert.match(f.signal ?? "", /limit/, "output past the bound ends the program");
});

test("the program is found by full path in the PATH it is given, never in the project folder, and a missing one is said", () => {
  const t = tempDir("find-");
  try {
    const bin = join(t.dir, "bin");
    const project = join(t.dir, "project");
    mkdirSync(bin, { recursive: true });
    mkdirSync(project, { recursive: true });
    const name = process.platform === "win32" ? "claude.exe" : "claude";
    writeFileSync(join(project, name), "planted");
    assert.throws(() => findProgram({ PATH: project }, project), (e) => (e as { code?: string }).code === "PROVIDER_NOT_FOUND", "a project cannot supply the program");
    assert.throws(() => findProgram({ PATH: `relative${process.platform === "win32" ? ";" : ":"}.` }, project), (e) => (e as { code?: string }).code === "PROVIDER_NOT_FOUND", "no relative folder");
    writeFileSync(join(bin, name), "MZ real");
    assert.equal(findProgram({ PATH: `${project}${process.platform === "win32" ? ";" : ":"}${bin}` }, project), join(bin, name));
    assert.equal(findProgram({ Path: bin }, project), join(bin, name), "Windows spells it Path");
    assert.throws(() => findProgram({}, project), (e) => (e as { code?: string }).code === "PROVIDER_NOT_FOUND");
    if (process.platform === "win32") {
      // Not a program file (a script or text under the right name) is skipped and said; a link into the project is the project's.
      const text = join(t.dir, "text");
      mkdirSync(text, { recursive: true });
      writeFileSync(join(text, name), "echo hello");
      assert.throws(() => findProgram({ PATH: text }, project), (e) => (e as { code?: string }).code === "PROVIDER_NOT_FOUND" && /not a Windows program/.test((e as Error).message));
      const via = join(t.dir, "via");
      symlinkSync(project, via, "junction");
      writeFileSync(join(project, "claude.exe"), "MZ planted");
      assert.throws(() => findProgram({ PATH: via }, project), (e) => (e as { code?: string }).code === "PROVIDER_NOT_FOUND" && /inside the project folder/.test((e as Error).message), "a junction into the project does not hide it");
      // A4: a package manager's shim is named, not run, and never the reason to use a shell.
      const shim = join(t.dir, "shim");
      mkdirSync(shim, { recursive: true });
      writeFileSync(join(shim, "claude.cmd"), "@echo off");
      assert.throws(() => findProgram({ PATH: shim }, project), (e) => (e as { code?: string }).code === "PROVIDER_UNSUPPORTED_INSTALL" && /shell/.test((e as Error).message) && /claude\.exe/.test((e as Error).message));
      assert.equal(findProgram({ PATH: `${shim};${bin}` }, project), join(bin, name), "a native claude.exe later on the PATH is used; the shim is not");
    }
  } finally { void runAll(t.cleanup); }
});

// ---- the whole path: adapter, launcher, supervisor and the real process supervisor, with a stand-in for the vendor's program ----

import { claudeNativeAdapter, type NativeLauncher } from "../../src/adapters/claude-code/native-adapter.ts";
import { DEFAULT_LIMITS } from "../../src/adapters/claude-code/policy.ts";
import { configurationDigest, type Connection } from "../../src/capabilities/connection.ts";
import { superviseRun } from "../../src/providers/supervise.ts";
import { standardDisclosureDigest } from "../../src/standard/disclosure.ts";
import { MODEL, NOW, RUNTIME, sink, workspace, facts } from "../providers/kit.ts";

const SID = "33333333-3333-4333-8333-333333333333";
const c: Connection = {
  id: "CONN-e2e", adapterId: "claude-code", transport: "live", model: MODEL, runtime: RUNTIME, effort: "low", tools: [], billingAllowed: ["subscription"], programs: "native",
  isolationBackend: null, providerEgress: "unrestricted-accepted", execution: "native", nativeTools: ["Read", "Edit"], riskDisclosure: standardDisclosureDigest(), permissionMode: "dontAsk",
};
const grant = { connectionId: c.id, configuration: configurationDigest(c), expiresAt: "2026-12-19T18:00:00.000Z", runsLeft: 1, by: "owner" };
/** The vendor's program is replaced by the script, which is told which stream to print; everything else is the real launcher. */
const standIn = (mode: string, sup: ProcessSupervisor): NativeLauncher => ({
  launch: (s) => supervisorLauncher({ supervisor: sup, owner, program: () => process.execPath }).launch({ ...s, args: [SCRIPT, mode], cwd: process.cwd(), env: { SystemRoot: s.env.SystemRoot ?? process.env.SystemRoot ?? "C:\\Windows" } }),
});

async function end(mode: string, stop?: AbortController) {
  const sup = new ProcessSupervisor();
  const w = await workspace("implementer");
  const adapter = claudeNativeAdapter({
    launcher: standIn(mode, sup), rightsProblem: async () => null, connection: c, role: "implementer", workspaceRoot: process.cwd(), envSource: () => ({}), limits: DEFAULT_LIMITS, maxTurns: 10, maxBudgetUsd: 1, timeoutMs: 20_000,
    noKeyMeans: "subscription", newSessionId: () => SID,
  });
  try {
    const pending = superviseRun({ runId: "RUN-e2e", adapter, connection: c, facts: { ...facts(c), authentication: { result: "passed", basis: "observed", detail: "x" }, model: { result: "passed", basis: "observed", detail: "x", model: MODEL }, toolMediation: { result: "passed", basis: "observed", detail: "x" }, billing: { result: "passed", basis: "observed", detail: "x", source: "subscription" }, records: { result: "passed", basis: "observed", detail: "x" }, liveAdmission: true }, session: w.session, record: sink().record, prompt: "the task", timeoutMs: 20_000, effort: "low", admission: grant, ...(stop ? { signal: stop.signal } : {}) });
    if (stop) setTimeout(() => stop.abort("halt"), 800);
    return { report: await pending, left: sup.list().length };
  } finally { await w.cleanup(); }
}

test("a real process, stream and result: the run completes, and nothing is left running", async () => {
  const r = await end("stream");
  assert.equal(r.report.code, "COMPLETED", r.report.reason);
  assert.deepEqual(r.report.output, { done: true });
  assert.equal(r.report.usage.inputTokens, 7);
  assert.equal(r.report.nativeToolUses, 1);
  assert.equal(r.left, 0);
});

test("the owner's stop ends a real process and its run; a program that dies without a result fails the run", async () => {
  const stop = new AbortController();
  const r = await end("stream-hang", stop);
  assert.equal(r.report.status, "cancelled");
  assert.equal(r.left, 0, "the program is gone");
  const died = await end("stream-die");
  assert.notEqual(died.report.code, "COMPLETED");
  assert.equal(died.left, 0);
});

// ---- A1: what is reported of ending a program, with descendants and an unaffected parallel project ----

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
const wait = async (ok: () => boolean, ms = 4000): Promise<boolean> => { for (let i = 0; i < ms / 20 && !ok(); i++) await new Promise((r) => setTimeout(r, 20)); return ok(); };
const other: Owner = { projectId: "P2", assignmentId: "A-2", runId: "RUN-other", role: "implementer" };

test("A1: stopping a program ends its descendants too, says so only when seen, and leaves a parallel project's program alone", async () => {
  const sup = new ProcessSupervisor();
  const mine = supervisorLauncher({ supervisor: sup, owner, program: () => process.execPath });
  const theirs = supervisorLauncher({ supervisor: sup, owner: other, program: () => process.execPath });
  const parallel = theirs.launch(spec("hang"));
  const parallelLines = parallel.lines[Symbol.asyncIterator]();
  assert.equal((await parallelLines.next()).value, "started");

  const stop = new AbortController();
  const p = mine.launch(spec("tree", { signal: stop.signal }));
  const it = p.lines[Symbol.asyncIterator]();
  const grandchild = Number(String((await it.next()).value).replace("pid ", ""));
  assert.ok(alive(grandchild), "the descendant runs");
  stop.abort("owner stop");
  await p.exited;
  assert.equal(await wait(() => !alive(grandchild)), true, "the descendant is gone");
  const r = await sup.start({ executable: process.execPath, args: ["-e", "0"], cwd: process.cwd(), env: { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" }, owner, kind: "tool", timeoutMs: 5000 }).done;
  assert.equal(r.cleanup, "none-needed", "a program that simply ends needs nothing ended");
  await p.kill(); // already ended and its tree was ended: nothing is uncertain
  assert.equal(sup.list({ projectId: "P1" }).length, 0);
  assert.equal(sup.list({ projectId: "P2" }).length, 1, "the other project's program was not touched");
  await parallel.kill();
  assert.equal(sup.list().length, 0);
});

test("A1: timeout, output limit and halt of a program with a descendant each end the tree and are reported as confirmed", async () => {
  for (const how of ["timeout", "limit", "halt"] as const) {
    const sup = new ProcessSupervisor();
    const handle = sup.start({
      executable: process.execPath, args: [SCRIPT, how === "limit" ? "treeflood" : "tree"], cwd: process.cwd(), env: { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" }, owner, kind: "tool",
      timeoutMs: how === "timeout" ? 700 : 20_000, input: "x", ...(how === "limit" ? { outputLimitBytes: 64 * 1024 } : {}),
    });
    let pid = 0;
    handle.onOutput((out) => { const m = /pid (\d+)/.exec(out); if (m) pid = Number(m[1]); });
    if (how === "halt") { await wait(() => pid !== 0); await sup.terminateAll("emergency halt"); }
    const r = await handle.done;
    assert.equal(r.cleanup, "confirmed", `${how}: ${r.cleanupNote ?? ""}`);
    assert.match(r.outcome, how === "halt" ? /terminated/ : how === "timeout" ? /timeout/ : /limit/);
    assert.ok(pid !== 0 && await wait(() => !alive(pid)), `${how}: the descendant is gone`);
  }
});

test("A1: what a program left running after it ended itself is found and ended, and reported as such", async () => {
  const sup = new ProcessSupervisor();
  const p = supervisorLauncher({ supervisor: sup, owner, program: () => process.execPath }).launch(spec("orphan"));
  const got = await drain(p.lines);
  const left = Number((got.find((l) => l.startsWith("pid ")) ?? "pid 0").slice(4));
  const exit = await p.exited;
  assert.equal(exit.code, 0);
  assert.equal(exit.cleanup, "confirmed");
  assert.match(exit.cleanupNote ?? "", /left running were ended/);
  assert.ok(left > 0 && await wait(() => !alive(left)), "the leftover is gone");
  await p.kill(); // nothing uncertain: does not reject
});

test("A1: cleanup is never rounded up: a failed look, a survivor, or a failed end is 'uncertain'; nothing found is 'confirmed'", async () => {
  if (process.platform !== "win32") return;
  const sup = new ProcessSupervisor();
  const ok = { outcome: "exited", exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 1, outputBytes: 0, cleanup: "none-needed" } as const;
  const since = new Date().toISOString();
  assert.equal((await settle(sup, owner, ok, 1, since, async () => [])).state, "confirmed");
  assert.match((await settle(sup, owner, ok, 1, since, async () => { throw new Error("no list"); })).note, /could not be looked for/);
  assert.equal((await settle(sup, owner, ok, 1, since, async () => { throw new Error("no list"); })).state, "uncertain");
  // One found, ended, and gone: confirmed. One that is still there after it was ended: uncertain.
  let calls = 0;
  assert.equal((await settle(sup, owner, ok, 1, since, async () => (calls++ === 0 ? [999999] : []))).state, "confirmed");
  const stubborn = await settle(sup, owner, ok, 1, since, async () => [999999]);
  assert.equal(stubborn.state, "uncertain");
  assert.match(stubborn.note, /could not be ended/);
});

test("A1: a run whose program cannot be shown to have ended is reported completed AND not confirmed", async () => {
  const sup = new ProcessSupervisor();
  const w = await workspace("implementer");
  const real = supervisorLauncher({ supervisor: sup, owner, program: () => process.execPath });
  const launcher: NativeLauncher = { launch: (s) => ({ ...real.launch({ ...s, args: [SCRIPT, "stream"], cwd: process.cwd(), env: { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" } }), kill: async () => { throw new Error("it could not be shown that everything ended"); } }) };
  const adapter = claudeNativeAdapter({
    launcher, rightsProblem: async () => null, connection: c, role: "implementer", workspaceRoot: process.cwd(), envSource: () => ({}), limits: DEFAULT_LIMITS, maxTurns: 10, maxBudgetUsd: 1, timeoutMs: 20_000,
    noKeyMeans: "subscription", newSessionId: () => SID,
  });
  try {
    const ok = { result: "passed", basis: "observed", detail: "x" } as const;
    const report = await superviseRun({ runId: "RUN-unconf", adapter, connection: c, facts: { ...facts(c), authentication: ok, model: { ...ok, model: MODEL }, toolMediation: ok, billing: { ...ok, source: "subscription" }, records: ok, liveAdmission: true }, session: w.session, record: sink().record, prompt: "the task", timeoutMs: 20_000, effort: "low", admission: grant });
    assert.equal(report.code, "COMPLETED");
    assert.equal(report.unconfirmed, true);
  } finally { await w.cleanup(); }
});

test("A1 (recheck): an empty descendant search does not clear the supervisor's own uncertainty that the program itself ended", async () => {
  if (process.platform !== "win32") return;
  const sup = new ProcessSupervisor();
  const since = new Date().toISOString();
  const unsure = { outcome: "terminated", exitCode: null, stdout: "", stderr: "", truncated: false, durationMs: 1, outputBytes: 0, cleanup: "uncertain", cleanupNote: TREE_NOT_ENDED } as const;
  // Nothing found, but the program itself is still there: stays uncertain, with the supervisor's reason.
  const still = await settle(sup, owner, unsure, 4242, since, async () => [], () => true);
  assert.deepEqual(still, { state: "uncertain", note: TREE_NOT_ENDED });
  // Descendants found, ended and gone, but the program itself still there: uncertain too.
  let n = 0;
  assert.equal((await settle(sup, owner, unsure, 4242, since, async () => (n++ === 0 ? [999999] : []), () => true)).state, "uncertain");
  // Nothing found AND the program seen gone: that is sufficient.
  assert.equal((await settle(sup, owner, unsure, 4242, since, async () => [], () => false)).state, "confirmed");
  // Other supervisor doubts (held output, ended before looked) are exactly what the search resolves.
  assert.equal((await settle(sup, owner, { ...unsure, cleanupNote: "the program ended but something it started still holds its output" }, 4242, since, async () => [], () => true)).state, "confirmed");
});

// ---- A2: ordinary rights, on every live entry path ----

import { detectHostRights, liveRightsRefusal, type HostRights } from "../../src/host/elevation.ts";
import { ProviderConnections } from "../../src/runner/connections.ts";

test("A2: only a known ordinary-rights NEXUS may start a live program; elevated, unknown, failed and absent all refuse", async () => {
  const states: Array<[string, HostRights | undefined, boolean]> = [
    ["ordinary", { state: "not-elevated", integrity: "medium" }, true],
    ["elevated", { state: "elevated", integrity: "high" }, false],
    ["unknown", { state: "unknown", integrity: null, reason: "the check could not be run" }, false],
    ["absent", undefined, false],
  ];
  for (const [name, r, allowed] of states) assert.equal(liveRightsRefusal(r) === null, allowed, name);
  assert.match(liveRightsRefusal({ state: "elevated", integrity: "high" }) ?? "", /administrator rights.*ordinary rights/);
  // The detector itself answers "elevated" for any sign (high integrity, enabled Administrators group, extra privilege), and "unknown" for a failed look.
  const probe = (p: Record<string, unknown>) => detectHostRights({ platform: "win32", probe: async () => p as never });
  assert.equal((await probe({ elevated: false, integrity: "medium", administrators: "deny-only", powers: [] })).state, "not-elevated");
  assert.equal((await probe({ elevated: false, integrity: "medium", administrators: "enabled", powers: [] })).state, "elevated");
  assert.equal((await probe({ elevated: false, integrity: "medium", powers: ["SeDebugPrivilege"] })).state, "elevated");
  assert.equal((await detectHostRights({ platform: "win32", probe: async () => { throw new Error("x"); } })).state, "unknown");

  const connections = (rights?: () => Promise<HostRights>) => new ProviderConnections({ store: {} as never, authenticator: {} as never, adapter: () => { throw new Error("no adapter must be made"); }, ...(rights ? { rights } : {}) });
  assert.equal(await connections(async () => ({ state: "not-elevated", integrity: "medium" })).rightsProblem(), null);
  assert.match(await connections(async () => ({ state: "elevated", integrity: "high" })).rightsProblem() ?? "", /administrator rights/);
  assert.match(await connections(async () => { throw new Error("boom"); }).rightsProblem() ?? "", /could not be determined/);
  assert.match(await connections().rightsProblem() ?? "", /not determined/);
  // The live check refuses before it consumes an authorisation or makes an adapter.
  const live = connections(async () => ({ state: "elevated", integrity: "high" }));
  await assert.rejects(live.check(c), (e) => (e as { code?: string }).code === "LIVE_NOT_AUTHORISED", "not authorised is told first");
  live.admissions.grant(c, 1, new Date(Date.now() + 3_600_000).toISOString(), "owner");
  await assert.rejects(live.check(c), (e) => (e as { code?: string }).code === "RIGHTS_REFUSED");
  assert.equal(live.admissions.current(c)?.runsLeft, 1, "a refusal for rights costs the owner none of the authorisation");
});

test("A2: the adapter itself refuses to start the program when the rights are not ordinary, and starts nothing", async () => {
  let started = 0;
  const launcher: NativeLauncher = { launch: () => { started++; throw new Error("must not start"); } };
  for (const answer of ["administrator rights", null] as const) {
    const adapter = claudeNativeAdapter({
      launcher, rightsProblem: async () => answer, connection: c, role: "implementer", workspaceRoot: process.cwd(), envSource: () => ({}), limits: DEFAULT_LIMITS, maxTurns: 10, maxBudgetUsd: 1, timeoutMs: 5000,
      noKeyMeans: "subscription", newSessionId: () => SID,
    });
    const run = adapter.start({ runId: "R", model: MODEL, prompt: "x", signal: new AbortController().signal, effort: "low" }, {} as never);
    const events: Array<{ type: string; reason?: string }> = [];
    try { for await (const e of run.events) events.push(e as never); } catch { /* the launcher of the second case throws, as the stand-in */ }
    if (answer !== null) { assert.equal(started, 0); assert.match(events[0]?.reason ?? "", /was not started: administrator rights/); }
  }
  const throwing = claudeNativeAdapter({
    launcher, rightsProblem: async () => { throw new Error("x"); }, connection: c, role: "implementer", workspaceRoot: process.cwd(), envSource: () => ({}), limits: DEFAULT_LIMITS, maxTurns: 10, maxBudgetUsd: 1, timeoutMs: 5000,
    noKeyMeans: "subscription", newSessionId: () => SID,
  });
  const before = started;
  for await (const e of throwing.start({ runId: "R", model: MODEL, prompt: "x", signal: new AbortController().signal, effort: "low" }, {} as never).events) assert.equal(e.type, "failed");
  assert.equal(started, before, "an indeterminate answer is a refusal");
});
