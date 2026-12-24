// What the running workspace does for evidence integrity (NEXUS-08, D12): the export over HTTP is signed with the key in the
// data folder, and the start prints what the owner is to note.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../../src/db.ts";
import { checkRecord } from "../../src/export/chain.ts";
import { existingSigningKey, KEY_FILE } from "../../src/export/signing.ts";
import { integrityStartupLines } from "../../src/export/startup.ts";
import { checkPackage, readPackageArchive } from "../../src/export/verify.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { cleanupScratch, startHarness } from "./harness.ts";

after(cleanupScratch);

test("an export over HTTP is signed with the data folder's key and names the chain head the start printed", async () => {
  const s = await startHarness();
  const lines = integrityStartupLines(s.env.db).join("\n");
  const key = existingSigningKey(s.dir)!;
  const sealed = checkRecord(s.env.db);
  assert.ok(sealed.entries > 0);
  assert.ok(lines.includes(`${sealed.entries} entries, head ${sealed.head}`), lines);
  assert.ok(lines.includes(key.fingerprint), lines);
  const r = await s.get("/api/export?project=DEMO-1");
  assert.equal(r.status, 200);
  const found = checkPackage(readPackageArchive(r.bytes), { keyFingerprint: key.fingerprint });
  assert.deepEqual([found.status, found.reasons], ["verified", []]);
  assert.equal(found.manifestDigest, r.headers["x-nexus-manifest-sha256"]);
  assert.ok(checkRecord(s.env.db, [found.chain!]).intact);
});

test("the start never fails for the sake of the seal or the key, and says what is wrong", () => {
  const t = tempDir("startup-");
  const db = openDb(join(t.dir, "nexus.db"));
  try {
    writeFileSync(join(t.dir, KEY_FILE), "not a key");
    const lines = integrityStartupLines(db).join("\n");
    assert.match(lines, /WARNING: .*signing key/);
    assert.ok(!lines.includes(t.dir), "no path is needed to say it");
    db.close();
    assert.match(integrityStartupLines(db).join("\n"), /WARNING: .*sealed/, "even a record that cannot be written is only warned of");
  } finally { t.cleanup(); }
  const memory = openDb(":memory:");
  assert.match(integrityStartupLines(memory).join("\n"), /no signing key/);
  memory.close();
  assert.match(readFileSync(new URL("../../src/ui/main.ts", import.meta.url), "utf8"), /for \(const line of integrityStartupLines\(env\.db\)\) console\.log\(line\)/);
});
