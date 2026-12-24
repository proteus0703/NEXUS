// Screenshots that can be put side by side: each says at which width, for which role and run, and of which candidate.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createChromeLauncher } from "../../src/browser/chrome.ts";
import { captureViewports, RESPONSIVE_VIEWPORTS } from "../../src/browser/responsive.ts";
import { selectBrowser } from "../../src/browser/select.ts";
import { guardBrowser } from "../../src/execution/browser-handle.ts";
import type { BrowserSession, EvidenceItem } from "../../src/execution/types.ts";
import { html, newRun, site, SKIP } from "./helpers.ts";

const pngSize = (data: Buffer): [number, number] => [data.readUInt32BE(16), data.readUInt32BE(20)];

test("every screenshot has a record of how it was taken, indexed next to it", { skip: SKIP, timeout: 60_000 }, async () => {
  const web = await site((_req, res) => html(res, "<title>Greeting</title><style>@media (max-width: 500px) { body { background: red } }</style><p>hello</p>"));
  const run = newRun();
  let candidate = "sha256:first";
  const adopted: EvidenceItem[] = [];
  try {
    run.origins.push(web.origin);
    const inner = await createChromeLauncher({ supervisor: run.supervisor })({ ...run.options("shots"), candidate: () => candidate });
    const browser: BrowserSession = guardBrowser(inner, { allow: () => undefined, adopt: (item) => { adopted.push(item); return item; }, closed: () => undefined });
    await browser.goto(web.origin + "/page");

    const shots = await captureViewports(browser, "home");
    candidate = "sha256:second";
    shots.push(await browser.screenshot("after a change"));
    await browser.close();

    assert.deepEqual(shots.map((s) => [s.kind, s.label]), [
      ["screenshot", "home @ phone 360x740"], ["screenshot", "home @ tablet 768x1024"], ["screenshot", "home @ desktop 1280x800"], ["screenshot", "after a change"],
    ]);
    const records = adopted.filter((item) => item.kind === "note");
    assert.equal(adopted.length, 8, "each image and its record are both entered in the index");
    assert.equal(records.length, 4);
    for (const [i, record] of records.entries()) {
      const shot = shots[i]!;
      const image = readFileSync(join(run.root, shot.file));
      const meta = JSON.parse(readFileSync(join(run.root, record.file), "utf8"));
      assert.equal(record.label, `metadata: ${shot.label}`);
      assert.deepEqual(meta.screenshot, { file: shot.file, sha256: createHash("sha256").update(image).digest("hex"), bytes: image.length, label: shot.label });
      const width = [360, 768, 1280, 1280][i]!;
      const height = [740, 1024, 800, 800][i]!;
      assert.deepEqual(meta.viewport, { width, height, deviceScaleFactor: 1, mobile: false });
      assert.deepEqual(meta.image, { width: pngSize(image)[0], height: pngSize(image)[1] });
      assert.deepEqual(meta.image, { width, height });
      assert.deepEqual(meta.owner, { projectId: "p1", assignmentId: "a1", runId: "shots", role: "implementer" });
      assert.equal(meta.candidate, i < 3 ? "sha256:first" : "sha256:second");
      assert.deepEqual(meta.page, { url: web.origin + "/page", title: "Greeting" });
      assert.match(meta.browser.product, /Chrome\/\d+/);
      assert.deepEqual([meta.browser.kind, meta.browser.headless], [selectBrowser().kind, true]); // "managed" unless the owner chose the installed one
      assert.equal(meta.capturedAt, shot.createdAt);
      assert.equal(meta.schema, "nexus.screenshot-metadata/1");
    }
    assert.deepEqual(RESPONSIVE_VIEWPORTS.map((v) => v.width), [360, 768, 1280]);
  } finally { await runAll(() => run.cleanup(), () => web.close()); }
});

test("without a candidate fingerprint, or when it cannot be had, the record says null", { skip: SKIP, timeout: 60_000 }, async () => {
  const run = newRun();
  try {
    const launch = createChromeLauncher({ supervisor: run.supervisor });
    for (const [name, extra] of [["none", {}], ["failing", { candidate: (): string => { throw new Error("gone"); } }]] as const) {
      const inner = await launch({ ...run.options(name), ...extra });
      const adopted: EvidenceItem[] = [];
      const browser = guardBrowser(inner, { allow: () => undefined, adopt: (item) => { adopted.push(item); return item; }, closed: () => undefined });
      await browser.screenshot("blank");
      assert.equal(JSON.parse(readFileSync(join(run.root, adopted[1]!.file), "utf8")).candidate, null, name);
      await browser.close();
    }
  } finally { await run.cleanup(); }
});
