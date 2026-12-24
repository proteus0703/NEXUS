// Who can change NEXUS's own files (NEXUS-07, finding iso-1), with invented answers except where it says so.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectFolderAccess, folderStartupLines, parseAccess } from "../../src/host/folder-access.ts";

const ME = "S-1-5-21-1-2-3-1001";
const OTHER = "S-1-5-21-1-2-3-1002";
const SYSTEM = "S-1-5-18";
const ADMINS = "S-1-5-32-544";
const AUTHENTICATED = "S-1-5-11";
const USERS = "S-1-5-32-545";
const FULL = 0x1f01ff;
const MODIFY = 0x1301bf;
const READ_AND_RUN = 0x1200a9;

const rule = (sid: string, mask: number, name: string, type = "Allow"): string => `rule\t${type}\t${sid}\t${mask}\t${name}`;
const said = (...lines: string[]): string => [`me\t${ME}`, `owner\t${ADMINS}\tBUILTIN\\Administrators`, ...lines].join("\r\n") + "\r\n";
const look = (text: string) => detectFolderAccess(["C:\\nexus"], { platform: "win32", probe: async () => text });
const ours = [rule(SYSTEM, FULL, "NT AUTHORITY\\SYSTEM"), rule(ADMINS, FULL, "BUILTIN\\Administrators"), rule(ME, FULL, "PC\\me")];

test("a folder only the owner, SYSTEM and Administrators can change is private", async () => {
  assert.deepEqual(await look(said(...ours)), { state: "private", others: [] });
  // Reading and running are not changing; the placeholder for whoever creates a file is not an account.
  assert.deepEqual(await look(said(...ours, rule(USERS, READ_AND_RUN, "BUILTIN\\Users"), rule("S-1-3-0", 0x10000000, "CREATOR OWNER"))), { state: "private", others: [] });
});

test("any other account that may change it is named once, whatever form the right takes", async () => {
  assert.deepEqual(await look(said(...ours, rule(AUTHENTICATED, MODIFY, "NT AUTHORITY\\Authenticated Users"), rule(AUTHENTICATED, MODIFY, "NT AUTHORITY\\Authenticated Users"))),
    { state: "shared", others: ["NT AUTHORITY\\Authenticated Users"] });
  for (const mask of [0x2, 0x4, 0x40, 0x10000, 0x40000, 0x80000, 0x40000000, 0x10000000]) {
    assert.deepEqual(await look(said(...ours, rule(OTHER, mask, "PC\\other"))), { state: "shared", others: ["PC\\other"] }, `0x${mask.toString(16)}`);
  }
  // The generic read bit makes the number negative, and it is still only reading.
  assert.equal((await look(said(...ours, rule(USERS, -2147483648 | 0x20000000, "BUILTIN\\Users")))).state, "private");
});

test("a folder owned by another account counts, since its owner can give itself the rights", async () => {
  const text = [`me\t${ME}`, `owner\t${OTHER}\tPC\\other`, ...ours].join("\n");
  assert.deepEqual(await look(text), { state: "shared", others: ["PC\\other"] });
});

test("a rule that denies is not taken to make up for one that allows", async () => {
  const report = await look(said(...ours, rule(AUTHENTICATED, MODIFY, "Authenticated Users"), rule(AUTHENTICATED, MODIFY, "Authenticated Users", "Deny")));
  assert.equal(report.state, "shared");
});

test("an answer that cannot be read is unknown, never private", async () => {
  for (const text of ["", "nonsense", said(), said("rule\tAllow\tnot-a-sid\t2\tx"), said("rule\tAllow\tS-1-5-11\tmany\tx"), `owner\t${ADMINS}\ta\n${ours.join("\n")}`]) {
    assert.equal((await look(text)).state, "unknown", JSON.stringify(text));
    assert.throws(() => parseAccess(text));
  }
  const failed = await detectFolderAccess(["C:\\nexus"], { platform: "win32", probe: async () => { throw new Error("C:\\Users\\someone\\nexus not found"); } });
  assert.deepEqual(failed, { state: "unknown", others: [], reason: "the permissions could not be read" });
  assert.equal((await detectFolderAccess(["/nexus"], { platform: "linux" })).state, "unknown");
});

test("the start-up output warns, names who, and says that NEXUS changes nothing", () => {
  assert.deepEqual(folderStartupLines({ state: "private", others: [] }), []);
  const shared = folderStartupLines({ state: "shared", others: ["NT AUTHORITY\\Authenticated Users"] }).join("\n");
  assert.match(shared, /^WARNING: /);
  assert.match(shared, /NT AUTHORITY\\Authenticated Users/);
  assert.match(shared, /NEXUS changes no permission/);
  assert.match(folderStartupLines({ state: "unknown", others: [], reason: "why" }).join("\n"), /^WARNING: .*could not be determined: why/);
});

test("on Windows the permissions of a real folder are read, and nothing is changed", { skip: process.platform !== "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "nexus-access-"));
  try {
    const report = await detectFolderAccess([dir]);
    assert.notEqual(report.state, "unknown", report.reason);
    assert.ok(!report.others.some((name) => /\\SYSTEM$|\\Administrators$/.test(name)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
