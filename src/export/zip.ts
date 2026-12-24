/**
 * The smallest ZIP that Windows, macOS and Linux open: stored entries (no compression), CRC-32, UTF-8 names. No module
 * beyond Buffer is needed. Entry times are written as UTC, with the UTC extra field, because the old date field has no zone.
 */
import { NexusError } from "../errors.ts";
import { inOneGo, type Steps } from "./steps.ts";

export interface ZipEntry { name: string; data: Buffer }

const TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  return c >>> 0;
});

/** The CRC-32 of `data`, or of the bytes whose CRC is `before` followed by `data`. */
export function crc32(data: Buffer, before = 0): number {
  let c = ~before;
  for (let i = 0; i < data.length; i++) c = (c >>> 8) ^ TABLE[(c ^ data[i]!) & 0xff]!;
  return (c ^ 0xffffffff) >>> 0;
}

/** How much of an entry is summed in one step. */
const PIECE = 1024 * 1024;

/** Relative, forward slashes, no empty, "." or ".." parts, no drive: nothing that could be extracted elsewhere. */
const safeName = (name: string): boolean =>
  name.length > 0 && name.length < 200 && !/[\\:\0]/.test(name) && name.split("/").every((p) => p !== "" && p !== "." && p !== "..");

export function zipStore(entries: readonly ZipEntry[], when: Date): Buffer { return inOneGo(zipping(entries, when)); }

/** As `zipStore`, in steps. */
export function* zipping(entries: readonly ZipEntry[], when: Date): Steps<Buffer> {
  const invalid = (why: string): never => { throw new NexusError("INVALID_INPUT", why); };
  if (entries.length > 0xfffe) invalid("too many entries for one archive");
  const seen = new Set<string>();
  const time = (when.getUTCHours() << 11) | (when.getUTCMinutes() << 5) | (when.getUTCSeconds() >> 1);
  const date = ((Math.max(1980, when.getUTCFullYear()) - 1980) << 9) | ((when.getUTCMonth() + 1) << 5) | when.getUTCDate();
  const extra = Buffer.alloc(9);
  extra.writeUInt16LE(0x5455, 0);
  extra.writeUInt16LE(5, 2);
  extra.writeUInt8(1, 4); // modification time only
  extra.writeInt32LE(Math.floor(when.getTime() / 1000), 5);

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of entries) {
    if (!safeName(name) || seen.has(name.toLowerCase())) invalid(`unsafe or repeated entry name ${JSON.stringify(name)}`);
    seen.add(name.toLowerCase());
    const bytes = Buffer.from(name, "utf8");
    let crc = 0;
    for (let at = 0; at < data.length; at += PIECE) { crc = crc32(data.subarray(at, at + PIECE), crc); yield; }
    // The fields the two headers share: version, flags (UTF-8), method (stored), time, date, CRC, sizes, name and extra lengths.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x0800, 2);
    common.writeUInt16LE(0, 4);
    common.writeUInt16LE(time, 6);
    common.writeUInt16LE(date, 8);
    common.writeUInt32LE(crc, 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(bytes.length, 22);
    common.writeUInt16LE(extra.length, 24);

    const local = Buffer.alloc(4);
    local.writeUInt32LE(0x04034b50, 0);
    locals.push(local, common, bytes, extra, data);

    const central = Buffer.alloc(6);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    const tail = Buffer.alloc(14); // comment, disk, attributes, then where the local header is
    tail.writeUInt32LE(offset, 10);
    centrals.push(central, common, tail, bytes, extra);
    offset += 30 + bytes.length + extra.length + data.length;
    if (offset > 0xfffffffe) invalid("the archive would be too large");
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
