// Loaded INSIDE an agent's process, after network-guard.mts, when NEXUS gave the program its two pipes (see sandbox.ts).
// It is never imported by NEXUS.
//
// The guard refuses the program every TCP listener. This makes the ordinary ways of serving on 127.0.0.1, and of
// connecting to such a server, work all the same: listen() and connect() are turned into messages on descriptors 3
// (from NEXUS) and 4 (to NEXUS), and what a connection carries goes the same way (gateway.ts is the other end). Anything
// else asked of them is left to Node, and so to the guard.
//
// THIS IS NOT A BOUNDARY. Nothing here is trusted by NEXUS or by the guard: a program that removes it, or writes to the
// pipes itself, can ask only for what NEXUS would give it anyway, which is servers and connections of its own run.
import net from "node:net";

const LISTEN = 1, UNLISTEN = 2, CONNECT = 3, LISTENING = 4, REFUSED = 5, CONNECTED = 6, OPEN = 7, DATA = 8, END = 9, RESET = 10, CREDIT = 11;
const HEADER = 9;
/** The same numbers as in gateway.ts. */
const MAX_PAYLOAD = 16 * 1024;
const WINDOW = 64 * 1024;
/** How long a reader is given for what it has not read of a peer that has gone, while an answer to that peer waits. */
const UNREAD_MS = 5000;

const given = new URL(import.meta.url).searchParams.get("grant");
const grant = (given ? JSON.parse(Buffer.from(given, "base64url").toString("utf8")) : {}) as { connect?: number[]; deny?: number[] };
/** Ports that are not the run's own: left to Node and the guard. */
const elsewhere = new Set([...(grant.connect ?? []), ...(grant.deny ?? [])]);

type Done = (error?: Error | null) => void;
/* The parts of Node's own objects that are set or called here. */
type Internal = any; // eslint-disable-line

interface Stream {
  socket: Internal;
  /** Bytes that may still be sent before NEXUS has passed some on. */
  room: number;
  waiting: { data: Buffer; done: Done } | null;
  /** Bytes received that the reader has not yet made room for. */
  owed: number;
  ended: boolean;
  refed: boolean;
}

let input: net.Socket | null = null;
let output: net.Socket | null = null;
const streams = new Map<number, Stream>();
const servers = new Map<number, { server: Internal; refed: boolean; listening: number; port: number }>();
const asked = new Set<number>();
let nextServer = 1;
let nextStream = 1; // the program's connections are numbered oddly, NEXUS's evenly

const broken = (): Error => Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" });

function error(code: string, call: string, port: number): Error {
  const said = code === "EADDRINUSE" ? "address already in use" : code === "ECONNREFUSED" ? "connection refused" : code === "EMFILE" ? "too many open" : "permission denied";
  return Object.assign(new Error(`${call} ${code}: ${said} 127.0.0.1:${port}`), { code, syscall: call, address: "127.0.0.1", port });
}

function send(type: number, id: number, payload?: Uint8Array): void {
  const out = Buffer.allocUnsafe(HEADER + (payload?.length ?? 0));
  out.writeUInt32LE(payload?.length ?? 0, 0);
  out.writeUInt8(type, 4);
  out.writeUInt32LE(id, 5);
  if (payload) out.set(payload, HEADER);
  output!.write(out);
}
const number = (value: number, bytes: 2 | 4): Buffer => {
  const out = Buffer.alloc(bytes);
  if (bytes === 2) out.writeUInt16LE(value);
  else out.writeUInt32LE(value);
  return out;
};

/** The program stays running while it serves, connects or is connected, as it would with sockets of its own. */
function hold(): void {
  if (!input) return;
  const held = asked.size > 0 || [...servers.values()].some((s) => s.refed) || [...streams.values()].some((s) => s.refed);
  if (held) input.ref();
  else input.unref();
}

/** Opens the pipes on first use. Throws when NEXUS gave none. */
function channel(): void {
  if (input) return;
  const from = new net.Socket({ fd: 3, readable: true, writable: false });
  output = new net.Socket({ fd: 4, readable: false, writable: true });
  input = from;
  output.unref(); // what is being written keeps the program running by itself
  output.on("error", () => undefined);
  let held: Buffer = Buffer.alloc(0);
  from.on("data", (chunk: Buffer) => {
    held = held.length ? Buffer.concat([held, chunk]) : chunk;
    while (held.length >= HEADER) {
      const length = held.readUInt32LE(0);
      if (held.length < HEADER + length) break;
      const type = held.readUInt8(4), id = held.readUInt32LE(5), payload = Buffer.from(held.subarray(HEADER, HEADER + length));
      held = held.subarray(HEADER + length);
      take(type, id, payload);
    }
    hold();
  });
  // NEXUS has closed its end: every connection is over.
  const gone = (): void => { for (const stream of [...streams.values()]) stream.socket.destroy(); };
  from.on("error", gone);
  from.on("end", gone);
}

function take(type: number, id: number, payload: Buffer): void {
  if (type === LISTENING) return listening(id, payload.readUInt16LE(0));
  if (type === OPEN) return opened(id, payload.readUInt32LE(0));
  if (type === REFUSED) return refused(id, payload.toString("ascii"));
  const stream = streams.get(id);
  if (!stream) return;
  const socket = stream.socket;
  if (type === CONNECTED) {
    asked.delete(-id);
    socket.connecting = false;
    socket.emit("connect");
    socket.emit("ready");
  } else if (type === DATA) {
    socket._unrefTimer();
    if (socket.push(payload)) send(CREDIT, id, number(payload.length, 4));
    else stream.owed += payload.length;
  } else if (type === END) {
    stream.ended = true;
    socket.push(null);
  } else if (type === RESET) {
    streams.delete(id);
    if (stream.ended) leave(stream);
    else socket.destroy();
  } else if (type === CREDIT) {
    stream.room += payload.readUInt32LE(0);
    pump(id, stream);
  }
}

/**
 * The peer has gone, after saying it would send no more. Nothing written can reach it, so the connection ends here; but
 * the reader may still have bytes to take, and they are not thrown away while it takes them.
 */
function leave(stream: Stream): void {
  const socket = stream.socket;
  const over = (): void => { socket.destroy(); };
  if (!socket.readableLength) return void setImmediate(over); // after the end has been told
  socket.once("end", over);
  if (stream.waiting) setTimeout(over, UNREAD_MS).unref();
}

function pump(id: number, stream: Stream): void {
  const waiting = stream.waiting;
  if (!waiting) return;
  while (waiting.data.length && stream.room > 0) {
    const size = Math.min(waiting.data.length, MAX_PAYLOAD, stream.room);
    send(DATA, id, waiting.data.subarray(0, size));
    waiting.data = waiting.data.subarray(size);
    stream.room -= size;
  }
  if (!waiting.data.length) {
    stream.waiting = null;
    waiting.done();
  }
}

/** Makes a socket with no handle of its own carry its bytes over stream `id`. */
function carry(socket: Internal, id: number, local: number, remote: number): void {
  const stream: Stream = { socket, room: WINDOW, waiting: null, owed: 0, ended: false, refed: true };
  streams.set(id, stream);
  const address = (port: number) => ({ address: "127.0.0.1", family: "IPv4", port });
  socket._getpeername = () => (socket.connecting ? {} : address(remote));
  socket._getsockname = () => address(local);
  const connected = (then: () => void, fail: Done): void => {
    if (!socket.connecting) return then();
    const closed = (): void => fail(Object.assign(new Error("the connection was closed before it was made"), { code: "ERR_SOCKET_CLOSED" }));
    socket.once("close", closed);
    socket.once("connect", () => { socket.off("close", closed); then(); });
  };
  // What was written while corked goes out together, as it would on a connection of the system's.
  socket._writev = (chunks: Array<{ chunk: Buffer | string; encoding: BufferEncoding }>, done: Done) =>
    socket._write(Buffer.concat(chunks.map((c) => (typeof c.chunk === "string" ? Buffer.from(c.chunk, c.encoding) : c.chunk))), "buffer", done);
  socket._write = (chunk: Buffer | string, encoding: BufferEncoding, done: Done) => connected(() => {
    if (!streams.has(id)) return done(broken());
    socket._unrefTimer();
    stream.waiting = { data: typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk, done };
    pump(id, stream);
  }, done);
  socket._final = (done: Done) => connected(() => {
    if (streams.has(id)) send(END, id);
    done();
  }, done);
  socket._read = () => {
    if (stream.owed && streams.has(id)) send(CREDIT, id, number(stream.owed, 4));
    stream.owed = 0;
  };
  socket.ref = () => { stream.refed = true; hold(); return socket; };
  socket.unref = () => { stream.refed = false; hold(); return socket; };
  socket._destroy = (reason: Error | null, done: Done) => {
    const waiting = stream.waiting; // no room will come for it now
    stream.waiting = null;
    if (streams.delete(id)) send(RESET, id);
    asked.delete(-id);
    stream.refed = false;
    hold();
    // Node's own: the timers, the close event and the server's count of connections.
    (net.Socket.prototype as Internal)._destroy.call(socket, reason, done);
    waiting?.done(broken()); // the socket is destroyed, so this tells the writer and raises no error event
  };
  hold();
}

function opened(id: number, serverId: number): void {
  const entry = servers.get(serverId);
  const server = entry?.server;
  if (!entry || (server.maxConnections && server._connections >= server.maxConnections)) return send(RESET, id);
  const socket = new net.Socket({ allowHalfOpen: server.allowHalfOpen }) as Internal;
  carry(socket, id, entry.port, 0);
  socket.server = server;
  socket._server = server;
  server._connections++;
  server.emit("connection", socket);
}

function refused(id: number, code: string): void {
  const stream = streams.get(id);
  if (stream) {
    asked.delete(-id);
    streams.delete(id);
    stream.refed = false;
    const port = stream.socket._getpeername().port ?? stream.socket.nexusPort;
    stream.socket.destroy(error(code, "connect", port));
    return;
  }
  const entry = servers.get(id);
  if (!entry || !asked.delete(id)) return;
  servers.delete(id);
  if (entry.server._listeningId === entry.listening) entry.server.emit("error", error(code, "listen", entry.port));
}

// ---- servers ----------------------------------------------------------------------------------------------------------

const listen = net.Server.prototype.listen as Internal;
const normalize = (net as Internal)._normalizeArgs as (args: unknown[]) => [Internal, ((...a: unknown[]) => void) | null];
const own = (host: unknown): boolean => host === "127.0.0.1" || host === "localhost";
const portOf = (port: unknown): number | null => {
  const value = typeof port === "number" || (typeof port === "string" && port.trim() !== "") ? Number(port) : port === undefined || port === null ? 0 : NaN;
  return Number.isInteger(value) && value >= 0 && value <= 65_535 ? value : null;
};

function listening(serverId: number, port: number): void {
  asked.delete(serverId);
  const entry = servers.get(serverId);
  if (!entry || entry.server._listeningId !== entry.listening) return; // closed while it was being asked for
  entry.port = port;
  const server = entry.server;
  // What a server needs of the thing it listens on.
  server._handle = {
    ref: () => { entry.refed = true; hold(); },
    unref: () => { entry.refed = false; hold(); },
    hasRef: () => entry.refed,
    getsockname: (out: Internal) => { Object.assign(out, { address: "127.0.0.1", family: "IPv4", port }); return 0; },
    close: (done?: () => void) => {
      if (servers.delete(serverId)) send(UNLISTEN, serverId);
      hold();
      if (done) process.nextTick(done);
    },
  };
  server.emit("listening");
}

(net.Server.prototype as Internal).listen = function (this: Internal, ...args: unknown[]): unknown {
  const [options, callback] = normalize(args);
  const port = portOf(options.port);
  // A TLS server needs a TCP handle under each connection, which there is not: it stays refused.
  if (this._handle || this._sharedCreds !== undefined || options.path || options.handle || options._handle || options.fd !== undefined || !own(options.host) || port === null) {
    return listen.apply(this, args);
  }
  const serverId = nextServer++;
  const listeningId = ++this._listeningId;
  if (callback !== null) this.once("listening", callback);
  const entry = { server: this, refed: !this._unref, listening: listeningId, port };
  try {
    channel();
  } catch {
    process.nextTick(() => this.emit("error", error("EACCES", "listen", port)));
    return this;
  }
  // Until NEXUS has answered there is no handle: a close() in between is answered as Node answers it.
  const close = this.close;
  this.close = (done?: Done) => {
    this.close = close;
    if (!this._handle && servers.delete(serverId)) {
      asked.delete(serverId);
      send(UNLISTEN, serverId);
      hold();
    }
    return close.call(this, done);
  };
  if (options.signal) {
    const abort = (): void => { this.close(); };
    if (options.signal.aborted) process.nextTick(abort);
    else options.signal.addEventListener("abort", abort, { once: true });
  }
  servers.set(serverId, entry);
  asked.add(serverId);
  send(LISTEN, serverId, number(port, 2));
  hold();
  return this;
};

// ---- connections ------------------------------------------------------------------------------------------------------

const connect = net.Socket.prototype.connect as Internal;

(net.Socket.prototype as Internal).connect = function (this: Internal, ...args: unknown[]): unknown {
  const [options, callback] = (Array.isArray(args[0]) ? args[0] : normalize(args)) as [Internal, (() => void) | null];
  const port = portOf(options.port);
  const host = options.host || "localhost";
  if (this._handle || this._tlsOptions !== undefined || options.path || options.lookup || options.localAddress || options.localPort || !own(host) || !port || elsewhere.has(port)) {
    return connect.apply(this, args);
  }
  try {
    channel();
  } catch {
    return connect.apply(this, args);
  }
  if (this.destroyed) this._undestroy();
  const id = nextStream;
  nextStream += 2;
  this.connecting = true;
  this.nexusPort = port;
  if (callback !== null) this.once("connect", callback);
  asked.add(-id);
  carry(this, id, 0, port);
  send(CONNECT, id, number(port, 2));
  return this;
};
