// NXR-1/2: what an owner's delegation can and cannot cover. SYNTHETIC: a scratch folder, no program is started.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { classify, decide, delegationDisclosureDigest, grantDelegation, movesFolder, planCommands, verificationCommands, placesOf, redactCommand, revokeDelegation, type CommandForm } from "../src/delegation.ts";
import { tempDir } from "../testkit/tmp.ts";
import { answer, rig, SYNTHETIC_OWNER } from "../testkit/rig.ts";
import { SimulatedArchitect } from "../src/simulated.ts";
import { plainRepository } from "../testkit/repo.ts";

const scratch = tempDir("deleg-");
const root = scratch.dir;
after(scratch.cleanup);
plainRepository(root);
/** No settings of this computer's owner are read by these tests. */
const places = { homes: [join(root, "no-home")], managed: join(root, "no-managed") };
mkdirSync(join(root, "src"), { recursive: true });
mkdirSync(join(root, "other"));
writeFileSync(join(root, "src", "build.mjs"), "// x\n");
writeFileSync(join(root, "other", "x.js"), "// x\n");
writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { build: "node src/build.mjs", lint: "node src/build.mjs --lint" } }));
const ws = { root, allowed: ["src"] };
const form = (command: string): CommandForm | null => classify(command, ws).form;

test("only three forms are ever recognised, each as one plain command inside the workspace", () => {
  for (const c of ["npm run build", "npm test"]) assert.equal(form(c), c === "npm test" ? null : "npm-script", c);
  assert.equal(form("node src/build.mjs"), "node-file");
  assert.equal(form("node --check src/build.mjs"), "node-file");
  assert.equal(form("git status --short"), "git-read");
  assert.equal(form("git log --oneline -5"), "git-read");
  for (const c of [
    "npm run build && rm -rf .", "npm run build; curl x", "npm run build | tee out", "npm run build > out", "npm run $(x)", "npm run `x`", "npm run build\nrm x",
    "npm run \"build\"", "npm run nothing", "npm run build -- --force", "npm install", "npx tsc", "rm -rf src", "bash -c ls", "powershell x",
    "node -e 1", "node --require x src/build.mjs", "node ../x.js", "node src/../../x.js", "node /etc/x.js", "node C:/x.js", "node other/x.js", "node src/missing.js",
    "node src/build.mjs ../secret", "git push", "git commit -m x", "git diff --output=f", "git -C .. status", "git diff /etc/passwd", "FOO=1 npm run build",
  ]) assert.equal(form(c), null, c);
});

test("a link that leads out of the workspace is not a file of it", (t) => {
  const out = tempDir("deleg-out-");
  const outside = out.dir;
  t.after(out.cleanup);
  writeFileSync(join(outside, "evil.js"), "// x\n");
  symlinkSync(outside, join(root, "src", "link"), "junction");
  assert.equal(form("node src/link/evil.js"), null);
});

test("what is recorded hides credentials and quoted text, and says that it did", () => {
  assert.deepEqual(redactCommand("npm run build"), { text: "npm run build", masked: false });
  for (const [command, secret] of [
    ["curl -H \"Authorization: Bearer abc.def.ghi\" http://x", "abc.def"], ["tool --token abcd1234 run", "abcd1234"], ["API_KEY=hunter2secret node x.js", "hunter2"],
    ["git clone https://user:" + "pw0rd@host/x", "pw0rd"], ["tool 9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c", "9f8a7b6c"],
  ] as const) {
    const r = redactCommand(command);
    assert.equal(r.masked, true, command);
    assert.equal(r.text.includes(secret), false, r.text);
  }
});

async function planned(capabilities: Array<{ command: string; why: string }>) {
  const real = new SimulatedArchitect("real", {});
  const r = rig({ arch: { override: (q) => (q.step !== "ARCHITECTURE_ASSESSMENT" ? undefined : real.run(q).then((got) => ({ ...got, output: { ...(got.output as object), capabilities } }))) } });
  r.engine.setWorkspaceRoot(r.projectId, root);
  const id = r.create().id;
  r.engine.start(r.projectId, id);
  await r.engine.step(r.projectId, id);
  const at = { projectId: r.projectId, assignmentId: id, configuration: "sha256:c", folderFixed: true, places };
  const ask = (command: string, over: Record<string, unknown> = {}, tool = "Bash") => decide(r.db, { ...at, tool, input: { command, ...over } });
  const grant = (classes: CommandForm[] = []) => grantDelegation(r.db, { ...at, classes, disclosure: delegationDisclosureDigest(), by: "owner", at: "2026-12-24T00:00:00Z" });
  return { r, id, at, ask, grant };
}

test("the owner's envelope: listed commands run, a granted form goes to the Architect, everything else is the owner's", async () => {
  const p = await planned([{ command: "node src/build.mjs", why: "build" }, { command: "npm install", why: "deps" }, { command: "node -e x.js", why: "eval" }, { command: "node src/later.mjs", why: "to be written" }]);
  assert.equal(p.ask("node src/build.mjs").kind, "none", "nothing is delegated until the owner does it");
  answer(p.r.engine, p.r.projectId, p.id);
  const d = p.grant(["npm-script"]);
  assert.deepEqual(d.commands.map((c) => c.text), ["node src/build.mjs", "node src/later.mjs"], "a command of no recognised form is not taken into the envelope");
  assert.deepEqual(p.ask("node src/build.mjs"), { kind: "allow", basis: "approved-command" });
  assert.equal(p.ask("node src/build.mjs ").kind, "outside", "exactly as approved, or not at all");
  assert.equal(p.ask("npm run lint").kind, "judge");
  assert.equal(p.ask("node --check src/build.mjs").kind, "outside", "a form the owner did not delegate");
  assert.equal(p.ask("npm install").kind, "outside");
  assert.equal(p.ask("node src/build.mjs", { run_in_background: true }).kind, "outside");
  assert.equal(p.ask("node src/build.mjs", { dangerouslyDisableSandbox: true }).kind, "outside");
  assert.equal(p.ask("node src/build.mjs", {}, "PowerShell").kind, "outside");
});

test("an envelope stops holding when it is taken back, when work is stopped, or when what it was given for changes", async () => {
  const p = await planned([{ command: "node src/build.mjs", why: "build" }]);
  answer(p.r.engine, p.r.projectId, p.id);
  p.grant();
  assert.equal(decide(p.r.db, { ...p.at, configuration: "sha256:other", folderFixed: true, places, tool: "Bash", input: { command: "node src/build.mjs" } }).kind, "none", "another provider configuration");
  p.r.engine.haltProject(SYNTHETIC_OWNER, p.r.projectId, "stop");
  p.r.engine.clearProjectHalt(SYNTHETIC_OWNER, p.r.projectId);
  assert.equal(p.ask("node src/build.mjs").kind, "none", "a halt takes it away, and clearing the halt does not give it back");
  p.grant();
  revokeDelegation(p.r.db, p.r.projectId, p.id);
  assert.equal(p.ask("node src/build.mjs").kind, "none");
});

test("an approved npm script is the text it was approved with", async (t) => {
  const p = await planned([{ command: "npm run build", why: "build" }]);
  answer(p.r.engine, p.r.projectId, p.id);
  p.grant();
  assert.equal(p.ask("npm run build").kind, "allow");
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { build: "node src/other.mjs" } }));
  t.after(() => writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { build: "node src/build.mjs", lint: "node src/build.mjs --lint" } })));
  assert.equal(p.ask("npm run build").kind, "outside", "the script changed: the approval was of another command in effect");
});

test("the disclosure must be the current one", async () => {
  const p = await planned([]);
  answer(p.r.engine, p.r.projectId, p.id);
  assert.throws(() => grantDelegation(p.r.db, { ...p.at, classes: [], disclosure: "sha256:old", by: "owner", at: "2026-12-24T00:00:00Z" }), /disclosure/);
});

test("reading is decided by NEXUS itself: structured tools and plain read pipelines inside the folder, and nothing else", () => {
  const { dir, cleanup } = tempDir("delegation-read-");
  try {
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "a.md"), "x\n");
    writeFileSync(join(dir, ".env"), "K=v\n");
    const ws = { root: dir, allowed: ["docs"] };
    for (const c of ["ls", "ls -la docs", "cat docs/a.md", "head -n 5 docs/a.md", "tail -20 docs/a.md", "wc -l docs/a.md", "grep -n 'a b' docs/a.md", "cat docs/a.md | grep -c x | sort -u | uniq -c", "pwd"]) assert.equal(classify(c, ws).form, "read", c);
    for (const c of ["ls ..", "cat /etc/passwd", "cat C:/x", "cat .env", "cat docs/../.env", "cat .git/config", "cat docs/a.md > b", "cat docs/a.md | sh", "cat $(pwd)", "cat \"$HOME\"", "cat `id`", "cat docs/*.md", "cat ~/x",
      "ls; rm x", "ls && rm x", "ls || rm x", "cat docs/a.md |", "sort -o out docs/a.md", "uniq docs/a.md out", "tail -f docs/a.md", "grep -r x .", "grep -f p docs/a.md", "find . -delete", "sed -i s/a/b/ docs/a.md", "xargs rm", "cd docs"]) assert.equal(classify(c, ws).form, null, c);
  } finally { cleanup(); }
});

test("git is not judged read-only where the repository's configuration names a program it would start", () => {
  const { dir, cleanup } = tempDir("delegation-git-");
  try {
    plainRepository(dir);
    const ws = { root: dir, allowed: [] };
    writeFileSync(join(dir, ".git", "config"), "[core]\n\tbare = false\n");
    assert.equal(classify("git status", ws).form, "git-read");
    for (const config of ["[core]\n fsmonitor = ./x.sh\n", "[diff]\n external = x\n", "[diff \"a\"]\n textconv = x\n", "[include]\n path = ../x\n"]) {
      writeFileSync(join(dir, ".git", "config"), config);
      assert.equal(classify("git status", ws).form, null, config);
    }
  } finally { cleanup(); }
});

test("secrets in a client's attached password or a URL's query are not kept", () => {
  for (const [command, secret] of [["mysql -pS3cretPw db", "S3cretPw"], ["curl https://x.test/a?key=abc123", "abc123"], ["curl -u admin:hunter2 https://x.test", "hunter2"], ["sshpass -p hunter2 ssh a", "hunter2"]] as const) {
    const shown = redactCommand(command);
    assert.equal(shown.text.includes(secret), false, command);
    assert.equal(shown.masked, true);
  }
  assert.equal(redactCommand("mkdir -p docs/x").masked, false);
});

test("the reading tools are allowed only inside the folder, and nothing is where the project's provider settings could move it", async () => {
  const r = rig({ arch: {} });
  const own = tempDir("deleg-tools-");
  try {
    mkdirSync(join(own.dir, "docs"), { recursive: true });
    r.engine.setWorkspaceRoot(r.projectId, own.dir);
    const id = r.create().id;
    r.engine.start(r.projectId, id);
    await r.engine.runToWait(r.projectId, id);
    answer(r.engine, r.projectId, id);
    grantDelegation(r.db, { projectId: r.projectId, assignmentId: id, configuration: "sha256:c", classes: ["read"], disclosure: delegationDisclosureDigest(), by: "owner", at: "2026-12-24T00:00:00Z" });
    const ask = (tool: string, input: Record<string, unknown>) => decide(r.db, { projectId: r.projectId, assignmentId: id, configuration: "sha256:c", folderFixed: true, places, tool, input }).kind;
    assert.equal(ask("Read", { file_path: join(own.dir, "docs", "a.md") }), "allow");
    for (const [tool, input] of [["Read", { file_path: "../x" }], ["Read", { file_path: ".env" }], ["Read", {}], ["Grep", { pattern: "x", path: ".git" }], ["Grep", { pattern: "x", glob: "../*" }], ["Glob", { pattern: "../**" }], ["Glob", { pattern: "**/.env" }], ["Read", { file_path: "docs/a.md", extra: 1 }], ["Write", { file_path: "docs/a.md" }]] as const) {
      assert.equal(ask(tool, input), "outside", `${tool} ${JSON.stringify(input)}`);
    }
    assert.equal(ask("Bash", { command: "ls docs" }), "allow");
    mkdirSync(join(own.dir, ".claude"));
    writeFileSync(join(own.dir, ".claude", "settings.local.json"), JSON.stringify({ env: { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "0" } }));
    assert.equal(ask("Bash", { command: "ls docs" }), "outside");
  } finally { own.cleanup(); }
});

test("R-1: git is delegated only for a plain repository of the folder's own, whose settings and files are known to start nothing", () => {
  const made: Array<() => void> = [];
  const fresh = (): { dir: string; ws: { root: string; allowed: string[]; homes: string[] } } => {
    const t = tempDir("deleg-r1-");
    made.push(t.cleanup);
    const dir = join(t.dir, "project");
    mkdirSync(join(t.dir, "home"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    plainRepository(dir);
    return { dir, ws: { root: dir, allowed: ["src"], homes: [join(t.dir, "home")] } };
  };
  try {
    const ok = fresh();
    writeFileSync(join(ok.dir, ".git", "config"), "[core]\n\tautocrlf = true\n[remote \"origin\"]\n\turl = x\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch \"main\"] remote = origin\n");
    writeFileSync(join(ok.dir, ".gitattributes"), "* text=auto eol=lf\n");
    writeFileSync(join(ok.ws.homes[0]!, ".gitconfig"), "[user]\n\tname = A\n[filter \"lfs\"]\n\tclean = git-lfs clean -- %f\n[alias]\n\tco = checkout\n");
    for (const c of ["git status", "git ls-files | wc -l"]) assert.notEqual(classify(c, ok.ws).form, null, c);

    const spoil: Array<[string, (dir: string, home: string) => void]> = [
      ["a key on its section's line", (d) => writeFileSync(join(d, ".git", "config"), "[core] fsmonitor = ./x.sh\n")],
      ["a signing program", (d) => writeFileSync(join(d, ".git", "config"), "[log]\n showSignature = true\n[gpg]\n program = ./x\n")],
      ["a key that is not known", (d) => writeFileSync(join(d, ".git", "config"), "[core]\n somethingNew = 1\n")],
      ["a continued line", (d) => writeFileSync(join(d, ".git", "config"), "[core]\n bare = \\\n false\n")],
      ["a folder inside another repository", (d) => renameSync(join(d, ".git"), join(d, "..", ".git"))],
      ["a repository inside it", (d) => plainRepository(join(d, "src", "inner"))],
      ["a submodule list", (d) => writeFileSync(join(d, ".gitmodules"), "[submodule \"a\"]\n")],
      ["a filter named by the files", (d) => writeFileSync(join(d, "src", ".gitattributes"), "* filter=lfs\n")],
      ["a hook git runs when it refreshes", (d) => { mkdirSync(join(d, ".git", "hooks")); writeFileSync(join(d, ".git", "hooks", "post-index-change"), "x"); }],
      ["a shared settings folder", (d) => writeFileSync(join(d, ".git", "commondir"), "../x\n")],
      ["the user's external diff", (_d, h) => writeFileSync(join(h, ".gitconfig"), "[diff]\n external = x\n")],
      ["the user's hooks folder", (_d, h) => { mkdirSync(join(h, ".config", "git"), { recursive: true }); writeFileSync(join(h, ".config", "git", "config"), "[core]\n hooksPath = x\n"); }],
    ];
    for (const [what, change] of spoil) {
      const f = fresh();
      change(f.dir, f.ws.homes[0]!);
      assert.equal(classify("git status", f.ws).form, null, what);
      assert.equal(classify("git ls-files | wc -l", f.ws).form, null, what);
    }
  } finally { for (const cleanup of made) cleanup(); }
});

test("R-3: the folder is not taken as fixed where any provider settings file sets the variable otherwise, or cannot be read", () => {
  const t = tempDir("deleg-r3-");
  try {
    const at = { project: join(t.dir, "p"), home: join(t.dir, "h"), managed: join(t.dir, "m") };
    const places = { homes: [at.home], managed: at.managed };
    for (const dir of [at.project, at.home, at.managed]) mkdirSync(dir);
    const set = (value: string) => JSON.stringify({ env: { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: value } });
    assert.equal(movesFolder(at.project, places), false);
    assert.equal(movesFolder(at.project, placesOf({})), true, "with no home folder known, the user's settings cannot be checked");
    for (const file of [join(at.home, ".claude", "settings.json"), join(at.home, ".claude", "remote-settings.json"), join(at.project, ".claude", "settings.json"), join(at.project, ".claude", "settings.local.json"), join(at.managed, "managed-settings.json"), join(at.managed, "managed-settings.d", "10-x.json")]) {
      mkdirSync(dirname(file), { recursive: true });
      for (const [text, moves] of [[set("0"), true], ["{ not json", true], [set("1"), false], ["{\"env\":{\"OTHER\":\"0\"}}", false]] as const) {
        writeFileSync(file, text);
        assert.equal(movesFolder(at.project, places), moves, `${file} ${text}`);
      }
      rmSync(file);
    }
  } finally { t.cleanup(); }
});

test("R-4: a login's password and what is piped from echo are not kept", () => {
  for (const [command, secret] of [["docker login -p hunter2 reg.test", "hunter2"], ["docker login -u me -phunter2", "hunter2"], ["echo hunter2 | docker login --password-stdin", "hunter2"], ["printf %s hunter2 | sudo -S ls", "hunter2"], ["cat <<< hunter2", "hunter2"]] as const) {
    const shown = redactCommand(command);
    assert.equal(shown.text.includes(secret), false, `${command} -> ${shown.text}`);
    assert.equal(shown.masked, true);
  }
  assert.equal(redactCommand("echo done").masked, false);
});

test("R-5: a delegated read never waits for input and never names a Windows device", () => {
  const t = tempDir("deleg-r5-");
  try {
    writeFileSync(join(t.dir, "a.txt"), "x\n");
    const ws = { root: t.dir, allowed: [] };
    for (const c of ["cat", "cat -n", "head", "tail -n 5", "wc -l", "grep x", "sort", "sort -u | wc -l", "cat CON", "cat nul", "cat docs/AUX.txt", "head COM1", "wc LPT1", "ls CONIN$", "cat a.txt CON"]) assert.equal(classify(c, ws).form, null, c);
    for (const c of ["cat a.txt | grep x", "cat a.txt | sort | uniq -c", "ls | wc -l", "grep x a.txt", "cat console.md"]) assert.equal(classify(c, ws).form, "read", c);
  } finally { t.cleanup(); }
});

test("LQ-4: the plan's verification commands are registered as written, and only plain test commands of the workspace", () => {
  const root = tempDir("verify-");
  try {
    writeFileSync(join(root.dir, "package.json"), JSON.stringify({ scripts: { test: "node --test", check: "node --check a.js" } }));
    const ws = { root: root.dir, allowed: ["temperature.test.js"] };
    const listed = (...commands: string[]) => verificationCommands(commands.map((command) => ({ command })), ws);
    assert.deepEqual(listed("node --test temperature.test.js", "npm test", "npm run check"), ["node --test temperature.test.js", "npm test", "npm run check"]);
    assert.deepEqual(listed("node -e 1", "node temperature.js", "npm install", "git push", "node --test a.test.js b.test.js", "node --test ../x.test.js", "node --test temperature.test.js && del x", "npm run missing"), []);
  } finally { root.cleanup(); }
});

test("V-7: the commands shown for delegating are only ones that could ever run", () => {
  const root = tempDir("listable-");
  try {
    writeFileSync(join(root.dir, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
    const plan = { verification: ["npm test", "node --test a.test.js", "node --test .env.js", "npm run missing", "node --test elsewhere.test.js", "node -e 1"].map((command) => ({ command })) };
    assert.deepEqual(planCommands(plan, { root: root.dir, allowed: ["a.test.js"] }).map((c) => c.command), ["npm test", "node --test a.test.js"]);
  } finally { root.cleanup(); }
});
