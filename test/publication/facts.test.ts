// What the publication scanner is told about the computer it runs on: read at run time, never written into the source.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { findGit } from "../../src/execution/discovery.ts";
import { gatherFacts, git } from "../../tools/publication/facts.ts";
import { tempDir } from "../../testkit/tmp.ts";

const SKIP = findGit() === null ? "BLOCKED: git was not found" : false;
const t = tempDir("facts-");
after(() => t.cleanup());

test("the identities of git's global and repository settings, the account, the computer and the repository's folders", { skip: SKIP }, async () => {
  const home = join(t.dir, "home"), project = join(t.dir, "proj"), repo = join(project, "repo");
  for (const d of [home, repo]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Zed Quillfeather\n\temail = zq@" + "mailhost.dev\n");
  await git(repo, ["init", "--initial-branch=main"]);
  await git(repo, ["config", "user.name", "Some Robot"]);
  await git(repo, ["config", "user.email", "robot@invalid"]);

  const facts = await gatherFacts(repo, { home, denied: ["SKYHOOK", "", "  "] });
  assert.ok(facts.gitIdentities.some((i) => i.name === "Zed Quillfeather" && i.email === "zq@" + "mailhost.dev"));
  assert.ok(facts.gitIdentities.some((i) => i.name === "Some Robot" && i.email === "robot@invalid"));
  assert.equal(facts.userName, userInfo().username);
  assert.equal(facts.hostName, hostname());
  assert.equal(facts.homeDir, home);
  assert.deepEqual(facts.privateRoots, [repo, project]);
  assert.deepEqual(facts.denied, ["SKYHOOK"]);
});

test("a folder that is no git repository is refused", { skip: SKIP }, async () => {
  const plain = join(t.dir, "plain");
  mkdirSync(plain, { recursive: true });
  await assert.rejects(gatherFacts(plain), /not a git repository/);
});
