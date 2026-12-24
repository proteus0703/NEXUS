/**
 * Compares two screenshots of a run and writes down what differs, as evidence: how many pixels, and the smallest rectangle
 * that holds them. It states and does not judge: there is no tolerance and no pass or fail.
 *
 * The files are read only as they were recorded (by hash), and a picture is read within bounds: 8-bit RGB or RGBA without
 * interlacing, which is what a browser's screenshot is.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { NexusError } from "../errors.ts";
import type { EvidenceItem } from "../execution/types.ts";
import { writeEvidence } from "./evidence.ts";
import type { Places } from "./profile.ts";

const MAX_FILE_BYTES = 128 * 1024 * 1024;
/** More than the largest viewport NEXUS sets (4096 by 4096). */
const MAX_PIXELS = 4096 * 4096;
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

interface Picture { width: number; height: number; channels: number; rows: Buffer }

const refused = (why: string): NexusError => new NexusError("BROWSER_FAILED", why);

/** The deflated image data, unpacked to exactly the size the header implies and never beyond it. */
async function inflate(data: Buffer, expected: number): Promise<Buffer> {
  const stream = new DecompressionStream("deflate");
  const writer = stream.writable.getWriter();
  writer.write(new Uint8Array(data)).then(() => writer.close()).catch(() => undefined); // the reader below is told
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of stream.readable as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > expected) break;
    parts.push(part);
  }
  if (size !== expected) throw refused("the PNG's image data is not of the size its header gives");
  return Buffer.concat(parts);
}

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

async function decode(file: Buffer): Promise<Picture> {
  if (!file.subarray(0, 8).equals(SIGNATURE)) throw refused("it is not a PNG picture");
  let header: Buffer | null = null;
  const packed: Buffer[] = [];
  for (let at = 8; ;) {
    if (at + 12 > file.length) throw refused("the PNG is cut off");
    const length = file.readUInt32BE(at);
    const type = file.toString("latin1", at + 4, at + 8);
    if (at + 12 + length > file.length) throw refused("the PNG is cut off");
    const data = file.subarray(at + 8, at + 8 + length);
    if (type === "IHDR" && length === 13) header = data;
    else if (type === "IDAT") packed.push(data);
    else if (type === "IEND") break;
    at += 12 + length;
  }
  if (header === null) throw refused("the PNG has no header");
  const [width, height, depth, colour, , , interlaced] = [header.readUInt32BE(0), header.readUInt32BE(4), header[8], header[9], header[10], header[11], header[12]];
  if (depth !== 8 || (colour !== 2 && colour !== 6)) throw refused("only 8-bit RGB or RGBA pictures are compared");
  if (interlaced !== 0) throw refused("interlaced pictures are not compared");
  if (width === 0 || height === 0 || width * height > MAX_PIXELS) throw refused(`a picture of ${width}x${height} is too large to compare`);
  const channels = colour === 2 ? 3 : 4;
  const stride = width * channels;
  const raw = await inflate(Buffer.concat(packed), (stride + 1) * height);
  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    if (filter > 4) throw refused("the PNG names a row filter that does not exist");
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? rows[y * stride + x - channels]! : 0;
      const up = y > 0 ? rows[(y - 1) * stride + x]! : 0;
      const upLeft = y > 0 && x >= channels ? rows[(y - 1) * stride + x - channels]! : 0;
      const predicted = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : paeth(left, up, upLeft);
      rows[y * stride + x] = (raw[y * (stride + 1) + 1 + x]! + predicted) & 0xff;
    }
  }
  return { width, height, channels, rows };
}

/** The recorded file's content, when it is inside the run's folder and still what was recorded. */
function recorded(root: string, shot: EvidenceItem): Buffer {
  const path = resolve(root, shot.file);
  const within = relative(resolve(root), path);
  if (within === "" || within.startsWith("..") || isAbsolute(within)) throw refused(`the screenshot ${shot.file} is outside the run's folder`);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_FILE_BYTES) throw refused(`the screenshot ${shot.file} is not there to be read`);
  const content = readFileSync(path);
  if (createHash("sha256").update(content).digest("hex") !== shot.sha256) throw refused(`the screenshot ${shot.file} has changed since it was taken`);
  return content;
}

export async function compareScreenshots(places: Pick<Places, "root" | "evidence">, before: EvidenceItem, after: EvidenceItem, label: string): Promise<EvidenceItem> {
  const one = await decode(recorded(places.root, before));
  const two = await decode(recorded(places.root, after));
  const width = Math.min(one.width, two.width);
  const height = Math.min(one.height, two.height);
  let differingPixels = 0;
  let [left, top, right, bottom] = [width, height, -1, -1];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = (y * one.width + x) * one.channels;
      const b = (y * two.width + x) * two.channels;
      const same = one.rows[a] === two.rows[b] && one.rows[a + 1] === two.rows[b + 1] && one.rows[a + 2] === two.rows[b + 2]
        && (one.channels === 4 ? one.rows[a + 3] : 255) === (two.channels === 4 ? two.rows[b + 3] : 255);
      if (same) continue;
      differingPixels++;
      [left, top, right, bottom] = [Math.min(left, x), Math.min(top, y), Math.max(right, x), Math.max(bottom, y)];
    }
  }
  const side = (shot: EvidenceItem, picture: Picture) => ({ file: shot.file, sha256: shot.sha256, width: picture.width, height: picture.height });
  const record = {
    schema: "nexus.screenshot-comparison/1",
    before: side(before, one),
    after: side(after, two),
    sameBytes: before.sha256 === after.sha256,
    sameSize: one.width === two.width && one.height === two.height,
    /** Pixels both pictures have. */
    comparedPixels: width * height,
    differingPixels,
    differingArea: differingPixels === 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 },
  };
  return writeEvidence(places, "note", `comparison: ${label}`, Buffer.from(JSON.stringify(record, null, 2), "utf8"), "json");
}
