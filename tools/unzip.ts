/**
 * Unpacks a ZIP archive with Node's own zlib. An archive is someone else's data: every entry is checked before anything is
 * written, nothing can be written outside the folder, no link or special file is made, and each file must be exactly the
 * size and checksum the archive declares, within the limits given.
 */
import { chmodSync, closeSync, createReadStream, createWriteStream, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw } from "node:zlib";

export interface UnzipLimits { maxEntries: number; maxEntryBytes: number; maxTotalBytes: number }

interface Entry { name: string; folder: boolean; method: number; crc: number; packed: number; size: number; start: number; mode: number }

const MAX_DIRECTORY_BYTES = 32 * 1024 * 1024;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** A name that means the same on every system, and stays inside the folder. */
function safeName(name: string): boolean {
  const parts = (name.endsWith("/") ? name.slice(0, -1) : name).split("/");
  return name.length <= 512 && parts.every((part) => part !== "" && part !== "." && part !== ".."
    && !/[\u0000-\u001f<>:"|?*\\]/.test(part) && !/[. ]$/.test(part) && !RESERVED.test(part.split(".")[0]!.trimEnd()));
}

function read(fd: number, at: number, length: number): Buffer {
  const out = Buffer.alloc(length);
  if (at < 0 || readSync(fd, out, 0, length, at) !== length) throw new Error("the archive is cut off, or is not a ZIP archive");
  return out;
}

const big = (buffer: Buffer, at: number): number => {
  const value = buffer.readBigUInt64LE(at);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("the archive names a size that cannot be");
  return Number(value);
};

/** Where the list of entries is: at the end of the file, in the ZIP64 form when the numbers do not fit the short one. */
function directory(fd: number, size: number): { count: number; at: number; length: number } {
  const tail = read(fd, Math.max(0, size - 65_557), Math.min(size, 65_557));
  let end = tail.length - 22;
  while (end >= 0 && !(tail.readUInt32LE(end) === 0x06054b50 && end + 22 + tail.readUInt16LE(end + 20) === tail.length)) end--;
  if (end < 0) throw new Error("it is not a ZIP archive");
  const short = { count: tail.readUInt16LE(end + 10), length: tail.readUInt32LE(end + 12), at: tail.readUInt32LE(end + 16) };
  if (short.count !== 0xffff && short.length !== 0xffffffff && short.at !== 0xffffffff) return short;
  if (end < 20 || tail.readUInt32LE(end - 20) !== 0x07064b50) throw new Error("the archive's end is not as it should be");
  const long = read(fd, big(tail, end - 12), 56);
  if (long.readUInt32LE(0) !== 0x06064b50) throw new Error("the archive's end is not as it should be");
  return { count: big(long, 32), length: big(long, 40), at: big(long, 48) };
}

/** Every entry, checked. Nothing has been written when one of these throws. */
function entries(fd: number, limits: UnzipLimits): Entry[] {
  const size = fstatSync(fd).size;
  const { count, at, length } = directory(fd, size);
  if (count > limits.maxEntries) throw new Error(`the archive holds more than ${limits.maxEntries} entries`);
  if (length > MAX_DIRECTORY_BYTES) throw new Error("the archive's list of entries is too large");
  const list = read(fd, at, length);
  const out: Entry[] = [];
  const files = new Set<string>();
  const folders = new Set<string>();
  let total = 0;
  let next = 0;
  for (let i = 0; i < count; i++) {
    if (next + 46 > list.length || list.readUInt32LE(next) !== 0x02014b50) throw new Error("the archive's list of entries is damaged");
    const [madeBy, flags, method, crc] = [list.readUInt16LE(next + 4), list.readUInt16LE(next + 8), list.readUInt16LE(next + 10), list.readUInt32LE(next + 16)];
    let packed = list.readUInt32LE(next + 20);
    let unpacked = list.readUInt32LE(next + 24);
    const [nameLength, extraLength, commentLength] = [list.readUInt16LE(next + 28), list.readUInt16LE(next + 30), list.readUInt16LE(next + 32)];
    const attributes = list.readUInt32LE(next + 38);
    let local = list.readUInt32LE(next + 42);
    const raw = list.subarray(next + 46, next + 46 + nameLength);
    const extra = list.subarray(next + 46 + nameLength, next + 46 + nameLength + extraLength);
    next += 46 + nameLength + extraLength + commentLength;

    for (let e = 0; e + 4 <= extra.length; e += 4 + extra.readUInt16LE(e + 2)) {
      if (extra.readUInt16LE(e) !== 1) continue;
      let field = e + 4;
      const take = (): number => { const value = big(extra, field); field += 8; return value; };
      if (unpacked === 0xffffffff) unpacked = take();
      if (packed === 0xffffffff) packed = take();
      if (local === 0xffffffff) local = take();
    }

    const name = raw.toString("utf8");
    const shown = JSON.stringify(name);
    if (!safeName(name) || (!(flags & 0x800) && raw.some((byte) => byte > 0x7f))) throw new Error(`${shown} is not a name that can be unpacked safely`);
    if (flags & 1) throw new Error(`${shown} is encrypted`);
    const mode = madeBy >> 8 === 3 ? attributes >>> 16 : 0;
    const type = mode & 0o170000;
    if (type === 0o120000) throw new Error(`${shown} is a link`);
    if (type !== 0 && type !== 0o100000 && type !== 0o040000) throw new Error(`${shown} is a special file`);
    if (method !== 0 && method !== 8) throw new Error(`${shown} is packed with a method that is not known (${method})`);

    const folder = name.endsWith("/");
    const key = (folder ? name.slice(0, -1) : name).toLowerCase();
    const above = key.split("/").slice(0, -1).map((_, depth, parts) => parts.slice(0, depth + 1).join("/"));
    if (files.has(key) || above.some((path) => files.has(path))) throw new Error(`${shown} is there twice, or is both a file and a folder`);
    if (!folder && folders.has(key)) throw new Error(`${shown} is both a file and a folder`);
    for (const path of above) folders.add(path);
    (folder ? folders : files).add(key);
    if (folder) { out.push({ name, folder, method, crc, packed: 0, size: 0, start: 0, mode }); continue; }

    if (unpacked > limits.maxEntryBytes) throw new Error(`${shown} is too large`);
    total += unpacked;
    if (total > limits.maxTotalBytes) throw new Error("the archive unpacks to too large a size");
    const header = read(fd, local, 30);
    const inner = header.readUInt32LE(0) === 0x04034b50 ? read(fd, local + 30, header.readUInt16LE(26)) : null;
    if (inner === null || !inner.equals(raw)) throw new Error(`${shown} is given another name where its content is`);
    const start = local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    if (start + packed > size) throw new Error("the archive is cut off");
    out.push({ name, folder, method, crc, packed, size: unpacked, start, mode });
  }
  return out;
}

/** Passes the content on while counting it: no more than declared, and at the end exactly that, with its checksum. */
function declared(entry: Entry): Transform {
  let written = 0;
  let crc = 0;
  const wrong = (what: string): Error => new Error(`${JSON.stringify(entry.name)} ${what}`);
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      written += chunk.length;
      if (written > entry.size) return done(wrong("is larger than the size it declares"));
      crc = crc32(chunk, crc);
      done(null, chunk);
    },
    flush(done) {
      done(written !== entry.size ? wrong("is not of the size it declares") : crc !== entry.crc ? wrong("does not have the checksum it declares") : null);
    },
  });
}

/** Unpacks into `into`, which must be a new, empty folder. Returns the files, relative and with forward slashes. */
export async function unzip(archive: string, into: string, limits: UnzipLimits): Promise<string[]> {
  const fd = openSync(archive, "r");
  let list: Entry[];
  try { list = entries(fd, limits); }
  finally { closeSync(fd); }
  const written: string[] = [];
  for (const entry of list) {
    const target = join(into, ...entry.name.split("/").filter((part) => part !== ""));
    if (entry.folder) { mkdirSync(target, { recursive: true }); continue; }
    mkdirSync(dirname(target), { recursive: true });
    const source = entry.packed === 0 ? Readable.from([]) : createReadStream(archive, { start: entry.start, end: entry.start + entry.packed - 1 });
    const out = createWriteStream(target, { flags: "wx" });
    if (entry.method === 8) await pipeline(source, createInflateRaw(), declared(entry), out);
    else await pipeline(source, declared(entry), out);
    if (process.platform !== "win32" && entry.mode & 0o111) chmodSync(target, 0o755);
    written.push(entry.name);
  }
  return written;
}
