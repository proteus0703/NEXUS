// A workspace opened to confined programs stays on a durable record until a release of it has succeeded, and a start
// releases what is on that record, whatever the records of the runs say (review D, D-2). The backend is a stand-in: what
// is shown is which folders NEXUS asks to have closed, not what Windows does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeBackend, type FakeBackend } from "../isolation/fake-backend.ts";
import { owner, setup } from "./helpers.ts";

const CRASH_HOST = fileURLToPath(new URL("./opened-crash-host.ts", import.meta.url));
const FILES = { "idle.js": "" };
type Setup = ReturnType<typeof setup>;

/** A start of NEXUS on the same root: what it asks to have closed. */
async function start(s: Setup, backend: FakeBackend = fakeBackend()): Promise<string[]> {
  const host = s.open({ backends: [backend] });
  host.recover();
  await host.close(); // waits for every release
  return backend.released.flat();
}

/** An implementer's run that starts a program, which opens the workspace to it, and ends. */
async function run(s: Setup, backend: FakeBackend): Promise<void> {
  const host = s.open({ backends: [backend] });
  const session = await host.openSession(owner());
  await session.run({ tool: "node-script", script: "idle.js" });
  await session.close();
  await host.close();
}

function prepared(): { s: Setup; workspace: string } {
  const s = setup();
  return { s, workspace: s.host.createWorkspace("P1", FILES) };
}

test("a workspace that was closed again is not on the record at the next start", { timeout: 120_000 }, async () => {
  const { s, workspace } = prepared();
  const backend = fakeBackend();
  await run(s, backend);
  assert.deepEqual(backend.released.flat(), [workspace]);
  assert.deepEqual(await start(s), []);
  await s.cleanup();
});

test("a release that failed is made again at the next start, until one succeeds", { timeout: 120_000 }, async () => {
  const { s, workspace } = prepared();
  const failing = (): FakeBackend => {
    const backend = fakeBackend();
    backend.release = async (folders) => { backend.released.push(folders); throw new Error("the helper is not ready"); };
    return backend;
  };
  await run(s, failing());
  assert.deepEqual(await start(s, failing()), [workspace], "no run is unfinished, and it is released all the same");
  assert.ok(s.open().records({ kind: "cleanup" }).some((r) => r.outcome === "failed" && /could not be closed/.test(r.summary)), "the failure is on record");
  assert.deepEqual(await start(s), [workspace]);
  assert.deepEqual(await start(s), []);
  await s.cleanup();
});

test("a workspace that another NEXUS still holds is left open", { timeout: 120_000 }, async () => {
  const { s } = prepared();
  const host = s.open({ backends: [fakeBackend()] });
  const session = await host.openSession(owner());
  await session.run({ tool: "node-script", script: "idle.js" });
  assert.deepEqual(await start(s), []);
  await session.close();
  await s.cleanup();
});

/** Runs the other NEXUS until it says it is ready, and kills it. */
async function killed(root: string, mode: "work" | "recover"): Promise<void> {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CRASH_HOST, root, mode], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let said = "";
  child.stderr.on("data", (d: Buffer) => { said += d.toString(); });
  const exited = new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (d: Buffer) => { if (d.toString().includes("READY")) resolve(); });
    void exited.then(() => reject(new Error(`the other NEXUS ended: ${said}`)));
  });
  child.kill("SIGKILL");
  await exited;
}

test("a kill during the run and another while the start is closing the workspace leave the next start to close it", { timeout: 120_000 }, async () => {
  const s = setup();
  const workspace = s.host.createWorkspace("P1", FILES);
  await s.host.close();
  await killed(s.root, "work");
  await killed(s.root, "recover");
  assert.deepEqual(await start(s), [workspace]);
  assert.deepEqual(await start(s), []);
  await s.cleanup();
});
