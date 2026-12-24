/**
 * Offline verification of NEXUS evidence (NEXUS-08, D12). It reads; the one thing it writes is a receipt you ask for.
 *
 *   node tools/verify-package.ts <package.zip | unpacked folder> [--receipt FILE] [--manifest-digest HEX]
 *        [--key-fingerprint HEX] [--write-receipt FILE]
 *   node tools/verify-package.ts --record <nexus.db> [--receipt FILE]... [--chain-head ENTRIES:HEX]...
 *   node tools/verify-package.ts --key <NEXUS data folder>
 *
 * Exit code 0: verified against something noted outside. 1: something is wrong. 2: the command was not understood.
 * 3: nothing wrong was found, and nothing verifies it. See docs/integrity.md.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkRecord, type ChainHead } from "../src/export/chain.ts";
import { existingSigningKey, KEY_FILE } from "../src/export/signing.ts";
import { checkPackage, parseReceipt, readPackageArchive, type Expected, type Receipt } from "../src/export/verify.ts";

const MAX_BYTES = 512 * 1024 * 1024;
const USAGE = `usage:
  node tools/verify-package.ts <package.zip | unpacked folder> [--receipt FILE] [--manifest-digest HEX] [--key-fingerprint HEX] [--write-receipt FILE]
  node tools/verify-package.ts --record <nexus.db> [--receipt FILE]... [--chain-head ENTRIES:HEX]...
  node tools/verify-package.ts --key <NEXUS data folder>`;

function usage(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}
function fail(reasons: string): never {
  console.log(`RESULT: FAILED: ${reasons}`);
  process.exit(1);
}
const say = (label: string, value: string): void => console.log(`${label.padEnd(20)}${value}`);

/** An unpacked package: plain files only. */
function folderFiles(root: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let total = 0;
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const found = lstatSync(path);
      if (found.isDirectory()) walk(path, `${prefix}${name}/`);
      else if (!found.isFile()) throw new Error(`${JSON.stringify(prefix + name)} is not a plain file`);
      else {
        if ((total += found.size) > MAX_BYTES || out.size >= 100_000) throw new Error("the folder is far larger than a package");
        out.set(prefix + name, readFileSync(path));
      }
    }
  };
  walk(root, "");
  return out;
}

const args = process.argv.slice(2);
let mode: "package" | "record" | "key" = "package";
let target: string | undefined;
const receiptFiles: string[] = [];
const heads: ChainHead[] = [];
let manifestDigest: string | undefined;
let keyFingerprint: string | undefined;
let writeReceipt: string | undefined;
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  const value = (): string => args[++i] ?? usage(`${a} needs a value`);
  if (a === "--record" || a === "--key") {
    if (target !== undefined) usage("one thing is verified at a time");
    mode = a === "--record" ? "record" : "key";
    target = value();
  } else if (a === "--receipt") receiptFiles.push(value());
  else if (a === "--manifest-digest") manifestDigest = value();
  else if (a === "--key-fingerprint") keyFingerprint = value();
  else if (a === "--write-receipt") writeReceipt = value();
  else if (a === "--chain-head") {
    const found = /^(\d{1,12}):([0-9a-fA-F]{64})$/.exec(value());
    if (!found) usage("--chain-head is ENTRIES:HEX, as printed");
    heads.push({ entries: Number(found[1]), head: found[2]!.toLowerCase() });
  } else if (a.startsWith("-")) usage(`unknown option ${a}`);
  else if (target !== undefined) usage("one thing is verified at a time");
  else target = a;
}
if (target === undefined) usage("nothing to verify was named");
if (mode !== "package" && (manifestDigest !== undefined || keyFingerprint !== undefined || writeReceipt !== undefined)) usage("that option is for a package");
if (mode !== "record" && heads.length > 0) usage("--chain-head is checked against the record: use --record");
if (mode === "package" && receiptFiles.length > 1) usage("a receipt is for one package: give one");
if (writeReceipt !== undefined && existsSync(writeReceipt)) usage(`${writeReceipt} exists already; a noted receipt is not written over`);

try {
  const receipts: Receipt[] = receiptFiles.map((f) => parseReceipt(readFileSync(f, "utf8")));
  if (mode === "key") {
    const key = existingSigningKey(target);
    if (!key) fail(`there is no ${KEY_FILE} in that folder`);
    say("signing key", key.fingerprint);
    console.log("Note it somewhere this computer cannot write. It names the key; it verifies no package by itself.");
  } else if (mode === "record") {
    const db = new DatabaseSync(target, { readOnly: true });
    db.exec("BEGIN"); // one moment of the record, also while NEXUS is writing to it
    const noted = [...heads, ...receipts.flatMap((r) => (r.chain ? [r.chain] : []))];
    const found = checkRecord(db, noted);
    db.close();
    say("record chain", found.chained ? `${found.entries} entries, head ${found.head}` : "none: this record is unchained (never sealed)");
    if (found.unsealed > 0) say("not yet sealed", `${found.unsealed} row(s): nothing shows whether they were changed`);
    for (const p of found.problems) console.log(`PROBLEM: ${p}`);
    if (!found.intact) fail(found.problems.join("; "));
    if (!found.chained) { console.log("RESULT: NOT VERIFIED: the record has no chain"); process.exit(3); }
    if (noted.length === 0) { console.log("RESULT: NOT VERIFIED: the chain agrees with itself, which it also would had it been computed again; give a receipt or a chain head noted outside"); process.exit(3); }
    console.log(`RESULT: VERIFIED: the history up to the noted head (${Math.max(...noted.map((h) => h.entries))} entries) is as it was when that head was noted`);
    console.log("This does not show that it was true when it was sealed, and covers nothing sealed after the noted head.");
  } else {
    const info = lstatSync(target);
    if (!info.isDirectory() && info.size > MAX_BYTES) fail("the file is far larger than a package");
    const files = info.isDirectory() ? folderFiles(target) : readPackageArchive(readFileSync(target));
    const expected: Expected = { manifestDigest, keyFingerprint, receipt: receipts[0] };
    const found = checkPackage(files, expected);
    say("manifest digest", found.manifestDigest ?? "none");
    say("signature", found.signed ? `by ${found.fingerprint}` : "none that is valid: unsigned");
    say("record chain", found.chain ? `${found.chain.entries} entries, head ${found.chain.head} (as the package states it; check with --record)` : "none: unchained");
    for (const note of found.notes) say("agrees", note);
    for (const warning of found.warnings) console.log(`WARNING: ${warning}`);
    if (writeReceipt !== undefined) {
      if (!found.receipt) console.log("No receipt was written: it is made only for a signed, chained package with nothing wrong.");
      else {
        writeFileSync(writeReceipt, `${JSON.stringify(found.receipt, null, 2)}\n`, { flag: "wx" });
        console.log(`Receipt written to ${writeReceipt}. It is worth something only when made from a package you trust, and kept where this computer cannot write it.`);
      }
    }
    if (found.status === "failed") fail(found.reasons.join("; "));
    if (found.status === "unverified") { console.log(`RESULT: NOT VERIFIED: ${found.reasons.join("; ")}`); process.exit(3); }
    console.log("RESULT: VERIFIED: every file is as the manifest lists it, the signature fits, and it agrees with what you noted");
    console.log("This does not show that what the package says is true, or that the record it was made from was never altered.");
  }
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
