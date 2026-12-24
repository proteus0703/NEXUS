/**
 * The gate: the only proxy a NEXUS browser is given, with nothing allowed to go past it. Request interception (network.ts)
 * sees what pages ask for; the gate sees what the BROWSER PROCESS connects to, whatever inside it decided to connect:
 * WebSockets, preconnects, speculative loads, workers, WebRTC over TCP, and requests of the browser itself.
 *
 * It listens on 127.0.0.1 only and connects to loopback only, and there only to the origins allowed at that moment. It is
 * the one module besides the control server that may use node:http (test/boundaries.test.ts).
 *
 * Only plain http (and ws) is carried. An https origin would need a raw tunnel, which is not built: it is refused.
 */
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { originAllowed } from "./policy.ts";

/** A connection, as node:http hands it over. */
type Duplex = IncomingMessage["socket"];

export interface Gate {
  port: number;
  close(): Promise<void>;
}

/** Where a request may go: always an address of this computer, never a name the system resolves. */
interface Target { address: "127.0.0.1" | "::1"; port: number; host: string }

const LOOPBACK: Record<string, Target["address"]> = { "127.0.0.1": "127.0.0.1", localhost: "127.0.0.1", "[::1]": "::1" };
/** Headers that concern one connection only, and so are not passed on. */
const HOP_BY_HOP = /^(connection|keep-alive|proxy-connection|proxy-authorization|proxy-authenticate|te|trailer|upgrade)$/i;

function target(url: string, allowed: readonly string[]): (Target & { path: string }) | null {
  let parsed: URL;
  try { parsed = new URL(url); }
  catch { return null; }
  const address = LOOPBACK[parsed.hostname];
  if (parsed.protocol !== "http:" || address === undefined || parsed.username !== "" || !originAllowed(parsed.href, allowed)) return null;
  return { address, port: Number(parsed.port || 80), host: parsed.host, path: parsed.pathname + parsed.search };
}

function headerPairs(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) if (!HOP_BY_HOP.test(raw[i]!)) out.push(raw[i]!, raw[i + 1]!);
  return out;
}

const head = (res: IncomingMessage, raw: readonly string[]): string => {
  let out = `HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\n`;
  for (let i = 0; i < raw.length; i += 2) out += `${raw[i]}: ${raw[i + 1]}\r\n`;
  return out + "\r\n";
};

/**
 * `allowedOrigins` is read at every request, and `confirm`, when given, is asked about the port before anything is
 * connected to it. `refused` hears of everything that was turned away.
 */
export async function openGate(allowedOrigins: () => readonly string[], refused: (method: string, url: string) => void = () => undefined,
  confirm?: (port: number) => Promise<boolean>): Promise<Gate> {
  const sockets = new Set<Duplex>();
  const track = <T extends Duplex>(socket: T): T => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    return socket;
  };

  const forward = (req: IncomingMessage, res: ServerResponse, to: Target, path: string): void => {
    const headers = headerPairs(req.rawHeaders).filter((_, i, all) => all[i - (i % 2)]!.toLowerCase() !== "host");
    const upstream = request({ host: to.address, port: to.port, method: req.method, path, headers: ["Host", to.host, ...headers], agent: false }, (answer) => {
      answer.on("error", () => res.destroy());
      try { res.writeHead(answer.statusCode!, answer.statusMessage, headerPairs(answer.rawHeaders)); }
      catch { return void res.destroy(); } // the server said something that cannot be said on: this request only fails
      res.flushHeaders(); // an event stream says nothing for a while
      answer.pipe(res);
    });
    upstream.on("socket", track);
    upstream.on("error", () => res.destroy());
    // Nothing asked to switch protocols: a server that does so all the same has not answered.
    upstream.on("upgrade", (_answer, server) => { server.destroy(); res.destroy(); });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  };

  const upgrade = (req: IncomingMessage, socket: Duplex, early: Buffer, to: Target, path: string): void => {
    const upstream = request({ host: to.address, port: to.port, method: req.method, path, agent: false,
      headers: ["Host", to.host, "Connection", "Upgrade", "Upgrade", String(req.headers.upgrade), ...headerPairs(req.rawHeaders).filter((_, i, all) => all[i - (i % 2)]!.toLowerCase() !== "host")] });
    upstream.on("socket", track);
    upstream.on("error", () => socket.destroy());
    upstream.on("upgrade", (answer, server, first) => {
      track(server);
      socket.write(head(answer, answer.rawHeaders));
      if (first.length) socket.write(first);
      if (early.length) server.write(early);
      server.pipe(socket).pipe(server);
      server.on("close", () => socket.destroy());
      socket.on("close", () => server.destroy());
    });
    upstream.on("response", (answer) => { // it did not agree to upgrade
      socket.end(head(answer, ["Connection", "close"]));
      answer.destroy();
    });
    upstream.end();
  };

  // Servers are written by agents, and any program here can reach this port: what node:http refuses to pass on must end
  // that connection, never NEXUS.
  const guarded = (socket: Duplex, pass: () => void): void => {
    try { pass(); }
    catch { socket.destroy(); }
  };

  /** Passes a request on once its port is confirmed; otherwise refuses it. */
  const confirmed = (port: number, socket: Duplex, pass: () => void, refuse: () => void): void => {
    if (!confirm) return guarded(socket, pass);
    void confirm(port).catch(() => false).then((mine) => {
      if (socket.destroyed) return;
      guarded(socket, mine ? pass : refuse);
    });
  };

  // What is said inside a tunnel is read by a second parser, and goes where the tunnel was opened to and nowhere else.
  const tunnelled = new WeakMap<Duplex, Target>();
  const inside = createServer((req, res) => {
    const to = tunnelled.get(req.socket);
    if (!to || !req.url?.startsWith("/")) return void req.socket.destroy();
    confirmed(to.port, req.socket, () => forward(req, res, to, req.url!), () => { refused(req.method ?? "GET", req.url!); req.socket.destroy(); });
  });
  inside.on("upgrade", (req, plain, early) => {
    const socket = plain as Duplex;
    const to = tunnelled.get(socket);
    if (!to || !req.url?.startsWith("/")) return void socket.destroy();
    confirmed(to.port, socket, () => upgrade(req, socket, early, to, req.url!), () => { refused(req.method ?? "GET", req.url!); socket.destroy(); });
  });
  inside.on("clientError", (_e, socket) => socket.destroy());

  const proxy = createServer((req, res) => {
    const to = target(req.url ?? "", allowedOrigins());
    if (!to) {
      refused(req.method ?? "GET", req.url ?? "");
      return void req.socket.destroy(); // no answer at all: the browser reports a failed load
    }
    confirmed(to.port, req.socket, () => forward(req, res, to, to.path), () => { refused(req.method ?? "GET", req.url ?? ""); req.socket.destroy(); });
  });
  proxy.on("connection", track);
  proxy.on("upgrade", (req, socket) => {
    refused(req.method ?? "GET", req.url ?? "");
    socket.destroy();
  });
  proxy.on("connect", (req, plain, early: Buffer) => {
    const socket = plain as Duplex;
    const authority = req.url ?? "";
    const to = /^[^/\\?#@]+:\d+$/.test(authority) ? target(`http://${authority}/`, allowedOrigins()) : null;
    const turnAway = (): void => {
      refused("CONNECT", authority);
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    };
    if (!to) return turnAway();
    confirmed(to.port, socket, () => {
      tunnelled.set(socket, to);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (early.length) socket.unshift(early);
      inside.emit("connection", socket);
    }, turnAway);
  });

  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => { proxy.off("error", reject); resolve(); });
  });
  const address = proxy.address();
  if (address === null || typeof address === "string") throw new Error("the gate has no port");
  proxy.unref(); // the gate never keeps NEXUS running by itself

  let closing: Promise<void> | null = null;
  return {
    port: address.port,
    close: () => (closing ??= new Promise<void>((resolve) => {
      proxy.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    })),
  };
}
