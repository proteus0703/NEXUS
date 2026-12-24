/**
 * The installation's own Ed25519 signing key (NEXUS-08, D12). NEXUS makes it and keeps it, as a plain file in its data
 * folder. A signature shows that a package was put together by someone who held this key, and has not changed since. It
 * does not show more: whoever can read the data folder, a program running as the same Windows user among them, can sign
 * whatever they like with it. Which key is this installation's is something only the owner can say, from a fingerprint
 * noted outside this computer.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Db } from "../db.ts";

export const KEY_FILE = "evidence-signing.key";

export interface SigningKey {
  /** SPKI DER, base64. */
  publicKey: string;
  fingerprint: string;
  sign(data: Buffer): Buffer;
}

/** The folder a record is kept in, where its key is; a record held in memory has neither. */
export function keyFolderOf(db: Db): string | undefined {
  const file = db.location();
  return file ? dirname(file) : undefined;
}

export const fingerprintOf = (publicKey: string): string => `sha256:${createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("hex")}`;

const publicKeyOf = (publicKey: string): KeyObject => createPublicKey({ key: Buffer.from(publicKey, "base64"), type: "spki", format: "der" });

/** False for anything that is not a signature by that key, a key that cannot be read included. */
export function verifySignature(publicKey: string, data: Buffer, signature: Buffer): boolean {
  try {
    const key = publicKeyOf(publicKey);
    return key.asymmetricKeyType === "ed25519" && verify(null, data, key, signature);
  } catch { return false; }
}

/** The key already in the folder, or null when there is none. A file that is there and cannot be used is an error. */
export function existingSigningKey(folder: string): SigningKey | null {
  let pem: string;
  try { pem = readFileSync(join(folder, KEY_FILE), "utf8"); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("the signing key file does not hold an Ed25519 key");
  const publicKey = createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");
  return { publicKey, fingerprint: fingerprintOf(publicKey), sign: (data) => sign(null, data, key) };
}

/** The key of the folder, made when there is none. An existing file is never written over. */
export function signingKey(folder: string): SigningKey {
  const found = existingSigningKey(folder);
  if (found) return found;
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  try { writeFileSync(join(folder, KEY_FILE), pem, { flag: "wx", mode: 0o600 }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  return existingSigningKey(folder)!;
}
