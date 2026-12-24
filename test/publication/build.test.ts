// The publication candidate builder (NEXUS-07 §12), run on small invented repositories made under var/test.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { findGit } from "../../src/execution/discovery.ts";
import { ALLOW as PUBLISHED } from "../../tools/publication/allow-list.ts";
import { assemble, buildCandidate, runCli, type AllowList, type BuildOptions } from "../../tools/publication/build.ts";
import { gatherFacts, git } from "../../tools/publication/facts.ts";
import { needlesFrom, scanFile, type MachineFacts } from "../../tools/publication/scan.ts";
import { tempDir } from "../../testkit/tmp.ts";

const SKIP = findGit() === null ? "BLOCKED: git was not found" : false;
const t = tempDir("pub-");

const ALLOW: AllowList = {
  directories: [{ path: "src", extensions: [".ts"] }, { path: "test", extensions: [".ts"] }],
  files: ["README.md", "package.json", "package-lock.json"],
  licence: ["LICENSE"],
};

const FILES: Record<string, string> = {
  "README.md": "# Title\n<!-- private:start -->\nPrivate: not for anyone else.\n<!-- private:end -->\nText.\n<!-- PENDING(prov): providers -->\n<!-- OWNER: contact -->\n",
  "package.json": `${JSON.stringify({ name: "x", private: true, license: "Apache-2.0", devDependencies: {} }, null, 2)}\n`,
  "package-lock.json": `${JSON.stringify({ name: "x", lockfileVersion: 3, packages: { "": { name: "x", license: "Apache-2.0" }, "node_modules/y": { license: "MIT" } } }, null, 2)}\n`,
  "LICENSE": "licence text\n",
  "src/a.ts": "export const a = 1;\n",
  "src/notes.md": "not an allowed kind\n",
  "docs/evidence/record.md": "an internal record\n",
  ".gitignore": "var/\n",
};

let made = 0;
/** A committed repository of its own, in a project folder of its own, and a folder beside it for the output. */
async function repository(change: Record<string, string> = {}): Promise<{ repo: string; out: string; facts: MachineFacts; options: BuildOptions }> {
  const base = join(t.dir, `w${++made}`, "proj");
  const repo = join(base, "repo");
  const put = (path: string, text: string): void => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
  for (const [path, text] of Object.entries({ ...FILES, ...change })) put(path, text);
  await git(repo, ["init", "--initial-branch=main"]);
  await git(repo, ["add", "-A", "-f", "."]);
  await git(repo, ["-c", "user.name=Some Robot", "-c", "user.email=robot@invalid", "commit", "-q", "-m", "one"]);
  put("src/untracked.ts", "export const untracked = 1;\n");
  const facts = await gatherFacts(repo);
  const out = join(t.dir, `w${made}`, "out", "candidate");
  return { repo, out, facts, options: { repo, destination: out, allow: ALLOW, facts, exceptions: [], licenceConfirmed: false, allowUncommitted: false } };
}

function files(dir: string, at = dir): string[] {
  return readdirSync(at, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(dir, join(at, e.name)) : [relative(dir, join(at, e.name)).replaceAll("\\", "/")])).sort();
}

before(() => undefined);
after(() => t.cleanup());

test("the candidate holds exactly the tracked files on the allow list, and says what it left out", { skip: SKIP }, async () => {
  const r = await repository();
  const report = await buildCandidate(r.options);
  assert.deepEqual(report.findings, []);
  assert.equal(report.ok, true);
  assert.deepEqual(files(r.out), ["README.md", "package-lock.json", "package.json", "src/a.ts"]);
  assert.deepEqual(report.leftOut, [".gitignore", "LICENSE", "docs/evidence/record.md", "src/notes.md"]);
  assert.equal(report.licence, "omitted");
});

test("without the owner's confirmation no licence goes out, in a file or in the package's fields", { skip: SKIP }, async () => {
  const r = await repository();
  await buildCandidate(r.options);
  const pkg = JSON.parse(readFileSync(join(r.out, "package.json"), "utf8")) as Record<string, unknown>;
  const lock = JSON.parse(readFileSync(join(r.out, "package-lock.json"), "utf8")) as { packages: Record<string, Record<string, unknown>> };
  assert.equal(pkg.license, undefined);
  assert.equal(pkg.private, true);
  assert.equal(lock.packages[""]?.license, undefined);
  assert.equal(lock.packages["node_modules/y"]?.license, "MIT", "what others declare is not touched");
  assert.ok(!existsSync(join(r.out, "LICENSE")));

  const confirmed = await repository();
  const report = await buildCandidate({ ...confirmed.options, licenceConfirmed: true });
  assert.equal(report.licence, "included");
  assert.equal(readFileSync(join(confirmed.out, "LICENSE"), "utf8"), "licence text\n");
  assert.equal(readFileSync(join(confirmed.out, "package.json"), "utf8"), FILES["package.json"]);
});

test("private notes are cut out, and gaps and owner decisions left open are listed", { skip: SKIP }, async () => {
  const r = await repository();
  const report = await buildCandidate(r.options);
  const readme = readFileSync(join(r.out, "README.md"), "utf8");
  assert.doesNotMatch(readme, /private/i);
  assert.match(readme, /^# Title\nText\.\n/);
  assert.deepEqual(report.open, [{ file: "README.md", line: 3, kind: "PENDING(prov)" }, { file: "README.md", line: 4, kind: "OWNER" }]);
});

test("a private block that is opened and not closed fails the build", { skip: SKIP }, async () => {
  const r = await repository({ "README.md": "a\n<!-- private:start -->\nsecret plans\n" });
  const report = await buildCandidate(r.options);
  assert.equal(report.ok, false);
  assert.deepEqual(report.findings.map((f) => f.rule), ["private-block"]);
  assert.ok(!existsSync(r.out));
});

test("in the tests the private folder becomes an invented one; anywhere else it fails the build", { skip: SKIP }, async () => {
  const base = join(t.dir, `w${made + 1}`, "proj");
  const spelled = [base, base.replaceAll("\\", "/").toLowerCase(), base.replaceAll("\\", "\\\\")].map((p) => `${p}|`).join("\n");
  const good = await repository({ "test/paths.ts": spelled });
  const report = await buildCandidate(good.options);
  assert.deepEqual(report.findings, []);
  const text = readFileSync(join(good.out, "test/paths.ts"), "utf8");
  assert.equal(text, ["C:\\synthetic\\proj|", "c:/synthetic/proj|", "C:\\\\synthetic\\\\proj|"].join("\n"));
  assert.deepEqual(report.rewritten.filter((w) => w.what === "private folder"), [{ file: "test/paths.ts", what: "private folder", count: 3 }]);

  const line = `// kept in ${join(t.dir, `w${made + 1}`, "proj")}`;
  const bad = await repository({ "src/a.ts": `${line}\n` });
  const failed = await buildCandidate(bad.options);
  assert.equal(failed.ok, false);
  // Where this checkout lies is not the builder's doing: under a user's profile the same path is also that person's and a
  // profile folder. What the line holds besides the private folder is what the scanner finds with no private root given.
  const besides = scanFile("src/a.ts", Buffer.from(line), needlesFrom({ ...bad.facts, privateRoots: [] })).map((f) => f.rule);
  assert.ok(!besides.includes("private-path"));
  assert.deepEqual(failed.findings.map((f) => [f.file, f.line, f.rule]).sort(), [...besides, "private-path"].sort().map((rule) => ["src/a.ts", 1, rule]));
  assert.ok(!existsSync(bad.out), "nothing is left where a candidate would be taken from");
});

test("a finding removes the candidate made before it, and the report keeps no matched text", { skip: SKIP }, async () => {
  const r = await repository();
  assert.equal((await buildCandidate(r.options)).ok, true);
  writeFileSync(join(r.repo, "src/a.ts"), "// ask Zed Quillfeather\n");
  const facts = { ...r.facts, gitIdentities: [{ name: "Zed Quillfeather", email: "zq@" + "mailhost.dev" }] };
  const report = await buildCandidate({ ...r.options, facts, allowUncommitted: true });
  assert.equal(report.ok, false);
  assert.ok(!existsSync(r.out));
  assert.doesNotMatch(readFileSync(`${r.out}.report.json`, "utf8"), /quillfeather/i);
});

test("uncommitted changes are refused unless asked for", { skip: SKIP }, async () => {
  const r = await repository();
  writeFileSync(join(r.repo, "src/a.ts"), "export const a = 2;\n");
  await assert.rejects(buildCandidate(r.options), /uncommitted/);
  const report = await buildCandidate({ ...r.options, allowUncommitted: true });
  assert.equal(report.uncommitted, true);
  assert.equal(readFileSync(join(r.out, "src/a.ts"), "utf8"), "export const a = 2;\n");
});

test("a named file that is not there fails the build", { skip: SKIP }, async () => {
  const r = await repository();
  const report = await buildCandidate({ ...r.options, allow: { ...ALLOW, files: [...ALLOW.files, "SECURITY.md"] } });
  assert.equal(report.ok, false);
  assert.deepEqual(report.findings.map((f) => [f.file, f.rule]), [["SECURITY.md", "missing"]]);
});

test("the inventory lists every file of the candidate with its hash", { skip: SKIP }, async () => {
  const r = await repository();
  const report = await buildCandidate(r.options);
  const lines = readFileSync(`${r.out}.inventory.sha256`, "utf8").trimEnd().split("\n");
  assert.deepEqual(lines.map((l) => l.slice(66)), files(r.out));
  for (const line of lines) assert.equal(line.slice(0, 64), createHash("sha256").update(readFileSync(join(r.out, line.slice(66)))).digest("hex"), line);
  assert.equal(report.files.length, lines.length);
  assert.match(report.commit, /^[0-9a-f]{40}$/);
});

test("the output must be outside the repository, and nothing the builder did not make is removed", { skip: SKIP }, async () => {
  const r = await repository();
  for (const destination of [join(r.repo, "out"), r.repo, dirname(r.repo)]) {
    await assert.rejects(buildCandidate({ ...r.options, destination }), /outside the repository/, destination);
  }
  mkdirSync(r.out, { recursive: true });
  writeFileSync(join(r.out, "mine.txt"), "kept");
  await assert.rejects(buildCandidate(r.options), /was not made by this builder/);
  assert.equal(readFileSync(join(r.out, "mine.txt"), "utf8"), "kept");
});

test("a candidate made before is replaced whole", { skip: SKIP }, async () => {
  const r = await repository();
  await buildCandidate(r.options);
  writeFileSync(join(r.out, "stale.txt"), "left by someone");
  await buildCandidate(r.options);
  assert.deepEqual(files(r.out), ["README.md", "package-lock.json", "package.json", "src/a.ts"]);
});

test("assembling looks without writing anything", { skip: SKIP }, async () => {
  const r = await repository();
  const made = await assemble(r.options);
  assert.deepEqual([...made.files.keys()].sort(), ["README.md", "package-lock.json", "package.json", "src/a.ts"]);
  assert.ok(!existsSync(r.out) && !existsSync(`${r.out}.report.json`));
});

test("the command line needs an output folder, and says where a finding is and not what it was", { skip: SKIP }, async () => {
  const said: string[] = [];
  const say = (line: string): void => { said.push(line); };
  assert.equal(await runCli([], { repo: t.dir, say }), 2);
  assert.match(said.join("\n"), /--out/);

  const address = "someone.real@" + "company.org";
  const r = await repository({ "src/a.ts": `// write to ${address}\n` });
  writeFileSync(join(t.dir, "deny.txt"), "SKYHOOK\n# a comment\n");
  said.length = 0;
  assert.equal(await runCli(["--out", r.out, "--deny", join(t.dir, "deny.txt")], { repo: r.repo, say, allow: ALLOW, exceptions: [] }), 1);
  assert.match(said.join("\n"), /src\/a\.ts:1\s+email/);
  assert.doesNotMatch(said.join("\n"), /someone\.real/);

  const clean = await repository();
  said.length = 0;
  assert.equal(await runCli(["--out", clean.out], { repo: clean.repo, say, allow: ALLOW, exceptions: [] }), 0);
  assert.ok(existsSync(join(clean.out, "README.md")));
  assert.match(said.join("\n"), /licence/i);
});

// Git for Windows checks files out with CRLF unless the tree says otherwise; NEXUS reads some of its own sources line by line.
test("a clone made with Git for Windows' default line endings keeps the published files as they are", { skip: SKIP }, async () => {
  assert.ok(PUBLISHED.files.includes(".gitattributes"), "the tree that goes out says it too");
  const attributes = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".gitattributes");
  const from = join(t.dir, "endings", "from"), to = join(t.dir, "endings", "clone");
  mkdirSync(from, { recursive: true });
  if (existsSync(attributes)) writeFileSync(join(from, ".gitattributes"), readFileSync(attributes));
  writeFileSync(join(from, "a.ts"), "export const a = 1;\nexport const b = 2;\n");
  await git(from, ["init", "--initial-branch=main"]);
  await git(from, ["add", "-A", "."]);
  await git(from, ["-c", "user.name=Some Robot", "-c", "user.email=robot@invalid", "commit", "-q", "-m", "one"]);
  await git(t.dir, ["clone", "--quiet", "--config", "core.autocrlf=true", from, to]);
  assert.equal(readFileSync(join(to, "a.ts"), "utf8"), "export const a = 1;\nexport const b = 2;\n");
});

test("a folder that is withheld stays behind although files of its kind are listed", { skip: SKIP }, async () => {
  const r = await repository({ "src/trial/sheet.ts": "export const s = 1;\n", "src/trial2.ts": "export const t = 1;\n" });
  const report = await buildCandidate({ ...r.options, allow: { ...ALLOW, withheld: ["src/trial"] } });
  assert.deepEqual(report.findings, []);
  assert.deepEqual(files(r.out), ["README.md", "package-lock.json", "package.json", "src/a.ts", "src/trial2.ts"]);
  assert.ok(report.leftOut.includes("src/trial/sheet.ts"));
});
