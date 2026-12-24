// Test-kit only: writes an 8-bit PNG, to make synthetic screenshots and images to compare.
import { crc32, deflateSync } from "node:zlib";

const chunk = (type: string, data: Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/**
 * `pixels` is width*height*channels bytes, row by row. `filters` are used in turn, one per row (0 none, 1 sub, 2 up,
 * 3 average, 4 Paeth), so that a reader of PNGs can be tried on all of them. `channels` 3 is RGB, 4 is RGBA.
 */
export function encodePng(width: number, height: number, pixels: Buffer, { channels = 3, filters = [0] }: { channels?: 3 | 4; filters?: number[] } = {}): Buffer {
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const filter = filters[y % filters.length]!;
    raw[y * (stride + 1)] = filter;
    for (let x = 0; x < stride; x++) {
      const at = (row: number, col: number): number => (row < 0 || col < 0 ? 0 : pixels[row * stride + col]!);
      const [left, up, upLeft] = [at(y, x - channels), at(y - 1, x), at(y - 1, x - channels)];
      const predicted = [0, left, up, (left + up) >> 1, paeth(left, up, upLeft)][filter]!;
      raw[y * (stride + 1) + 1 + x] = (at(y, x) - predicted) & 0xff;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, channels === 3 ? 2 : 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
