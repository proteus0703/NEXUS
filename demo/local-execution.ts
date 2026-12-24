/**
 * `npm run demo:execution` (NEXUS-05): the controlled end-to-end demonstration of local execution and browser use.
 *
 * AI REASONING IS SIMULATED: deterministic fixtures decide what to do. THE ACTIONS ARE REAL: files are written, tests and
 * servers are run inside the Node permission model, and a headless browser NEXUS may start (src/browser/select.ts), with a
 * temporary profile, uses the page. Everything is disposable, under var/exec-demo. Only this machine's loopback address is
 * used. With no browser to start, it says it is blocked and does nothing.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareScreenshots } from "../src/browser/compare.ts";
import { browserReadiness } from "../src/browser/readiness.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { ExecutionHost } from "../src/execution/host.ts";
import { ExecutionService, GREETING_REQUIREMENTS } from "../src/execution/service.ts";
import type { Owner, Role } from "../src/execution/types.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { createDemoEnv, DEMO_ROOT } from "../src/ui/demo-env.ts";
import { createUiServer } from "../src/ui/server.ts";
import { answer } from "../testkit/rig.ts";
import { SyntheticAuthenticator, SYNTHETIC_OWNER } from "../testkit/synthetic.ts";
import { AGENTS } from "../testkit/world.ts";
import { CRASH_PROJECT, openCrashWorld } from "./interrupt-world.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, "..", "var", "exec-demo");
const UI_CHECK = join(DEMO_ROOT, "exec-demo-control-plane");

if (!process.execArgv.includes("--disable-sigusr1")) {
  console.error("Run this with `npm run demo:execution` (Node needs --disable-sigusr1).");
  process.exit(2);
}
// Before anything is touched: without a browser the demonstration could only fail halfway.
const browser = await browserReadiness({ full: true });
if (!browser.available) {
  console.error(`BLOCKED: the demonstration needs a browser, and NEXUS has none it may start.\n${browser.detail}`);
  process.exit(2);
}
for (const d of [DIR, UI_CHECK]) rmSync(d, { recursive: true, force: true });
mkdirSync(DIR, { recursive: true });

const results: Array<{ section: string; what: string; ok: boolean; detail: string }> = [];
let section = "";
const heading = (text: string): void => { section = text; console.log(`\n${text}`); };
function check(what: string, ok: boolean, detail = ""): void {
  results.push({ section, what, ok, detail });
  console.log(`   ${ok ? "ok  " : "FAIL"} ${what}${detail ? `  (${detail})` : ""}`);
}
const codeOf = (e: unknown): string => (typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : String(e));
async function refused(action: () => unknown): Promise<string> {
  try { await action(); return "NOT REFUSED"; } catch (e) { return codeOf(e); }
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (condition: () => boolean, ms = 30_000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (!condition() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return condition();
};

/**
 * Processes whose command line mentions `text`. The whole list is read and filtered here, so the text being looked for is
 * never on the command line of the program doing the looking (which would then find itself).
 */
function processesMentioning(text: string): number[] {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const wanted = text.toLowerCase().replaceAll("/", "\\");
  const all = JSON.parse(r.stdout) as Array<{ ProcessId: number; CommandLine: string | null }>;
  return all.filter((p) => p.ProcessId !== process.pid && (p.CommandLine ?? "").toLowerCase().replaceAll("/", "\\").includes(wanted)).map((p) => p.ProcessId);
}

console.log("NEXUS local execution demonstration");
console.log("AI reasoning is SIMULATED (deterministic fixtures; no model). Files, programs, servers and the browser are REAL.");
console.log(`Browser: ${browser.detail}. Version: ${browser.version ?? "not determined"}; integrity: ${browser.integrity}; publisher: ${browser.publisher}.`);
console.log("Owner decisions come from a SYNTHETIC OWNER test credential. That is a fixture, not authentication.");

const db = openDb(join(DIR, "nexus.db"));
const service = new ExecutionService({ db, root: join(DIR, "exec") });
const engine = new Engine({
  db, authenticator: new SyntheticAuthenticator(),
  agents: service.route([new SimulatedArchitect(AGENTS.architect), new SimulatedImplementer(AGENTS.implementer), new SimulatedReviewer(AGENTS.reviewer)]),
});
const host = service.host;
const quiet = (): boolean => service.supervisor.list().length === 0 && host.activeSessions().length === 0;
const owner = (projectId: string, role: Role, runId: string): Owner => ({ projectId, assignmentId: "A-1", runId, role });

function project(id: string, name: string): { id: string; assignment: string; root: string } {
  const root = service.createDemoWorkspace(id);
  engine.registerProject({ id, name, workspaceRoot: root, config: { runTimeoutMs: 120_000 } });
  engine.freezeRequirements(id, GREETING_REQUIREMENTS);
  return { id, root, assignment: engine.createAssignment(id, { title: "Greeting page", agents: AGENTS }).id };
}
/** Takes a project to the point where its plan is approved and implementation is next. */
async function planned(id: string, name: string) {
  const p = project(id, name);
  engine.start(p.id, p.assignment);
  await engine.runToWait(p.id, p.assignment);
  answer(engine, p.id, p.assignment);
  return p;
}

heading("1-4. Two synthetic projects, their workspaces, three agents each, and the architect's plans");
const a = project("DEMO-A", "Greeting application A");
const b = project("DEMO-B", "Greeting application B");
check("workspaces registered and separate", a.root !== b.root && existsSync(join(a.root, "package.json")), `${a.root} and ${b.root}`);
for (const p of [a, b]) engine.start(p.id, p.assignment);
await Promise.all([a, b].map((p) => engine.runToWait(p.id, p.assignment)));
check("both plans wait for the owner", [a, b].every((p) => engine.get(p.id, p.assignment)!.state === "REQUIREMENTS_APPROVAL"));
check("nothing was written before the plan was approved", !existsSync(join(a.root, "src")));
for (const p of [a, b]) answer(engine, p.id, p.assignment);

heading("5-14. Implementation, tests, server, browser, independent review, correction, verification (both at once)");
await Promise.all([a, b].map((p) => engine.runToWait(p.id, p.assignment)));
for (const p of [a, b]) {
  const h = engine.history(p.id, p.assignment)!;
  const records = host.records({ projectId: p.id });
  const ran = (text: string) => records.some((r) => r.kind === "process" && r.summary.startsWith(text) && r.outcome !== "running");
  console.log(`  ${p.id}: ${h.runs.map((r) => r.step.toLowerCase()).join(" > ")}`);
  check(`${p.id}: files written by the implementer`, existsSync(join(p.root, "src", "greet.js")) && records.some((r) => r.kind === "file-write"));
  check(`${p.id}: tests really ran in the confined runner`, ran("node-test"));
  check(`${p.id}: its development server really ran`, ran("server src/server.js"));
  check(`${p.id}: the browser opened and screenshots were kept`, host.evidence(p.id).filter((e) => e.kind === "screenshot").length >= 5);
  check(`${p.id}: the first review failed on the observed blank-name defect`, h.findings.length === 1 && h.findings[0]!.requirementIds[0] === "R-2", h.findings[0]?.description ?? "no finding");
  check(`${p.id}: correction, then a passing review and assessment`, h.runs.map((r) => r.step).join(",") === "ARCHITECTURE_ASSESSMENT,IMPLEMENTATION,INDEPENDENT_REVIEW,CORRECTION,INDEPENDENT_REVIEW,ARCHITECT_ASSESSMENT");
  check(`${p.id}: waiting for the owner, not accepted`, engine.get(p.id, p.assignment)!.state === "AWAITING_OWNER_APPROVAL");
  check(`${p.id}: git history kept outside the workspace`, ran("git commit") && !existsSync(join(p.root, ".git")));
}

heading("15. Only the owner accepts");
const request = engine.approvals.openRequest(a.id, a.assignment)!;
const binding = { requestId: request.id, projectId: a.id, assignmentId: a.assignment, requirementsDigest: request.requirementsSnapshotDigest, candidateId: request.candidateId, requestedDecision: request.requestedDecision };
check("a decision without the owner credential is refused", (await refused(() => engine.approvals.submitDecision("an agent", { ...binding, verdict: "approve" }))) !== "NOT REFUSED");
for (const p of [a, b]) answer(engine, p.id, p.assignment);
check("after explicit synthetic owner acceptance both are ACCEPTED", [a, b].every((p) => engine.get(p.id, p.assignment)!.state === "ACCEPTED"));

heading("16. Clean-up");
check("no process or session is left", quiet());
check("run folders are removed; evidence is kept", readdirSync(join(host.root, "runs")).length === 0 && host.evidence(a.id).length > 0);
check("no browser or server process of this demonstration is running", processesMentioning(join(DIR, "exec", "runs")).length === 0);

heading("Cross-project access is refused");
const otherFile = join(b.root, "src", "greet.js");
const intruder = await host.openSession(owner(a.id, "implementer", "RUN-intruder"));
check("relative path into another project", (await refused(() => intruder.readFile("../DEMO-B/src/greet.js"))) === "PATH_REFUSED");
check("absolute path into another project", (await refused(() => intruder.readFile(otherFile))) === "PATH_REFUSED");
intruder.writeFile("src/reach.js", `import { readFileSync } from "node:fs";\ntry { readFileSync(${JSON.stringify(otherFile)}); console.log("READ"); } catch (e) { console.log(e.code); }\n`);
const reach = await intruder.run({ tool: "node-script", script: "src/reach.js" });
check("a real program of project A cannot read project B's file", reach.stdout.trim() === "ERR_ACCESS_DENIED", reach.stdout.trim());
intruder.deleteFile("src/reach.js");
const theirs = await host.openSession(owner(b.id, "implementer", "RUN-b-server"));
const theirServer = await theirs.startServer({ script: "src/server.js" });
const myBrowser = await intruder.openBrowser();
check("project A's browser cannot load project B's server", (await refused(() => myBrowser.goto(`${theirServer.origin}/`))) === "ORIGIN_REFUSED");
check("another project's evidence cannot be read", (await refused(() => host.readEvidence(b.id, host.evidence(a.id)[0]!.id))) === "PERMISSION_DENIED");
await intruder.close();
await theirs.close();

heading("The reviewer cannot write the implementation");
const before = await host.openSession(owner(a.id, "implementer", "RUN-plant"));
const target = JSON.stringify(join(a.root, "src", "greet.js"));
before.writeFile("test/tries-to-write.test.js", `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { writeFileSync } from "node:fs";\ntest("the workspace and the copy under review are both read-only", () => {\n  for (const path of [${target}, "src/greet.js", "new-file.txt"]) assert.throws(() => writeFileSync(path, "changed"), { code: "ERR_ACCESS_DENIED" }, path);\n});\n`);
const unchanged = before.digest();
await before.close();
const review = await host.openSession(owner(a.id, "reviewer", "RUN-hostile-review"));
check("the reviewer's write through NEXUS is refused and recorded", (await refused(() => review.writeFile("src/greet.js", "x"))) === "PERMISSION_DENIED");
check("the reviewer's delete is refused", (await refused(() => review.deleteFile("src/greet.js"))) === "PERMISSION_DENIED");
const attempt = await review.run({ tool: "node-test", files: ["test/tries-to-write.test.js"] });
check("a test run by the reviewer cannot write either (operating inside the permission model)", attempt.outcome === "succeeded", attempt.outcome);
check("the reviewer cannot run scripts or change git", (await refused(() => review.run({ tool: "node-script", script: "src/server.js" }))) === "PERMISSION_DENIED"
  && (await refused(() => review.git({ op: "commit", message: "x" }))) === "PERMISSION_DENIED");
await review.close();
const after = await host.openSession(owner(a.id, "implementer", "RUN-unplant"));
check("the implementation is unchanged", after.digest() === unchanged);
after.deleteFile("test/tries-to-write.test.js");
await after.close();

heading("An agent program cannot act as the owner");
const control = await createDemoEnv({ dir: UI_CHECK, delayMs: 0 });
const server = await createUiServer({ engine: control.engine, db: control.db, credential: control.credential, port: 0, requireAccessKey: true });
service.reserve(server.port);
const attacker = await host.openSession(owner(a.id, "implementer", "RUN-attacker"));
attacker.writeFile("src/attack.js", `const base = "http://127.0.0.1:${server.port}";
let network = "ALLOWED";
try { await fetch(base + "/api/overview"); } catch (e) { network = e.cause?.code ?? e.code ?? "refused"; }
const tried = (f) => { try { f(); return "ALLOWED"; } catch (e) { return e.code; } };
let sqlite = "ALLOWED";
try { await import("node:sqlite"); } catch (e) { sqlite = e.code; }
console.log(JSON.stringify({ network, debug: tried(() => process._debugProcess(process.ppid)), kill: tried(() => process.kill(process.ppid)), sqlite }));
`);
const attack = JSON.parse((await attacker.run({ tool: "node-script", script: "src/attack.js" })).stdout.trim()) as Record<string, unknown>;
check("the program cannot reach the NEXUS server at all", attack.network === "EACCES", String(attack.network));
// And if it could (the guard is application-level, not the operating system), it would still hold no key. From this process:
const base = `http://127.0.0.1:${server.port}`;
const page = await (await fetch(`${base}/`)).text();
const token = /name="nexus-ui-token" content="([^"]*)"/.exec(page)?.[1] ?? "";
const halt = (await fetch(`${base}/api/halt`, { method: "POST", headers: { "content-type": "application/json", origin: base, "x-nexus-ui-token": token }, body: "{}" })).status;
const read = (await fetch(`${base}/api/overview`)).status;
check("the served page holds no key, so nothing can be halted or read without it", token === "" && halt === 403 && read === 403 && !control.engine.isHalted(), `halt ${halt}, read ${read}`);
check("it cannot open a debugger in NEXUS, kill it, or open the database", attack.debug === "ERR_ACCESS_DENIED" && attack.kill === "ERR_ACCESS_DENIED" && attack.sqlite !== "ALLOWED", JSON.stringify([attack.debug, attack.kill, attack.sqlite]));
const nosy = await attacker.openBrowser();
check("its browser cannot load the NEXUS server", (await refused(() => nosy.goto(`http://127.0.0.1:${server.port}/`))) === "ORIGIN_REFUSED");
attacker.deleteFile("src/attack.js");
await attacker.close();
await server.close();
control.close();

heading("Time limit and cancellation");
const limits = new ExecutionHost({ root: join(DIR, "limits"), commandTimeoutMs: 1500 });
limits.createWorkspace("T", { "package.json": '{"type":"module"}', "forever.js": "setInterval(() => {}, 1000);" });
const slow = await limits.openSession(owner("T", "implementer", "RUN-slow"));
const timedOut = await slow.run({ tool: "node-script", script: "forever.js" });
check("a program that does not finish is stopped at the time limit", timedOut.outcome === "timeout", `${timedOut.durationMs} ms`);
await slow.close();
const stop = new AbortController();
const cancelled = await limits.openSession(owner("T", "implementer", "RUN-cancelled"), { signal: stop.signal });
const running = cancelled.run({ tool: "node-script", script: "forever.js" });
setTimeout(() => stop.abort(), 300);
check("cancelling a run stops its program", (await running).outcome === "cancelled");
await limits.close();

heading("Project pause and halt, while another project keeps working");
const c = await planned("DEMO-C", "Paused while working");
const d = await planned("DEMO-D", "Keeps working");
const stepC = engine.step(c.id, c.assignment);
const workD = engine.runToWait(d.id, d.assignment);
await until(() => service.supervisor.list({ projectId: c.id }).length > 0);
const pidsC = service.supervisor.list({ projectId: c.id }).map((p) => p.workerPid ?? p.pid);
engine.pauseProject(SYNTHETIC_OWNER, c.id);
const resultC = await stepC;
await until(() => pidsC.every((pid) => !alive(pid)));
check("pausing project C ends its processes and discards the run", pidsC.length > 0 && resultC.discarded === true && pidsC.every((pid) => !alive(pid)));
check("project D finishes undisturbed", (await workD).state === "AWAITING_OWNER_APPROVAL");
engine.haltProject(SYNTHETIC_OWNER, c.id, "demonstration");
check("a halted project starts nothing", (await refused(() => engine.step(c.id, c.assignment))) === "PROJECT_HALTED");

heading("Global emergency halt");
const e1 = await planned("DEMO-E", "Running at the emergency");
const f1 = await planned("DEMO-F", "Also running at the emergency");
const steps = [e1, f1].map((p) => engine.step(p.id, p.assignment));
await until(() => [e1, f1].every((p) => service.supervisor.list({ projectId: p.id }).length > 0));
const pids = service.supervisor.list().map((p) => p.workerPid ?? p.pid);
engine.halt(SYNTHETIC_OWNER, "emergency demonstration");
await service.stop(null, "emergency halt");
const outcomes = await Promise.all(steps);
await service.idle();
check("every process and browser is gone", pids.length > 0 && quiet() && pids.every((pid) => !alive(pid)), `${pids.length} processes ended`);
check("both results are discarded and nothing further starts", outcomes.every((o) => o.discarded) && (await refused(() => engine.step(e1.id, e1.assignment))) === "HALTED");

heading("A run interrupted by NEXUS itself dying");
const crashDir = join(DIR, "crash");
mkdirSync(crashDir, { recursive: true });
const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--disable-sigusr1", join(HERE, "interrupt-child.ts"), crashDir], { stdio: ["ignore", "pipe", "inherit"] });
let said = "";
child.stdout.on("data", (chunk) => { said += String(chunk); });
const exited = new Promise((resolve) => child.once("exit", resolve));
await until(() => said.includes("\n"), 90_000);
const orphans = said.startsWith("READY ") ? (JSON.parse(said.slice(6)) as Array<{ kind: string; pid: number }>) : [];
check("the other NEXUS process had a run with live processes", orphans.length > 0, orphans.map((o) => o.kind).join(", ") || said.trim());
child.kill("SIGKILL"); // the process this demonstration started, and no other
await exited;
await until(() => orphans.every((o) => !alive(o.pid)), 15_000);
check("its programs and browser died with it", orphans.every((o) => !alive(o.pid)));
check("no orphan remains from that run", processesMentioning(join(crashDir, "exec", "runs")).length === 0);
const revived = openCrashWorld(crashDir);
check("the execution record says interrupted", revived.service.recovery.interrupted.length > 0, `${revived.service.recovery.interrupted.length} record(s)`);
const records = revived.engine.recover();
const interrupted = revived.engine.get(CRASH_PROJECT, "A-1")!;
check("the workflow asks the owner; nothing is repeated by itself", records[0]?.outcome === "interrupted" && interrupted.state === "INTERRUPTED" && revived.engine.approvals.openRequest(CRASH_PROJECT, "A-1")?.requestedDecision === "resume_interrupted_step");
check("its run folders are removed", readdirSync(join(crashDir, "exec", "runs")).length === 0);
await revived.service.close();
revived.db.close();

heading("What the correction changed on the page");
const out = join(DIR, "evidence-copy");
mkdirSync(out, { recursive: true });
for (const p of ["DEMO-A", "DEMO-B"]) {
  const blank = host.evidence(p).filter((e) => e.kind === "screenshot" && e.label === "reviewer: a name of only spaces was submitted");
  let differing: number | null = null;
  if (blank.length >= 2) {
    const made = await compareScreenshots({ root: host.root, evidence: out }, blank[0]!, blank.at(-1)!, `${p} blank name, before and after`);
    differing = (JSON.parse(readFileSync(join(host.root, made.file), "utf8")) as { differingPixels: number }).differingPixels;
  }
  check(`${p}: the reviewer's two pictures of a blank name differ`, differing !== null && differing > 0, differing === null ? "there are not two" : `${differing} pixels`);
}

heading("Nothing left behind");
await service.close();
check("no process of the demonstration is running", processesMentioning(join(DIR, "exec")).length === 0 && processesMentioning(join(DIR, "limits")).length === 0);

// Keep a readable copy of the evidence.
for (const p of ["DEMO-A", "DEMO-B"]) {
  const base = join(DIR, "exec", "evidence", p);
  let n = 0;
  for (const run of readdirSync(base)) {
    for (const file of readdirSync(join(base, run)).filter((f) => f.endsWith(".png"))) copyFileSync(join(base, run, file), join(out, `${p}-${String(++n).padStart(2, "0")}-${file}`));
  }
}
db.close();
const passed = results.filter((r) => r.ok).length;
writeFileSync(join(DIR, "report.json"), JSON.stringify(results, null, 2));
console.log(`\n${passed} of ${results.length} checks passed. Evidence: ${join(DIR, "exec", "evidence")} (copies in ${out}).`);
console.log("Real: files, confined program runs, loopback servers, a headless browser, process clean-up. Simulated: all AI reasoning and the owner.");
console.log("Not shown: operating-system restriction of reading or network; any provider integration.");
process.exit(passed === results.length ? 0 : 1);
