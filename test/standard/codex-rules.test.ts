// CI-F1: Codex's own rules stay in force in a NEXUS run. A restrictive rule applies; a rule that would let a command out of the role's sandbox (as
// observed with the installed program: an "allow" rule writes in the read-only sandbox) stops the run before anything is started.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexRulesProblem } from "../../src/runner/codex-rules.ts";
import { tempDir } from "../../testkit/tmp.ts";

const RESTRICTIVE = [
  'prefix_rule(pattern=["git", "push"], decision="forbidden", justification="not here")',
  "# a comment, with allow and prefix_rule( in it",
  "prefix_rule(\n    pattern = [[\"rm\", \"del\"], \"-rf\"],\n    decision = 'prompt',\n)",
  'network_rule(host="example.invalid", protocol="https", decision="forbidden")',
  'prefix_rule(pattern=["echo"], decision="forbidden", justification="decision=\\"allow\\" # (")',
  "",
].join("\n");
const PERMISSIVE = [
  'prefix_rule(pattern=["Set-Content"], decision="allow")',
  'prefix_rule(pattern=["Set-Content"])',
  'prefix_rule(pattern=["a"], justification="decision=\\"forbidden\\"")',
  'network_rule(host="example.invalid", protocol="https", decision="allow")',
  'p = prefix_rule\np(pattern=["a"])',
  'prefix_rule(pattern=["a"], decision="forbidden" if False else "allow")',
  'prefix_rule(pattern=["a"], decision=verdict)',
  'prefix_rule(pattern=[f("a")], decision="forbidden")',
  'prefix_rule(pattern=["a"], decision="forbidden")\nhost_executable(name="git", paths=["C:/x/git.exe"])',
  'prefix_rule(pattern=["a"], decision="forbidden"',
];

function world() {
  const t = tempDir("codex-rules-");
  const home = join(t.dir, "owner"), repo = join(t.dir, "repo"), ws = join(repo, "sub");
  for (const d of [join(home, ".codex", "rules"), ws, join(repo, ".git")]) mkdirSync(d, { recursive: true });
  return { ...t, home, repo, ws, env: { USERPROFILE: home }, user: join(home, ".codex", "rules", "default.rules") };
}

test("no rules, or only restrictive ones, stop nothing", (c) => {
  const w = world();
  c.after(w.cleanup);
  assert.equal(codexRulesProblem(w.env, w.ws), null);
  assert.equal(codexRulesProblem({ USERPROFILE: join(w.dir, "nobody") }, w.ws), null);
  writeFileSync(w.user, RESTRICTIVE);
  assert.equal(codexRulesProblem(w.env, w.ws), null);
});

test("anything else in the owner's rules stops the run, and the file is named", (c) => {
  const w = world();
  c.after(w.cleanup);
  for (const text of PERMISSIVE) {
    writeFileSync(w.user, `${RESTRICTIVE}${text}\n`);
    assert.match(codexRulesProblem(w.env, w.ws) ?? "", /default\.rules/, text);
  }
  // The program reads the Windows profile, whatever HOME says.
  assert.match(codexRulesProblem({ HOME: join(w.dir, "nobody"), ...w.env }, w.ws) ?? "", /default\.rules/);
});

test("rules of the project's own are not applied in a NEXUS run, so their presence stops it", (c) => {
  for (const where of ["ws", "repo"] as const) {
    const w = world();
    c.after(w.cleanup);
    const dir = join(w[where], ".codex", "rules");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "own.rules"), RESTRICTIVE);
    assert.match(codexRulesProblem(w.env, w.ws) ?? "", /own\.rules/, where);
  }
});

test("what cannot be told stops the run: no profile folder, or a rules entry that cannot be read", (c) => {
  const w = world();
  c.after(w.cleanup);
  assert.notEqual(codexRulesProblem({}, w.ws), null);
  mkdirSync(w.user); // a folder where a file is expected
  assert.notEqual(codexRulesProblem(w.env, w.ws), null);
});
