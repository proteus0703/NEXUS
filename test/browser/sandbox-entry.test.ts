// NEXUS-09C: whether Chrome's sandbox can read a browser folder is judged by what the permissions allow, not by the
// capability's identifier appearing in a list. SYNTHETIC permission lists, and one read of a real scratch folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { grantsSandboxRead, SANDBOX_SID, sandboxCanRead, sandboxProblem } from "../../src/browser/sandbox-entry.ts";
import { tempDir } from "../../testkit/tmp.ts";

/** Read and execute, with the right to synchronise, as Windows' own tool grants it. */
const RX = 0x1200a9;
const BOTH = 3; // to folders and files beneath
const rule = (sid = SANDBOX_SID, mask = RX, inheritance = 0, propagation = 0, type = "Allow"): string => `rule\t${type}\t${sid}\t${mask}\t${inheritance}\t${propagation}`;
const top = (...rules: string[]): string => ["item\tfolder", ...rules].join("\n");
const below = (kind: "folder" | "file", ...rules: string[]): string => [`item\t${kind}`, ...rules].join("\n");
const listing = (...items: string[]): string => `${items.join("\n")}\nend\t${items.length}\n`;
const owner = rule("S-1-5-32-544", 0x1f01ff, BOTH);
const good = listing(top(owner, rule(SANDBOX_SID, RX, BOTH)), below("folder", rule(SANDBOX_SID, RX, BOTH)), below("file", owner, rule()));

test("read and execute for the capability, on the folder for what is beneath and on every entry, is what counts", () => {
  assert.equal(grantsSandboxRead(good), true);
});

const bad: Array<[string, string]> = [
  ["no entry at all", listing(top(owner), below("file", owner))],
  ["the capability may read but not execute", listing(top(rule(SANDBOX_SID, 0x120089, BOTH)), below("file", rule(SANDBOX_SID, 0x120089)))],
  ["the entry denies", listing(top(rule(SANDBOX_SID, RX, BOTH, 0, "Deny")), below("file", rule(SANDBOX_SID, RX, 0, 0, "Deny")))],
  ["a deny for everyone beside the entry", listing(top(rule(SANDBOX_SID, RX, BOTH), rule("S-1-1-0", 0x20, BOTH, 0, "Deny")), below("file", rule()))],
  ["a deny on one file only", listing(top(rule(SANDBOX_SID, RX, BOTH)), below("file", rule()), below("file", rule(), rule("S-1-15-2-1", 0x1, 0, 0, "Deny")))],
  ["one file without the entry", listing(top(rule(SANDBOX_SID, RX, BOTH)), below("file", rule()), below("file", owner))],
  ["the folder's entry is not passed to files", listing(top(rule(SANDBOX_SID, RX, 1)), below("file", rule()))],
  ["the folder's entry does not apply to the folder itself", listing(top(rule(SANDBOX_SID, RX, BOTH, 2)), below("file", rule()))],
  ["the folder's entry goes one level only", listing(top(rule(SANDBOX_SID, RX, BOTH, 1)), below("file", rule()))],
  ["an entry that is only for what is beneath a subfolder", listing(top(rule(SANDBOX_SID, RX, BOTH)), below("folder", rule(SANDBOX_SID, RX, BOTH, 2)))],
  ["another identifier that begins the same", listing(top(rule(`${SANDBOX_SID}1`, RX, BOTH)), below("file", rule(`${SANDBOX_SID}1`)))],
  ["a list that stops short", good.replace(/end\t\d+\n$/, "")],
  ["a count that does not match", good.replace(/end\t\d+\n$/, "end\t7\n")],
  ["a line that is not understood", `${good}something\n`],
  ["nothing", ""],
  ["a folder with no rules", listing("item\tfolder")],
];

test("anything less, anything that denies, and anything that cannot be read is not shown to be readable", () => {
  for (const [name, text] of bad) assert.equal(grantsSandboxRead(text), false, name);
});

test("a folder whose permissions cannot be asked for, or have no entry, is refused", { skip: process.platform !== "win32" && "Windows permissions" }, async () => {
  const t = tempDir("sandbox-acl-");
  try {
    mkdirSync(join(t.dir, "sub"));
    writeFileSync(join(t.dir, "sub", "chrome.exe"), "not a program");
    assert.equal(await sandboxCanRead(t.dir), false);
    await assert.rejects(sandboxCanRead(join(t.dir, "not-there")));
    assert.match((await sandboxProblem(join(t.dir, "not-there"), "1.2.3.4"))!, /cannot be shown to read version 1\.2\.3\.4/);
  } finally { t.cleanup(); }
});

// NEXUS-09C.3 (independent review, F-2): through a folder link the permissions read as given while Chrome's sandbox does
// not take effect. The permissions are not asked here: a linked path is refused whatever they say.
test("a browser folder reached through a link, or holding one, is refused", { skip: process.platform !== "win32" && "Windows folder links" }, async () => {
  const t = tempDir("sandbox-link-");
  try {
    const real = join(t.dir, "browsers", "1.2.3.4");
    mkdirSync(join(real, "chrome-win64"), { recursive: true });
    const asked = async (): Promise<boolean> => true;
    assert.equal(await sandboxProblem(real, "1.2.3.4", asked), null);
    symlinkSync(join(t.dir, "browsers"), join(t.dir, "link"), "junction");
    assert.match((await sandboxProblem(join(t.dir, "link", "1.2.3.4"), "1.2.3.4", asked))!, /folder link/);
    const holding = join(t.dir, "holding");
    mkdirSync(holding);
    symlinkSync(join(real, "chrome-win64"), join(holding, "chrome-win64"), "junction");
    assert.match((await sandboxProblem(holding, "1.2.3.4", asked))!, /folder link/);
  } finally {
    rmSync(join(t.dir, "link"), { force: true, recursive: false });
    rmSync(join(t.dir, "holding", "chrome-win64"), { force: true, recursive: false });
    t.cleanup();
  }
});
