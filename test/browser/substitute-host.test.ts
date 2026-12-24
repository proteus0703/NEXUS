// The launcher's `host` hook (NEXUS-07, R9 browser part): whoever limits the browser's memory, processors and processes is
// given the process about to be started and says what to start instead. Run against the SUBSTITUTE browser
// (testkit/substitute-browser.ts): this shows NEXUS's side only, and nothing about a real browser or a real limit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { ProcessSpec } from "../../src/execution/process.ts";
import { SUBSTITUTE_EXECUTABLE, substituteHost } from "../../testkit/substitute.ts";
import { newRun } from "./helpers.ts";

delete process.env.NEXUS_BROWSER_BACKEND;

const started = substituteHost();

test("the host hook is given the process about to be started, and what it returns is what is started", { timeout: 60_000 }, async () => {
  const run = newRun();
  const planned: ProcessSpec[] = [];
  try {
    const session = await run.launch("hosted", {}, { managed: SUBSTITUTE_EXECUTABLE, timeoutMs: 10_000, host: (spec) => { planned.push(spec); return started(spec); } });
    assert.equal(session.version, "Substitute/999.0.0.1");
    assert.equal(planned.length, 1);
    assert.deepEqual([planned[0]!.kind, planned[0]!.pipes, planned[0]!.executable], ["browser", true, SUBSTITUTE_EXECUTABLE]);
    assert.ok(planned[0]!.args.includes("--remote-debugging-pipe"));
    assert.equal(run.specs.length, 1);
    assert.deepEqual(run.specs[0]!.args.slice(-planned[0]!.args.length), planned[0]!.args, "the browser's own switches reach it");
    assert.ok(run.specs[0]!.args.length > planned[0]!.args.length, "what was started is the hook's answer");
  } finally { await run.cleanup(); }
});

test("a host that cannot be set up fails the launch: nothing is started unlimited, and no profile stays", { timeout: 60_000 }, async () => {
  const run = newRun();
  try {
    const host = (): ProcessSpec => { throw new Error("the job host was not built"); };
    await assert.rejects(run.launch("no-host", {}, { managed: SUBSTITUTE_EXECUTABLE, host }), { code: "BROWSER_FAILED", message: /the job host was not built/ });
    assert.deepEqual(run.specs, []);
    assert.equal(existsSync(run.options("no-host").profileDir), false);
  } finally { await run.cleanup(); }
});

test("a browser is never started with its sandbox weakened, whoever put the switch there and however it is spelt", { timeout: 60_000 }, async () => {
  const run = newRun();
  // Chrome takes --name, -name and, on Windows, /name, without regard to case there.
  const weakening = ["--no-sandbox", "-no-sandbox", "/no-sandbox", "--NO-SANDBOX", "--disable-gpu-sandbox", "--disable-setuid-sandbox", "--disable-seccomp-filter-sandbox",
    "--no-zygote", "--single-process", "--in-process-gpu", "--renderer-cmd-prefix=other.exe", "--utility-cmd-prefix=other.exe", "--gpu-launcher=other.exe", "--disable-site-isolation-trials"];
  try {
    for (const [i, flag] of weakening.entries()) {
      const host = (spec: ProcessSpec): ProcessSpec => { const hosted = started(spec); return { ...hosted, args: [...hosted.args.slice(0, 2), flag, ...hosted.args.slice(2)] }; };
      await assert.rejects(run.launch(`weak-${i}`, {}, { managed: SUBSTITUTE_EXECUTABLE, host }), { code: "BROWSER_FAILED", message: /sandbox/ }, flag);
    }
    assert.deepEqual(run.specs, []);
  } finally { await run.cleanup(); }
});

test("a host may not take away the pipe, the owner, the kind, the abort signal or any of the browser's own switches", { timeout: 60_000 }, async () => {
  const run = newRun();
  const abort = new AbortController();
  const changes: Array<[string, (spec: ProcessSpec) => ProcessSpec]> = [
    ["pipe", (spec) => ({ ...spec, pipes: false })],
    ["owner", (spec) => ({ ...spec, owner: { ...spec.owner, projectId: "another" } })],
    ["kind", (spec) => ({ ...spec, kind: "tool" })],
    ["signal", (spec) => ({ ...spec, signal: undefined })],
    ["a switch removed", (spec) => ({ ...spec, args: spec.args.filter((a) => !a.startsWith("--proxy-server=")) })],
    ["a switch added after", (spec) => ({ ...spec, args: [...spec.args, "--proxy-server=127.0.0.1:1"] })],
  ];
  try {
    for (const [name, change] of changes) {
      await assert.rejects(run.launch(name.replaceAll(" ", "-"), { signal: abort.signal }, { managed: SUBSTITUTE_EXECUTABLE, host: (spec) => change(started(spec)) }),
        { code: "BROWSER_FAILED", message: /the browser's host changed/ }, name);
    }
    assert.deepEqual(run.specs, []);
  } finally { await run.cleanup(); }
});
