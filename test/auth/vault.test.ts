// The credential store (NEXUS-06). Every value here is synthetic and has no recognisable shape of a real key.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../testkit/tmp.ts";
import { codeOf, hasCode, hostile } from "../../testkit/helpers.ts";
import { ProcessSupervisor, type ProcessSpec } from "../../src/execution/process.ts";
import { createCredentialStore, MemoryCredentialStore, type CredentialStore } from "../../src/auth/credentials.ts";
import { DpapiCredentialStore } from "../../src/auth/dpapi.ts";

const VALUE = "synthetic-value-7Q2m-not-a-real-key-Zx91";
const UNICODE = "synthetic — värde — 値 — \"quoted\"\nsecond line";
const windows = process.platform === "win32";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

function dpapi(dir?: string, supervisor?: ProcessSupervisor): { store: DpapiCredentialStore; dir: string; nativeDir: string } {
  const t = tempDir("vault-");
  const data = dir ?? join(t.dir, "credentials");
  const nativeDir = join(t.dir, "native");
  const store = new DpapiCredentialStore({ dir: data, nativeDir, supervisor });
  cleanups.push(() => { store.close(); t.cleanup(); });
  return { store, dir: data, nativeDir };
}

async function contract(store: CredentialStore): Promise<void> {
  assert.equal(await store.has("synthetic.one"), false);
  await assert.rejects(store.use("synthetic.one", () => 1), hasCode("CREDENTIAL_NOT_FOUND"));
  await store.set("synthetic.one", VALUE);
  assert.equal(await store.has("synthetic.one"), true);
  assert.equal(await store.use("synthetic.one", (v) => v === VALUE), true);
  await store.set("synthetic.one", UNICODE);
  assert.equal(await store.use("synthetic.one", async (v) => v === UNICODE), true, "replaced, and any text survives");
  assert.equal(await store.delete("synthetic.one"), true);
  assert.equal(await store.delete("synthetic.one"), false);
  assert.equal(await store.has("synthetic.one"), false);

  for (const name of ["", "../x", "a/b", "a\\b", ".hidden", "x".repeat(65), "con:stream", "a b"]) {
    for (const call of [() => store.set(name, VALUE), () => store.has(name), () => store.delete(name), () => store.use(name, () => 1)]) {
      await assert.rejects(call(), hasCode("INVALID_INPUT"), JSON.stringify(name));
    }
  }
  for (const value of ["", "short", "x".repeat(8193), hostile<string>(12345678)]) await assert.rejects(store.set("synthetic.two", value), hasCode("INVALID_INPUT"));
  assert.equal("get" in store, false, "there is no way to ask for a value");
}

async function guards(store: CredentialStore): Promise<void> {
  await store.set("synthetic.key", VALUE);
  const leaks: Array<(v: string) => unknown> = [(v) => v, (v) => `Bearer ${v}`, (v) => ({ header: v }), (v) => [{ deep: { v } }]];
  for (const leak of leaks) {
    await assert.rejects(store.use("synthetic.key", leak), hasCode("CREDENTIAL_LEAK"));
  }
  await assert.rejects(store.use("synthetic.key", (v) => { throw new Error(`the call with ${v} failed`); }), (e: unknown) => {
    assert.equal(codeOf(e), "CREDENTIAL_USE_FAILED");
    assert.match((e as Error).message, /the call with \[REDACTED\] failed/);
    assert.equal(JSON.stringify(e, Object.getOwnPropertyNames(e)).includes(VALUE), false, "neither message, stack nor cause holds it");
    return true;
  });
  assert.equal(store.redact(`log line with ${VALUE} inside`), "log line with [REDACTED] inside");
  assert.equal(JSON.stringify(store).includes(VALUE), false);
}

test("memory store: set, has, use, delete; names and values are checked; there is no getter", async () => {
  await contract(new MemoryCredentialStore());
});

test("memory store: a value cannot be handed back out of use(), and errors are redacted", async () => {
  await guards(new MemoryCredentialStore());
});

test("the default store is the one for this system, and there is no plain-text fallback", () => {
  const t = tempDir("vault-");
  cleanups.push(t.cleanup);
  // NEXUS-07: the store is made only with evidence of verified isolation; what is given here is made up for this test
  // (test/auth/readiness.test.ts covers the gate itself).
  const enforced = { filesystem: "os", network: "os", privileges: "os", memory: "os", cpu: "os", processes: "os", duration: "os", output: "os", disk: "os", cleanup: "os" } as const;
  const isolation = { backends: [{ id: "windows-appcontainer" as const, name: "made up", state: "ready" as const, detail: "", enforces: enforced, verified: true }], credentialDenial: "windows-appcontainer" as const };
  if (windows) {
    const store = createCredentialStore({ dir: t.dir, isolation });
    assert.equal(store.backend, "windows-dpapi");
    (store as DpapiCredentialStore).close();
  } else {
    assert.throws(() => createCredentialStore({ dir: t.dir, isolation }), hasCode("CREDENTIAL_STORE_UNAVAILABLE"));
  }
});

test("DPAPI store: the same contract, on real Windows data protection", { skip: !windows }, async () => {
  await contract(dpapi().store);
});

test("DPAPI store: a value cannot be handed back out of use(), and errors are redacted", { skip: !windows }, async () => {
  await guards(dpapi().store);
});

test("DPAPI store: what is on disk holds neither the value nor an encoding of it", { skip: !windows }, async () => {
  const { store, dir, nativeDir } = dpapi();
  await store.set("synthetic.key", VALUE);
  const files = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n)) : [join(d, n)]));
  assert.equal(files(dir).length, 1);
  for (const f of [...files(dir), ...files(nativeDir)]) {
    const bytes = readFileSync(f);
    for (const form of [Buffer.from(VALUE, "utf8"), Buffer.from(VALUE, "utf16le"), Buffer.from(Buffer.from(VALUE).toString("base64"))]) assert.equal(bytes.includes(form), false, f);
  }
});

test("DPAPI store: the value reaches the helper through a pipe, never its command line or environment", { skip: !windows }, async () => {
  const started: ProcessSpec[] = [];
  const { store } = dpapi(undefined, new ProcessSupervisor({ onStart: (_info, spec) => { started.push(spec); } }));
  await store.set("synthetic.key", VALUE);
  await store.use("synthetic.key", () => undefined);
  assert.equal(started.length, 3, "one compile, one protect, one unprotect");
  const seen = JSON.stringify(started.map((s) => ({ executable: s.executable, args: s.args, env: s.env, cwd: s.cwd })));
  for (const form of [VALUE, Buffer.from(VALUE).toString("base64")]) assert.equal(seen.includes(form), false);
});

test("DPAPI store: a damaged file, or one renamed to another credential, cannot be used", { skip: !windows }, async () => {
  const { store, dir } = dpapi();
  await store.set("synthetic.one", VALUE);
  const [file] = readdirSync(dir);
  const good = readFileSync(join(dir, file!));
  const bad = Buffer.from(good);
  bad[bad.length - 5]! ^= 1;
  writeFileSync(join(dir, file!), bad);
  await assert.rejects(store.use("synthetic.one", () => 1), hasCode("CREDENTIAL_UNREADABLE"));
  writeFileSync(join(dir, file!), good);
  renameSync(join(dir, file!), join(dir, file!.replace("synthetic.one", "synthetic.two")));
  await assert.rejects(store.use("synthetic.two", () => 1), hasCode("CREDENTIAL_UNREADABLE"));
});

test("DPAPI store, LIMITATION - another program of the same Windows user can read what one stored", { skip: !windows }, async () => {
  const first = dpapi();
  await first.store.set("synthetic.key", VALUE);
  const stranger = dpapi(first.dir); // its own helper, sharing nothing but the files
  assert.equal(await stranger.store.use("synthetic.key", (v) => v === VALUE), true);
});

test("DPAPI store: closing removes the compiled helper; many uses at once all succeed", { skip: !windows }, async () => {
  const { store, nativeDir } = dpapi();
  await store.set("synthetic.key", VALUE);
  const all = await Promise.all(Array.from({ length: 12 }, () => store.use("synthetic.key", (v) => v.length)));
  assert.deepEqual(all, Array.from({ length: 12 }, () => VALUE.length));
  store.close();
  assert.equal(existsSync(nativeDir) && readdirSync(nativeDir).length > 0, false);
});
