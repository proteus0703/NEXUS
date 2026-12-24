// The archive writer: correct checksums, safe names, and readable by Windows' own unzip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, zipStore } from "../../src/export/zip.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { unzip } from "./helpers.ts";

const WHEN = new Date("2026-12-19T10:20:30.000Z");
const ENTRIES = [
  { name: "report.html", data: Buffer.from("<p>héllo</p>", "utf8") },
  { name: "evidence/RUN-1/EVD-1.txt", data: Buffer.alloc(200_000, 7) },
  { name: "empty.txt", data: Buffer.alloc(0) },
];

test("the checksum is CRC-32", () => {
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
});

test("every entry comes back byte for byte", () => {
  const files = unzip(zipStore(ENTRIES, WHEN));
  assert.deepEqual([...files.keys()], ENTRIES.map((e) => e.name));
  for (const e of ENTRIES) assert.ok(files.get(e.name)!.equals(e.data), e.name);
});

test("names that could leave the folder they are extracted into are refused", () => {
  for (const name of ["../x", "a/../../x", "/x", "C:/x", "a\\b", "", "a//b", "a/./b"]) {
    assert.throws(() => zipStore([{ name, data: Buffer.alloc(0) }], WHEN), /name/i, JSON.stringify(name));
  }
  assert.throws(() => zipStore([ENTRIES[0]!, ENTRIES[0]!], WHEN), /name/i, "a duplicate");
});

test("Windows' own Expand-Archive opens it", { skip: process.platform === "win32" ? false : "Windows only" }, () => {
  const t = tempDir("zip-");
  try {
    const archive = join(t.dir, "package.zip");
    const out = join(t.dir, "out");
    writeFileSync(archive, zipStore(ENTRIES, WHEN));
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath '${archive}' -DestinationPath '${out}'`], { stdio: "pipe" });
    for (const e of ENTRIES) assert.ok(readFileSync(join(out, e.name)).equals(e.data), e.name);
  } finally { t.cleanup(); }
});
