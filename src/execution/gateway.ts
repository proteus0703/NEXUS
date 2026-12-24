/**
 * How a run's programs serve and reach each other, and how this computer reaches a run's development server, without a
 * single TCP socket in any program (NEXUS-08).
 *
 * A program's `listen` and `connect` on 127.0.0.1 are turned, inside the program (network-guard.mts), into frames on two
 * pipes NEXUS gave it. NEXUS keeps the run's table of ports. For a development server it listens on 127.0.0.1 itself and
 * carries each connection's bytes over the pipe: the port a browser is given is NEXUS's own from the server's start until
 * the run ends, so there is nothing to find out about who else might have it. A connection a program asks for goes to a
 * server of the SAME run or nowhere. Nothing here reads what is carried.
 *
 * Everything that comes from a program is hostile input. Each connection has a window in each direction, the number of
 * connections, servers and ports is limited, and so are what may wait to be written to a program and how much it may send
 * that NEXUS has no use for. What breaks the rules closes the program's channel. A program that talks without pause is
 * held now and then, so that NEXUS's other work, the halt included, keeps having its turns.
 */
import { randomInt } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { inTurns, type PipeReader, type PipeWriter } from "./process.ts";

/** A frame: 4 bytes of payload length, 1 of type, 4 of the connection's or server's number, then the payload. */
export const FRAME = { listen: 1, unlisten: 2, connect: 3, listening: 4, refused: 5, connected: 6, open: 7, data: 8, end: 9, reset: 10, credit: 11 } as const;
export const HEADER_BYTES = 9;
export const MAX_PAYLOAD = 16 * 1024;
/** How many bytes of one connection may be on their way in one direction. network-guard.mts holds the same number. */
export const WINDOW_BYTES = 64 * 1024;

export interface GatewayLimits {
  /** Servers one program may have listening at once. */
  servers: number;
  /** Connections of one program at once. */
  streams: number;
  /** Ports of this computer one run may hold. */
  ports: number;
  /** What may wait to be written to one program before it is taken not to read. */
  queueBytes: number;
  /**
   * Messages of one program that NEXUS has no use for and ignores. Some are to be expected, sent before the program heard
   * that a connection had ended. This many may come at once, and this many more each second.
   */
  unused: number;
  unusedPerSecond: number;
}
export const GATEWAY_LIMITS: Readonly<GatewayLimits> = Object.freeze({
  servers: 16, streams: 64, ports: 16, queueBytes: 8 * 1024 * 1024, unused: 2 * WINDOW_BYTES, unusedPerSecond: 10_000,
});
/** How much of one program's talk is taken before NEXUS's other work has a turn. */
const FRAMES_PER_TURN = 256;
/** A development server is given no port below this: the system's own services listen there. */
const FIRST_SERVER_PORT = 1024;

/** How long a connection that is being closed is given to take what is still to be delivered. */
const LINGER_MS = 5000;
const EMPTY = Buffer.alloc(0);

export function frame(type: number, id: number, payload: Buffer = EMPTY): Buffer {
  const out = Buffer.allocUnsafe(HEADER_BYTES + payload.length);
  out.writeUInt32LE(payload.length, 0);
  out.writeUInt8(type, 4);
  out.writeUInt32LE(id, 5);
  payload.copy(out, HEADER_BYTES);
  return out;
}

/** A piece of this size or more costs little beyond its bytes, and is handed on as it is. */
const GATHERED_BELOW = 1024;

/**
 * Writes to one destination so that what waits costs NEXUS memory by its bytes and not by how many messages it was: small
 * pieces that come while another is on its way are gathered into one.
 */
class Outbox {
  #to: Pick<PipeWriter, "write" | "writableLength">;
  #taken: (bytes: number) => void;
  #gathered: Buffer = EMPTY;
  #length = 0;

  constructor(to: Pick<PipeWriter, "write" | "writableLength">, taken: (bytes: number) => void = () => undefined) {
    this.#to = to;
    this.#taken = taken;
  }

  /** Everything not yet taken by the destination. */
  get waiting(): number { return (this.#to.writableLength ?? 0) + this.#length; }

  write(data: Buffer): void {
    if (data.length >= GATHERED_BELOW || (!this.#length && !this.#to.writableLength)) {
      this.flush(); // what was gathered came first
      return this.#hand(data);
    }
    if (this.#length + data.length > this.#gathered.length) {
      const larger = Buffer.allocUnsafe(Math.max(4096, 2 * this.#gathered.length, this.#length + data.length));
      this.#gathered.copy(larger, 0, 0, this.#length);
      this.#gathered = larger;
    }
    data.copy(this.#gathered, this.#length);
    this.#length += data.length;
  }

  /** Hands over what has been gathered. To be called before the destination is ended. */
  flush(): void {
    if (!this.#length) return;
    const data = this.#gathered.subarray(0, this.#length);
    this.discard();
    this.#hand(data);
  }

  discard(): void {
    this.#gathered = EMPTY;
    this.#length = 0;
  }

  #hand(data: Buffer): void {
    this.#to.write(data, (error) => {
      if (error) return;
      this.#taken(data.length);
      this.flush();
    });
  }
}

/** What a connection is joined to on the other side. */
interface Peer {
  /** Bytes from the program. `release` is to be called on its channel once they have been passed on. */
  data(chunk: Buffer): void;
  /** The program has taken this much of what was sent to it. */
  took(bytes: number): void;
  /** The program will send no more. */
  end(): void;
  /** The connection is over. `orderly`: after the program had said it would send no more, so nothing is thrown away. */
  reset(orderly: boolean): void;
  /** The program has ended. What it had handed over is still delivered. */
  gone(): void;
}

interface Stream {
  peer: Peer;
  /** Bytes the program may still send before some have been passed on. */
  allowance: number;
  /** Bytes sent to the program that it has not said it took. */
  outstanding: number;
  /** The program has said it will send no more, and NEXUS has said so to the program. */
  ended: boolean;
  told: boolean;
}

/** The other side is over and done with: what the program still sends is taken and dropped. */
const deadPeer = (release: (bytes: number) => void): Peer => ({
  data: (chunk) => release(chunk.length), took: () => undefined, end: () => undefined, reset: () => undefined, gone: () => undefined,
});

export interface ChannelStats { connections: number; relayedBytes: number }

export interface ProgramPipes { toProgram: PipeWriter; fromProgram: PipeReader }

/** One program's end of the run's gateway. */
export class ProgramChannel {
  readonly kind: "command" | "server";
  #gateway: RunGateway;
  #limits: GatewayLimits;
  #to: Outbox;
  #from: PipeReader;
  /** Messages received that are still to be worked through, in a later turn. */
  #behind = false;
  /** How many more messages of no use may come now, and when that was counted. */
  #spare: number;
  #spareAt = performance.now();
  #broken: (why: string) => void;
  #streams = new Map<number, Stream>();
  /** The program's servers: the number it gave each, and the port, or null while one is being opened. */
  #servers = new Map<number, number | null>();
  #held: Buffer = EMPTY;
  #closed = false;
  #next = 2; // NEXUS numbers the connections it opens evenly, the program its own oddly
  /** The program's numbers only go up: what is still under way for an old connection can then never count for a new one. */
  #asked = 0;
  #stats: ChannelStats = { connections: 0, relayedBytes: 0 };

  constructor(gateway: RunGateway, limits: GatewayLimits, pipes: ProgramPipes, kind: "command" | "server", broken: (why: string) => void) {
    this.#gateway = gateway;
    this.#limits = limits;
    this.#to = new Outbox(pipes.toProgram);
    this.#from = pipes.fromProgram;
    this.#spare = limits.unused;
    this.#broken = broken;
    this.kind = kind;
    pipes.fromProgram.on("data", inTurns(pipes.fromProgram, (chunk: Buffer) => this.#receive(chunk)));
    pipes.fromProgram.on("error", () => this.close());
    pipes.toProgram.on("error", () => this.close());
  }

  get closed(): boolean { return this.#closed; }
  get stats(): ChannelStats { return { ...this.#stats }; }
  get full(): boolean { return this.#streams.size >= this.#limits.streams; }

  /** Whether the program has a server on this port that NEXUS listens for. */
  serving(port: number): boolean { return !this.#closed && this.#gateway.holds(this, port); }

  /** The same, waiting a little for a server that has been asked for and is not yet there. */
  async servingSoon(port: number, ms = 1000): Promise<boolean> {
    for (const until = Date.now() + ms; !this.serving(port) && !this.#closed && Date.now() < until;) {
      await new Promise((resolve) => { setTimeout(resolve, 10).unref(); });
    }
    return this.serving(port);
  }

  /** The program has ended, or is no longer to be served: its servers are gone and its connections are over. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#held = EMPTY;
    this.#to.discard();
    for (const [id, port] of this.#servers) if (port !== null) this.#gateway.unlisten(this, id, port);
    this.#servers.clear();
    const streams = [...this.#streams.values()];
    this.#streams.clear();
    for (const stream of streams) stream.peer.gone();
    this.#gateway.detach(this);
  }

  #break(why: string): void {
    if (this.#closed) return;
    this.close();
    this.#broken(why);
  }

  #send(type: number, id: number, payload?: Buffer): void {
    if (this.#closed) return;
    this.#to.write(frame(type, id, payload));
    if (this.#to.waiting > this.#limits.queueBytes) this.#break("it does not read what NEXUS sends it");
  }

  #refused(id: number, code: string): void { this.#send(FRAME.refused, id, Buffer.from(code, "ascii")); }

  /** A message NEXUS has no use for. A program that keeps sending them is ended. */
  #unused(): void {
    if (this.#closed) return;
    const now = performance.now();
    this.#spare = Math.min(this.#limits.unused, this.#spare + (now - this.#spareAt) * this.#limits.unusedPerSecond / 1000) - 1;
    this.#spareAt = now;
    if (this.#spare < 0) this.#break("too many messages NEXUS had no use for");
  }

  // What the other side of a connection asks of this one.

  /** A new connection to one of this program's servers. */
  accept(server: number, peer: (id: number) => Peer): number | null {
    if (this.#closed || this.full) return null;
    const id = this.#next;
    this.#next += 2;
    this.#stats.connections++;
    this.#open(id, peer(id));
    const number = Buffer.alloc(4);
    number.writeUInt32LE(server);
    this.#send(FRAME.open, id, number);
    return id;
  }

  #open(id: number, peer: Peer): void {
    this.#streams.set(id, { peer, allowance: WINDOW_BYTES, outstanding: 0, ended: false, told: false });
  }

  /** How much may be sent to the program now. */
  room(id: number): number {
    const stream = this.#streams.get(id);
    return stream ? WINDOW_BYTES - stream.outstanding : 0;
  }

  deliver(id: number, chunk: Buffer): void {
    const stream = this.#streams.get(id);
    if (!stream) return;
    stream.outstanding += chunk.length;
    this.#stats.relayedBytes += chunk.length;
    this.#send(FRAME.data, id, chunk);
  }

  release(id: number, bytes: number): void {
    const stream = this.#streams.get(id);
    if (!stream || bytes === 0) return;
    stream.allowance += bytes;
    const count = Buffer.alloc(4);
    count.writeUInt32LE(bytes);
    this.#send(FRAME.credit, id, count);
  }

  /** The other side will send no more. */
  finish(id: number): void {
    const stream = this.#streams.get(id);
    if (!stream || stream.told) return;
    stream.told = true;
    if (stream.ended) this.#streams.delete(id);
    this.#send(FRAME.end, id);
  }

  drop(id: number): void {
    if (this.#streams.delete(id)) this.#send(FRAME.reset, id);
  }

  /** The other side has closed in good order: nothing more will come, and what the program still sends goes nowhere. */
  orphan(id: number): void {
    const stream = this.#streams.get(id);
    if (stream) stream.peer = deadPeer((bytes) => this.release(id, bytes));
  }

  // What the program says.

  /** True while this channel holds the pipe itself. */
  #receive(chunk: Buffer): boolean {
    if (this.#closed) return false; // a program being ended may still be writing
    this.#held = this.#held.length ? Buffer.concat([this.#held, chunk]) : chunk;
    if (!this.#behind) this.#work();
    return this.#behind;
  }

  /** Works through what has been received, a part in each turn of the event loop, with the pipe held meanwhile. */
  #work(): void {
    let held = this.#held;
    for (let taken = 0; held.length >= HEADER_BYTES; taken++) {
      const length = held.readUInt32LE(0);
      if (length > MAX_PAYLOAD) return this.#break("a message larger than any NEXUS takes");
      if (held.length < HEADER_BYTES + length) break;
      if (taken === FRAMES_PER_TURN) {
        this.#held = held;
        this.#behind = true;
        this.#from.pause?.();
        setImmediate(() => {
          this.#behind = false;
          if (!this.#closed) this.#work();
          if (!this.#behind) this.#from.resume?.();
        });
        return;
      }
      this.#take(held.readUInt8(4), held.readUInt32LE(5), held.subarray(HEADER_BYTES, HEADER_BYTES + length));
      if (this.#closed) return;
      held = held.subarray(HEADER_BYTES + length);
    }
    this.#held = Buffer.from(held); // a copy: the rest of the chunk is not kept alive
  }

  #take(type: number, id: number, payload: Buffer): void {
    const stream = this.#streams.get(id);
    switch (type) {
      case FRAME.listen: return this.#listen(id, payload);
      case FRAME.unlisten: {
        const port = this.#servers.get(id);
        if (!this.#servers.delete(id)) return this.#unused();
        if (typeof port === "number") this.#gateway.unlisten(this, id, port);
        return;
      }
      case FRAME.connect: {
        if (id % 2 !== 1 || id <= this.#asked || payload.length !== 2) return this.#break("a connection asked for wrongly");
        this.#asked = id;
        if (this.full) return this.#refused(id, "ECONNREFUSED");
        const refusal = this.#gateway.connect(this, id, payload.readUInt16LE(0));
        if (refusal !== null) this.#refused(id, refusal);
        return;
      }
      case FRAME.data: {
        if (!stream || payload.length === 0) return this.#unused(); // one NEXUS has just ended is still being spoken of
        if (stream.ended) return this.#break("data after its end");
        if (payload.length > stream.allowance) return this.#break("more data than there was room for");
        stream.allowance -= payload.length;
        this.#stats.relayedBytes += payload.length;
        return stream.peer.data(Buffer.from(payload));
      }
      case FRAME.end: {
        if (!stream || stream.ended) return this.#unused();
        stream.ended = true;
        if (stream.told) this.#streams.delete(id);
        return stream.peer.end();
      }
      case FRAME.reset: {
        if (!stream) return this.#unused();
        this.#streams.delete(id);
        return stream.peer.reset(stream.ended);
      }
      case FRAME.credit: {
        if (!stream) return this.#unused();
        if (payload.length !== 4 || payload.readUInt32LE(0) > stream.outstanding) return this.#break("room given that was never taken");
        if (payload.readUInt32LE(0) === 0) return this.#unused();
        stream.outstanding -= payload.readUInt32LE(0);
        return stream.peer.took(payload.readUInt32LE(0));
      }
      default: return this.#break("a message of no known kind");
    }
  }

  #listen(id: number, payload: Buffer): void {
    if (payload.length !== 2 || this.#servers.has(id)) return this.#break("a server asked for wrongly");
    if (this.#servers.size >= this.#limits.servers) return this.#refused(id, "EMFILE");
    this.#servers.set(id, null);
    this.#gateway.listen(this, id, payload.readUInt16LE(0));
  }

  /** The gateway's answer to a server asked for; false when the program no longer wants it. */
  listening(id: number, result: number | string): boolean {
    if (this.#closed || this.#servers.get(id) !== null) return false;
    if (typeof result === "string") {
      this.#servers.delete(id);
      this.#refused(id, result);
      return false;
    }
    this.#servers.set(id, result);
    const port = Buffer.alloc(2);
    port.writeUInt16LE(result);
    this.#send(FRAME.listening, id, port);
    return !this.#closed;
  }

  /** A connection to a server of another program of the run, or of this one. */
  join(id: number, other: ProgramChannel, server: number): boolean {
    const otherId = other.accept(server, () => this.#sibling(this, id));
    if (otherId === null) return false;
    this.#open(id, this.#sibling(other, otherId));
    this.#send(FRAME.connected, id);
    return true;
  }

  #sibling(channel: ProgramChannel, id: number): Peer {
    return {
      data: (chunk) => channel.deliver(id, chunk),
      took: (bytes) => channel.release(id, bytes),
      end: () => channel.finish(id),
      reset: (orderly) => (orderly ? channel.orphan(id) : channel.drop(id)),
      gone: () => channel.drop(id),
    };
  }
}

/** A connection from this computer, such as the browser's, joined to a program's. */
function socketPeer(socket: Socket, channel: ProgramChannel, id: number): Peer {
  let pending: Buffer = EMPTY;
  let over = false;
  let left = false; // the program's side is gone: what still arrives is read and dropped
  const out = new Outbox(socket, (bytes) => channel.release(id, bytes));
  const end = (): void => {
    out.flush();
    socket.end();
  };
  /** Closed in good order: what is written is delivered first, but not waited for for ever. */
  const linger = (): void => {
    left = true;
    pending = EMPTY;
    end();
    socket.resume();
    setTimeout(() => socket.destroy(), LINGER_MS).unref();
  };
  const flush = (): void => {
    while (pending.length && channel.room(id) > 0) {
      const size = Math.min(pending.length, MAX_PAYLOAD, channel.room(id));
      const part = pending.subarray(0, size);
      pending = pending.subarray(size);
      channel.deliver(id, part);
    }
    if (pending.length) socket.pause();
    else {
      socket.resume();
      if (over) channel.finish(id);
    }
  };
  socket.on("data", (chunk: Buffer) => {
    if (left) return;
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    flush();
  });
  socket.on("end", () => { over = true; flush(); });
  socket.on("close", () => channel.drop(id));
  return {
    data: (chunk) => out.write(chunk),
    took: () => flush(),
    end,
    reset: (orderly) => { if (orderly) linger(); else socket.destroy(); },
    gone: linger,
  };
}

interface Port {
  port: number;
  /** NEXUS's own listener, for a development server; kept until the run ends. */
  listener: Server | null;
  holder: { channel: ProgramChannel; server: number } | null;
}

export class RunGateway {
  #reserved: () => readonly number[];
  #limits: GatewayLimits;
  #ports = new Map<number, Port>();
  #channels = new Set<ProgramChannel>();
  #sockets = new Set<Socket>();
  /** Listeners asked of the system and not yet there. */
  #opening = new Set<Promise<void>>();
  #halted = false;

  constructor(reserved: () => readonly number[], limits: Partial<GatewayLimits> = {}) {
    this.#reserved = reserved;
    this.#limits = { ...GATEWAY_LIMITS, ...limits };
  }

  attach(pipes: ProgramPipes, kind: "command" | "server", broken: (why: string) => void): ProgramChannel {
    const channel = new ProgramChannel(this, this.#limits, pipes, kind, broken);
    if (this.#halted) channel.close();
    else this.#channels.add(channel);
    return channel;
  }

  detach(channel: ProgramChannel): void { this.#channels.delete(channel); }

  holds(channel: ProgramChannel, port: number): boolean {
    const entry = this.#ports.get(port);
    return entry !== undefined && entry.listener !== null && entry.holder?.channel === channel;
  }

  unlisten(channel: ProgramChannel, server: number, port: number): void {
    const entry = this.#ports.get(port);
    if (entry?.holder?.channel !== channel || entry.holder.server !== server) return;
    entry.holder = null;
    if (!entry.listener) this.#ports.delete(port);
  }

  /** Why there is no connection, or null when it has been made. */
  connect(from: ProgramChannel, id: number, port: number): string | null {
    const entry = this.#ports.get(port);
    if (!entry) return "EACCES"; // not a port of this run: nothing is said about it
    if (!entry.holder || !from.join(id, entry.holder.channel, entry.holder.server)) return "ECONNREFUSED";
    return null;
  }

  /**
   * A command's server is a number in the run's table, reachable by the run's programs only. A development server's port
   * is one NEXUS itself listens on.
   */
  listen(channel: ProgramChannel, server: number, requested: number): void {
    const give = (entry: Port): void => {
      entry.holder = { channel, server };
      if (!channel.listening(server, entry.port) && entry.holder?.channel === channel) {
        entry.holder = null;
        if (!entry.listener) this.#ports.delete(entry.port);
      }
    };
    const real = channel.kind === "server";
    const system = real && requested > 0 && requested < FIRST_SERVER_PORT;
    if (this.#halted || system || this.#reserved().includes(requested)) return void channel.listening(server, "EACCES");
    const known = requested ? this.#ports.get(requested) : undefined;
    if (known) {
      if (real && known.listener && !known.holder) return give(known);
      return void channel.listening(server, "EADDRINUSE");
    }
    if (!real) {
      let port = requested;
      while (!port || (!requested && (this.#ports.has(port) || this.#reserved().includes(port)))) port = randomInt(49_152, 65_536);
      const entry: Port = { port, listener: null, holder: null };
      this.#ports.set(port, entry);
      return give(entry);
    }
    const held = [...this.#ports.values()].filter((p) => p.listener !== null);
    if (held.length + this.#opening.size >= this.#limits.ports) {
      const idle = requested ? undefined : held.find((p) => !p.holder);
      if (idle) return give(idle);
      return void channel.listening(server, "EMFILE");
    }
    this.#open(requested, give, (code) => channel.listening(server, code));
  }

  #open(requested: number, give: (entry: Port) => void, refuse: (code: string) => void): void {
    const listener = createServer({ allowHalfOpen: true });
    listener.maxConnections = this.#limits.streams;
    const opened = new Promise<void>((resolve) => {
      listener.once("error", (e: NodeJS.ErrnoException) => { refuse(e.code ?? "EACCES"); resolve(); });
      listener.listen(requested, "127.0.0.1", () => {
        listener.on("error", () => undefined); // a failed accept costs that connection, not NEXUS
        listener.unref(); // never what keeps NEXUS running
        const address = listener.address();
        const port = address !== null && typeof address === "object" ? address.port : 0;
        // The run already uses the number for a command's server: another one.
        if (this.#halted || this.#ports.has(port) || this.#reserved().includes(port)) {
          listener.close();
          if (this.#halted || requested) refuse(this.#halted ? "EACCES" : "EADDRINUSE");
          else this.#open(0, give, refuse);
          return resolve();
        }
        const entry: Port = { port, listener, holder: null };
        this.#ports.set(port, entry);
        listener.on("connection", (socket) => this.#connection(entry, socket));
        give(entry);
        resolve();
      });
    });
    this.#opening.add(opened);
    void opened.then(() => this.#opening.delete(opened));
  }

  #connection(entry: Port, socket: Socket): void {
    socket.on("error", () => socket.destroy());
    const holder = this.#halted ? null : entry.holder;
    if (!holder || holder.channel.full) return void socket.destroy();
    this.#sockets.add(socket);
    socket.once("close", () => this.#sockets.delete(socket));
    if (holder.channel.accept(holder.server, (id) => socketPeer(socket, holder.channel, id)) === null) socket.destroy();
  }

  /** Every connection ends now and no new one is taken. The ports stay the run's until `close`. */
  halt(): void {
    this.#halted = true;
    for (const channel of [...this.#channels]) channel.close();
    for (const socket of this.#sockets) socket.destroy();
  }

  /** Lets the run's ports go. */
  async close(): Promise<void> {
    this.halt();
    while (this.#opening.size) await Promise.all(this.#opening);
    const listeners = [...this.#ports.values()].flatMap((p) => (p.listener ? [p.listener] : []));
    this.#ports.clear();
    await Promise.all(listeners.map((l) => new Promise<void>((resolve) => { l.close(() => resolve()); })));
  }
}
