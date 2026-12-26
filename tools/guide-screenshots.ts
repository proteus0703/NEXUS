// The user guide's pictures, taken from the real interface: a throwaway NEXUS on a free port, its own Chrome for Testing without a window, driven
// over the browser's debugging protocol, with numbered marks drawn over the page before each picture.
//
// SYNTHETIC: the "vendor's program" is a stand-in in this process and Ollama is one too. No vendor program is started, no model is called, and nothing
// about the providers on this computer is read. The owner, the password, the projects and their files are invented.
//
//   node tools/guide-screenshots.ts <path of chrome.exe> <folder for the pictures> [wizard]
//
// It makes its data folder under var/operational of the tree it is run from, and removes it. Run it from a copy of the tree to leave yours untouched.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeLauncher, NativeProcess } from "../src/adapters/claude-code/native-adapter.ts";
import { remoteAccess } from "../src/auth/remote.ts";
import { openOwnerAuth } from "../src/auth/service.ts";
import { PROMPT_TOOL_FULL } from "../src/runner/prompts.ts";
import { OPERATIONAL_ROOT } from "../src/ui/confine.ts";
import { createOperationalEnv } from "../src/ui/operational-env.ts";
import { createUiServer } from "../src/ui/server.ts";
import { script, type Page } from "./guide-shots.ts";

const [chrome, out, only] = process.argv.slice(2);
if (chrome === undefined || out === undefined || !existsSync(chrome)) throw new Error("usage: node tools/guide-screenshots.ts <chrome.exe> <output folder>");
mkdirSync(out, { recursive: true });

// ---- the stand-in program ----

interface Task { step: string; role: string; deliveryRequired?: boolean; ids: { assignmentId: string; sessionId: string; projectId: string }; requirements: Array<{ id: string }>; input: Record<string, unknown> }

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Tip calculator</title></head>
<body><h1>Tip calculator</h1><label>Bill <input id="bill" type="number" min="0"></label><label>Tip % <input id="tip" type="number" value="10"></label><p id="total"></p><script src="app.js"></script></body></html>
`;
const APP = `const total = () => { const b = Number(document.getElementById("bill").value); const t = Number(document.getElementById("tip").value); document.getElementById("total").textContent = "Total: " + (b * (1 + t / 100)).toFixed(2); };
for (const id of ["bill", "tip"]) document.getElementById(id).addEventListener("input", total);
`;

/** How the stand-in answers next: set by the picture script before it starts something. */
const behaviour = { fail: false };

function documentFor(t: Task): unknown {
  const evidence = [{ kind: "file", ref: "src/index.html" }];
  const ids = { assignmentId: t.ids.assignmentId, sessionId: t.ids.sessionId };
  const candidateId = (t.input.candidateId ?? (t.input.candidate as { id?: string } | undefined)?.id) as string;
  switch (t.step) {
    case "ARCHITECTURE_ASSESSMENT": {
      const s = t.input.snapshot as { id: string; version: number; digest: string };
      return { schema: "nexus.implementation-assignment/1", assignmentId: t.ids.assignmentId, projectId: t.ids.projectId, requirementsSnapshot: { id: s.id, version: s.version, digest: s.digest },
        summary: "One web page with a small script: the bill and the percentage are typed, the total is shown.",
        tasks: [{ id: "T1", description: "Write the page and its script", requirementIds: t.requirements.map((r) => r.id) }], workspace: { root: ".", allowedPaths: ["src"] } };
    }
    case "IMPLEMENTATION": case "CORRECTION":
      return { schema: "nexus.implementation-report/1", ...ids, status: "completed", summary: "The page and its script are written.",
        changes: [{ path: "src/index.html", description: "The page: two fields and the total" }, { path: "src/app.js", description: "Works out the total as you type" }],
        requirementCoverage: t.requirements.map((r) => ({ requirementId: r.id, status: "implemented", evidence })),
        ...(t.deliveryRequired ? { delivery: { kind: "website", summary: "A single web page that works out a bill with its tip.", reach: "this-computer", entry: "src/index.html",
          prerequisites: ["A current web browser"], install: [], launch: ["Open src/index.html in your browser."], use: ["Type the bill.", "Type the tip as a percentage; the total is shown below."],
          limitations: ["One currency; no rounding to coins."] } } : {}) };
    case "VERIFICATION_BRIEFING":
      return { schema: "nexus.review-brief/1", ...ids, candidateId, instructions: "Check each requirement against the page and its script." };
    case "INDEPENDENT_REVIEW":
      return { schema: "nexus.review-findings/1", ...ids, candidateId, verdict: "pass", findings: [],
        checks: t.requirements.map((r) => ({ requirementId: r.id, result: "met", method: "Read the page and its script", evidence })), notPerformed: [] };
    default:
      return { schema: "nexus.verification-result/1", ...ids, candidateId, overall: "pass", results: t.requirements.map((r) => ({ requirementId: r.id, result: "met", evidence })),
        ...(t.deliveryRequired ? { delivery: { result: "met", evidence } } : {}) };
  }
}

const argument = (args: string[], flag: string): string | undefined => { const at = args.indexOf(flag); return at < 0 ? undefined : args[at + 1]; };

const launcher: NativeLauncher = {
  launch(spec): NativeProcess {
    const t = JSON.parse(spec.input) as Task;
    const fail = behaviour.fail && t.role === "implementer";
    // A role keeps one conversation: later steps resume it.
    const sid = (argument(spec.args, "--session-id") ?? argument(spec.args, "--resume"))!;
    const model = argument(spec.args, "--model")!;
    const asks = argument(spec.args, "--permission-prompt-tool") !== undefined;
    const mode = argument(spec.args, "--permission-mode") === "manual" ? "default" : argument(spec.args, "--permission-mode");
    const line = (o: Record<string, unknown>): string => JSON.stringify({ session_id: sid, ...o });
    const use = (name: string, n: number): string => line({ type: "assistant", parent_tool_use_id: null, message: { id: `m${n}`, model, content: [{ type: "tool_use", id: `tu_${n}`, name, input: {} }] } });
    async function* lines(): AsyncGenerator<string> {
      yield line({ type: "system", subtype: "init", model, claude_code_version: "2.1.354", apiKeySource: "none", permissionMode: mode,
        tools: [...argument(spec.args, "--tools")!.split(","), "StructuredOutput", ...(asks ? [PROMPT_TOOL_FULL] : [])], mcp_servers: asks ? [{ name: "nexus", status: "connected" }] : [], plugins: [] });
      yield use("Read", 1);
      if (fail) return;
      if (t.role === "implementer") {
        mkdirSync(join(spec.cwd, "src"), { recursive: true });
        writeFileSync(join(spec.cwd, "src", "index.html"), PAGE);
        writeFileSync(join(spec.cwd, "src", "app.js"), APP);
        yield use("Write", 2);
      }
      const doc = documentFor(t);
      yield line({ type: "result", subtype: "success", is_error: false, num_turns: 8, result: JSON.stringify(doc), structured_output: doc, total_cost_usd: 0, usage: { input_tokens: 1200, output_tokens: 600 } });
    }
    return { lines: lines(), exited: Promise.resolve({ code: fail ? 1 : 0, signal: null }), kill: async () => {} };
  },
};

// ---- the browser ----

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function browser(exe: string): Promise<{ page: Page; close(): Promise<void> }> {
  const profile = mkdtempSync(join(tmpdir(), "nexus-guide-"));
  const child = spawn(exe, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-component-update", "--disable-sync", "--hide-scrollbars", "about:blank"], { stdio: "ignore", shell: false });
  const active = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !existsSync(active); i++) await sleep(100);
  const port = readFileSync(active, "utf8").split("\n")[0]!;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const socket = new WebSocket(targets.find((t) => t.type === "page")!.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener("open", resolve); socket.addEventListener("error", reject); });
  let next = 0;
  const waiting = new Map<number, (m: { result?: unknown; error?: { message: string } }) => void>();
  socket.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)) as { id?: number }; if (m.id !== undefined) waiting.get(m.id)?.(m as never); });
  const send = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => new Promise((resolve, reject) => {
    const id = ++next;
    waiting.set(id, (m) => { waiting.delete(id); if (m.error) reject(new Error(`${method}: ${m.error.message}`)); else resolve(m.result as T); });
    socket.send(JSON.stringify({ id, method, params }));
  });
  await send("Page.enable");
  // Only so that the marks can be drawn: the page's own policy is what keeps a script from styling it.
  await send("Page.setBypassCSP", { enabled: true });
  return {
    page: { send },
    close: async () => {
      await send("Browser.close").catch(() => undefined);
      socket.close();
      await new Promise<void>((r) => { if (child.exitCode !== null) r(); else { child.once("exit", () => r()); setTimeout(() => { child.kill(); r(); }, 5_000); } });
      for (let i = 0; i < 20; i++) { try { rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(250); } }
    },
  };
}

// ---- the throwaway NEXUS ----

mkdirSync(OPERATIONAL_ROOT, { recursive: true });
const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-guide-"));
// The invented projects' own folders: outside NEXUS's records, as a real one has to be, and removed afterwards.
const projects = mkdtempSync(join(tmpdir(), "nexus-guide-projects-"));
const auth = openOwnerAuth({ dir });
// One program NEXUS has no adapter for, as a file in a folder of its own: the scan finds files and starts none of them.
mkdirSync(join(dir, "programs"));
writeFileSync(join(dir, "programs", "lms.exe"), "MZ");
const env = createOperationalEnv({ dir, auth, delayMs: 0, execution: true, providers: true, programs: {
  nativeLauncher: launcher, environment: () => ({ PATH: `C:\\nexus-guide-no-programs;${join(dir, "programs")}` }), rights: async () => ({ state: "not-elevated", integrity: null, reason: "" }),
  askProgram: async (program) => { if (program === "codex") throw new Error("the vendor's program (codex.exe) was not found"); return { code: 0, out: "2.1.354 (Claude Code)" }; },
  ollama: async (path) => (path === "/api/version" ? { status: 200, json: { version: "0.12.6" } } : path === "/api/tags" ? { status: 200, json: { models: [{ name: "qwen3:8b", details: { family: "qwen3", parameter_size: "8.2B" } }] } } : { status: 200, json: {} }),
} });
const server = await createUiServer({ engine: env.engine, db: env.db, auth, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true, openOnHost: () => {},
  // For the pairing picture only: the remote address is invented and nothing listens for it (the proxy setup, which adds no listener).
  remote: remoteAccess({ url: "https://nexus.example" }) });
env.startActivity();
await env.providers!.discover();
const view = await browser(chrome);
try {
  await script({ wizard: only === "wizard", page: view.page, address: server.openUrl, port: server.port, key: server.token, out, fail: (on) => { behaviour.fail = on; },
    // The pictures show a demonstration folder in place of wherever this was run.
    projects, paths: [[projects, "C:\\NEXUS-demo\\projects"], [dir, "C:\\NEXUS-demo\\data"], [process.cwd(), "C:\\NEXUS-demo"]] });
} finally {
  await view.close();
  env.scheduler.close();
  await server.close();
  await env.closeExecution();
  env.close();
  auth.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(projects, { recursive: true, force: true });
}
