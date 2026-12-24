// This checkout, put through the publication builder without writing anything: what is on the allow list holds nothing the
// scanner finds, apart from the reviewed, invented fixtures. A failure names file, line and rule, never the text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findGit } from "../../src/execution/discovery.ts";
import { ALLOW } from "../../tools/publication/allow-list.ts";
import { assemble } from "../../tools/publication/build.ts";
import { EXCEPTIONS } from "../../tools/publication/exceptions.ts";
import { gatherFacts } from "../../tools/publication/facts.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKIP = !existsSync(join(ROOT, ".git")) ? "not a git checkout" : findGit() === null ? "BLOCKED: git was not found" : false;

test("the publication candidate of this checkout has no findings and no unused exception", { skip: SKIP }, async () => {
  const made = await assemble({ repo: ROOT, allow: ALLOW, facts: await gatherFacts(ROOT), exceptions: EXCEPTIONS, licenceConfirmed: false, allowUncommitted: true });
  assert.deepEqual(made.findings.map((f) => `${f.file}:${f.line} ${f.rule}`), []);
  assert.deepEqual(made.unusedExceptions.map((e) => `${e.file} ${e.rule}`), []);
});

test("internal records, the licence and local data are not on the allow list", { skip: SKIP }, async () => {
  const made = await assemble({ repo: ROOT, allow: ALLOW, facts: await gatherFacts(ROOT), exceptions: EXCEPTIONS, licenceConfirmed: false, allowUncommitted: true });
  const published = [...made.files.keys()];
  assert.ok(published.includes("README.md") && published.includes("src/engine.ts"));
  assert.deepEqual(published.filter((p) => p === "LICENSE" || /^(docs\/evidence|var|node_modules|src\/trial|test\/trial|testkit\/trial)\//.test(p)), []);
  // The trial tooling stays back (review E, E-6).
  assert.deepEqual(made.leftOut.filter((p) => !/^(docs\/evidence|src\/trial|test\/trial|testkit\/trial)\//.test(p) && p !== "LICENSE"), [], "every other tracked file is on the list");
});
