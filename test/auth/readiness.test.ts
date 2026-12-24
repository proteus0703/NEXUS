// Provider credentials may be kept only where programs written by agents are confined away from them by the operating
// system, and that has been shown (NEXUS-07 §9). The reports here are made up: no isolation is started or exercised.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { credentialReadiness } from "../../src/auth/readiness.ts";
import { createCredentialStore } from "../../src/auth/credentials.ts";
import type { DpapiCredentialStore } from "../../src/auth/dpapi.ts";
import { defaultBackends } from "../../src/isolation/manager.ts";
import type { BackendReport, Enforces } from "../../src/isolation/types.ts";
import { hasCode } from "../../testkit/helpers.ts";
import { tempDir } from "../../testkit/tmp.ts";

const os: Enforces = { filesystem: "os", network: "os", privileges: "os", memory: "os", cpu: "os", processes: "os", duration: "application", output: "application", disk: "application", cleanup: "os" };
const report = (over: Partial<BackendReport> = {}): BackendReport => ({ id: "windows-appcontainer", name: "made up", state: "ready", detail: "", enforces: os, verified: true, ...over });
const shown = { backends: [report()], credentialDenial: "windows-appcontainer" as const };

test("ready only with a verified, ready backend that the system confines, on which the refusal has been shown", () => {
  assert.deepEqual(credentialReadiness(shown), { ready: true, missing: [] });
  const without: Array<[string, Parameters<typeof credentialReadiness>[0], RegExp]> = [
    ["no backends", { ...shown, backends: [] }, /isolation/],
    ["not ready", { ...shown, backends: [report({ state: "approval-required" })] }, /isolation/],
    ["not verified", { ...shown, backends: [report({ verified: false })] }, /isolation/],
    ["files by the application", { ...shown, backends: [report({ enforces: { ...os, filesystem: "application" } })] }, /isolation/],
    ["network open", { ...shown, backends: [report({ enforces: { ...os, network: "none" } })] }, /isolation/],
    ["privileges not dropped", { ...shown, backends: [report({ enforces: { ...os, privileges: undefined } })] }, /isolation/],
    ["refusal not shown", { ...shown, credentialDenial: null }, /refused the stored credentials/],
    ["shown on another backend", { ...shown, credentialDenial: "windows-job" }, /refused the stored credentials/],
  ];
  for (const [name, input, why] of without) {
    const got = credentialReadiness(input);
    assert.equal(got.ready, false, name);
    assert.match(got.missing.join(" "), why, name);
  }
});

test("on this computer as it is, credential storage is blocked", () => {
  const backends = defaultBackends().map((b) => b.report());
  assert.equal(credentialReadiness({ backends, credentialDenial: null }).ready, false);
});

test("the store for this computer is not made while isolation is unverified", { skip: process.platform !== "win32" }, () => {
  const t = tempDir("vault-");
  try {
    for (const isolation of [{ backends: [], credentialDenial: null }, { ...shown, credentialDenial: null }, { ...shown, backends: [report({ verified: false })] }]) {
      assert.throws(() => createCredentialStore({ dir: t.dir, isolation }), hasCode("CREDENTIAL_STORE_BLOCKED"));
    }
    assert.throws(() => (createCredentialStore as (o: { dir: string }) => unknown)({ dir: t.dir }), hasCode("CREDENTIAL_STORE_BLOCKED"), "leaving the evidence out is no way round");
    (createCredentialStore({ dir: t.dir, isolation: shown }) as DpapiCredentialStore).close();
    assert.deepEqual(readdirSync(t.dir), [], "nothing was written by making or refusing a store");
  } finally { t.cleanup(); }
});

test("the gated factory is the only way product code reaches the Windows store", () => {
  const src = join(import.meta.dirname, "..", "..", "src");
  const importing = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"))
    .filter((f) => /from\s+"[^"]*\/dpapi\.ts"|import\(\s*"[^"]*\/dpapi\.ts"/.test(readFileSync(join(src, f), "utf8")))
    .map((f) => relative(src, join(src, f)).replaceAll("\\", "/"));
  assert.deepEqual(importing, ["auth/credentials.ts"]);
});
