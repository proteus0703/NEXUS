/**
 * Reads the one file NEXUS asked a container engine for out of the tar stream it answers with. Nothing is unpacked to
 * disk, and anything but exactly one ordinary file of that name is refused.
 */
import { NexusError } from "../../errors.ts";

const refuse = (why: string): NexusError => new NexusError("PATH_REFUSED", `the container's file transfer is refused: ${why}`);
const field = (block: Buffer, from: number, to: number): string => {
  const end = block.indexOf(0, from);
  return block.toString("utf8", from, end < 0 || end > to ? to : end);
};

export function readSingleFile(data: Buffer, name: string, maxBytes: number): Buffer {
  let found: Buffer | null = null;
  for (let at = 0; ;) {
    if (at + 512 > data.length) throw refuse("it is cut off");
    const block = data.subarray(at, at + 512);
    if (block.every((byte) => byte === 0)) break;
    if (field(block, 257, 262) !== "ustar") throw refuse("it is not a tar stream");
    const size = /^[0-7]{1,11}$/.test(field(block, 124, 136).trim()) ? parseInt(field(block, 124, 136), 8) : -1;
    if (size < 0) throw refuse("a size is not a number");
    const end = at + 512 + size;
    if (end > data.length) throw refuse("it is cut off");
    const body = data.subarray(at + 512, end);
    const type = String.fromCharCode(block[156]!);
    if (type === "x" || type === "g") {
      // Extended headers may carry times; one that renames or resizes what follows is not accepted.
      if (size > 4096 || /(^|\n)\d+ (path|linkpath|size)=/.test(body.toString("latin1"))) throw refuse("an extended header changes what a file is");
    } else {
      if (type !== "0" && type !== "\0") throw refuse("it holds something other than an ordinary file");
      if (field(block, 0, 100) !== name || field(block, 345, 500) !== "") throw refuse("it holds a file of another name");
      if (found) throw refuse("it holds more than one file");
      if (size > maxBytes) throw refuse("the file is larger than the limit");
      found = body;
    }
    at = end + ((512 - (size % 512)) % 512);
  }
  if (!found) throw refuse("it holds no file");
  return found;
}
