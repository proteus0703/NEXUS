/**
 * What a control request experiences while NEXUS does expensive work on large synthetic folders (NEXUS-07, stream rel).
 *
 *   node --disable-warning=ExperimentalWarning demo/measure-responsiveness.ts [--quick] [--only S1,S3]
 *
 * A real control server is started on a loopback port in front of a disposable demonstration record. A second Node process
 * plays the owner's page: it asks for the overview every 50 ms, whether or not the last answer has arrived, and once during
 * each scenario stops another project, watching for that project's program to be gone. Because it is a process of its own,
 * a NEXUS that is busy cannot delay the question along with the answer.
 *
 * It prints what was measured and judges nothing: there is no threshold. All data lives under var/ and is removed.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { removeFolder } from "../src/cleanup.ts";
import { ExecutionService } from "../src/execution/service.ts";
import type { ExecutionSession, Owner, Role } from "../src/execution/types.ts";
import { createDemoEnv, DEMO_ROOT } from "../src/ui/demo-env.ts";
import { createUiServer } from "../src/ui/server.ts";
import { deepTree } from "../testkit/deep.ts";

const delay = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
const ms = (n: number): string => `${Math.round(n)} ms`;

// ---------------------------------------------------------------------------------------------------------------------
// The other process: the owner's page.

interface Report { asked: number; failed: number; p50: number; p95: number; max: number; stopMs: number | null; goneMs: number | null; stopStatus: number | null }

async function client(port: number, token: string): Promise<void> {
  const base = `http://127.0.0.1:${port}`;
  const headers = { "x-nexus-ui-token": token, "content-type": "application/json", origin: base };
  let latencies: number[] = [];
  let failed = 0;
  let waiting: Array<Promise<void>> = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let stop: Promise<void> = Promise.resolve();
  let stopMs: number | null = null, goneMs: number | null = null, stopStatus: number | null = null;
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const ask = async (): Promise<void> => {
    const from = performance.now();
    try {
      const r = await fetch(`${base}/api/overview`, { headers });
      await r.arrayBuffer();
      if (r.ok) latencies.push(performance.now() - from); else failed++;
    } catch { failed++; }
  };
  for await (const line of createInterface({ input: process.stdin })) {
    const command = JSON.parse(line) as { cmd: string; afterMs?: number; path?: string; body?: unknown; pid?: number };
    if (command.cmd === "start") {
      latencies = []; failed = 0; waiting = []; stopMs = goneMs = stopStatus = null; stop = Promise.resolve();
      timer = setInterval(() => { waiting.push(ask()); }, 50);
    } else if (command.cmd === "stop") {
      stop = (async () => {
        await delay(command.afterMs ?? 0);
        const from = performance.now();
        const gone = (async () => {
          while (alive(command.pid!) && performance.now() - from < 120_000) await delay(5);
          goneMs = performance.now() - from;
        })();
        const r = await fetch(`${base}${command.path}`, { method: "POST", headers, body: JSON.stringify(command.body) });
        await r.arrayBuffer();
        stopStatus = r.status;
        stopMs = performance.now() - from;
        await gone;
      })();
    } else if (command.cmd === "report") {
      await stop;
      clearInterval(timer);
      await Promise.all(waiting);
      const sorted = latencies.toSorted((a, b) => a - b);
      const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
      const report: Report = { asked: waiting.length, failed, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0, stopMs, goneMs, stopStatus };
      process.stdout.write(`${JSON.stringify(report)}\n`);
    } else break;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// NEXUS.

const FILES = {
  "package.json": `{"type":"module"}`,
  "forever.js": `setInterval(() => {}, 1000);`,
  "idle.js": `setTimeout(() => {}, 4000);`,
};

async function main(): Promise<void> {
  const quick = process.argv.includes("--quick");
  const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1]!.split(",") : null;
  const size = quick ? { files: 3000, running: 3000, chains: 2, workspace: 1000 } : { files: 45_000, running: 49_000, chains: 16, workspace: 4900 };

  const dir = join(DEMO_ROOT, `measure-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const env = await createDemoEnv({ dir, delayMs: 0 });
  const service = new ExecutionService({ db: env.db, root: join(dir, "exec") });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: service, requireAccessKey: true });
  const host = service.host;

  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", fileURLToPath(import.meta.url), "--client", String(server.port), server.token],
    { stdio: ["pipe", "pipe", "inherit"] });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const tell = (command: object): void => { child.stdin.write(`${JSON.stringify(command)}\n`); };

  let count = 0;
  const project = (): string => {
    const id = `M${++count}`;
    const root = host.createWorkspace(id, FILES);
    env.engine.registerProject({ id, name: id, workspaceRoot: root });
    return id;
  };
  const owner = (projectId: string, role: Role = "implementer"): Owner => ({ projectId, assignmentId: "A-1", runId: `RUN-${projectId}-${role}`, role });
  const home = (o: Owner): string => join(host.root, "runs", o.runId, "home");
  const fill = (folder: string, files: number, bytes = 1): void => {
    const content = Buffer.alloc(bytes, 120);
    for (let i = 0; i < files; i++) {
      const sub = join(folder, `d${Math.floor(i / 500)}`);
      if (i % 500 === 0) mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, `f${i}`), content);
    }
  };
  /** A second project with a program running: the one the owner stops meanwhile. */
  const bystander = async (): Promise<{ id: string; pid: number; session: ExecutionSession; done: Promise<unknown> }> => {
    const id = project();
    const session = await host.openSession(owner(id));
    const done = session.run({ tool: "node-script", script: "forever.js" }).catch(() => undefined);
    for (;;) {
      const pid = host.records({ projectId: id, kind: "process" })[0]?.pid;
      if (pid) return { id, pid, session, done };
      await delay(20);
    }
  };

  /** Runs `work` while the page asks, and stops the bystander (or everything) 100 ms into it. */
  const measure = async (name: string, work: (() => Promise<string | void>) | null, halt = false): Promise<void> => {
    const other = await bystander();
    tell({ cmd: "start" });
    tell({ cmd: "stop", afterMs: 400, pid: other.pid, path: halt ? "/api/halt" : "/api/execution-stop", body: halt ? { reason: "measurement" } : { projectId: other.id } });
    await delay(300);
    const from = performance.now();
    const note = work ? await work() : await delay(2000);
    const took = performance.now() - from;
    await delay(200);
    tell({ cmd: "report" });
    const r = JSON.parse((await replies.next()).value as string) as Report;
    console.log(`\n${name}`);
    if (work) console.log(`  the work itself:        ${ms(took)}${note ? `  (${note})` : ""}`);
    console.log(`  overview requests:      ${r.asked} asked, ${r.failed} failed; answered in p50 ${ms(r.p50)}, p95 ${ms(r.p95)}, worst ${ms(r.max)}`);
    console.log(`  ${halt ? "emergency halt" : "stop another project"}:${" ".repeat(halt ? 8 : 2)}program gone after ${ms(r.goneMs ?? NaN)}; answer (HTTP ${r.stopStatus}) after ${ms(r.stopMs ?? NaN)}`);
    await other.done;
    await other.session.close();
  };
  const wanted = (id: string): boolean => only === null || only.includes(id);

  console.log(`node ${process.version}, ${cpus().length} logical processors, ${process.platform}${quick ? ", QUICK sizes" : ""}`);
  console.log("The stop is sent 100 ms after the work begins.");
  try {
    await measure("S0  idle: nothing else is being done", null);

    if (wanted("S1")) {
      const a = owner(project());
      const session = await host.openSession(a);
      fill(home(a), size.files);
      await measure(`S1  a session is closed after its program left ${size.files} files`, () => session.close());
    }
    if (wanted("S2")) {
      const a = owner(project());
      const session = await host.openSession(a);
      deepTree(join(home(a), "deep"), size.chains);
      await measure(`S2  a session is closed after its program left ${size.chains * 1000} folders nested in one another`, () => session.close());
    }
    if (wanted("S3")) {
      const a = owner(project());
      const session = await host.openSession(a);
      fill(home(a), size.running);
      await measure(`S3  a program runs for 4 s with ${size.running} files in its folders`, async () => {
        const result = await session.run({ tool: "node-script", script: "idle.js" });
        return `outcome ${result.outcome}, the program itself ${ms(result.durationMs)}`;
      });
      await session.close();
    }
    if (wanted("S4")) {
      const stale = join(host.root, "runs", "RUN-left-behind");
      mkdirSync(stale);
      fill(stale, size.files);
      await measure(`S4  recovery finds a run folder of ${size.files} files left behind`, async () => {
        const from = performance.now();
        host.recover();
        const returned = performance.now() - from;
        const removing = join(host.root, "removing");
        while (existsSync(stale) || (existsSync(removing) && readdirSync(removing).length > 0)) await delay(20);
        return `recover() returned after ${ms(returned)}`;
      });
    }
    if (wanted("S5")) {
      const id = project();
      const ws = host.workspaceOf(id)!;
      const bytes = Math.floor((60 * 1024 * 1024) / size.workspace);
      for (let i = 0; i < size.workspace; i += 500) {
        mkdirSync(join(ws, `s${i}`));
        for (let k = i; k < Math.min(i + 500, size.workspace); k++) writeFileSync(join(ws, `s${i}`, `f${k}`), Buffer.alloc(bytes, 120));
      }
      await measure(`S5  a reviewer's session on a workspace of ${size.workspace} files, 60 MiB: opened (copy, fingerprint) and closed`, async () => {
        const from = performance.now();
        const session = await host.openSession(owner(id, "reviewer"));
        const opened = performance.now() - from;
        await session.close();
        return `open ${ms(opened)}`;
      });
      const session = await host.openSession(owner(id));
      const from = performance.now();
      session.digest();
      console.log(`  session.digest() of the same workspace, which is synchronous: ${ms(performance.now() - from)}`);
      await session.close();
    }
    if (wanted("S6")) {
      const a = owner(project());
      const session = await host.openSession(a);
      fill(home(a), size.files);
      await measure(`S6  emergency halt while a session with ${size.files} files is being closed`, () => session.close(), true);
    }
  } finally {
    tell({ cmd: "end" });
    child.stdin.end();
    await server.close();
    await service.close();
    env.close();
    removeFolder(dir);
    console.log(`\ndata removed: ${!existsSync(dir)}`);
  }
}

if (process.argv.includes("--client")) {
  const at = process.argv.indexOf("--client");
  await client(Number(process.argv[at + 1]), process.argv[at + 2]!);
} else await main();
