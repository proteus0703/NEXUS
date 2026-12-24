// NEXUS-07 §9: when NEXUS does not start, it says what to do, without offering to delete anything for the owner. The
// errors here are the real ones: a second instance, damaged and foreign files. Every folder is a new temporary one.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tempDir } from "../../testkit/tmp.ts";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { openDb } from "../../src/db.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { claimDataFolder } from "../../src/ui/instance.ts";
import { startupAdvice } from "../../src/ui/recovery.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });
const folder = (): string => { const t = tempDir("recovery-"); cleanups.push(() => t.cleanup()); return t.dir; };
const thrown = (fn: () => unknown): unknown => {
  try { fn(); } catch (e) { return e; }
  return assert.fail("nothing was thrown");
};
const words = (e: unknown, dir: string): string => startupAdvice(e, dir).join("\n");

test("a second NEXUS on the same folder: stop the first", () => {
  const dir = folder();
  const held = claimDataFolder(dir);
  try {
    assert.match(words(thrown(() => claimDataFolder(dir)), dir), /Stop the other NEXUS/);
  } finally { held.release(); }
});

test("a damaged file is kept and named, never deleted or replaced by NEXUS", () => {
  const dir = folder();
  writeFileSync(join(dir, "auth.db"), "this is not a database ".repeat(200));
  const advice = words(thrown(() => openOwnerAuth({ dir })), dir);
  assert.match(advice, /damaged or is not a database/);
  assert.match(advice, /has deleted nothing/);
  assert.ok(advice.includes(dir), "it says where");
  unlinkSync(join(dir, "auth.db")); // nothing holds it open (on Windows this fails if something does)
});

test("files from another version, or not made for this use, are left alone and the way on is named", () => {
  const dir = folder();
  const path = join(dir, "nexus.db");
  const db = openDb(path);
  db.prepare("UPDATE meta SET value='1' WHERE key='schema_version'").run();
  db.close();
  assert.match(words(thrown(() => openDb(path)), dir), /another version of NEXUS.*no migration/s);
  openOwnerAuth({ dir }).close();
  const auth = new DatabaseSync(join(dir, "auth.db"));
  auth.prepare("UPDATE meta SET value='9' WHERE key='schema_version'").run();
  auth.close();
  const advice = words(thrown(() => openOwnerAuth({ dir })), dir);
  assert.match(advice, /auth\.db.*new password/s);
  assert.match(advice, /projects and records are kept/);
  assert.match(words(Object.assign(new Error("x"), { code: "DEMO_MARKER_MISSING" }), dir), /Move .*nexus\.db.* elsewhere/);
  assert.match(words(Object.assign(new Error("x"), { code: "EADDRINUSE" }), dir), /--port/);
});

test("for anything else it invents no advice", () => {
  for (const e of [new Error("something else"), "text", null, undefined, {}]) assert.deepEqual(startupAdvice(e, "somewhere"), []);
});

test("a provider record from another version is kept, and the way on does not lose it", () => {
  const dir = folder();
  const path = join(dir, "providers.db");
  new ProviderStore(path).close();
  const db = new DatabaseSync(path);
  assert.equal(db.prepare("UPDATE meta SET value='99' WHERE key='provider_schema_version'").run().changes, 1);
  db.close();
  const advice = words(thrown(() => new ProviderStore(path)), dir);
  assert.match(advice, /provider record was written by another version of NEXUS/);
  assert.match(advice, /Use that version/);
  assert.ok(advice.includes(join(dir, "providers.db")), "it names the file");
  assert.match(advice, /[Kk]eep .*approvals and run records/s);
  assert.match(advice, /without --providers/);
  assert.doesNotMatch(advice, /delete|elsewhere/);
  unlinkSync(path);
});
