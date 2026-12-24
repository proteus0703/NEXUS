// Comparing two screenshots of a run: how many pixels differ and where, written down as evidence. It states what differs
// and judges nothing. The images here are made by the test kit; the last test uses the SUBSTITUTE browser's screenshots.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareScreenshots } from "../../src/browser/compare.ts";
import type { EvidenceItem } from "../../src/execution/types.ts";
import { encodePng } from "../../testkit/png.ts";
import { fixture, SUBSTITUTE_EXECUTABLE, substituteHost } from "../../testkit/substitute.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { newRun, site } from "./helpers.ts";

delete process.env.NEXUS_BROWSER_BACKEND;
delete process.env.NEXUS_BROWSER_PATH;

function shots() {
  const t = tempDir("cmp-");
  const places = { root: t.dir, evidence: join(t.dir, "evidence") };
  mkdirSync(places.evidence, { recursive: true });
  const item = (name: string, content: Buffer): EvidenceItem => {
    writeFileSync(join(places.evidence, `${name}.png`), content);
    return { id: `EV-${name}`, kind: "screenshot", label: name, file: `evidence/${name}.png`, sha256: createHash("sha256").update(content).digest("hex"), bytes: content.length, createdAt: new Date().toISOString() };
  };
  const read = (evidence: EvidenceItem): Record<string, unknown> => JSON.parse(readFileSync(join(places.root, evidence.file), "utf8")) as Record<string, unknown>;
  return { places, item, read, cleanup: t.cleanup };
}

/** A copy with the given pixels painted over. */
function painted(pixels: Buffer, width: number, channels: number, at: Array<[x: number, y: number]>): Buffer {
  const out = Buffer.from(pixels);
  for (const [x, y] of at) out[(y * width + x) * channels] = out[(y * width + x) * channels]! ^ 0xff;
  return out;
}

test("the pixels that differ are counted and boxed, whatever way the rows were filtered", async () => {
  const s = shots();
  try {
    for (const channels of [3, 4] as const) {
      const pixels = randomBytes(17 * 11 * channels);
      const changed = painted(pixels, 17, channels, [[3, 2], [9, 2], [5, 8]]);
      const before = s.item(`before${channels}`, encodePng(17, 11, pixels, { channels, filters: [0, 1, 2, 3, 4] }));
      const after = s.item(`after${channels}`, encodePng(17, 11, changed, { channels, filters: [4, 3, 2, 1, 0] }));
      const made = await compareScreenshots(s.places, before, after, "the header");
      assert.deepEqual([made.kind, made.label], ["note", "comparison: the header"]);
      const said = s.read(made);
      assert.equal(said.schema, "nexus.screenshot-comparison/1");
      assert.deepEqual([said.sameBytes, said.sameSize, said.comparedPixels, said.differingPixels], [false, true, 187, 3], `${channels} channels`);
      assert.deepEqual(said.differingArea, { x: 3, y: 2, width: 7, height: 7 });
      assert.deepEqual(said.before, { file: before.file, sha256: before.sha256, width: 17, height: 11 });

      const again = s.item(`same${channels}`, encodePng(17, 11, pixels, { channels, filters: [2] }));
      const none = s.read(await compareScreenshots(s.places, before, again, "unchanged"));
      assert.deepEqual([none.sameBytes, none.differingPixels, none.differingArea], [false, 0, null], "the same picture, encoded otherwise");
    }
    const one = s.item("one", encodePng(2, 2, Buffer.alloc(12)));
    assert.equal(s.read(await compareScreenshots(s.places, one, one, "itself")).sameBytes, true);
  } finally { s.cleanup(); }
});

test("pictures of different sizes are compared where both have pixels, and the sizes are given", async () => {
  const s = shots();
  try {
    const small = s.item("small", encodePng(4, 4, Buffer.alloc(4 * 4 * 3)));
    const wide = s.item("wide", encodePng(6, 3, painted(Buffer.alloc(6 * 3 * 3), 6, 3, [[1, 1], [5, 0]])));
    const said = s.read(await compareScreenshots(s.places, small, wide, "resized"));
    assert.deepEqual([said.sameSize, said.comparedPixels, said.differingPixels, said.differingArea], [false, 12, 1, { x: 1, y: 1, width: 1, height: 1 }]);
    assert.deepEqual([(said.after as { width: number }).width, (said.after as { height: number }).height], [6, 3]);
  } finally { s.cleanup(); }
});

test("what is not the screenshot it says, or not a picture that can be read within bounds, is refused", async () => {
  const s = shots();
  try {
    const good = s.item("good", encodePng(10, 10, Buffer.alloc(300)));
    const altered = s.item("altered", encodePng(10, 10, Buffer.alloc(300)));
    writeFileSync(join(s.places.evidence, "altered.png"), encodePng(10, 10, Buffer.alloc(300, 1)));
    await assert.rejects(compareScreenshots(s.places, good, altered, "x"), /changed since/);
    await assert.rejects(compareScreenshots(s.places, good, { ...good, file: "../outside.png" }, "x"), /outside/);

    const png = encodePng(10, 10, Buffer.alloc(300));
    const patched = (at: number, value: number): Buffer => { const copy = Buffer.from(png); copy[at] = value; return copy; };
    const bomb = encodePng(1000, 1000, Buffer.alloc(3_000_000));
    bomb.writeUInt32BE(10, 16); // says it is 10 wide and holds far more
    const huge = Buffer.from(png);
    huge.writeUInt32BE(10_000_000, 16);
    for (const [name, content, why] of [
      ["not a png", Buffer.from("GIF89a"), /PNG/],
      ["cut off", png.subarray(0, 40), /PNG|cut off/],
      ["sixteen bit", patched(24, 16), /8-bit/],
      ["palette", patched(25, 3), /8-bit/],
      ["interlaced", patched(28, 1), /interlaced/],
      ["more than it says", bomb, /size/],
      ["too large", huge, /large/],
    ] as const) {
      await assert.rejects(compareScreenshots(s.places, good, s.item(name.replaceAll(" ", "-"), content), "x"), why, name);
    }
  } finally { s.cleanup(); }
});

test("two screenshots of a browser session can be compared (substitute browser)", { timeout: 60_000 }, async () => {
  const run = newRun();
  const web = await site((_req, res) => fixture(res, { elements: [{ id: "go", tag: "button", text: "Go", box: [10, 10, 100, 40], onclick: [["set", "go", "Went"]] }] }));
  run.origins.push(web.origin);
  try {
    const session = await run.launch("one", {}, { managed: SUBSTITUTE_EXECUTABLE, host: substituteHost(), timeoutMs: 10_000 });
    await session.goto(web.origin + "/");
    const before = await session.screenshot("before");
    await session.click("#go");
    const after = await session.screenshot("after");
    const places = { root: run.root, evidence: run.options("one").evidenceDir };
    const made = await compareScreenshots(places, before, after, "the button");
    const said = JSON.parse(readFileSync(join(run.root, made.file), "utf8")) as { differingPixels: number; differingArea: { x: number; y: number; width: number; height: number } };
    assert.ok(said.differingPixels > 0);
    const { x, y, width, height } = said.differingArea;
    assert.ok(x >= 10 && y >= 10 && x + width <= 110 && y + height <= 50, `only the button changed: ${JSON.stringify(said.differingArea)}`);
  } finally { await runAll(() => run.cleanup(), () => web.close()); }
});
