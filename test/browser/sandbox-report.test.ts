// NEXUS-09C.4 (independent review, F-2): a browser is used only when it reports itself sandboxed. Folder permissions and
// an unlinked path are preconditions; neither shows that the sandbox stands.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createChromeLauncher } from "../../src/browser/chrome.ts";
import { sandboxReportProblem } from "../../src/browser/sandbox-report.ts";
import { SUBSTITUTE_EXECUTABLE, substituteHost } from "../../testkit/substitute.ts";
import { newRun } from "./helpers.ts";

const row = (...cells: string[]): string => cells.join("\t");
const report = (network: string | null, renderer = "Lockdown"): string => [
  row("Process", "Type", "Name", "Sandbox", "Lockdown", "Integrity"),
  ...(network === null ? [] : [row("7", "Utility", "Network Service", network, "None", "Default")]),
  row("8", "Renderer", "", "Renderer", renderer, "S-1-16-0 Untrusted"),
].join("\r\n");

test("only a report of a sandboxed network service and locked-down renderers passes", () => {
  assert.equal(sandboxReportProblem(report("Network")), null);
  for (const said of ["Not Sandboxed", "", "network", "Unsandboxed", "Service"]) assert.match(sandboxReportProblem(report(said))!, /network service/, said);
  assert.match(sandboxReportProblem(report("Network", "Limited"))!, /renderer[^\n]*lockdown "Limited"/);
  for (const nothing of ["", "a page of something else", report(null)]) assert.equal(sandboxReportProblem(nothing), undefined);
});

const skip = process.platform !== "win32" && "the report is Windows'";

for (const [what, network, said] of [["unsandboxed", "Not Sandboxed", /network service as Not Sandboxed/], ["silent about its network service", "absent", /did not name its network service/]] as const) {
  test(`a browser that is ${what} is not used, and leaves nothing behind`, { skip, timeout: 120_000 }, async () => {
    const run = newRun();
    try {
      const launch = createChromeLauncher({ supervisor: run.supervisor, managed: SUBSTITUTE_EXECUTABLE, host: substituteHost({ network }), timeoutMs: 8_000 });
      await assert.rejects(launch(run.options("p")), (e: Error & { code?: string }) => e.code === "BROWSER_FAILED" && said.test(e.message));
      assert.equal(run.supervisor.list().length, 0);
    } finally { await run.cleanup(); }
  });
}

// The wait for a row that never comes must leave time for what follows it, or the reason given is a time-out of its own.
test("a report that stays incomplete is named as such, however slowly it is read", { skip, timeout: 120_000 }, async () => {
  const run = newRun();
  try {
    const launch = createChromeLauncher({ supervisor: run.supervisor, managed: SUBSTITUTE_EXECUTABLE, host: substituteHost({ network: "absent", lag: 60 }), timeoutMs: 6_000 });
    await assert.rejects(launch(run.options("p")), /did not name its network service/);
  } finally { await run.cleanup(); }
});

test("a browser that reports itself sandboxed is used, with one tab of its own", { skip, timeout: 120_000 }, async () => {
  const run = newRun();
  try {
    const session = await createChromeLauncher({ supervisor: run.supervisor, managed: SUBSTITUTE_EXECUTABLE, host: substituteHost(), timeoutMs: 20_000 })(run.options("p"));
    assert.equal((await session.tabs()).length, 1);
    await session.close();
  } finally { await run.cleanup(); }
});
