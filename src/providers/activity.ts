/**
 * What is kept of the tools a provider's own program used: what was asked for and what the program said came of it. All of it is the
 * program's report, not something NEXUS watched. No file content is kept, of a tool's input or of what it read; a command keeps its
 * output; credentials are blanked; nothing else is cut and every call is kept. Where no result was reported, none is stated.
 */
import { redact } from "../redact.ts";

export interface TestCounts { tests?: number; pass?: number; fail?: number; skipped?: number }
export interface ToolActivity {
  n: number; tool: string;
  command?: string; description?: string; path?: string; pattern?: string;
  result: "ok" | "error" | "not reported";
  exit?: number; tests?: TestCounts; output?: string;
  /** Only in records of an earlier version, which cut long texts and dropped calls. */
  commandCut?: true; outputCut?: true;
}
/** Generated files removed after a run (runner/artifacts.ts), and those left with why. */
export interface Removal { removed: Array<{ path: string; sha256: string; bytes: number }>; kept: Array<{ path: string; why: string }> }
/** What NEXUS keeps of one provider run beyond its outcome. `calls` are the program's own report. */
export interface RunActivity {
  runId: string; projectId: string; assignmentId: string; role: string; step: string; provider: string; model: string; candidateRunId?: string;
  calls: ToolActivity[]; omitted: number;
  /** How many calls of each tool are not kept; absent in records of an earlier version. */
  omittedByTool?: Record<string, number>;
  artifacts?: Removal & { authorisedBy: string };
}
/** Counts of a test run, from the summaries node's runner, Jest and pytest print. Undefined: the output holds none. */
export function testCounts(output: string): TestCounts | undefined {
  const out: TestCounts = {};
  for (const [, name, n] of output.matchAll(/^(?:ℹ|#) (tests|pass|fail|skipped) (\d+)\s*$/gm)) out[name as keyof TestCounts] = Number(n);
  const line = /^(?:Tests:\s+|=+ )([^\n]*\b\d+ (?:passed|failed)[^\n]*)$/m.exec(output)?.[1];
  if (Object.keys(out).length === 0 && line) {
    const count = (word: string): number | undefined => { const m = new RegExp(`(\\d+) ${word}`).exec(line); return m ? Number(m[1]) : undefined; };
    const [total, pass, fail, skipped] = [count("total"), count("passed"), count("failed"), count("skipped")];
    Object.assign(out, total === undefined ? {} : { tests: total }, pass === undefined ? {} : { pass }, fail === undefined ? {} : { fail }, skipped === undefined ? {} : { skipped });
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function activityLog() {
  const calls: ToolActivity[] = [];
  const open = new Map<string, ToolActivity>();
  let n = 0;
  return {
    use(callId: string | undefined, tool: string, input: unknown): void {
      n += 1;
      const given = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
      const said = (key: string): string | undefined => (typeof given[key] === "string" && given[key] !== "" ? redact(given[key] as string) : undefined);
      const call: ToolActivity = { n, tool, result: "not reported" };
      const fields = { command: said("command"), description: said("description"), path: said("file_path") ?? said("notebook_path") ?? said("path"), pattern: said("pattern") };
      for (const [key, value] of Object.entries(fields)) if (value !== undefined) call[key as keyof typeof fields] = value;
      calls.push(call);
      if (callId !== undefined) open.set(callId, call);
    },
    result(r: { callId: string; ok: boolean; text?: string; exit?: number }): void {
      const call = open.get(r.callId);
      if (!call) return;
      call.result = r.ok ? "ok" : "error";
      if (call.command === undefined) return; // what a file tool returned is file content
      const text = redact(r.text ?? "");
      const exit = r.exit ?? (/^Exit code (\d+)/.exec(text)?.[1] === undefined ? undefined : Number(/^Exit code (\d+)/.exec(text)![1]));
      if (exit !== undefined) call.exit = exit;
      const counts = testCounts(text);
      if (counts) call.tests = counts;
      if (text !== "") call.output = text;
    },
    calls: (): ToolActivity[] => calls,
  };
}
