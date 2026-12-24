// What a reader of a published copy is told (NEXUS-07 review E): nothing that goes out names a record that stays behind,
// and the documents claim no more than was tried. Runs in this repository and in a published copy of it, without git.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ALLOW } from "../../tools/publication/allow-list.ts";
import { published, withoutPrivate } from "../../tools/publication/build.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function walk(folder: string): string[] {
  return readdirSync(join(ROOT, folder), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${folder}/${e.name}`) : [`${folder}/${e.name}`]));
}
/** The files a copy would hold, as the allow list names them, with a document's private notes cut as the builder cuts them. */
const PUBLISHED = new Map(
  [...ALLOW.directories.flatMap((d) => walk(d.path)), ...ALLOW.files.filter((f) => existsSync(join(ROOT, f)))]
    .filter((path) => published(path, ALLOW))
    .map((path) => {
      const text = readFileSync(join(ROOT, path), "utf8");
      return [path, path.endsWith(".md") ? withoutPrivate(text)!.text : text] as const;
    }),
);
/** Everything that is run or read by a person: not the tests, and not the tool that decides what is left behind. */
const product = [...PUBLISHED].filter(([path]) => !path.startsWith("test/") && !path.startsWith("testkit/") && !path.startsWith("tools/"));
const naming = (pattern: RegExp, files: ReadonlyArray<readonly [string, string]> = product): string[] =>
  files.flatMap(([path, text]) => text.split("\n").flatMap((line, i) => (pattern.test(line) ? [`${path}:${i + 1}`] : [])));

test("the check looks at the product", () => {
  for (const path of ["README.md", "src/capabilities/matrix.ts", "ui/public/app.js", "docs/install.md"]) assert.ok(PUBLISHED.has(path), relative(ROOT, path));
});

test("nothing that is published names an internal record", () => {
  assert.deepEqual(naming(/docs[\\/]evidence/), []);
  // A record, or a folder of records, is a milestone's number and a name: with or without ".md", in capitals or not.
  assert.deepEqual(naming(/NEXUS-0\d[A-Z0-9.]*-[A-Za-z]/, [...PUBLISHED]), []);
});

test("nothing that is published speaks of the program installed on the developer's computer", () => {
  assert.deepEqual(naming(/installed `claude/i), []);
});

// The offline trial tooling writes a sheet that would call a real model (review E, E-6): it stays in the private repository.
test("the trial tooling is not published, and no published file speaks of it as something the reader has", () => {
  for (const path of ["src/trial/main.ts", "test/trial/guard.test.ts", "testkit/trial/capture.ts"]) assert.ok(!published(path, ALLOW), path);
  assert.deepEqual(naming(/(src|test|testkit)[\\/]trial/, product), []);
});

test("every module that a published file imports is published with it", () => {
  const missing: string[] = [];
  for (const [path, text] of PUBLISHED) {
    if (!/\.(ts|mts|mjs|js)$/.test(path)) continue;
    for (const [, spec] of text.matchAll(/^(?:(?:import|export)\b[^"'\n]*?\bfrom\s*|import\s*)["'](\.{1,2}\/[^"'\n]+)["']/gm)) {
      const wanted = posix.join(posix.dirname(path), spec!);
      if (!PUBLISHED.has(wanted)) missing.push(`${path} imports ${wanted}`);
    }
  }
  assert.deepEqual(missing, []);
});

// A reader has the documents that are published and no others (review E, E-8).
test("nothing that is published sends the reader to a document that is not there", () => {
  assert.deepEqual(naming(/\breadiness (document|record)\b/i), []);
  const named: string[] = [];
  for (const [path, text] of product) for (const [doc] of text.matchAll(/\bdocs\/[a-z-]+\.md\b/g)) if (!PUBLISHED.has(doc)) named.push(`${path} names ${doc}`);
  assert.deepEqual(named, []);
});

// The numbers of unpublished records mean nothing to a reader (review E, E-10).
test("nothing that is printed at a terminal names an internal record or one of its numbers", () => {
  assert.deepEqual(naming(/console\.(log|error|warn)\(.*(NEXUS-\d|\bN\d\d\b)/, [...PUBLISHED].filter(([path]) => path.startsWith("src/") || path.startsWith("demo/"))), []);
});

const document = (path: string): string => PUBLISHED.get(path)!.replace(/\s+/g, " ");

// Each of these is a thing the review found missing or overstated; reword a sentence here when the fact behind it changes.
test("the documents say how little the pages have been checked in a real browser (E-4)", () => {
  for (const path of ["README.md", "docs/quick-start.md", "docs/demo.md", "docs/release-notes.md"]) assert.match(document(path), /checked in one browser only, by script and without a window/, path);
  assert.match(document("README.md"), /No visible window, other browser, real phone or tablet, or screen reader has been tried/);
  for (const [path] of PUBLISHED) if (path.endsWith(".md")) assert.doesNotMatch(document(path), /never been checked in a real browser/, path);
});

test("the documents say which folder a workspace has to be in (E-7)", () => {
  for (const path of ["docs/install.md", "docs/quick-start.md", "docs/troubleshooting.md"]) assert.match(document(path), /var\/operational\/exec\/workspaces/, path);
});

test("the instructions can be followed as they are written (E-11)", () => {
  // npm passes `npm run ui --port 5123` on as `5123` alone.
  assert.deepEqual(naming(/(?<!-- )--port\b/, [...PUBLISHED].filter(([path]) => path.endsWith(".md"))), []);
  for (const path of ["docs/install.md", "docs/quick-start.md"]) assert.match(document(path), /\*\*Setup guide\*\*[^.]*first visit[^.]*\*\*Settings\*\*/, path);
  for (const wanted of [/last-known-good-versions-with-downloads\.json/, /--sha256/, /x-goog-hash/]) assert.match(document("docs/install.md"), wanted);
  assert.match(document("docs/troubleshooting.md"), /npm\.cmd/);
});

test("what the access key alone allows is not understated (E-12)", () => {
  assert.doesNotMatch(document("docs/security.md"), /can do nothing else with it/);
  assert.match(document("docs/security.md"), /try passwords.*register/);
});

test("the instructions say how to change NEXUS's version and go back, and what removing it leaves behind", () => {
  const install = document("docs/install.md");
  assert.match(install, /Stop NEXUS and copy `var\/operational`/);
  assert.match(install, /There is no migration between database versions/);
  assert.match(install, /has not been tried/);
  assert.match(install, /node tools\/browser\.ts rollback/);
  assert.match(install, /HKCU\\Software\\Google\\Chrome for Testing/);
  assert.match(install, /cr\.sb\.net/);
});

test("the README names the faults of the pages that remain", () => {
  assert.match(document("README.md"), /on a phone screen of 320x568, a waiting decision's \*\*Approve\*\* and \*\*Reject\*\* are below what is shown until scrolled to/);
  assert.match(document("README.md"), /is not listed under \*\*Approvals\*\*/);
});

// Recovery of interrupted sandbox identities runs only while the backend is activated (src/isolation/appcontainer.ts).
test("the instructions say how to switch AppContainer off without leaving identities behind (E-9)", () => {
  const install = document("docs/install.md");
  assert.match(install, /### Switching it off/);
  assert.match(install, /takes back what an interrupted run left only while it is activated/);
  const steps = install.slice(install.indexOf("### Switching it off"));
  const order = ["Stop NEXUS", "native/sandbox-verify.mjs", "unset `NEXUS_APPCONTAINER`", "delete `var/sandbox/activation.json`"].map((step) => steps.indexOf(step));
  assert.deepEqual([order.every((at) => at >= 0), [...order].sort((a, b) => a - b)], [true, order], "recover first, then switch off, then delete the record");
  assert.match(install, /To remove NEXUS:.*\[switch it off\]\(#switching-it-off\) first/);
});

// The browser's own sockets do not use its proxy setting, so the gate never sees them.
test("the browser gate is not described as carrying all of the browser's traffic (E-10)", () => {
  for (const path of ["docs/security.md", "docs/privacy.md"]) {
    assert.match(document(path), /covers what (goes through|uses) the browser's proxy setting/, path);
    assert.match(document(path), /switched off by name/, path);
  }
  assert.doesNotMatch(document("docs/security.md"), /The browser's traffic goes through a local gate/);
});

// A detached program is not found by the search NEXUS makes after ending a run, so no document promises that a stop ends everything.
test("what is said of stopping programs allows that a detached one can be missed", () => {
  assert.deepEqual(naming(/stops everything|stop everything|stops every run and every program/i, product.filter(([path]) => path.endsWith(".md"))), []);
  for (const path of ["docs/user-guide/01-getting-started.md", "docs/user-guide/06-limits-stopping-recovery.md"]) assert.match(document(path), /detach(es|ed) itself.{0,40}missed/, path);
});
