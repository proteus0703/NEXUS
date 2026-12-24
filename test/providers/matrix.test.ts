// What NEXUS says about each provider must say how it is known, and must never turn a synthetic test into a claim
// about a vendor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CAPABILITIES, NEXUS_PARTS, PROVIDERS, providerMatrix, SUPPORT_STATES } from "../../src/capabilities/matrix.ts";
import { ALLOW } from "../../tools/publication/allow-list.ts";
import { published } from "../../tools/publication/build.ts";

const inRepository = (path: string): boolean => existsSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)));
const OWN_SITES: Record<(typeof PROVIDERS)[number], RegExp> = {
  anthropic: /^https:\/\/(code\.claude\.com|support\.claude\.com|www\.anthropic\.com)\//,
  openai: /^https:\/\/(learn\.chatgpt\.com|developers\.openai\.com)\//,
  google: /^https:\/\/(antigravity\.google|geminicli\.com|developers\.googleblog\.com|aistudio\.google\.com)\//,
  "github-copilot": /^https:\/\/(docs\.github\.com|github\.com\/github)\//,
  ollama: /^https:\/\/docs\.ollama\.com\//,
};
const entries = () => providerMatrix().flatMap((row) => CAPABILITIES.map((capability) => ({ provider: row.provider, capability, ...row.capabilities[capability] })));

test("every provider has an answer for every capability, in one of the six states", () => {
  assert.deepEqual([...SUPPORT_STATES], ["supported", "documented", "experimentally-verified", "simulated", "unavailable", "unauthorized"]);
  assert.deepEqual(providerMatrix().map((r) => r.provider), [...PROVIDERS]);
  assert.deepEqual([...PROVIDERS], ["anthropic", "openai", "google", "github-copilot", "ollama"]);
  for (const e of entries()) {
    assert.ok(SUPPORT_STATES.includes(e.state), `${e.provider} ${e.capability}`);
    assert.ok(e.note.length > 0 && e.note.length <= 300, `${e.provider} ${e.capability}`);
  }
});

test("no vendor is called supported: that is said of NEXUS's own parts, which its tests verify", () => {
  for (const e of entries()) assert.ok(e.state !== "supported" && e.state !== "simulated", `${e.provider} ${e.capability}`);
});

test("documented names a page on the vendor's own site", () => {
  const documented = entries().filter((e) => e.state === "documented");
  assert.ok(documented.length > 10);
  for (const e of documented) {
    assert.ok(e.sources.length > 0, `${e.provider} ${e.capability}`);
    for (const source of e.sources) assert.match(source, OWN_SITES[e.provider], `${e.provider} ${e.capability}`);
  }
});

test("experimentally verified is only what the qualification runs showed, with the record kept in this repository", () => {
  const verified = entries().filter((e) => e.state === "experimentally-verified");
  assert.deepEqual(verified.map((e) => `${e.provider} ${e.capability}`), [
    "anthropic non-interactive-run", "anthropic event-stream", "anthropic nexus-tools-over-mcp", "anthropic usage-reported", "anthropic billing-source-visible", "anthropic installed-program", "anthropic nexus-adapter", "anthropic live-run",
    "openai non-interactive-run", "openai event-stream", "openai usage-reported", "openai billing-source-visible", "openai installed-program", "openai nexus-adapter", "openai live-run",
    "ollama non-interactive-run", "ollama usage-reported", "ollama installed-program", "ollama nexus-adapter", "ollama live-run",
  ]);
  for (const e of verified) assert.ok(e.sources.length > 0 && e.sources.every(inRepository), `${e.provider} ${e.capability}`);
});

test("what was observed is said of a developer's computer, never of the reader's, and names no installed version", () => {
  for (const e of entries().filter((x) => x.state === "experimentally-verified")) {
    assert.match(e.note, /developer's computer, not yours/);
    assert.doesNotMatch(e.note, /\d+\.\d+\.\d+/);
  }
});

test("a file that is cited goes out with NEXUS: none is a record that stays in the private repository", () => {
  for (const e of [...entries(), ...NEXUS_PARTS]) {
    for (const source of e.sources.filter((s) => !s.startsWith("https://"))) assert.ok(published(source, ALLOW) && inRepository(source), source);
  }
});

const liveRun = (provider: string) => providerMatrix().find((r) => r.provider === provider)!.capabilities["live-run"];

test("a live run is said of the roles it was shown in, and the others are said to be unverified", () => {
  assert.match(liveRun("anthropic").note, /Architect, Implementer and Reviewer/);
  assert.match(liveRun("openai").note, /as Architect only.*Implementer and Reviewer are not verified/);
  assert.match(liveRun("ollama").note, /as Reviewer only.*Architect and Implementer are not verified/);
});

const claude = (capability: "nexus-tools-over-mcp" | "billing-source-visible") => providerMatrix().find((r) => r.provider === "anthropic")!.capabilities[capability].note;

test("what was seen over MCP is the permission prompts, and NEXUS's file tools are said to be unsupported there", () => {
  assert.match(claude("nexus-tools-over-mcp"), /permission prompts were answered through NEXUS's approval tool/);
  assert.match(claude("nexus-tools-over-mcp"), /NEXUS's file tools are not supported/);
});

test("the key source seen in live runs is not said to prove who is billed", () => {
  assert.match(claude("billing-source-visible"), /reported "none"/);
  assert.match(claude("billing-source-visible"), /does not prove who is billed/);
});

test("a provider NEXUS has no adapter for is unsupported, in its adapter and its live run", () => {
  for (const provider of ["google", "github-copilot"]) {
    const row = providerMatrix().find((r) => r.provider === provider)!;
    assert.equal(row.capabilities["nexus-adapter"].state, "unavailable", provider);
    assert.equal(row.capabilities["live-run"].state, "unavailable", provider);
    assert.ok(Object.values(row.capabilities).every((c) => c.state !== "experimentally-verified"), provider);
  }
});

test("what NEXUS itself supports is backed by tests that are there, and says nothing about a vendor", () => {
  assert.ok(NEXUS_PARTS.length >= 5);
  for (const part of NEXUS_PARTS) {
    assert.equal(part.state, "supported");
    assert.ok(part.sources.length > 0, part.part);
    for (const source of part.sources) assert.ok(source.startsWith("test/") && inRepository(source), source);
    assert.doesNotMatch(`${part.part} ${part.note}`, /claude|codex|gemini|antigravity|copilot|ollama|anthropic|openai|google/i);
  }
});

test("what is handed out is a copy: changing it changes nothing", () => {
  const first = providerMatrix();
  (first[0]!.capabilities["live-run"] as { state: string }).state = "supported";
  assert.equal(providerMatrix()[0]!.capabilities["live-run"].state, "experimentally-verified");
});
