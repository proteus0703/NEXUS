// Shared set-up of the browser tests: a throwaway execution root, real loopback servers and a bounded process listing.
import { runAll } from "../../src/cleanup.ts";
import { execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { createChromeLauncher, findChrome, type ChromeLauncherOptions } from "../../src/browser/chrome.ts";
import { ProcessSupervisor, type ProcessSpec } from "../../src/execution/process.ts";
import type { BrowserLaunchOptions, BrowserSession, Owner } from "../../src/execution/types.ts";
import { tempDir } from "../../testkit/tmp.ts";

export const CHROME = findChrome();
export const SKIP = CHROME === null ? "BLOCKED: no browser is set up for NEXUS (NEXUS_BROWSER_PATH); the personal Chrome is never used" : false;

export const OWNER: Owner = { projectId: "p1", assignmentId: "a1", runId: "r1", role: "implementer" };

export interface Run {
  root: string;
  supervisor: ProcessSupervisor;
  specs: ProcessSpec[];
  origins: string[];
  options(name?: string, extra?: Partial<BrowserLaunchOptions>): BrowserLaunchOptions;
  launch(name?: string, extra?: Partial<BrowserLaunchOptions>, launcher?: Partial<Omit<ChromeLauncherOptions, "supervisor">>): Promise<BrowserSession>;
  cleanup(): Promise<void>;
}

export function newRun(): Run {
  const t = tempDir("br-");
  const specs: ProcessSpec[] = [];
  const supervisor = new ProcessSupervisor({ onStart: (_info, spec) => specs.push(spec) });
  const origins: string[] = [];
  const sessions: BrowserSession[] = [];
  const options = (name = "one", extra: Partial<BrowserLaunchOptions> = {}): BrowserLaunchOptions => ({
    owner: { ...OWNER, runId: name }, profileDir: join(t.dir, "profiles", name), evidenceDir: join(t.dir, "evidence", name),
    executionRoot: t.dir, headless: true, allowedOrigins: () => origins, ...extra,
  });
  return {
    root: t.dir, supervisor, specs, origins, options,
    async launch(name, extra, launcher) {
      const session = await createChromeLauncher({ supervisor, ...launcher })(options(name, extra));
      sessions.push(session);
      return session;
    },
    async cleanup() {
      await runAll(...sessions.map((s) => () => s.close()), () => supervisor.terminateAll("test clean-up"), t.cleanup);
    },
  };
}

/** Command lines of the running processes that mention `marker`. The marker is never put on the listing's own command line. */
function mentioning(marker: string): string[] {
  const script = "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }";
  const [cmd, args] = process.platform === "win32" ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]] : ["ps", ["-eo", "args"]];
  const out = execFileSync(cmd as string, args as string[], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  return out.split(/\r?\n/).filter((line) => line.includes(marker));
}

export const processesMentioning = mentioning;

/** Looks a bounded number of times for the processes mentioning `marker` to be gone; returns what is left. */
export async function survivors(marker: string): Promise<string[]> {
  let left: string[] = [];
  for (let attempt = 0; attempt < 10; attempt++) {
    left = mentioning(marker);
    if (left.length === 0) break;
    await sleep(300);
  }
  return left;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface Site {
  origin: string;
  port: number;
  /** "METHOD url" of every request, plus "UPGRADE url" for every WebSocket handshake. */
  requests: string[];
  connections(): number;
  /** For a test that answers something `handler` cannot, such as a WebSocket handshake. */
  server: Server;
  close(): Promise<void>;
}

export async function site(handler: (req: IncomingMessage, res: ServerResponse) => void = (_q, s) => s.end("x")): Promise<Site> {
  const requests: string[] = [];
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => { requests.push(`${req.method} ${req.url}`); handler(req, res); });
  server.on("connection", (s) => { connections++; sockets.add(s); s.once("close", () => sockets.delete(s)); });
  server.on("upgrade", (req, socket) => { requests.push(`UPGRADE ${req.url}`); socket.destroy(); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref(); // a clean-up that never gets this far does not keep the test process alive
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`, port, requests, server, connections: () => connections,
    close: () => new Promise((r) => { server.close(() => r()); for (const s of sockets) s.destroy(); }),
  };
}

/** Counts datagrams on a loopback UDP port, to see whether WebRTC gets out. */
export async function udpSink(): Promise<{ port: number; datagrams(): number; close(): void }> {
  const socket = createSocket("udp4");
  let datagrams = 0;
  socket.on("message", () => { datagrams++; });
  await new Promise<void>((r) => socket.bind(0, "127.0.0.1", r));
  socket.unref();
  return { port: (socket.address() as AddressInfo).port, datagrams: () => datagrams, close: () => socket.close() };
}

export function html(res: ServerResponse, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers });
  res.end(`<!doctype html><meta charset=utf-8>${body}`);
}
export function script(res: ServerResponse, body: string): void {
  res.writeHead(200, { "content-type": "text/javascript" });
  res.end(body);
}
