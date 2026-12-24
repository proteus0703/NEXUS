// W5: looking for programs by itself stays on this computer's own drives. A network share, a mapped drive and a link that
// leads to either are not looked into, and are not even touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localFiles, parseDrives } from "../../src/host/local-files.ts";
import { installedPrograms } from "../../src/providers/installed.ts";
import { findProgram } from "../../src/runner/native-launcher.ts";

const windows = { skip: process.platform !== "win32" };
/** A file system that records what is looked at, with the links given. */
function fake(links: Record<string, string> = {}) {
  const touched: string[] = [];
  return {
    touched,
    fs: {
      lstatSync: (p: string) => { touched.push(p); return { isSymbolicLink: () => p in links }; },
      readlinkSync: (p: string) => links[p]!,
    },
  };
}

test("only a full path on a drive of this computer counts; a share, a mapped drive and a link to one are not touched", windows, () => {
  const f = fake({ "C:\\Users\\someone\\AppData": "\\\\server\\profiles\\a", "C:\\tools": "Z:\\tools", "C:\\ok": "D:\\real" });
  const local = localFiles(new Set(["C", "D"]), "C:", f.fs as never);
  assert.equal(local("C:\\Program Files\\x.exe"), true);
  assert.equal(local("d:\\x.exe"), true);
  assert.equal(local("C:\\ok\\x.exe"), true);
  for (const p of ["\\\\server\\share\\x.exe", "//server/share/x.exe", "\\\\?\\UNC\\server\\s\\x.exe", "Z:\\x.exe", "x.exe", "\\x.exe", "C:x.exe",
    "C:\\Users\\someone\\AppData\\Local\\x.exe", "C:\\tools\\x.exe"]) assert.equal(local(p), false, p);
  assert.ok(f.touched.every((p) => /^[CD]:/i.test(p)), f.touched.join(" "));
});

test("where the drives could not be read, only the system drive is looked at", windows, () => {
  const local = localFiles(null, "C:", fake().fs as never);
  assert.equal(local("C:\\x.exe"), true);
  assert.equal(local("D:\\x.exe"), false);
});

test("Windows' list of drives is read only when it came through whole", () => {
  assert.deepEqual(parseDrives("C:\\\r\nD:\\\r\nOK\r\n"), new Set(["C", "D"]));
  assert.equal(parseDrives("C:\\\r\n"), null);
  assert.equal(parseDrives("OK\r\n"), null);
});

test("the scan and the search for a program both pass over what is not local, and a folder named there is refused", windows, () => {
  const dir = mkdtempSync(join(tmpdir(), "local-"));
  try {
    const [near, far] = [join(dir, "near"), join(dir, "far")];
    for (const d of [near, far]) { mkdirSync(d); writeFileSync(join(d, "claude.exe"), "MZ"); }
    const local = (p: string): boolean => !p.startsWith(far);
    const env = { PATH: `${far};${near}` };
    assert.equal(installedPrograms(env, null, local).find((i) => i.id === "claude-code")!.at, join(near, "claude.exe"));
    assert.throws(() => installedPrograms(env, far, local), /drive of this computer|this computer/);
    assert.equal(findProgram(env, join(dir, "work"), "claude", null, local), join(near, "claude.exe"));
    assert.throws(() => findProgram({ PATH: far }, join(dir, "work"), "claude", null, local), /network/);
    // A location the owner typed is theirs to choose.
    assert.equal(findProgram(env, join(dir, "work"), "claude", join(far, "claude.exe"), local), join(far, "claude.exe"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
