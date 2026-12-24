// Which Node.js NEXUS is started on (NEXUS-08, D3; finding R16): its own side-by-side copy, checked against the SHA-256
// pinned in the repository, or the computer's when that is asked for. Nothing is run here: the "runtime" is a made file.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LaunchRefused, chooseRuntime, rightsWanted, runtimeDir, type Pin } from "../../tools/runtime.ts";
import { RUNTIME_PIN } from "../../tools/runtime-pin.ts";
import { buildSetupReport } from "../../src/setup/report.ts";
import { tempDir } from "../../testkit/tmp.ts";

const work = tempDir("runtime-");
after(() => work.cleanup());

const CONTENT = "not a program: stands for node.exe";
const pin: Pin = { ...RUNTIME_PIN, nodeExeSha256: createHash("sha256").update(CONTENT).digest("hex") };

let n = 0;
function folder(node: string | null, record = false): string {
  const dir = join(work.dir, `r${++n}`);
  mkdirSync(dir, { recursive: true });
  if (record) writeFileSync(join(dir, "runtime.json"), "{}");
  if (node !== null) {
    mkdirSync(join(dir, pin.folder));
    writeFileSync(join(dir, pin.folder, "node.exe"), node);
  }
  return dir;
}
const choose = (dir: string, wanted?: string, platform: NodeJS.Platform = "win32", systemVersion: string = pin.node) =>
  chooseRuntime({ pin, dir, wanted, systemNode: "C:\\system\\node.exe", systemVersion, platform, arch: "x64" });

test("the pinned runtime is one current release, named in full, that the setup guide calls current", () => {
  assert.match(RUNTIME_PIN.node, /^24\.\d+\.\d+$/);
  assert.match(RUNTIME_PIN.nodeExeSha256, /^[0-9a-f]{64}$/);
  assert.match(RUNTIME_PIN.archiveSha256, /^[0-9a-f]{64}$/);
  assert.equal(RUNTIME_PIN.folder, `node-v${RUNTIME_PIN.node}-win-x64`);
  assert.equal(RUNTIME_PIN.source, `https://nodejs.org/dist/v${RUNTIME_PIN.node}/${RUNTIME_PIN.folder}.zip`);
  const report = buildSetupReport({ mode: "demonstration", nodeVersion: RUNTIME_PIN.node, git: null, browser: null, execution: null, backends: [], providers: [], auth: null, limits: null });
  assert.equal(report.sections[0]!.items.find((i) => i.label === "Node.js")!.state, "ready");
});

test("the installed copy is chosen when its node.exe is the one that was verified", () => {
  const dir = folder(CONTENT, true);
  const chosen = choose(dir);
  assert.deepEqual([chosen.which, chosen.node], ["nexus", join(dir, pin.folder, "node.exe")]);
  assert.match(chosen.note, new RegExp(pin.node.replaceAll(".", "\\.")));
});

test("a copy that differs from the pinned one is refused, never replaced by the computer's quietly", () => {
  for (const wanted of [undefined, "nexus"]) {
    assert.throws(() => choose(folder("changed", true), wanted), (e: Error) => e instanceof LaunchRefused && /differs/.test(e.message) && /NEXUS_RUNTIME=system/.test(e.message));
  }
  // The record of an installation without the pinned copy: a new pin, or a removed folder.
  assert.throws(() => choose(folder(null, true)), (e: Error) => e instanceof LaunchRefused && /not there/.test(e.message) && /NEXUS_RUNTIME=system/.test(e.message));
});

// NEXUS-09 (owner decision 9): NEXUS's own copy is required, and there is no quiet way to another Node.js.
test("without the pinned copy nothing is started, and the refusal says how to install it or to choose the computer's", () => {
  for (const dir of [join(work.dir, "no-such-folder"), folder(null)]) {
    for (const wanted of [undefined, "nexus"]) {
      assert.throws(() => choose(dir, wanted), (e: Error) => e instanceof LaunchRefused && /not installed|not there/.test(e.message) && /docs\/install\.md/.test(e.message) && /NEXUS_RUNTIME=system/.test(e.message));
    }
    assert.equal(choose(dir, "system").which, "system");
  }
});

test("a Node.js older than the pinned release is never used, also when it is asked for", () => {
  for (const old of ["24.12.0", "22.99.9", "24.23.9"]) {
    assert.throws(() => choose(folder(CONTENT, true), "system", "win32", old), (e: Error) => e instanceof LaunchRefused && e.message.includes(old) && e.message.includes(pin.node), old);
    assert.throws(() => choose(folder(null), undefined, "linux", old), LaunchRefused, old);
  }
  for (const fine of [pin.node, "24.100.0", "25.0.0"]) assert.equal(choose(folder(null), "system", "win32", fine).which, "system", fine);
});

test("where there is no pinned copy for the system at all, a new enough Node.js is used and said so", () => {
  const chosen = choose(folder(CONTENT), undefined, "linux");
  assert.deepEqual([chosen.which, /Windows x64 only/.test(chosen.note)], ["system", true]);
  assert.throws(() => choose(folder(CONTENT), "nexus", "linux"), LaunchRefused);
});

test("the way back is one variable, and a misspelt one refuses", () => {
  const chosen = choose(folder(CONTENT, true), "system");
  assert.deepEqual([chosen.which, chosen.node], ["system", "C:\\system\\node.exe"]);
  assert.match(chosen.note, /asked/);
  for (const wanted of ["System", "global", "1", "no"]) assert.throws(() => choose(folder(CONTENT, true), wanted), LaunchRefused, wanted);
  assert.equal(choose(folder(CONTENT), "").which, "nexus", "an empty value is no value");
});

test("the runtime folder is beside the repository unless named", () => {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  assert.equal(runtimeDir(repo, {}), resolve(repo, "..", "runtime"));
  assert.equal(runtimeDir(repo, { NEXUS_RUNTIME_DIR: join(work.dir, "elsewhere") }), join(work.dir, "elsewhere"));
  assert.throws(() => runtimeDir(repo, { NEXUS_RUNTIME_DIR: "relative\\folder" }), LaunchRefused);
});

test("which rights a start asks for: the script's, unless the owner's variable says otherwise", () => {
  assert.equal(rightsWanted("standard", undefined), "standard");
  assert.equal(rightsWanted("standard", ""), "standard");
  assert.equal(rightsWanted("standard", "inherit"), "inherit");
  assert.equal(rightsWanted("inherit", "standard"), "standard");
  assert.equal(rightsWanted(undefined, undefined), "inherit");
  for (const bad of ["Standard", "admin", "0", "false"]) {
    assert.throws(() => rightsWanted("standard", bad), LaunchRefused, bad);
    assert.throws(() => rightsWanted(bad, undefined), LaunchRefused, bad);
  }
});
