// Repository-wide boundary guards for the "no live agent, no outbound network" constraints of NEXUS-03B.1.
// NEXUS-05 (N20, N21) added one narrow change: src/execution/process.ts, and only it, may start a process.
// They are static checks of the source text, not a sandbox: they catch accidental drift, not a determined author.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ADDRESS_CHECK_FILE, bannedLines, DESKTOP_CONTROL_FILE, GATEWAY_CLIENT_FILE, GATEWAY_FILE, NETWORK_GUARD_FILE, TLS_LISTENER_FILE } from "../testkit/boundary.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const rel = (p: string) => relative(ROOT, p).replaceAll("\\", "/");
function walk(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, exts));
    else if (exts.some((e) => name.endsWith(e))) out.push(p);
  }
  return out;
}
const srcFiles = walk(join(ROOT, "src"), [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

// Node built-ins the product source may import, and the only modules allowed to import node:http: the control server,
// (NEXUS-06) the browser's network gate, a proxy that listens and connects on loopback only (test/browser/gate.test.ts),
// and (NEXUS-07) the tool server of a provider run, which only listens, on 127.0.0.1 (the test below, and
// test/providers/toolserver.test.ts).
const ALLOWED = new Set(["node:crypto", "node:fs", "node:path", "node:sqlite", "node:url", "node:http"]);
const TOOL_SERVER = "src/toolserver/server.ts";
const HTTP_ONLY_IN = ["src/ui/server.ts", "src/browser/gate.ts", TOOL_SERVER];
const PROCESS_ONLY_IN = "src/execution/process.ts";
// Runs inside agent processes, before their code, only to take functions away from them. It may name these modules; NEXUS
// itself never loads it.
const GUARD_FILE = "src/execution/sandbox-guard.mts";
const GUARD_IMPORTS = ["node:module", "node:os", "node:trace_events", "node:v8"];
// NEXUS-06: the second guard loaded there, which removes the network. Same conditions.
const NET_GUARD_IMPORTS = ["node:dgram", "node:dns", "node:module", "node:net"];

test("product source imports only the allow-listed Node modules: node:http only in the UI server, the browser gate and the tool server, node:child_process only in the process module", () => {
  const offenders: string[] = [];
  for (const f of srcFiles) {
    for (const m of readFileSync(f, "utf8").matchAll(/(?:from|import)\s*\(?\s*["']((?:node:)?[a-z_/]+)["']/g)) {
      const mod = m[1] ?? "";
      if (mod.startsWith(".")) continue;
      if (rel(f) === GUARD_FILE && GUARD_IMPORTS.includes(mod)) continue;
      if (rel(f) === NETWORK_GUARD_FILE && NET_GUARD_IMPORTS.includes(mod)) continue;
      if ((rel(f) === GATEWAY_FILE || rel(f) === GATEWAY_CLIENT_FILE) && mod === "node:net") continue; // the two tests below
      if (rel(f) === TLS_LISTENER_FILE && mod === "node:https") continue; // the remote access test below
      if (rel(f) === ADDRESS_CHECK_FILE && mod === "node:net") continue;
      if (rel(f) === DESKTOP_CONTROL_FILE && mod === "node:net") continue; // the desktop test below
      if (mod === "node:child_process") { if (rel(f) !== PROCESS_ONLY_IN) offenders.push(`${rel(f)} imports node:child_process`); continue; }
      if (!ALLOWED.has(mod)) offenders.push(`${rel(f)} imports ${mod}`);
      if (mod === "node:http" && !HTTP_ONLY_IN.includes(rel(f))) offenders.push(`${rel(f)} imports node:http`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("the tool server takes only the listening half of node:http, and listens on loopback alone", () => {
  const text = readFileSync(join(ROOT, TOOL_SERVER), "utf8");
  const named = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"node:http"/g)].map((m) => (m[1] ?? "").split(",").map((n) => n.trim()).filter((n) => !n.startsWith("type ")));
  assert.deepEqual(named, [["createServer"]]);
  assert.equal([...text.matchAll(/from\s*"node:http"/g)].length, 1, "no other form of import of node:http");
  assert.deepEqual([...text.matchAll(/\.listen\(([^,]*),\s*([^,]*),/g)].map((m) => [m[1], m[2]]), [["0", '"127.0.0.1"']]);
});

test("remote access takes only an HTTPS listener and address checks, and no other file takes either", () => {
  const server = readFileSync(join(ROOT, TLS_LISTENER_FILE), "utf8");
  assert.deepEqual([...server.matchAll(/import\s*([^;]*?)\s*from\s*"node:https"/g)].map((m) => m[1]), ["{ createServer as createTlsServer }"]);
  const rules = readFileSync(join(ROOT, ADDRESS_CHECK_FILE), "utf8");
  assert.deepEqual([...rules.matchAll(/import\s*([^;]*?)\s*from\s*"node:net"/g)].map((m) => m[1]), ["{ BlockList, isIP, isIPv4, isIPv6 }"]);
  assert.doesNotMatch(rules, /createServer|\.listen\(|connect\(|new\s+Socket/);
});

test("product source has no process spawning, outbound network call or dynamic code loading", () => {
  // The pattern and its single, narrow exception (a line that is exactly one quoted name in src/trial/deny-list.ts) live in testkit/boundary.ts and are regression-tested in test/boundary-scan.test.ts.
  const hits: string[] = [];
  for (const f of srcFiles) for (const n of bannedLines(rel(f), readFileSync(f, "utf8"))) hits.push(`${rel(f)}:${n}`);
  assert.deepEqual(hits, []);
});

test("the process module imports only spawn, never asks for a shell, and starts processes from nowhere else", () => {
  const text = readFileSync(join(ROOT, PROCESS_ONLY_IN), "utf8");
  const imports = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"node:child_process"/g)].map((m) => (m[1] ?? "").split(",").map((n) => n.trim()).filter((n) => !n.startsWith("type ")));
  assert.deepEqual(imports, [["spawn"]]);
  for (const f of srcFiles) assert.doesNotMatch(readFileSync(f, "utf8"), /shell\s*:\s*(true|["'`])/, rel(f));
});

test("the sandbox guard imports exactly its four modules, exports nothing, and no product module imports it", () => {
  const text = readFileSync(join(ROOT, GUARD_FILE), "utf8");
  assert.deepEqual([...text.matchAll(/from\s*"([^"]+)"/g)].map((m) => m[1]).sort(), GUARD_IMPORTS);
  assert.doesNotMatch(text, /^\s*export\b/m);
  for (const f of srcFiles) assert.doesNotMatch(readFileSync(f, "utf8"), /from\s*"[^"]*sandbox-guard|import\s*"[^"]*sandbox-guard/, rel(f));
});

test("the network guard imports exactly its four modules, exports nothing, and no product module imports it", () => {
  const text = readFileSync(join(ROOT, NETWORK_GUARD_FILE), "utf8");
  assert.deepEqual([...text.matchAll(/from\s*"([^"]+)"/g)].map((m) => m[1]).sort(), NET_GUARD_IMPORTS);
  assert.doesNotMatch(text, /^\s*export\b/m);
  for (const f of srcFiles) assert.doesNotMatch(readFileSync(f, "utf8"), /from\s*"[^"]*network-guard|import\s*"[^"]*network-guard/, rel(f));
});

// The desktop icon's line to a running NEXUS: a named pipe, never a network address (test/desktop/control.test.ts).
test("the desktop control takes only the listening half of node:net, and listens on the pipe it checked", () => {
  const text = readFileSync(join(ROOT, DESKTOP_CONTROL_FILE), "utf8");
  assert.deepEqual([...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"node:net"/g)].map((m) => (m[1] ?? "").split(",").map((n) => n.trim()).filter((n) => !n.startsWith("type "))), [["createServer"]]);
  assert.equal([...text.matchAll(/["']node:net["']/g)].length, 1);
  assert.deepEqual([...text.matchAll(/\.listen\(([^,)]*)/g)].map((m) => m[1]), ["pipe"]);
});

// NEXUS-08: the gateway is the one place in NEXUS that names node:net: it listens for a run's development server.
test("the gateway takes only the listening half of node:net, and listens on loopback alone", () => {
  const text = readFileSync(join(ROOT, GATEWAY_FILE), "utf8");
  const named = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"node:net"/g)].map((m) => (m[1] ?? "").split(",").map((n) => n.trim()).filter((n) => !n.startsWith("type ")));
  assert.deepEqual(named, [["createServer"]]);
  assert.equal([...text.matchAll(/["']node:net["']/g)].length, 1, "no other form of import of node:net");
  // Every listen(…) of a system listener names the loopback address; `this.#gateway.listen(this, …)` is the run's own table.
  assert.deepEqual([...text.matchAll(/listener\.listen\(([^,]*),\s*([^,]*),/g)].map((m) => [m[1], m[2]]), [["requested", '"127.0.0.1"']]);
  assert.equal([...text.matchAll(/createServer\(/g)].length, 1, "one listener is made, the one above");
});

// Loaded into agent processes after the network guard, to carry over NEXUS's pipes what the guard refuses them.
test("the gateway's client imports only node:net, exports nothing, and no product module imports it", () => {
  const text = readFileSync(join(ROOT, GATEWAY_CLIENT_FILE), "utf8");
  assert.deepEqual([...text.matchAll(/from\s*"([^"]+)"/g)].map((m) => m[1]), ["node:net"]);
  assert.doesNotMatch(text, /^\s*export\b/m);
  for (const f of srcFiles) assert.doesNotMatch(readFileSync(f, "utf8"), /from\s*"[^"]*gateway-client|import\s*"[^"]*gateway-client/, rel(f));
});

test("neither the engine nor the UI uses the official-agent adapter: it is not connected to the workflow", () => {
  const users: string[] = [];
  for (const f of srcFiles) {
    if (rel(f).startsWith("src/adapters/") || rel(f).startsWith("src/trial/")) continue; // src/trial is the offline, owner-run trial tooling
    // NEXUS-14: the offline Q0 report, and the provider service, which builds the Standard Mode adapter around a launcher it is GIVEN (and has none).
    if (rel(f) === "src/standard/q0.ts" || rel(f) === "src/standard/q0-main.ts" || rel(f) === "src/runner/service.ts" || rel(f) === "src/runner/native-launcher.ts") continue;
    if (/adapters\//.test(readFileSync(f, "utf8"))) users.push(rel(f));
  }
  assert.deepEqual(users, [], "only src/adapters and the offline src/trial tooling may reference the adapter modules");
});

test("the browser scripts make only same-origin relative requests and keep no browser storage", () => {
  for (const f of walk(join(ROOT, "ui/public"), [".js"])) {
    const js = readFileSync(f, "utf8");
    for (const m of js.matchAll(/\bfetch\s*\(([^)]*)\)/g)) assert.doesNotMatch(m[1] ?? "", /https?:|\/\//, `${rel(f)}: fetch(${m[1]})`);
    assert.doesNotMatch(js, /document\.cookie|sendBeacon|EventSource|WebSocket|XMLHttpRequest/, rel(f));
    // NEXUS-05, requirement B3: one declared file alone keeps anything in the browser (see test/ui/static.test.ts for what).
    if (rel(f) !== "ui/public/session.js") assert.doesNotMatch(js, /sessionStorage|localStorage/, rel(f));
  }
});
