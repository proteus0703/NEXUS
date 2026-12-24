// Guards for NEXUS-03B.1: nothing under src/adapters/ may be able to start a process, open a socket, read the environment or call
// the network, and nothing in the engine or the simulated adapters may know about the Claude Code adapter.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : []; });
const rel = (f: string) => relative(ROOT, f).replaceAll("\\", "/");
const adapterFiles = walk(join(ROOT, "src", "adapters"));
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const BANNED_MODULES = ["child_process", "worker_threads", "cluster", "net", "tls", "dgram", "http", "https", "http2", "dns", "inspector", "vm", "repl", "readline", "fs", "fs/promises", "os"];
const importsOf = (src: string): string[] => [...src.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g)].map((m) => m[1] as string);

test("the guard actually sees the adapter sources", () => {
  assert.deepEqual(adapterFiles.map(rel).sort(), [...["adapter", "contract", "envelope", "events", "launch-plan", "native-adapter", "native-plan", "policy", "stream"].map((n) => `src/adapters/claude-code/${n}.ts`), "src/adapters/codex/adapter.ts", "src/adapters/ollama/adapter.ts"], `found ${adapterFiles.map(rel).join(", ")}`);
});

test("no module under src/adapters/ imports a process, thread, socket, HTTP, DNS or file-system module", () => {
  const hits: string[] = [];
  for (const f of adapterFiles) {
    for (const spec of importsOf(strip(readFileSync(f, "utf8")))) {
      const bare = spec.replace(/^node:/, "");
      if (BANNED_MODULES.includes(bare)) hits.push(`${rel(f)} imports ${spec}`);
    }
  }
  assert.deepEqual(hits, []);
});

test("no module under src/adapters/ uses fetch, WebSocket, XMLHttpRequest, eval, dynamic import, process.env or process spawning", () => {
  const banned = /\b(fetch|WebSocket|XMLHttpRequest|EventSource|eval|spawn|spawnSync|exec|execSync|execFile|fork)\s*\(|\bnew\s+Function\b|process\.env\b|process\.binding\b|\bimport\s*\(|globalThis\s*\[/;
  const hits: string[] = [];
  for (const f of adapterFiles) strip(readFileSync(f, "utf8")).split("\n").forEach((l, i) => { if (banned.test(l)) hits.push(`${rel(f)}:${i + 1}: ${l.trim()}`); });
  assert.deepEqual(hits, []);
});

test("only node:path and node:crypto are imported by the adapter sources", () => {
  const specs = new Set<string>();
  for (const f of adapterFiles) for (const s of importsOf(strip(readFileSync(f, "utf8")))) if (!s.startsWith(".")) specs.add(s);
  assert.deepEqual([...specs].sort(), ["node:crypto", "node:path"]);
});

test("the engine, the registry and the simulated adapters do not reference the Claude Code adapter (it is not connected)", () => {
  const offenders: string[] = [];
  for (const f of walk(join(ROOT, "src")).filter((p) => !rel(p).startsWith("src/adapters/") && !rel(p).startsWith("src/trial/") && !["src/runner/service.ts", "src/standard/q0.ts", "src/standard/q0-main.ts", "src/runner/native-launcher.ts"].includes(rel(p)))) {
    if (/adapters\/claude-code|ClaudeCodeAdapter/.test(readFileSync(f, "utf8"))) offenders.push(rel(f));
  }
  assert.deepEqual(offenders, [], "only src/adapters/**, the offline src/trial/** tooling, tests and (NEXUS-14) the provider service, which builds the Standard Mode adapter around a launcher it is given and has none, may reference the Claude Code adapter");
});

test("nothing outside src/trial and the tests references the trial tooling: the engine and the UI cannot reach it", () => {
  const offenders: string[] = [];
  for (const f of walk(join(ROOT, "src")).filter((p) => !rel(p).startsWith("src/trial/"))) {
    if (/\/trial\/|trial\//.test(readFileSync(f, "utf8"))) offenders.push(rel(f));
  }
  assert.deepEqual(offenders, []);
});

test("test fixtures are marked SYNTHETIC and contain no credential-like content", () => {
  const dir = join(ROOT, "test", "fixtures", "adapters", "claude-code");
  const files = readdirSync(dir);
  assert.ok(files.includes("README.md") && /SYNTHETIC/.test(readFileSync(join(dir, "README.md"), "utf8")));
  for (const name of files.filter((n) => n.endsWith(".jsonl"))) {
    assert.match(name, /^synthetic-/, name);
    assert.ok(!/sk-ant|api[_-]?key|bearer |authorization|\.credentials/i.test(readFileSync(join(dir, name), "utf8")), name);
  }
});
