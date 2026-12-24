// The browser's own sockets. Its gate and interception see what pages ask for; what the browser does by itself goes past
// both and is in no log (found by review: Chrome's media router connected to Cast devices on the local network and opened
// multicast DNS, on a blank page). So this looks at the operating system's socket table for the browser's processes.
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { networkFlags } from "../../src/browser/policy.ts";
import { newRun, SKIP, sleep } from "./helpers.ts";

const skip = SKIP || (process.platform !== "win32" && "Windows only");

const LOOPBACK = /^(127\.|\[::1\])/;
const NOWHERE = /^(0\.0\.0\.0|\[::\]|\*):/;

/** The rows of `netstat -ano` of `pids` that reach, or can be reached from, beyond this computer. */
function beyondThisComputer(netstat: string, pids: ReadonlySet<string>): string[] {
  return netstat.split(/\r?\n/).map((line) => line.trim().split(/\s+/)).filter((c) => {
    if (c[0] === "TCP") return pids.has(c[4]!) && (c[3] === "LISTENING" ? !LOOPBACK.test(c[1]!) : !LOOPBACK.test(c[2]!) && !NOWHERE.test(c[2]!));
    return c[0] === "UDP" && pids.has(c[3]!) && !LOOPBACK.test(c[1]!);
  }).map((c) => `${c[0]} ${c[1]} ${c[2]}`);
}

/** Process ids of the processes whose command line holds `marker`, which is not put on the listing's own command line. */
function pidsMentioning(marker: string): Set<string> {
  const script = "Get-CimInstance Win32_Process | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.CommandLine }";
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  return new Set(out.split(/\r?\n/).filter((line) => line.includes(marker)).map((line) => line.slice(0, line.indexOf("|"))));
}

test("the features with which Chrome looks for devices on the network are switched off", () => {
  const disabled = networkFlags(9).find((f) => f.startsWith("--disable-features="))!.split("=")[1]!.split(",");
  for (const feature of ["MediaRouter", "DialMediaRouteProvider"]) assert.ok(disabled.includes(feature), feature);
});

test("the socket table is read for what leaves this computer", () => {
  const table = [
    "  TCP    192.168.1.2:50000      192.168.1.9:8009       ESTABLISHED     41",
    "  TCP    127.0.0.1:50001        127.0.0.1:9            SYN_SENT        41",
    "  TCP    127.0.0.1:50002        0.0.0.0:0              LISTENING       41",
    "  TCP    0.0.0.0:50003          0.0.0.0:0              LISTENING       41",
    "  UDP    0.0.0.0:5353           *:*                                    41",
    "  UDP    [::]:5353              *:*                                    41",
    "  UDP    127.0.0.1:50004        *:*                                    41",
    "  TCP    192.168.1.2:50005      192.168.1.9:443        ESTABLISHED     99",
  ].join("\r\n");
  assert.deepEqual(beyondThisComputer(table, new Set(["41"])), [
    "TCP 192.168.1.2:50000 192.168.1.9:8009", "TCP 0.0.0.0:50003 0.0.0.0:0", "UDP 0.0.0.0:5353 *:*", "UDP [::]:5353 *:*",
  ]);
});

test("a browser left alone has no socket that leaves this computer", { skip, timeout: 90_000 }, async () => {
  const run = newRun();
  try {
    await run.launch();
    const seen = new Set<string>();
    let looked = 0;
    for (const until = Date.now() + 20_000; Date.now() < until;) {
      const pids = pidsMentioning(run.root);
      looked = Math.max(looked, pids.size);
      for (const row of beyondThisComputer(execFileSync("netstat.exe", ["-ano"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true }), pids)) seen.add(row);
      if (seen.size > 0) break; // as little as possible is contacted by a failing run
      await sleep(1000);
    }
    assert.ok(looked > 0, "no process of the browser was found, so nothing was looked at");
    assert.deepEqual([...seen], []);
  } finally { await run.cleanup(); }
});
