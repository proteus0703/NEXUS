// Test-kit for the operational UI: a real server on a loopback ephemeral port in front of a disposable demo environment.
import { removeFolder, runAll } from "../../src/cleanup.ts";
import { request } from "node:http";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createDemoEnv, DEMO_ROOT, type DemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer, type UiServer } from "../../src/ui/server.ts";

export interface Reply { status: number; headers: Record<string, string | string[] | undefined>; text: string; json: unknown; bytes: Buffer }
export interface RawOptions { headers?: Record<string, string>; body?: string | Buffer }

/** One raw HTTP request to 127.0.0.1:port. Headers are sent exactly as given (including Host). */
export function raw(port: number, method: string, path: string, opts: RawOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { connection: "close", ...opts.headers }, setHost: !(opts.headers && Object.keys(opts.headers).some((k) => k.toLowerCase() === "host")) }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const bytes = Buffer.concat(chunks);
        const text = bytes.toString("utf8");
        let json: unknown = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json, bytes });
      });
    });
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

let counter = 0;
export function scratchDir(): string {
  mkdirSync(DEMO_ROOT, { recursive: true });
  return join(DEMO_ROOT, `t-${process.pid}-${Date.now().toString(36)}-${counter++}`);
}

export interface Harness {
  env: DemoEnv; server: UiServer; port: number; token: string; dir: string;
  get(path: string, headers?: Record<string, string>): Promise<Reply>;
  /** POST with the correct token, origin and content type unless overridden. */
  post(path: string, body: unknown, headers?: Record<string, string | null>): Promise<Reply>;
  close(): Promise<void>;
}

const cleanup: string[] = [];
const openServers = new Set<Harness>();
const openEnvs = new Set<DemoEnv>();
/** A demo environment that cleanupScratch() will close even if the test fails half-way. */
export async function demoEnv(opts: { dir?: string; fresh?: boolean; recover?: boolean } = {}): Promise<DemoEnv> {
  const dir = opts.dir ?? scratchDir();
  if (!cleanup.includes(dir)) cleanup.push(dir);
  const env = await createDemoEnv({ dir, fresh: opts.fresh, delayMs: 0, recover: opts.recover });
  openEnvs.add(env);
  return env;
}
export async function cleanupScratch(): Promise<void> {
  await runAll(...[...openServers].map((s) => () => s.close())).catch((e: Error) => console.error("cleanup failed", e.message));
  for (const e of openEnvs) { try { e.close(); } catch { /* already closed */ } }
  openEnvs.clear();
  for (const d of cleanup.splice(0)) {
    try { removeFolder(d); } catch (e) { console.error("cleanup failed", d, String(e)); }
  }
}

export async function startHarness(opts: { dir?: string; env?: DemoEnv; recover?: boolean } = {}): Promise<Harness> {
  const dir = opts.dir ?? scratchDir();
  cleanup.push(dir);
  const env = opts.env ?? await demoEnv({ dir, recover: opts.recover });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler });
  const port = server.port;
  const origin = `http://127.0.0.1:${port}`;
  const goodHeaders = (): Record<string, string> => ({ "content-type": "application/json", "x-nexus-ui-token": server.token, origin });
  const harness: Harness = {
    env, server, port, token: server.token, dir,
    get: (path, headers) => raw(port, "GET", path, { headers }),
    post: (path, body, headers) => {
      const merged: Record<string, string | null> = { ...goodHeaders(), ...headers };
      const sent: Record<string, string> = {};
      for (const [k, v] of Object.entries(merged)) if (v !== null) sent[k] = v;
      return raw(port, "POST", path, { headers: sent, body: typeof body === "string" ? body : JSON.stringify(body) });
    },
    close: async () => { openServers.delete(harness); await server.close(); try { env.close(); } catch { /* already closed */ } },
  };
  openServers.add(harness);
  return harness;
}
