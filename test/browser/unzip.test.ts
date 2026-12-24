// Unpacking a browser archive (tools/unzip.ts): an archive is someone else's data, and nothing in it may write outside the
// folder it is unpacked into, or be more than it says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { unzip } from "../../tools/unzip.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { makeZip, type Entry } from "../../testkit/zip.ts";

const LIMITS = { maxEntries: 50, maxEntryBytes: 100_000, maxTotalBytes: 150_000 };

async function unpack(zip: Buffer, check: (into: string, root: string, files: string[] | Error) => void): Promise<void> {
  const t = tempDir("zip-");
  try {
    const archive = join(t.dir, "a.zip");
    const into = join(t.dir, "deep", "er", "into");
    mkdirSync(into, { recursive: true });
    writeFileSync(archive, zip);
    const result = await unzip(archive, into, LIMITS).catch((e: Error) => e);
    check(into, t.dir, result);
  } finally { t.cleanup(); }
}

test("files and folders are unpacked as the archive holds them, stored or compressed, with or without ZIP64", async () => {
  const entries: Entry[] = [{ name: "chrome-win64/" }, { name: "chrome-win64/chrome.exe", data: "not a program".repeat(100) }, { name: "chrome-win64/locales/en-US.pak", data: "p", method: 0 }, { name: "chrome-win64/empty" }];
  for (const zip64 of [false, true]) {
    await unpack(makeZip(entries, { zip64 }), (into, _root, result) => {
      assert.deepEqual(result, ["chrome-win64/chrome.exe", "chrome-win64/locales/en-US.pak", "chrome-win64/empty"], `zip64 ${zip64}`);
      assert.equal(readFileSync(join(into, "chrome-win64", "chrome.exe"), "utf8"), "not a program".repeat(100));
      assert.equal(readFileSync(join(into, "chrome-win64", "locales", "en-US.pak"), "utf8"), "p");
    });
  }
});

test("a name that could lead out of the folder, or that Windows would read otherwise, refuses the whole archive", async () => {
  const names = ["../escaped", "a/../../escaped", "/escaped", "C:/escaped", "C:escaped", "a\\..\\escaped", "\\\\server\\share\\x", "a/file:stream", "a/./b", "a//b",
    "a/trailing.", "a/trailing ", "a/CON", "a/nul.txt", "a/com1", "a/\u0001", "a/b\u0000c", "", "..", "a/.."];
  for (const name of names) {
    await unpack(makeZip([{ name: "fine", data: "x" }, { name, data: "y" }]), (into, root, result) => {
      assert.ok(result instanceof Error, JSON.stringify(name));
      assert.match(result.message, /name/, JSON.stringify(name));
      assert.deepEqual(readdirSync(into), [], "nothing is unpacked at all");
      assert.ok(!existsSync(join(root, "escaped")) && !existsSync(join(root, "deep", "escaped")));
    });
  }
});

test("an archive that is more, or other, than it says is refused", async () => {
  const cases: Array<[string, Entry[], RegExp]> = [
    ["a link", [{ name: "a", data: "/etc/passwd", mode: 0o120777 }], /link/],
    ["a device", [{ name: "a", data: "", mode: 0o020666 }], /special/],
    ["two of one name", [{ name: "A.txt", data: "1" }, { name: "a.txt", data: "2" }], /twice/],
    ["a file where a folder is", [{ name: "a", data: "1" }, { name: "a/b", data: "2" }], /twice|folder/],
    ["a wrong checksum", [{ name: "a", data: "1", crc: 1 }], /checksum/],
    ["more than it declares", [{ name: "a", data: "x".repeat(1000), declaredSize: 10 }], /size/],
    ["less than it declares", [{ name: "a", data: "x", declaredSize: 10 }], /size/],
    ["a file too large", [{ name: "a", data: "x", declaredSize: 100_001 }], /too large/],
    ["too much altogether", [{ name: "a", data: "x".repeat(90_000) }, { name: "b", data: "x".repeat(90_000) }], /too large/],
    ["too many", Array.from({ length: 51 }, (_, i) => ({ name: `f${i}` })), /more than 50/],
    ["encrypted", [{ name: "a", data: "1", flags: 1 }], /encrypted/],
    ["a method not known", [{ name: "a", data: "1", method: 12 }], /method/],
    ["another name inside than outside", [{ name: "a", data: "1", localName: "b" }], /name/],
  ];
  for (const [label, entries, why] of cases) {
    await unpack(makeZip(entries), (_into, _root, result) => {
      assert.ok(result instanceof Error, label);
      assert.match(result.message, why, label);
    });
  }
  for (const junk of [Buffer.alloc(0), Buffer.from("not an archive at all"), makeZip([{ name: "a", data: "1" }]).subarray(0, 40)]) {
    await unpack(junk, (_into, _root, result) => assert.ok(result instanceof Error));
  }
});
