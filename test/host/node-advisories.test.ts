// What the installed Node.js does with NEXUS's own sandbox flags where a Node security release has since changed it
// (NEXUS-07, R16; announcements on nodejs.org/en/blog/vulnerability). The program only touches files this test made.
// While the running version is one the announcement names as affected, a case is marked `todo`: it is reported as failing,
// not counted as passed. On any other version it has to pass. These are not all of the advisories: see the R16 record.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandboxArgs } from "../../src/execution/sandbox.ts";
import { ProcessSupervisor, baseEnv } from "../../src/execution/process.ts";
import { tempDir } from "../../testkit/tmp.ts";

const [major, minor, patch] = process.versions.node.split(".").map(Number) as [number, number, number];

/** `fixed`: the first fixed release of each line, as [minor, patch]. */
function known(cve: string, fixed: Record<number, [number, number]>): { todo: string | false } {
  const first = fixed[major];
  const affected = first !== undefined && (minor < first[0] || (minor === first[0] && patch < first[1]));
  return { todo: affected && `Node ${process.versions.node} is affected by ${cve}, fixed in ${major}.${first.join(".")}: open finding R16` };
}

const t = tempDir("adv-");
const sup = new ProcessSupervisor();
let seen: Record<string, string> = {};

before(async () => {
  // A granted folder in "nex-work", then two inside "nex": the names part in the middle of a word. The order matters, as
  // the third grant to pass the point where they part is what opens it.
  const split = join(t.dir, "nex"), workspace = join(split, "one"), second = join(split, "two"), third = join(t.dir, "nex-work"), home = join(t.dir, "home");
  for (const d of [workspace, second, third, home]) mkdirSync(d, { recursive: true });
  writeFileSync(join(workspace, "keep.txt"), "ORIGINAL");
  const outside = join(t.dir, "outside.txt");
  writeFileSync(outside, "OUTSIDE");
  writeFileSync(join(workspace, "probe.cjs"), `
const fs = require("node:fs");
const out = {};
const attempt = async (name, fn) => { try { await fn(); out[name] = "ran"; } catch (e) { out[name] = e.code ?? e.message; } };
(async () => {
  await attempt("readOutside", () => fs.readFileSync(${JSON.stringify(outside)}));
  await attempt("writeReadOnly", () => fs.writeFileSync("keep.txt", "changed"));
  await attempt("listSplit", () => fs.readdirSync(${JSON.stringify(split)}));
  await attempt("realpath", () => fs.realpathSync(${JSON.stringify(outside)}));
  await attempt("realpathNative", () => fs.realpathSync.native(${JSON.stringify(outside)}));
  await attempt("handleChmod", async () => { const h = await fs.promises.open("keep.txt", "r"); try { await h.chmod(0o444); await h.chmod(0o666); } finally { await h.close(); } });
  console.log("RESULT " + JSON.stringify(out));
})();
`);
  const r = await sup.start({
    executable: process.execPath, args: [...sandboxArgs({ read: [third, workspace, second, home], write: [home] }), join(workspace, "probe.cjs")],
    cwd: workspace, env: baseEnv(home), owner: { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "reviewer" }, kind: "command", timeoutMs: 30_000,
  }).done;
  const line = r.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  assert.ok(line, `the probe did not report: ${r.outcome} ${r.exitCode} ${r.stderr.slice(0, 800)}`);
  seen = JSON.parse(line.slice(7)) as Record<string, string>;
});

after(async () => {
  await sup.terminateAll();
  t.cleanup();
});

test("the probe runs under the permission model: the plain refusals hold", () => {
  assert.equal(seen.readOutside, "ERR_ACCESS_DENIED");
  assert.equal(seen.writeReadOnly, "ERR_ACCESS_DENIED");
});

test("a folder that only shares the start of its name with the granted ones cannot be listed", known("CVE-2026-58043", { 22: [23, 2], 24: [18, 1], 26: [5, 1] }), () => {
  assert.equal(seen.listSplit, "ERR_ACCESS_DENIED");
});

test("realpathSync.native does not answer about a file outside the grants", known("CVE-2026-21715", { 22: [22, 2], 24: [14, 1] }), () => {
  assert.equal(seen.realpathNative, "ERR_ACCESS_DENIED");
});

test("realpathSync does not answer about a file outside the grants", known("CVE-2026-106073", { 22: [23, 4], 24: [22, 1], 26: [12, 1] }), () => {
  assert.equal(seen.realpath, "ERR_ACCESS_DENIED");
});

test("a file granted for reading only cannot have its mode changed through a file handle", known("CVE-2026-21716", { 22: [22, 2], 24: [14, 1] }), () => {
  assert.equal(seen.handleChmod, "ERR_ACCESS_DENIED");
});
