// The signed package and the offline verification command (NEXUS-08, D12, R13). Each test is someone doing something to a
// package: damage, a rewrite without the key, a rewrite with a key of their own, or with the real one. Everything invented.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/db.ts";
import { checkRecord, sealRecord } from "../../src/export/chain.ts";
import { buildEvidencePackage, type EvidenceOptions } from "../../src/export/package.ts";
import { existingSigningKey, KEY_FILE, signingKey } from "../../src/export/signing.ts";
import { checkPackage, readPackageArchive, type Expected } from "../../src/export/verify.ts";
import { zipStore } from "../../src/export/zip.ts";
import { answer, drive, rig } from "../../testkit/rig.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { unzip } from "./helpers.ts";

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const TOOL = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "tools", "verify-package.ts");
const WHEN = new Date("2026-12-20T12:00:00.000Z");

const folders: Array<() => void> = [];
after(() => { for (const clean of folders) clean(); });
function folder(): string {
  const t = tempDir("verify-");
  folders.push(t.cleanup);
  return t.dir;
}

async function world() {
  const dir = folder();
  const r = rig({ path: join(dir, "nexus.db") });
  folders.unshift(() => { try { r.db.close(); } catch { /* closed by the test */ } });
  const id = r.create().id;
  await drive(r, id, "AWAITING_OWNER_APPROVAL");
  answer(r.engine, r.projectId, id);
  const build = (extra: Partial<EvidenceOptions> = {}) => buildEvidencePackage({ db: r.db, projectId: r.projectId, keyDir: dir, now: () => WHEN, ...extra });
  return { ...r, dir, build };
}

interface Manifest extends Record<string, unknown> {
  schema: string; files: Array<{ path: string; bytes: number; sha256: string }>;
  record: { chain: { entries: number; head: string } | null }; signing: { algorithm: string; publicKey: string; fingerprint: string } | null;
}
const manifestOf = (files: Map<string, Buffer>): Manifest => JSON.parse(files.get("manifest.json")!.toString("utf8")) as Manifest;
const archive = (files: Map<string, Buffer>): Buffer => zipStore([...files].map(([name, data]) => ({ name, data })), WHEN);

/** What anyone can do without the key: change a file and write new hashes for it. */
function rewrite(files: Map<string, Buffer>, name: string, change: (text: string) => string): Map<string, Buffer> {
  const out = new Map(files);
  out.set(name, Buffer.from(change(out.get(name)!.toString("utf8"))));
  const manifest = manifestOf(out);
  for (const f of manifest.files) {
    const data = out.get(f.path)!;
    f.bytes = data.length;
    f.sha256 = sha256(data);
  }
  return withManifest(out, manifest);
}
function withManifest(files: Map<string, Buffer>, manifest: Record<string, unknown>): Map<string, Buffer> {
  const out = new Map(files);
  const data = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  out.set("manifest.json", data);
  out.set("manifest.sha256", Buffer.from(`${sha256(data)}  manifest.json\n`));
  return out;
}
/** Someone signs what they rewrote with a key of their own. */
function resign(files: Map<string, Buffer>): Map<string, Buffer> {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  const manifest = manifestOf(files);
  manifest.signing = { algorithm: "Ed25519", publicKey: der.toString("base64"), fingerprint: `sha256:${sha256(der)}` };
  const out = withManifest(files, manifest);
  out.set("manifest.sig", Buffer.from(`${sign(null, out.get("manifest.json")!, pair.privateKey).toString("base64")}\n`));
  return out;
}
/** A package as NEXUS-07 made it: no chain, no signature. */
function asBefore(files: Map<string, Buffer>): Map<string, Buffer> {
  const { record: _record, signing: _signing, ...manifest } = manifestOf(files);
  manifest.schema = "nexus.evidence-manifest/1";
  const out = new Map(files);
  out.delete("manifest.sig");
  return withManifest(out, manifest);
}
const reasons = (files: Map<string, Buffer>, expected: Expected = {}): [string, string] => {
  const found = checkPackage(files, expected);
  return [found.status, found.reasons.join("; ")];
};

test("a package is signed with a key kept in the data folder, and names the record's chain head", async () => {
  const w = await world();
  const made = w.build();
  const files = unzip(made.bytes);
  const manifest = manifestOf(files);
  const key = existingSigningKey(w.dir)!;
  assert.equal(manifest.schema, "nexus.evidence-manifest/2");
  assert.equal(manifest.signing!.fingerprint, key.fingerprint);
  assert.match(key.fingerprint, /^sha256:[0-9a-f]{64}$/);
  const publicKey = createPublicKey({ key: Buffer.from(manifest.signing!.publicKey, "base64"), type: "spki", format: "der" });
  assert.ok(verify(null, files.get("manifest.json")!, publicKey, Buffer.from(files.get("manifest.sig")!.toString(), "base64")));
  const record = checkRecord(w.db);
  assert.deepEqual(manifest.record.chain, { entries: record.entries, head: record.head });
  assert.equal(record.unsealed, 0, "everything in the record was sealed before it was exported");
  const report = files.get("report.html")!.toString("utf8");
  const data = JSON.parse(files.get("evidence.json")!.toString("utf8"));
  assert.ok(report.includes(record.head!) && report.includes(key.fingerprint));
  assert.deepEqual([data.integrity.chain, data.integrity.signingKeyFingerprint], [manifest.record.chain, key.fingerprint]);
});

test("the same key signs every later package, and no part of it is ever in one", async () => {
  const w = await world();
  const first = w.build();
  const pem = readFileSync(join(w.dir, KEY_FILE), "utf8");
  const second = w.build();
  assert.equal(readFileSync(join(w.dir, KEY_FILE), "utf8"), pem);
  assert.equal(manifestOf(unzip(second.bytes)).signing!.fingerprint, manifestOf(unzip(first.bytes)).signing!.fingerprint);
  const secret = pem.split("\n").filter((line) => line && !line.startsWith("-----")).join("");
  const raw = createPrivateKey(pem).export({ type: "pkcs8", format: "der" }).subarray(-32);
  for (const [name, data] of unzip(first.bytes)) {
    assert.ok(!data.includes(secret) && !data.includes(raw) && !data.includes("PRIVATE KEY"), name);
  }
});

test("a key file that cannot be used is left as it is, and the package says it is not signed", async () => {
  const w = await world();
  writeFileSync(join(w.dir, KEY_FILE), "not a key");
  const files = unzip(w.build().bytes);
  assert.equal(readFileSync(join(w.dir, KEY_FILE), "utf8"), "not a key");
  assert.equal(manifestOf(files).signing, null);
  assert.ok(!files.has("manifest.sig"));
  assert.ok(JSON.parse(files.get("evidence.json")!.toString()).missing.some((m: { item: string }) => m.item === "signature"));
  assert.throws(() => signingKey(w.dir));
  assert.deepEqual(reasons(files, { manifestDigest: sha256(files.get("manifest.json")!) })[0], "unverified");
});

test("without a data folder the package is unsigned, and says so", async () => {
  const w = await world();
  const files = unzip(w.build({ keyDir: undefined }).bytes);
  assert.equal(manifestOf(files).signing, null);
  assert.match(reasons(files)[1], /not signed/);
});

test("an export on its own is consistent but not verified; each thing noted outside verifies it", async () => {
  const w = await world();
  const made = w.build();
  const files = readPackageArchive(made.bytes);
  const alone = reasons(files);
  assert.equal(alone[0], "unverified");
  assert.match(alone[1], /nothing noted outside/);
  const fingerprint = existingSigningKey(w.dir)!.fingerprint;
  assert.deepEqual(reasons(files, { keyFingerprint: fingerprint }), ["verified", ""]);
  assert.deepEqual(reasons(files, { keyFingerprint: fingerprint.slice("sha256:".length).toUpperCase() }), ["verified", ""]);
  assert.deepEqual(reasons(files, { manifestDigest: made.manifest.digest }), ["verified", ""]);
  assert.deepEqual(reasons(files, { receipt: checkPackage(files, {}).receipt! }), ["verified", ""]);
});

test("damage, a missing file and an added file are each found", async () => {
  const w = await world();
  const files = unzip(w.build().bytes);
  const fingerprint = existingSigningKey(w.dir)!.fingerprint;
  const damaged = new Map(files).set("report.html", Buffer.from("other"));
  assert.match(reasons(damaged, { keyFingerprint: fingerprint })[1], /report\.html/);
  assert.equal(reasons(damaged)[0], "failed");
  const gone = new Map(files);
  gone.delete("evidence.json");
  assert.deepEqual([reasons(gone)[0], /evidence\.json.*not in the package/.test(reasons(gone)[1])], ["failed", true]);
  const added = new Map(files).set("evidence/extra.txt", Buffer.from("x"));
  assert.deepEqual([reasons(added)[0], /evidence\/extra\.txt.*not listed/.test(reasons(added)[1])], ["failed", true]);
  for (const name of ["manifest.json", "manifest.sha256"]) {
    const without = new Map(files);
    without.delete(name);
    assert.equal(reasons(without)[0], "failed", name);
  }
});

test("a rewrite with new hashes but without the key does not pass the signature", async () => {
  const w = await world();
  const changed = rewrite(unzip(w.build().bytes), "evidence.json", (t) => t.replace("ACCEPTED", "REJECTED"));
  const [status, why] = reasons(changed);
  assert.equal(status, "failed");
  assert.match(why, /signature/);
});

test("a rewrite signed with another key passes its own signature and fails the noted fingerprint", async () => {
  const w = await world();
  const original = w.build();
  const fingerprint = existingSigningKey(w.dir)!.fingerprint;
  const forged = resign(rewrite(unzip(original.bytes), "evidence.json", (t) => t.replace("ACCEPTED", "REJECTED")));
  assert.equal(reasons(forged)[0], "unverified", "alone, nothing tells a stranger's key from this installation's");
  assert.match(reasons(forged, { keyFingerprint: fingerprint })[1], /another key/);
  assert.match(reasons(forged, { manifestDigest: original.manifest.digest })[1], /manifest digest/);
  assert.equal(reasons(forged, { receipt: checkPackage(unzip(original.bytes), {}).receipt! })[0], "failed");
});

test("whoever holds the key can make a package that passes the fingerprint; only the noted digest tells it apart", async () => {
  const w = await world();
  const original = w.build();
  const key = signingKey(w.dir);
  const manifest = manifestOf(rewrite(unzip(original.bytes), "evidence.json", (t) => t.replace("ACCEPTED", "REJECTED")));
  const forged = withManifest(rewrite(unzip(original.bytes), "evidence.json", (t) => t.replace("ACCEPTED", "REJECTED")), manifest);
  forged.set("manifest.sig", Buffer.from(`${key.sign(forged.get("manifest.json")!).toString("base64")}\n`));
  assert.deepEqual(reasons(forged, { keyFingerprint: key.fingerprint }), ["verified", ""]);
  assert.equal(reasons(forged, { manifestDigest: original.manifest.digest })[0], "failed");
});

test("a signature removed from a new package is a failure, not an old package", async () => {
  const w = await world();
  const files = unzip(w.build().bytes);
  const stripped = new Map(files);
  stripped.delete("manifest.sig");
  assert.deepEqual([reasons(stripped)[0], /signature is missing/.test(reasons(stripped)[1])], ["failed", true]);
});

test("a package from before is read and checked, and reported unsigned and unchained, never verified", async () => {
  const w = await world();
  const old = asBefore(unzip(w.build().bytes));
  const found = checkPackage(old, {});
  assert.deepEqual([found.status, found.signed, found.chain], ["unverified", false, null]);
  assert.match(found.reasons.join(), /not signed/);
  assert.match(found.reasons.join(), /no record chain/);
  const noted = checkPackage(old, { manifestDigest: sha256(old.get("manifest.json")!) });
  assert.equal(noted.status, "unverified");
  assert.match(noted.notes.join(), /matches the manifest digest/);
  assert.equal(checkPackage(old, { keyFingerprint: "a".repeat(64) }).status, "failed", "a fingerprint was noted and there is no signature");
  const damaged = new Map(old).set("report.html", Buffer.from("other"));
  assert.equal(checkPackage(damaged, {}).status, "failed");
});

test("the archive must be byte for byte what NEXUS writes: nothing can hide beside the entries", async () => {
  const w = await world();
  const bytes = w.build().bytes;
  assert.equal(readPackageArchive(bytes).size, unzip(bytes).size);
  assert.throws(() => readPackageArchive(Buffer.concat([Buffer.from("extra"), bytes])), /not .* what NEXUS writes|not a ZIP/);
  assert.throws(() => readPackageArchive(Buffer.concat([bytes, Buffer.from("extra")])), /not .* what NEXUS writes|not a ZIP/);
  const local = Buffer.from(bytes);
  local.writeUInt16LE(local.readUInt16LE(10) ^ 1, 10); // the time in the first local header, which a central-directory reader does not see
  assert.throws(() => readPackageArchive(local), /what NEXUS writes/);
  assert.throws(() => readPackageArchive(Buffer.from("not a zip")), /ZIP/);
  assert.throws(() => readPackageArchive(bytes.subarray(0, bytes.length - 40)), /ZIP|what NEXUS writes/);
});

// ---- the command ------------------------------------------------------------------------------------------------

const run = (...args: string[]): { code: number | null; text: string } => {
  const done = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", TOOL, ...args], { encoding: "utf8" });
  return { code: done.status, text: `${done.stdout}${done.stderr}` };
};

test("the command exits 0 only when verified, 1 when something is wrong, 3 when nothing outside was compared", async () => {
  const w = await world();
  const made = w.build();
  const zip = join(w.dir, made.fileName);
  writeFileSync(zip, made.bytes);
  const receipt = join(folder(), "receipt.json");

  const alone = run(zip, "--write-receipt", receipt);
  assert.equal(alone.code, 3, alone.text);
  assert.match(alone.text, /RESULT: NOT VERIFIED/);
  assert.ok(alone.text.includes(made.manifest.digest) && alone.text.includes(existingSigningKey(w.dir)!.fingerprint));
  assert.equal(JSON.parse(readFileSync(receipt, "utf8")).manifestSha256, made.manifest.digest);

  const good = run(zip, "--receipt", receipt);
  assert.equal(good.code, 0, good.text);
  assert.match(good.text, /RESULT: VERIFIED/);
  assert.match(good.text, /does not show/);
  assert.equal(run(zip, "--key-fingerprint", existingSigningKey(w.dir)!.fingerprint).code, 0);

  const other = w.build({ now: () => new Date("2026-12-20T13:00:00.000Z") });
  writeFileSync(join(w.dir, "other.zip"), other.bytes);
  const wrong = run(join(w.dir, "other.zip"), "--receipt", receipt);
  assert.equal(wrong.code, 1, wrong.text);
  assert.match(wrong.text, /RESULT: FAILED: .*manifest digest/);

  const unpacked = join(w.dir, "unpacked");
  for (const [name, data] of unzip(made.bytes)) {
    mkdirSync(dirname(join(unpacked, name)), { recursive: true });
    writeFileSync(join(unpacked, name), data);
  }
  assert.equal(run(unpacked, "--receipt", receipt).code, 0);
  writeFileSync(join(unpacked, "added.txt"), "x");
  assert.equal(run(unpacked, "--receipt", receipt).code, 1);

  assert.equal(run().code, 2);
  assert.equal(run(zip, "--nonsense").code, 2);
  const absent = run(join(w.dir, "absent.zip"));
  assert.equal(absent.code, 1, absent.text);
  assert.match(absent.text, /RESULT: FAILED/);
  assert.equal(run(zip, "--write-receipt", receipt).code, 2, "a receipt already noted is never written over");
});

test("the command checks the record itself against a receipt, without writing to it", async () => {
  const w = await world();
  const made = w.build();
  const zip = join(w.dir, made.fileName);
  writeFileSync(zip, made.bytes);
  const receipt = join(folder(), "receipt.json");
  run(zip, "--write-receipt", receipt);
  const db = join(w.dir, "nexus.db");

  w.engine.start(w.projectId, w.create("later work").id);
  const alone = run("--record", db);
  assert.equal(alone.code, 3, alone.text);
  const good = run("--record", db, "--receipt", receipt);
  assert.equal(good.code, 0, good.text);
  assert.match(good.text, /not yet sealed/);
  assert.equal(checkRecord(w.db).entries, made.manifest.record.chain!.entries, "the check sealed nothing");

  w.db.exec("DROP TRIGGER decision_log_no_update");
  w.db.prepare("UPDATE decision_log SET outcome='rejected' WHERE seq=(SELECT min(seq) FROM decision_log)").run();
  const changed = run("--record", db, "--receipt", receipt);
  assert.equal(changed.code, 1, changed.text);
  assert.match(changed.text, /RESULT: FAILED: .*decision_log/);
  assert.equal(run("--record", join(w.dir, "absent.db")).code, 1);
  assert.ok(!existsSync(join(w.dir, "absent.db")), "nothing is made where there was no record");
});

test("a record never sealed is reported unchained, and the key fingerprint can be asked for without making a key", () => {
  const dir = folder();
  openDb(join(dir, "nexus.db")).close();
  const old = run("--record", join(dir, "nexus.db"));
  assert.equal(old.code, 3, old.text);
  assert.match(old.text, /unchained|no chain/i);
  const none = run("--key", dir);
  assert.equal(none.code, 1, none.text);
  assert.ok(!existsSync(join(dir, KEY_FILE)));
  const key = signingKey(dir);
  const asked = run("--key", dir);
  assert.equal(asked.code, 0, asked.text);
  assert.ok(asked.text.includes(key.fingerprint));
  const db = openDb(join(dir, "nexus.db"));
  assert.equal(sealRecord(db).entries, 0);
  db.close();
});

test("a package of a record that no longer agrees with its seal says so, without naming the rows", async () => {
  const w = await world();
  const clean = JSON.parse(unzip(w.build().bytes).get("evidence.json")!.toString("utf8"));
  assert.equal(clean.integrity.sealProblems, 0);
  w.db.exec("DROP TRIGGER decision_log_no_update");
  w.db.prepare("UPDATE decision_log SET outcome='rejected' WHERE seq=(SELECT min(seq) FROM decision_log)").run();
  const files = unzip(w.build().bytes);
  const integrity = JSON.parse(files.get("evidence.json")!.toString("utf8")).integrity;
  assert.equal(integrity.sealProblems, 1);
  assert.match(integrity.statement, /THE RECORD DOES NOT AGREE WITH ITS SEAL/);
  assert.doesNotMatch(integrity.statement, /decision_log|json|\[/, "a row of another project could be the one: the command names it, a package does not");
  assert.match(files.get("report.html")!.toString("utf8"), /<p class="banner">THE RECORD DOES NOT AGREE WITH ITS SEAL/);
  // The package is what NEXUS made, and verifies as that. What it says of the record is not left to be found in the report.
  const found = checkPackage(files, { keyFingerprint: existingSigningKey(w.dir)!.fingerprint });
  assert.equal(found.status, "verified");
  assert.match(found.warnings.join(), /record did not agree with its seal/);
  const zip = join(w.dir, "flagged.zip");
  writeFileSync(zip, archive(files));
  assert.match(run(zip).text, /WARNING: .*did not agree with its seal/);
});
