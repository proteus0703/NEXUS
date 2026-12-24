// Shared set-up of the execution tests: a host in a disposable root inside var/test.
import { runAll } from "../../src/cleanup.ts";
import { join } from "node:path";
import { after } from "node:test";
import { ExecutionHost, type ExecutionHostOptions } from "../../src/execution/host.ts";
import type { Owner, Role } from "../../src/execution/types.ts";
import { tempDir } from "../../testkit/tmp.ts";

export function owner(projectId = "P1", role: Role = "implementer", runId = `RUN-${projectId}-${role}`): Owner {
  return { projectId, assignmentId: "A-1", runId, role };
}

// A test that fails part-way never reaches its cleanup: close what is left, so its servers do not keep the run waiting.
const unclosed = new Set<ExecutionHost>();
after(async () => { for (const host of unclosed) await host.close().catch(() => undefined); });

export function setup(options: Partial<ExecutionHostOptions> = {}) {
  const t = tempDir("exec-");
  const root = join(t.dir, "exec");
  const hosts: ExecutionHost[] = [];
  const open = (extra: Partial<ExecutionHostOptions> = {}): ExecutionHost => {
    const host = new ExecutionHost({ root, ...options, ...extra });
    hosts.push(host);
    unclosed.add(host);
    return host;
  };
  return {
    dir: t.dir, root, host: open(), open,
    cleanup: (): Promise<void> => runAll(...hosts.map((h) => () => h.close()), t.cleanup),
  };
}

export const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

export async function until(condition: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("the condition was not met in time");
    await new Promise((r) => setTimeout(r, 25));
  }
}
