// Test-kit only: the repository's source-boundary line scanner. test/boundaries.test.ts uses it on every file under src/, and
// test/boundary-scan.test.ts holds its regression tests.
//
// NEXUS-05 adds a second one for the local execution layer (N20): in PROCESS_FILE, and nowhere else, a call to spawn( is allowed.
// Everything else on the same line and in that file is still scanned.
//
// The pattern is the one test/boundaries.test.ts has always used, made stricter in NEXUS-05: spawn( and execFile( without the Sync
// suffix were not caught before. NEXUS-05 also rejects reaching a module at run time and script carried in a data: URL. The first exception is a deliberate, narrow one:
// in the single file DENY_LIST_FILE, a line that is exactly one quoted identifier ("name",) is skipped, because that file only NAMES
// operations the trial scanner must reject. Every other line of that file, and every line of every other file, is scanned in full.
export const BANNED_PATTERN =
  /\b(child_process|worker_threads|spawn(?:Sync)?|execFile(?:Sync)?|execSync|fork)\s*\(|node:(net|dns|tls|https|dgram|cluster|vm)\b|\bfetch\s*\(|XMLHttpRequest|new\s+WebSocket|\beval\s*\(|new\s+Function\s*\(|\bimport\s*\(|\bgetBuiltinModule\b|process\.binding\b|data:(?:text|application)\/(?:javascript|typescript)/;

export const DENY_LIST_FILE = "src/trial/deny-list.ts";
export const PROCESS_FILE = "src/execution/process.ts";
// NEXUS-06: the guard loaded into agent processes, never into NEXUS, names these modules to take the network away. Only an
// import line that is exactly this shape is excused, only in this file.
export const NETWORK_GUARD_FILE = "src/execution/network-guard.mts";
const GUARD_IMPORT = /^import \w+ from "node:(dgram|dns|net)";\r?$/;
// NEXUS-08: two more files may name node:net, each with one exact import line. GATEWAY_FILE (in NEXUS) takes only the
// listening half of it; GATEWAY_CLIENT_FILE is loaded into agent processes, never into NEXUS, and replaces listen and connect.
export const GATEWAY_FILE = "src/execution/gateway.ts";
export const GATEWAY_CLIENT_FILE = "src/execution/gateway-client.mts";
const GATEWAY_IMPORT = /^import \{ createServer, type Server, type Socket \} from "node:net";\r?$/;
const CLIENT_IMPORT = /^import net from "node:net";\r?$/;
// NEXUS-15: one request to Ollama on this computer. OLLAMA_HTTP_FILE refuses any address that is not the loopback one before it sends anything
// (test/boundary-scan.test.ts shows that with the file itself), and only the one line that sends, in exactly this form, is excused there.
export const OLLAMA_HTTP_FILE = "src/runner/ollama-http.ts";
const OLLAMA_REQUEST = /^    const r = await fetch\(`\$\{endpoint\}\$\{path\}`, request\);\r?$/;
// Requirement B1: remote access. The UI server may also listen with HTTPS, and takes only createServer from node:https. The remote
// rules take only the address checks from node:net, which open nothing. Each is excused as that exact line in that one file.
export const TLS_LISTENER_FILE = "src/ui/server.ts";
export const ADDRESS_CHECK_FILE = "src/auth/remote.ts";
const TLS_IMPORT = /^import \{ createServer as createTlsServer \} from "node:https";\r?$/;
const ADDRESS_IMPORT = /^import \{ BlockList, isIP, isIPv4, isIPv6 \} from "node:net";\r?$/;
// The desktop icon's line: DESKTOP_CONTROL_FILE listens on a named pipe and on nothing else (test/boundaries.test.ts).
export const DESKTOP_CONTROL_FILE = "src/ui/desktop-control.ts";
const DESKTOP_IMPORT = /^import \{ createServer, type Socket \} from "node:net";\r?$/;
const ALLOWED_CALL = /(?<![.\w])spawn(?=\s*\()/g;
const DECLARED_NAME = /^\s*"[A-Za-z_][A-Za-z0-9_]*",?\s*$/;

/** 1-based numbers of the lines of `text` (the content of repository-relative file `relPath`) that violate the boundary. */
export function bannedLines(relPath: string, text: string): number[] {
  const hits: number[] = [];
  text.split("\n").forEach((line, i) => {
    if (relPath === DENY_LIST_FILE && DECLARED_NAME.test(line)) return;
    if (relPath === NETWORK_GUARD_FILE && GUARD_IMPORT.test(line)) return;
    if (relPath === GATEWAY_FILE && GATEWAY_IMPORT.test(line)) return;
    if (relPath === GATEWAY_CLIENT_FILE && CLIENT_IMPORT.test(line)) return;
    if (relPath === TLS_LISTENER_FILE && TLS_IMPORT.test(line)) return;
    if (relPath === ADDRESS_CHECK_FILE && ADDRESS_IMPORT.test(line)) return;
    if (relPath === OLLAMA_HTTP_FILE && OLLAMA_REQUEST.test(line)) return;
    if (relPath === DESKTOP_CONTROL_FILE && DESKTOP_IMPORT.test(line)) return;
    if (BANNED_PATTERN.test(relPath === PROCESS_FILE ? line.replace(ALLOWED_CALL, "") : line)) hits.push(i + 1);
  });
  return hits;
}
