// The product's own browser launcher gives a run's browser the caps of its assignment (iso R9). The configured "browser"
// is a file that is no program, so nothing is started in the job; what NEXUS asked for is looked at.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { createChromeLauncher } from "../../src/browser/chrome.ts";
import { openDb } from "../../src/db.ts";
import { ProcessSupervisor, type ProcessSpec } from "../../src/execution/process.ts";
import { ExecutionService } from "../../src/execution/service.ts";
import { standInBrowser } from "../../testkit/standin-browser.ts";
import { SUBSTITUTE_EXECUTABLE, substituteHost } from "../../testkit/substitute.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { owner, setup } from "./helpers.ts";

delete process.env.NEXUS_BROWSER_BACKEND;
const supervisor = new ProcessSupervisor();
after(() => supervisor.terminateAll("test clean-up"));

// With the SUBSTITUTE browser, in a real job on Windows.
test("the record of a browser says what Windows holds it to, and nothing of the kind where it holds it to nothing", { timeout: 180_000 }, async () => {
  for (const capped of process.platform === "win32" ? [true, false] : [false]) {
    const s = setup({
      launchBrowser: createChromeLauncher({ supervisor, managed: SUBSTITUTE_EXECUTABLE, host: substituteHost(), timeoutMs: 30_000,
        ...(capped ? { caps: () => ({ memoryMb: 700, cpuPercent: 25, processes: 64 }) } : {}) }),
    });
    s.host.createWorkspace("P1", {});
    const session = await s.host.openSession(owner());
    await session.openBrowser();
    assert.equal(s.host.records({ kind: "browser" })[0]!.summary,
      capped ? "headless browser, held by Windows to 700 MB of memory, 25% of the processors and 64 processes" : "headless browser");
    await s.cleanup();
  }
});

test("the workspace starts a run's browser in a job with the memory and processor limits of its assignment", { skip: process.platform === "win32" ? false : "Windows only", timeout: 180_000 }, async () => {
  const browser = standInBrowser();
  const t = tempDir("caps-");
  const db = openDb(join(t.dir, "nexus.db"));
  const service = new ExecutionService({ db, root: join(t.dir, "exec") });
  const specs: ProcessSpec[] = [];
  const start = service.supervisor.start.bind(service.supervisor);
  service.supervisor.start = (spec) => { specs.push(spec); return start(spec); };
  try {
    /** What the job host was asked for, for one run of `projectId`'s implementer. */
    const asked = async (projectId: string): Promise<Array<string | undefined>> => {
      const session = await service.host.openSession({ projectId, assignmentId: "A-1", runId: `RUN-${projectId}`, role: "implementer" });
      await assert.rejects(session.openBrowser(), { code: "BROWSER_FAILED", message: /was not started/ });
      const spec = specs.findLast((s) => s.kind === "browser")!;
      assert.equal(basename(spec.executable), "jobhost.exe");
      assert.ok(spec.args.includes(browser.path), "what was asked for is the configured browser");
      await session.close();
      return ["--memory-mb", "--cpu-percent", "--processes"].map((name) => spec.args[spec.args.indexOf(name) + 1]);
    };
    service.createDemoWorkspace("P1");
    service.createDemoWorkspace("P2");
    service.createDemoWorkspace("P3");
    service.setLimits({ projectId: "P2" }, { memoryMb: 700, cpuPercent: 25 });
    // The default limit on processes is meant for agents' programs: a browser is many processes of its own.
    assert.deepEqual(await asked("P1"), ["1024", "80", "64"]);
    assert.deepEqual(await asked("P2"), ["700", "25", "64"]);
    // Only the installation's own setting raises a limit.
    service.setLimits({}, { processes: 200 });
    assert.deepEqual(await asked("P3"), ["1024", "80", "200"]);
  } finally {
    await service.close();
    db.close();
    browser.restore();
    t.cleanup();
  }
});
