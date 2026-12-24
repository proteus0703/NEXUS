// What the real browser's own sandbox does, as the browser itself reports it (chrome://sandbox), started with the
// product's switches: alone, and inside NEXUS's job (isolation/jobhost.ts). NEXUS refuses switches that weaken the
// sandbox; this looks at whether the sandbox then stands. Windows only: the report is Windows'.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { launchArgs } from "../../src/browser/chrome.ts";
import { CdpConnection } from "../../src/browser/cdp.ts";
import { openGate } from "../../src/browser/gate.ts";
import { checkPlaces, createProfile } from "../../src/browser/profile.ts";
import { baseEnv, type ProcessSpec } from "../../src/execution/process.ts";
import { buildJobhost, cappedSpec, readJobReport } from "../../src/isolation/jobhost.ts";
import { CHROME, newRun, OWNER, SKIP, sleep } from "./helpers.ts";

const skip = SKIP || (process.platform !== "win32" && "Windows only");

interface Row { type: string; name: string; sandbox: string; lockdown: string; integrity: string }

/** Starts the browser, reads its sandbox report and ends it. With `caps`, it runs in NEXUS's job. */
async function report(caps?: { memoryMb: number; cpuPercent: number; processes: number }) {
  const run = newRun();
  const gate = await openGate(() => []);
  const places = checkPlaces(run.root, join(run.root, "profiles", "a"), join(run.root, "evidence"));
  const lock = createProfile(places);
  let spec: ProcessSpec = { executable: CHROME!, args: launchArgs(places.profile, true, gate.port), cwd: places.profile, env: baseEnv(places.home), owner: OWNER, kind: "browser", timeoutMs: null, pipes: true };
  const jobReport = join(run.root, "job.json");
  if (caps) {
    const built = await buildJobhost(run.supervisor);
    assert.ok(built.ok, built.ok ? "" : built.reason);
    spec = cappedSpec(built.exe, spec, caps, jobReport);
  }
  const handle = run.supervisor.start(spec);
  try {
    const cdp = new CdpConnection(handle.toChild!, handle.fromChild!, () => undefined);
    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "chrome://sandbox" });
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    let rows: Row[] = [];
    for (let i = 0; i < 100 && !rows.some((r) => r.name === "Network Service"); i++) {
      await sleep(100);
      const { result } = await cdp.send<{ result: { value?: string } }>("Runtime.evaluate", { expression: "document.body?.innerText ?? ''", returnByValue: true }, sessionId);
      rows = (result.value ?? "").split("\n").map((line) => line.split("\t")).filter((c) => /^\d+$/.test(c[0] ?? ""))
        .map((c) => ({ type: c[1] ?? "", name: c[2] ?? "", sandbox: c[3] ?? "", lockdown: c[4] ?? "", integrity: c[5] ?? "" }));
    }
    return { rows, job: caps ? readJobReport(jobReport) : undefined, said: handle.output().stderr };
  } finally {
    await runAll(() => handle.terminate("test over"), () => lock.release(), () => gate.close(), () => run.cleanup());
  }
}

function sandboxed({ rows, said }: { rows: Row[]; said: string }): void {
  const seen = JSON.stringify(rows);
  const renderers = rows.filter((r) => r.type === "Renderer");
  assert.ok(renderers.length > 0, seen);
  for (const r of renderers) assert.deepEqual([r.lockdown, /Untrusted/.test(r.integrity)], ["Lockdown", true], seen);
  const network = rows.find((r) => r.name === "Network Service");
  assert.ok(network, seen);
  assert.notEqual(network.sandbox, "Not Sandboxed",
    `the network service runs without its sandbox; see "node tools/browser.ts status". The browser wrote: ${said.match(/Sandbox cannot access executable[^\r\n]*/)?.[0] ?? "nothing about it"}`);
}

test("the browser's renderers and its network service run in the browser's own sandbox", { skip, timeout: 90_000 }, async () => {
  sandboxed(await report());
});

test("the sandbox stands in the same way inside NEXUS's job, which holds its limits and reaches none", { skip, timeout: 180_000 }, async () => {
  const seen = await report({ memoryMb: 1024, cpuPercent: 80, processes: 64 });
  sandboxed(seen);
  assert.deepEqual([seen.job?.state, seen.job?.hits, seen.job?.checked], ["running", [], ["in-job", "limits"]], JSON.stringify(seen.job));
});
