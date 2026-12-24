/**
 * Draws NEXUS's icon and writes assets/nexus.ico: four joined points, one in the colour of each panel, forming an N on a dark
 * tile. Original to NEXUS. Run after changing it: node tools/desktop-icon.ts
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

type RGB = readonly [number, number, number];
const TILE: RGB = [23, 28, 40], EDGE: RGB = [60, 70, 94], LINE: RGB = [221, 227, 240];
// Bottom left, top left, bottom right, top right: the order the N is written in.
const NODES: ReadonlyArray<readonly [number, number, RGB]> = [[0.27, 0.74, [99, 196, 160]], [0.27, 0.26, [122, 162, 247]], [0.73, 0.74, [224, 164, 92]], [0.73, 0.26, [180, 150, 232]]];
const STROKES = [[0, 1], [1, 2], [2, 3]] as const;

function toSegment(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

/** The colour at a point of the unit square, or null outside the tile. Small sizes get heavier strokes. */
function at(x: number, y: number, size: number): RGB | null {
  const r = 0.22, inset = 0.03;
  const qx = Math.abs(x - 0.5) - (0.5 - inset - r), qy = Math.abs(y - 0.5) - (0.5 - inset - r);
  const tile = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  if (tile > 0) return null;
  const node = size < 32 ? 0.13 : 0.105, stroke = size < 32 ? 0.052 : 0.038;
  for (const [nx, ny, colour] of NODES) if (Math.hypot(x - nx, y - ny) <= node) return colour;
  for (const [a, b] of STROKES) if (toSegment(x, y, NODES[a]![0], NODES[a]![1], NODES[b]![0], NODES[b]![1]) <= stroke) return LINE;
  return tile > -0.018 && size >= 32 ? EDGE : TILE;
}

/** RGBA rows, top first, each pixel the mean of 8 x 8 samples. */
function draw(size: number): Buffer {
  const out = Buffer.alloc(size * size * 4), N = 8;
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    const sum = [0, 0, 0]; let inside = 0;
    for (let sy = 0; sy < N; sy++) for (let sx = 0; sx < N; sx++) {
      const c = at((px + (sx + 0.5) / N) / size, (py + (sy + 0.5) / N) / size, size);
      if (c) { inside++; for (let i = 0; i < 3; i++) sum[i]! += c[i]!; }
    }
    const o = (py * size + px) * 4;
    for (let i = 0; i < 3; i++) out[o + i] = inside ? Math.round(sum[i]! / inside) : 0;
    out[o + 3] = Math.round((inside * 255) / (N * N));
  }
  return out;
}

function png(size: number, rgba: Buffer): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head[8] = 8; head[9] = 6;
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** A 32-bit bitmap as an icon file holds it: header, rows bottom first in BGRA, then an empty mask. */
function bitmap(size: number, rgba: Buffer): Buffer {
  const mask = Math.ceil(size / 32) * 4 * size;
  const out = Buffer.alloc(40 + size * size * 4 + mask);
  out.writeUInt32LE(40, 0); out.writeInt32LE(size, 4); out.writeInt32LE(size * 2, 8); out.writeUInt16LE(1, 12); out.writeUInt16LE(32, 14);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const from = ((size - 1 - y) * size + x) * 4, to = 40 + (y * size + x) * 4;
    out[to] = rgba[from + 2]!; out[to + 1] = rgba[from + 1]!; out[to + 2] = rgba[from]!; out[to + 3] = rgba[from + 3]!;
  }
  return out;
}

export function icon(sizes: readonly number[] = [16, 24, 32, 48, 64, 256]): Buffer {
  const images = sizes.map((size) => (size === 256 ? png(size, draw(size)) : bitmap(size, draw(size))));
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  sizes.forEach((size, i) => {
    const e = 6 + 16 * i;
    head[e] = size % 256; head[e + 1] = size % 256;
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(images[i]!.length, e + 8); head.writeUInt32LE(offset, e + 12);
    offset += images[i]!.length;
  });
  return Buffer.concat([head, ...images]);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(new URL("../assets/nexus.ico", import.meta.url), icon());
}
