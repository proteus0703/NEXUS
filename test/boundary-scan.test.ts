// Regression tests for the repository's source-boundary scanner (testkit/boundary.ts, used by test/boundaries.test.ts).
// A deny-list that merely NAMES prohibited operations must be allowed in exactly one declared place; an actual use must never be.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DENY_LIST_FILE, GATEWAY_CLIENT_FILE, GATEWAY_FILE, NETWORK_GUARD_FILE, OLLAMA_HTTP_FILE, PROCESS_FILE, bannedLines } from "../testkit/boundary.ts";
import { readFileSync } from "node:fs";
import { ollamaHttp } from "../src/runner/ollama-http.ts";

const DECLARATION = 'export const DENIED_NAMES: readonly string[] = [\n  "XMLHttpRequest",\n  "child_process",\n  "spawnSync",\n  "eval",\n];\n';

test("the deny-list file is a single declared exception: harmless name declarations there are allowed", () => {
  assert.equal(DENY_LIST_FILE, "src/trial/deny-list.ts");
  assert.deepEqual(bannedLines(DENY_LIST_FILE, DECLARATION), []);
});

test("the same declaration anywhere else is still flagged, and the exception is by exact path", () => {
  for (const path of ["src/other.ts", "src/trial/scan.ts", "src/trial/deny-list2.ts", "src/trial/deny-list.ts.bak", "src/ui/deny-list.ts"]) {
    assert.notDeepEqual(bannedLines(path, DECLARATION), [], path);
  }
});

test("actual prohibited operations are rejected even inside the deny-list file", () => {
  const uses = [
    "const r = new XMLHttpRequest();", 'spawnSync("x");', 'await import("node:os");', 'fetch("http://example.invalid");', 'eval("1");',
    'import { x } from "node:net";', "new WebSocket(u);", 'new Function("return 1")();', 'execSync("dir");', 'fork("a.js");',
  ];
  for (const line of uses) assert.deepEqual(bannedLines(DENY_LIST_FILE, `${line}\n`), [1], line);
});

test("inside the deny-list file only a line that is exactly one quoted name is exempt: anything cleverer is flagged", () => {
  const tricky = [
    'const x = ["XMLHttpRequest", "y"];', '  "XMLHttpRequest", // new XMLHttpRequest()', '  "fetch(",', '  "node:net",', '  XMLHttpRequest,',
    '  "XMLHttpRequest" + "x",', "  `XMLHttpRequest`,", '  "XMLHttpRequest"; fetch("u")',
  ];
  for (const line of tricky) assert.notDeepEqual(bannedLines(DENY_LIST_FILE, `${line}\n`), [], line);
});

// NEXUS-05: local execution (N20) needs to start processes. The exception is one token in one file.
const PROC = "src/execution/process.ts";

test("starting a process is allowed only as spawn() in the one declared process module", () => {
  assert.equal(PROCESS_FILE, PROC);
  assert.deepEqual(bannedLines(PROC, "const child = spawn(exe, args, { shell: false });\n"), []);
  for (const path of ["src/engine.ts", "src/execution/git.ts", "src/execution/process2.ts", "src/browser/chrome.ts", "src/ui/process.ts"]) {
    assert.deepEqual(bannedLines(path, "const child = spawn(exe, args);\n"), [1], path);
  }
});

test("every other prohibited operation is still rejected inside the process module", () => {
  const uses = [
    'spawnSync("x");', 'execSync("dir");', 'execFile("x");', 'fork("a.js");', 'eval("1");', 'fetch("http://example.invalid");',
    'await import("node:os");', 'import { x } from "node:net";', "new WebSocket(u);", 'spawn(a); eval("1");',
  ];
  for (const line of uses) assert.deepEqual(bannedLines(PROC, `${line}\n`), [1], line);
});

test("the asynchronous forms are caught too (the pattern once required the Sync suffix by mistake)", () => {
  for (const line of ['spawn("x");', 'execFile("x");', 'spawnSync("x");', 'execFileSync("x");']) assert.deepEqual(bannedLines("src/other.ts", `${line}\n`), [1], line);
});

// NEXUS-05: a module reached without an import statement, or code carried in a string, would slip past the import allow-list.
test("reaching a module at run time, or loading script from a data: URL, is rejected everywhere", () => {
  for (const line of ['const os = process.getBuiltinModule("os");', 'const b = process.binding("fs");', 'const u = `data:text/javascript,${code}`;', 'run("--import", "data:text/javascript,0");']) {
    for (const path of ["src/other.ts", PROC, "src/execution/sandbox.ts", "src/execution/sandbox-guard.mts", DENY_LIST_FILE]) {
      assert.deepEqual(bannedLines(path, `${line}\n`), [1], `${path}: ${line}`);
    }
  }
});

// NEXUS-06: the guard loaded into agent processes must name the network modules in order to take them away.
test("only the network guard may import dgram, dns and net, and only as a whole import line", () => {
  assert.equal(NETWORK_GUARD_FILE, "src/execution/network-guard.mts");
  for (const name of ["dgram", "dns", "net"]) {
    const line = `import ${name} from "node:${name}";`;
    assert.deepEqual(bannedLines(NETWORK_GUARD_FILE, `${line}\n`), [], line);
    assert.deepEqual(bannedLines("src/other.ts", `${line}\n`), [1], line);
    assert.deepEqual(bannedLines(NETWORK_GUARD_FILE, `${line} fetch(u);\n`), [1], "the rest of the line is not excused");
  }
  for (const line of ['import tls from "node:tls";', 'import { connect } from "node:net";', "fetch(u);", 'await import("node:net");']) {
    assert.deepEqual(bannedLines(NETWORK_GUARD_FILE, `${line}\n`), [1], line);
  }
});

// NEXUS-08: the gateway and its client may each name node:net, in one exact import line.
test("only the gateway and its client may import node:net, each in its own exact form", () => {
  assert.deepEqual([GATEWAY_FILE, GATEWAY_CLIENT_FILE], ["src/execution/gateway.ts", "src/execution/gateway-client.mts"]);
  const gateway = 'import { createServer, type Server, type Socket } from "node:net";';
  const client = 'import net from "node:net";';
  for (const [file, line, other] of [[GATEWAY_FILE, gateway, client], [GATEWAY_CLIENT_FILE, client, gateway]] as const) {
    assert.deepEqual(bannedLines(file, `${line}\n`), [], line);
    assert.deepEqual(bannedLines("src/other.ts", `${line}\n`), [1], line);
    assert.deepEqual(bannedLines(file, `${other}\n`), [1], "not the other's form");
    assert.deepEqual(bannedLines(file, `${line} fetch(u);\n`), [1], "the rest of the line is not excused");
  }
  for (const line of ['import { connect, createServer } from "node:net";', 'import { createConnection } from "node:net";', 'await import("node:net");']) {
    assert.deepEqual(bannedLines(GATEWAY_FILE, `${line}\n`), [1], line);
  }
});

// NEXUS-15: Ollama is asked on this computer. That is the one request NEXUS itself sends, and the scan excuses one line for it.
test("only the Ollama request module may send a request, only as its one exact line, and that module sends to this computer only", () => {
  assert.equal(OLLAMA_HTTP_FILE, "src/runner/ollama-http.ts");
  const line = "    const r = await fetch(`${endpoint}${path}`, request);";
  assert.deepEqual(bannedLines(OLLAMA_HTTP_FILE, `${line}\n`), []);
  assert.deepEqual(bannedLines("src/runner/service.ts", `${line}\n`), [1], "the same line anywhere else is flagged");
  assert.deepEqual(bannedLines("src/adapters/ollama/adapter.ts", `${line}\n`), [1], "an adapter never sends anything itself");
  for (const other of ["    const r = await fetch(url, request);", "    const r = await fetch(`${endpoint}${path}`, request); await fetch(elsewhere);", "    await fetch(`${endpoint}${path}`, request);", "const x = await fetch(`${endpoint}${path}`, request);", `${line} // and more`]) {
    assert.deepEqual(bannedLines(OLLAMA_HTTP_FILE, `${other}\n`), [1], other);
  }
  // The file as it is: one sending line, nothing else the scan objects to, and no way to name another host.
  const text = readFileSync(new URL(`../${OLLAMA_HTTP_FILE}`, import.meta.url), "utf8");
  assert.deepEqual(bannedLines(OLLAMA_HTTP_FILE, text), []);
  assert.equal([...text.matchAll(/\bfetch\s*\(/g)].length, 1, "exactly one request in the module");
  assert.match(text, /redirect: "error"/, "an answer cannot send the request on to another host");
  assert.doesNotMatch(text, /process\.env/, "the address is not taken from the environment");
  for (const elsewhere of ["http://192.0.2.1:11434", "https://ollama.example", "http://127.0.0.1.example:11434", "http://localhost.example"]) {
    assert.throws(() => ollamaHttp(elsewhere), /on this computer only/, elsewhere);
  }
  for (const here of ["http://127.0.0.1:11434", "http://localhost:11434", "http://[::1]:11434"]) assert.equal(typeof ollamaHttp(here), "function");
});
