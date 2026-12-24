// Loaded INSIDE an agent's process, after sandbox-guard.mts and before anything else runs there (see sandbox.ts). It is
// never imported by NEXUS.
//
// Default-deny network for agent programs. Node's permission model does not restrict the network, so the lowest layer a
// script can reach is patched: the native socket handles every client and server interface of Node is built on (net, tls,
// http, https, http2, fetch and WebSocket go through TCP and pipe handles; dgram through UDP handles; dns through the
// resolver channel and lookup). A program may listen on 127.0.0.1 (never on a denied port) and connect to 127.0.0.1 ports
// it is itself listening on or was explicitly granted. Everything else reports EACCES. A program that was given the
// gateway's pipes (grant.gateway, see gateway.ts) may not listen on TCP at all: nothing here then depends on which
// program holds a port. What it serves and reaches goes over the pipes (gateway-client.mts, loaded after this).
//
// This is APPLICATION enforcement inside the program's own JavaScript realm, not an operating-system boundary: native code,
// a flaw in Node or V8, or a way to reach a socket that does not pass through these handles would not be stopped by it.
// Nothing that runs later may be trusted, so every function used after start-up is captured here first.
import dgram from "node:dgram";
import dns from "node:dns";
import moduleApi from "node:module";
import net from "node:net";

const apply = Reflect.apply;
const create = Object.create;
const define = Object.defineProperty;
const later = process.nextTick;
const isIP = net.isIP;
const addTo = WeakSet.prototype.add;
const isIn = WeakSet.prototype.has;
const Refusal = Error;
const Rejected = Promise.reject;
const PromiseClass = Promise;
/** What libuv calls "permission denied"; returned as the result of the native call, so it surfaces as an ordinary EACCES. */
const DENIED = process.platform === "win32" ? -4092 : -13;

const given = new URL(import.meta.url).searchParams.get("grant");
const grant = (given ? JSON.parse(Buffer.from(given, "base64url").toString("utf8")) : {}) as { connect?: number[]; deny?: number[]; gateway?: boolean };
const carried = grant.gateway === true;
const table = (ports: number[] | undefined): Record<number, boolean> => {
  const out = create(null) as Record<number, boolean>;
  for (const port of ports ?? []) out[port] = true;
  return out;
};
const granted = table(grant.connect);
const denied = table(grant.deny);

const lock = (object: object, key: string, value: unknown): void => {
  define(object, key, { value, writable: false, configurable: false, enumerable: true });
};
const refuseAll = (proto: object, names: string[]): void => {
  for (const name of names) lock(proto, name, () => DENIED);
};
const refusal = (what: string): Error => {
  const error = new Refusal(`${what} is not available to agent processes`) as Error & { code: string };
  error.code = "EACCES";
  return error;
};
type Native = (...args: unknown[]) => number;
type Handle = { constructor: { prototype: Record<string, Native> } };

// TCP. The handle class is reached through a socket that never connects: its name lookup is never answered.
{
  const probe = new net.Socket();
  probe.on("error", () => undefined);
  probe.connect({ host: "unused", port: 1, lookup: () => undefined });
  const tcp = (probe as unknown as { _handle: Handle })._handle.constructor.prototype;
  probe.destroy();

  const bind = tcp.bind!, listen = tcp.listen!, connect = tcp.connect!, nameOf = tcp.getsockname!;
  // The system keeps the low 16 bits of what it is given: a larger number would name a port that was not checked.
  const isPort = (port: unknown): boolean => typeof port === "number" && (port & 0xffff) === port;
  const bound = new WeakSet<object>();
  /** The handles that have listened, newest first. A linked list of bare objects: nothing on a prototype can intercept it. */
  type Node = { handle: object; next: Node | null };
  let listeners: Node | null = null;
  /** Asked of the system each time, so a closed server's port is no longer the program's own. */
  const listensOn = (port: number): boolean => {
    for (let node = listeners; node !== null; node = node.next) {
      const name = create(null) as { port?: number };
      if (apply(nameOf, node.handle, [name]) === 0 && name.port === port) return true;
    }
    return false;
  };

  lock(tcp, "bind", function (this: object, address: unknown, port: unknown, flags: unknown): number {
    if (carried || address !== "127.0.0.1" || !isPort(port) || denied[port as number] === true) return DENIED;
    const error = apply(bind, this, [address, port, typeof flags === "number" ? flags : 0]);
    if (!error) apply(addTo, bound, [this]);
    return error;
  });
  // libuv would bind an unbound handle to every interface, so only a handle bound above may listen.
  lock(tcp, "listen", function (this: object, backlog: unknown): number {
    if (!apply(isIn, bound, [this])) return DENIED;
    const error = apply(listen, this, [backlog]);
    if (!error) listeners = { __proto__: null, handle: this, next: listeners } as unknown as Node;
    return error;
  });
  lock(tcp, "connect", function (this: object, request: unknown, address: unknown, port: unknown): number {
    if (address !== "127.0.0.1" || !isPort(port) || denied[port as number] === true) return DENIED;
    if (granted[port as number] !== true && !listensOn(port as number)) return DENIED;
    return apply(connect, this, [request, address, port]);
  });
  refuseAll(tcp, ["bind6", "connect6", "open"]);
}

// Named pipes (and Unix sockets) reach other local services: none may be connected to or offered. `open` stays, for stdio.
// This does not reach file-system calls: fs.realpath and require can still open a pipe and close it again, moving no data.
{
  const probe = new net.Socket();
  probe.on("error", () => undefined);
  probe.connect({ path: `\\\\.\\pipe\\nexus-guard-no-such-pipe-${process.pid}` });
  const pipe = (probe as unknown as { _handle: Handle })._handle.constructor.prototype;
  probe.destroy();
  refuseAll(pipe, ["bind", "listen"]);
  // libuv never fails a pipe connection at once, and Node's callers rely on that: the refusal arrives as an event would.
  lock(pipe, "connect", function (this: object, request: { oncomplete: (...args: unknown[]) => void }): number {
    later(() => { request.oncomplete(DENIED, this, request, false, false); });
    return 0;
  });
}

// Datagrams: none at all.
{
  const probe = dgram.createSocket("udp4") as unknown as Record<symbol, { handle?: Handle } | undefined> & { close(): void };
  const state = Object.getOwnPropertySymbols(probe).map((key) => probe[key]).find((value) => value?.handle);
  const udp = state!.handle!.constructor.prototype;
  probe.close();
  refuseAll(udp, ["open", "bind", "bind6", "connect", "connect6", "send", "send6"]);
}

// Name resolution: a query carries data off the computer even when no connection follows.
{
  const channel = (new dns.Resolver() as unknown as { _handle: Handle })._handle.constructor.prototype;
  refuseAll(channel, Object.getOwnPropertyNames(channel).filter((name) => name.startsWith("query") || name === "getHostByAddr"));

  /** Only what is answered without asking anyone: an address written out, or the loopback name. */
  const local = (host: unknown): boolean => !host || host === "localhost" || (typeof host === "string" && isIP(host) !== 0);
  type Callback = (error: Error) => void;
  const lookup = dns.lookup as unknown as Native;
  lock(dns, "lookup", function (host: unknown, options: unknown, callback: unknown): unknown {
    const done = typeof options === "function" ? options : callback;
    if (local(host)) return apply(lookup, undefined, [host, typeof options === "function" ? {} : options, done]);
    later(done as Callback, refusal("name lookup"));
    return {};
  });
  lock(dns, "lookupService", (_address: unknown, _port: unknown, callback: Callback) => { later(callback, refusal("name lookup")); return {}; });

  const promised = dns.promises.lookup as unknown as (...args: unknown[]) => Promise<unknown>;
  const rejected = (): Promise<never> => apply(Rejected, PromiseClass, [refusal("name lookup")]) as Promise<never>;
  lock(dns.promises, "lookup", (host: unknown, options: unknown) => (local(host) ? apply(promised, undefined, [host, options]) : rejected()));
  lock(dns.promises, "lookupService", rejected);
}

// Make named imports of these modules see the replacements too.
moduleApi.syncBuiltinESMExports();
