/**
 * Checks an exported package on its own (NEXUS-08, D12): the archive, the digests, the signature and what the package says
 * about the record's chain. "verified" is said only of a signed, chained package that also agrees with something the owner
 * noted outside it: its manifest digest, its key's fingerprint, or a receipt holding both. A package that agrees only with
 * itself is "unverified", because whoever rewrote one could have written all of it.
 *
 * A package is someone else's data here: nothing of it is written anywhere or run.
 */
import { createHash } from "node:crypto";
import { fingerprintOf, verifySignature } from "./signing.ts";
import type { ChainHead } from "./chain.ts";
import { zipStore } from "./zip.ts";

export const RECEIPT_SCHEMA = "nexus.evidence-receipt/1";
/** What the owner keeps elsewhere about one package. */
export interface Receipt {
  schema: typeof RECEIPT_SCHEMA; generatedAt: string; projectId: string; assignmentId: string | null;
  manifestSha256: string; chain: ChainHead | null; keyFingerprint: string | null;
}
export interface Expected { manifestDigest?: string; keyFingerprint?: string; receipt?: Receipt }
export interface PackageCheck {
  status: "verified" | "unverified" | "failed";
  /** Why it failed or is not verified; empty when verified. */
  reasons: string[];
  /** What was found to agree. */
  notes: string[];
  /** What the package itself says is wrong with the record it was made from. It does not change the status of the package. */
  warnings: string[];
  manifestDigest: string | null;
  signed: boolean;
  /** Set only for a valid signature. */
  fingerprint: string | null;
  /** The chain head the package states. Only the record itself can bear it out. */
  chain: ChainHead | null;
  /** A receipt for this package, when it passed its own checks. */
  receipt: Receipt | null;
}

const HEX = /^[0-9a-f]{64}$/;
const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A digest as a person may type it: with or without the prefix, in either case. */
export const plainDigest = (text: string): string => text.trim().toLowerCase().replace(/^sha256:/, "");

function chainHead(value: unknown): ChainHead | null {
  if (!isObject(value)) return null;
  const { entries, head } = value;
  return Number.isSafeInteger(entries) && (entries as number) >= 0 && typeof head === "string" && HEX.test(head) ? { entries: entries as number, head } : null;
}

export function parseReceipt(text: string): Receipt {
  const value = JSON.parse(text) as unknown;
  const wrong = (): never => { throw new Error("that is not a NEXUS evidence receipt"); };
  if (!isObject(value) || value.schema !== RECEIPT_SCHEMA || typeof value.manifestSha256 !== "string" || !HEX.test(value.manifestSha256)) return wrong();
  if (value.chain !== null && !chainHead(value.chain)) return wrong();
  if (value.keyFingerprint !== null && typeof value.keyFingerprint !== "string") return wrong();
  return value as unknown as Receipt;
}

/**
 * The entries of a package's .zip. It must be byte for byte what NEXUS writes for those entries, so that no other reader of
 * the same file can find something in it that was not checked here.
 */
export function readPackageArchive(bytes: Buffer): Map<string, Buffer> {
  const wrong = (): never => { throw new Error("it is not a ZIP archive, or not byte for byte what NEXUS writes: damaged, or packed again (an unpacked folder can be checked instead)"); };
  const end = bytes.length - 22;
  if (end < 0 || bytes.readUInt32LE(end) !== 0x06054b50) return wrong();
  const entries: Array<{ name: string; data: Buffer }> = [];
  let at = bytes.readUInt32LE(end + 16);
  let when: number | null = null;
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
    if (at + 46 > end || bytes.readUInt32LE(at) !== 0x02014b50) return wrong();
    const size = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.toString("utf8", at + 46, at + 46 + nameLength);
    const start = local + 30 + nameLength + extraLength;
    if (extraLength !== 9 || start + size > end) return wrong();
    when ??= bytes.readInt32LE(at + 46 + nameLength + 5);
    entries.push({ name, data: bytes.subarray(start, start + size) });
    at += 46 + nameLength + extraLength;
  }
  let again: Buffer;
  try { again = zipStore(entries, new Date((when ?? 0) * 1000)); }
  catch { return wrong(); }
  if (!again.equals(bytes)) return wrong();
  return new Map(entries.map((e) => [e.name, e.data]));
}

/** How many disagreements between the record and its seal the package reports; none for a package that does not say. */
function sealProblems(evidence: Buffer | undefined): number {
  try {
    const value = JSON.parse(evidence?.toString("utf8") ?? "null") as unknown;
    const found = isObject(value) && isObject(value.integrity) ? value.integrity.sealProblems : 0;
    return typeof found === "number" ? found : 0;
  } catch { return 0; }
}

export function checkPackage(files: ReadonlyMap<string, Buffer>, expected: Expected): PackageCheck {
  const failures: string[] = [];
  const open: string[] = [];
  const notes: string[] = [];
  const warnings: string[] = [];
  let manifestDigest: string | null = null;
  let signed = false;
  let fingerprint: string | null = null;
  let chain: ChainHead | null = null;
  let receipt: Receipt | null = null;
  const done = (): PackageCheck => {
    const status = failures.length ? "failed" : open.length ? "unverified" : "verified";
    return { status, reasons: failures.length ? failures : open, notes, warnings, manifestDigest, signed, fingerprint, chain, receipt: failures.length ? null : receipt };
  };

  const manifestData = files.get("manifest.json");
  if (!manifestData) { failures.push("manifest.json is not in the package"); return done(); }
  manifestDigest = sha256(manifestData);
  let manifest: Record<string, unknown>;
  try {
    const parsed = JSON.parse(manifestData.toString("utf8")) as unknown;
    if (!isObject(parsed)) throw new Error("not an object");
    manifest = parsed;
  } catch { failures.push("manifest.json cannot be read"); return done(); }
  const before = manifest.schema === "nexus.evidence-manifest/1";
  if (!before && manifest.schema !== "nexus.evidence-manifest/2") { failures.push("manifest.json is of a kind this version does not know"); return done(); }

  const beside = files.get("manifest.sha256")?.toString("utf8");
  if (beside === undefined) failures.push("manifest.sha256 is not in the package");
  else if (beside !== `${manifestDigest}  manifest.json\n`) failures.push("manifest.json does not match manifest.sha256");

  const listed = new Set<string>();
  for (const f of Array.isArray(manifest.files) ? manifest.files as unknown[] : []) {
    if (!isObject(f) || typeof f.path !== "string" || listed.has(f.path)) { failures.push("the list of files in manifest.json is not as it should be"); break; }
    listed.add(f.path);
    const data = files.get(f.path);
    const name = JSON.stringify(f.path);
    if (!data) failures.push(`${name} is listed and is not in the package`);
    else if (data.length !== f.bytes || sha256(data) !== f.sha256) failures.push(`${name} does not match its digest in manifest.json`);
  }
  if (listed.size === 0) failures.push("manifest.json lists no file");
  if (sealProblems(files.get("evidence.json")) > 0) warnings.push("when this package was made, the record did not agree with its seal: check it with --record");
  const own = new Set(["manifest.json", "manifest.sha256", ...(before ? [] : ["manifest.sig"])]);
  for (const name of files.keys()) if (!listed.has(name) && !own.has(name)) failures.push(`${JSON.stringify(name)} is in the package and is not listed in manifest.json`);

  const signing = before ? null : manifest.signing;
  if (isObject(signing)) {
    const signature = files.get("manifest.sig");
    const publicKey = typeof signing.publicKey === "string" ? signing.publicKey : "";
    if (!signature) failures.push("the signature is missing: manifest.json names a key and there is no manifest.sig");
    else if (!verifySignature(publicKey, manifestData, Buffer.from(signature.toString("utf8"), "base64")) || signing.fingerprint !== fingerprintOf(publicKey)) failures.push("the signature does not fit manifest.json: it was changed after it was signed, or the signature was");
    else {
      signed = true;
      fingerprint = signing.fingerprint;
      notes.push("the signature fits manifest.json");
    }
  } else {
    if (files.has("manifest.sig") && !before) failures.push("there is a signature and manifest.json names no key");
    open.push("the package is not signed");
  }
  chain = before ? null : chainHead(isObject(manifest.record) ? manifest.record.chain : null);
  if (!chain) open.push("the package has no record chain head");

  const noted = expected.receipt;
  const wantDigests = [expected.manifestDigest, noted?.manifestSha256].filter((d): d is string => typeof d === "string").map(plainDigest);
  const wantKeys = [expected.keyFingerprint, noted?.keyFingerprint].filter((d): d is string => typeof d === "string").map(plainDigest);
  for (const want of new Set(wantDigests)) {
    if (want === manifestDigest) notes.push("the package matches the manifest digest you noted");
    else failures.push("the package does not match the manifest digest you noted: it is not the package that was noted");
  }
  for (const want of new Set(wantKeys)) {
    if (fingerprint === null) failures.push("a key fingerprint was noted and the package carries no valid signature");
    else if (plainDigest(fingerprint) === want) notes.push("the signing key is the one whose fingerprint you noted");
    else failures.push("the package is signed with another key than the one you noted");
  }
  if (noted && noted.chain && (noted.chain.entries !== chain?.entries || noted.chain.head !== chain.head)) failures.push("the package states another chain head than the receipt");
  if (wantDigests.length === 0 && wantKeys.length === 0) open.push("nothing noted outside the package was given to compare it with (a receipt, a manifest digest or a key fingerprint)");

  if (signed && chain && typeof manifest.generatedAt === "string" && typeof manifest.projectId === "string") {
    receipt = {
      schema: RECEIPT_SCHEMA, generatedAt: manifest.generatedAt, projectId: manifest.projectId,
      assignmentId: typeof manifest.assignmentId === "string" ? manifest.assignmentId : null, manifestSha256: manifestDigest, chain, keyFingerprint: fingerprint,
    };
  }
  return done();
}
