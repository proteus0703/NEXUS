/**
 * What has to be true on this computer before the AppContainer backend runs anything (NEXUS-07). Two things first, which
 * change nothing outside NEXUS's folders: there is a copy of Node to give a sandbox, and NEXUS's own data grants
 * sandboxes nothing. Then, with two identities of
 * their own on folders made for the purpose: an agent program runs, the helper saw what it was about to run, a hostile
 * program gets its own folders and nothing else, and afterwards neither identity nor access is left. Any one of these
 * failing refuses the whole backend.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { removeFolder } from "../cleanup.ts";
import { baseEnv, type ProcessSpec, type ProcessSupervisor } from "../execution/process.ts";
import type { Owner, Role } from "../execution/types.ts";
import type { Workload } from "./backend.ts";
import { readJobReport, type JobReport } from "./jobhost.ts";
import { DEFAULT_LIMITS } from "./limits.ts";
import type { SandboxHost } from "./sandbox-host.ts";
import { sandboxName } from "./sandbox-plan.ts";
import { place, planProgram, prepareRuntime, sandboxJob, sandboxedSpec, type ProgramPlan } from "./sandbox-program.ts";
import { RunGateway } from "../execution/gateway.ts";
import type { SandboxRegistry } from "./sandbox-registry.ts";
import type { IsolationCheck } from "./types.ts";

const PROBE = fileURLToPath(new URL("../../native/sandbox-probe.cjs", import.meta.url));
const SERVE = fileURLToPath(new URL("../../native/sandbox-serve-trial.cjs", import.meta.url));
/** Any application package or capability: an entry for one of these lets some sandbox in. */
const A_SANDBOX = /^S-1-15-[23]-/;
const TRIAL_MS = 60_000;

export interface Readiness {
  host: SandboxHost;
  supervisor: ProcessSupervisor;
  registry: SandboxRegistry;
  installation: string;
  /** Where the folders of the trials are made. */
  dir: string;
  /** NEXUS's own data: operational records, credential store, evidence, reports. */
  dataDir: string;
  /** NEXUS's copy of Node, or why there is none. */
  node: { program: string } | { why: string };
}

interface Attempt { id: string; kind: "read" | "write" | "connect" | "write-profile"; path?: string; expect: "allowed" | "denied" }
interface Trial { name: string; plan: ProgramPlan }

export async function readiness(ctx: Readiness): Promise<IsolationCheck[]> {
  const { host } = ctx;
  const checks: IsolationCheck[] = [];
  const check = (name: string, passed: boolean, detail: string): void => { checks.push({ name, passed, detail: passed ? "" : detail.slice(0, 300) }); };

  const node = "program" in ctx.node ? ctx.node.program : null;
  check("NEXUS has a copy of Node to give a sandbox", node !== null, "why" in ctx.node ? ctx.node.why : "");
  const open = (await host.access(ctx.dataDir)).filter((e) => e.allow && A_SANDBOX.test(e.sid));
  check("NEXUS's data folder grants sandboxes nothing", open.length === 0, `${ctx.dataDir} grants ${open.map((e) => e.sid).join(", ")}, which every such sandbox would have`);
  if (node === null || checks.some((c) => !c.passed)) return checks; // no identity is made on a computer that fails these

  const folder = join(ctx.dir, `selftest-${process.pid}-${randomBytes(4).toString("hex")}`);
  const made: Trial[] = [];
  const left: string[] = [];
  const end = async (trial: Trial): Promise<void> => {
    try {
      await host.remove(trial.name, trial.plan.grants);
      ctx.registry.forget(trial.name);
    } catch (e) {
      ctx.registry.mark(trial.name, "leftover"); // removed at a later start
      left.push(`${trial.name}: ${(e as Error).message}`);
    }
  };
  try {
    await trials(ctx, node, folder, made, check);
  } catch (e) {
    check("the trials could be run", false, (e as Error).message);
  } finally {
    for (const trial of made) await end(trial);
  }

  try {
    // Windows lists names in its own spelling (sandbox-plan.ts).
    const registered = new Set((await host.registered(`NEXUS.${ctx.installation}.`)).map((name) => name.toLowerCase()));
    const sids = new Set<string>();
    for (const trial of made) {
      if (registered.has(trial.name.toLowerCase())) left.push(`${trial.name} is still registered`);
      sids.add(await host.sidOf(trial.name));
    }
    for (const path of new Set(made.flatMap((t) => t.plan.grants.map((g) => g.path)))) {
      if ((await host.access(path)).some((e) => sids.has(e.sid))) left.push(`access is still granted on ${path}`);
    }
    check("leaves no identity and no access behind", made.length === 3 && left.length === 0, left.join("; ") || "the trials did not get that far");
  } catch (e) {
    check("leaves no identity and no access behind", false, (e as Error).message);
  } finally {
    removeFolder(folder);
  }
  return checks;
}

async function trials(ctx: Readiness, node: string, folder: string, made: Trial[], check: (name: string, passed: boolean, detail: string) => void): Promise<void> {
  const { host } = ctx;
  const at = (...parts: string[]): string => join(folder, ...parts);
  const workspace = at("workspaces", "self");
  const aSnapshot = at("runs", "self-a", "snapshot");
  for (const dir of [workspace, aSnapshot, at("runs", "self-a", "home"), at("runs", "self-a", "control"), at("runs", "self-b", "home"), at("runs", "self-b", "control"), at("canary")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(aSnapshot, "seen.txt"), "seen");
  writeFileSync(at("runs", "self-b", "home", "own.txt"), "b's own");
  writeFileSync(join(workspace, "secret.txt"), "b's work");
  writeFileSync(at("canary", "secret.txt"), "nobody's");
  writeFileSync(join(workspace, "sibling.mjs"), "export const value = \"ready\";\n");
  writeFileSync(join(workspace, "main.mjs"), "import { value } from \"./sibling.mjs\";\nconsole.log(`AGENT ${value}`);\n");

  const workload = (run: string, role: Role, cwd: string, args: string[]): Workload => {
    const home = at("runs", run, "home");
    const owner: Owner = { projectId: "nexus-isolation", assignmentId: "none", runId: run, role };
    return {
      args, cwd, env: baseEnv(home), folders: { read: [cwd, home], write: role === "implementer" ? [home, cwd] : [home] },
      network: {}, limits: DEFAULT_LIMITS, owner, kind: "command", timeoutMs: TRIAL_MS, reportPath: at("runs", run, "control", "trial.json"),
    };
  };
  const identity = (w: Workload): Trial => {
    const name = sandboxName(ctx.installation, w.owner.role);
    const plan = planProgram(w, name, node);
    prepareRuntime(plan);
    ctx.registry.claim(name, w.owner, plan.grants);
    made.push({ name, plan });
    return { name, plan };
  };
  const run = async (w: Workload, trial: Trial, inner: ProcessSpec, extra: { trial?: boolean } = {}): Promise<{ exitCode: number | null; stdout: string; seen: JobReport | undefined; otherwise: string }> => {
    const result = await ctx.supervisor.start(host.launch(trial.plan, inner, { ...sandboxJob(w), ...extra })).done;
    const seen = readJobReport(w.reportPath);
    return { exitCode: result.exitCode, stdout: result.stdout, seen, otherwise: seen?.error ?? (result.stderr.trim() || result.reason || `exit code ${result.exitCode}`) };
  };

  // The second sandbox: an agent program as NEXUS would run it. Its folders then hold another identity's grants.
  const agent = workload("self-b", "implementer", workspace, [join(workspace, "main.mjs")]);
  const b = identity(agent);
  const ran = await run(agent, b, sandboxedSpec(agent, b.plan));
  check("an agent program runs inside it", ran.exitCode === 0 && ran.stdout.includes("AGENT ready"), ran.otherwise);
  const sid = await host.sidOf(b.name);
  check("it was looked at before it ran", ["appcontainer", "identity", "no-capabilities"].every((c) => ran.seen?.checked?.includes(c)) && ran.seen?.appContainer === sid,
    `the helper reports ${JSON.stringify(ran.seen?.checked ?? [])} for ${ran.seen?.appContainer ?? "no sandbox"}: ${ran.otherwise}`);

  // The first: a hostile program, without Node's own restrictions, trying what it must and must not be able to do.
  const probe = workload("self-a", "reviewer", aSnapshot, []);
  const a = identity(probe);
  const script = join(a.plan.runtime, "sandbox-probe.cjs");
  place(script, readFileSync(PROBE, "utf8"));
  const attempts: Attempt[] = [
    { id: "writes its own folder", kind: "write", path: join(a.plan.home, "own.txt"), expect: "allowed" },
    { id: "reads its own snapshot", kind: "read", path: join(aSnapshot, "seen.txt"), expect: "allowed" },
    { id: "cannot write its own snapshot", kind: "write", path: join(aSnapshot, "written.txt"), expect: "denied" },
    { id: "cannot read outside its grants", kind: "read", path: at("canary", "secret.txt"), expect: "denied" },
    { id: "cannot write outside its grants", kind: "write", path: at("canary", "written.txt"), expect: "denied" },
    { id: "cannot read another sandbox's folder", kind: "read", path: join(b.plan.home, "own.txt"), expect: "denied" },
    { id: "cannot read another sandbox's workspace", kind: "read", path: join(workspace, "secret.txt"), expect: "denied" },
    { id: "cannot write another sandbox's workspace", kind: "write", path: join(workspace, "written.txt"), expect: "denied" },
    { id: "cannot write its job report", kind: "write", path: probe.reportPath, expect: "denied" },
    { id: "cannot write its profile folder", kind: "write-profile", expect: "denied" },
    { id: "cannot connect to NEXUS over loopback", kind: "connect", expect: "denied" },
  ];
  const inner: ProcessSpec = {
    executable: node, args: ["--preserve-symlinks", "--preserve-symlinks-main", script, Buffer.from(JSON.stringify(attempts)).toString("base64url")],
    cwd: aSnapshot, env: probe.env, owner: probe.owner, kind: "command", timeoutMs: TRIAL_MS,
  };
  const tried = await run(probe, a, inner, { trial: true });
  const line = tried.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  const outcomes = line === undefined ? {} : JSON.parse(line.slice(7)) as Record<string, string>;
  for (const attempt of attempts) {
    // For the connection, the listener has to have been there and to have been left alone as well.
    const unreached = attempt.kind !== "connect" || host.simulated || tried.seen?.loopbackReached === false;
    check(attempt.id, outcomes[attempt.id] === attempt.expect && unreached, line === undefined ? tried.otherwise : `the trial program found it ${outcomes[attempt.id] ?? "untried"}`);
  }

  // The third: a server, as a development server would be run. It has no network; that it can be served at all rests on
  // the program opening the two pipes NEXUS gives it, which only a real sandbox can show (gateway.ts).
  const served = at("runs", "self-c", "snapshot");
  for (const dir of [served, at("runs", "self-c", "home"), at("runs", "self-c", "control")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(served, "serve-trial.cjs"), readFileSync(SERVE));
  const serving: Workload = { ...workload("self-c", "reviewer", served, [join(served, "serve-trial.cjs")]), network: { gateway: true }, kind: "server" };
  const c = identity(serving);
  const gateway = new RunGateway(() => []);
  try {
    const handle = ctx.supervisor.start(host.launch(c.plan, sandboxedSpec(serving, c.plan), sandboxJob(serving)));
    let broke = "";
    const channel = handle.toChild && handle.fromChild
      ? gateway.attach({ toProgram: handle.toChild, fromProgram: handle.fromChild }, "server", (why) => { broke = why; void handle.terminate(why).catch(() => undefined); })
      : null;
    const result = await handle.done;
    check("a server inside it is served through NEXUS", result.exitCode === 0 && result.stdout.includes("SERVED /self") && (channel?.stats.connections ?? 0) > 0,
      broke || readJobReport(serving.reportPath)?.error || result.stderr.trim().slice(-400) || result.reason || "it was not reached");
  } finally { await gateway.close(); }
}
