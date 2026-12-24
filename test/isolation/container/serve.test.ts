// A server in a container, against the SYNTHETIC engine: which network it is given, what the engine must report before the
// server is offered, and that its container goes. Nothing here listens, and the real wslc was never run.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProcessSupervisor } from "../../../src/execution/process.ts";
import { containerBackend, type ServeRequest } from "../../../src/isolation/container/backend.ts";
import { parseConfig } from "../../../src/isolation/container/config.ts";
import { DEFAULT_LIMITS } from "../../../src/isolation/limits.ts";
import { tempDir } from "../../../testkit/tmp.ts";
import { until } from "../../execution/helpers.ts";
import { standInDriver } from "./stand-in.ts";

const t = tempDir("ctr-serve");
after(() => t.cleanup());
const IMAGE = `node@sha256:${"a".repeat(64)}`;
const SETTINGS = "session:\n  cpuCount: 4\n  memorySize: 4GB\n  maxStorageSize: 20GB\n  hostLoopback: none\n  defaultBindingAddress: 127.0.0.1\n";
const owner = { projectId: "p", assignmentId: "TSK-1", runId: "RUN-1", role: "reviewer" as const };
let count = 0;

async function rig(publishServers: boolean) {
  const base = join(t.dir, `s${++count}`);
  const [root, state, own] = ["root", "engine", "own"].map((name) => join(base, name)) as [string, string, string];
  for (const folder of [root, state]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(root, "server.js"), "// stands for an application server\n");
  writeFileSync(join(base, "settings.yaml"), SETTINGS);
  const backend = containerBackend({
    config: parseConfig({ image: IMAGE, nodeVersion: "24.12.0", publishServers }), driver: standInDriver(state),
    runner: join(import.meta.dirname, "stand-in-job.ts"), settingsFile: join(base, "settings.yaml"), dir: own, supervisor: new ProcessSupervisor(),
  });
  await backend.prepare();
  assert.equal(backend.report().state, "ready", backend.report().detail);
  writeFileSync(join(state, "log.jsonl"), "");
  const request = (extra: Partial<ServeRequest> = {}): ServeRequest => ({ cwd: root, args: [join(root, "server.js")], port: 3000, owner, limits: DEFAULT_LIMITS, timeoutMs: 60_000, ...extra });
  const containers = (): string[] => existsSync(join(state, "containers")) ? readdirSync(join(state, "containers")) : [];
  const log = (): string[][] => readFileSync(join(state, "log.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
  const lie = (behaviour: Record<string, unknown>): void => writeFileSync(join(state, "behaviour.json"), JSON.stringify(behaviour));
  return { backend, root, own, request, containers, log, lie };
}

test("a server gets no network unless the configuration allows publishing", async () => {
  const r = await rig(false);
  await assert.rejects(r.backend.serve(r.request()), { code: "ISOLATION_UNAVAILABLE", message: /publishServers/ });
  assert.deepEqual(r.log(), []);
});

test("an allowed server is published on 127.0.0.1 only, nothing is taken back from it, and stopping removes it", async () => {
  const r = await rig(true);
  const served = await r.backend.serve(r.request());
  assert.equal(served.origin, "http://127.0.0.1:49152");
  assert.deepEqual(r.containers(), [served.container]);
  const create = r.log().find((a) => a[1] === "create")!;
  assert.equal(create[create.indexOf("--network") + 1], "bridge");
  assert.equal(create[create.indexOf("--publish") + 1], "127.0.0.1::3000");
  assert.ok(create.includes("HOST=0.0.0.0") && create.includes("PORT=3000"), "listening inside the container, on its own interface");
  assert.deepEqual(create.slice(create.indexOf(IMAGE) + 1), ["sh", "/job/nexus/entry.sh", "/tmp/nexus/work/server.js"]);
  assert.ok(!r.log().some((a) => a[1] === "cp" && a[3] === "-"), "nothing comes back from a server");
  assert.deepEqual(readdirSync(r.own), [], "the staged copy is gone once it is in the container");
  await served.stop();
  await served.stop();
  assert.deepEqual(r.containers(), []);
});

test("a server that is not published as asked, or does not run, is not offered and leaves nothing", async () => {
  for (const [behaviour, why] of [
    [{ inspect: { Ports: { "3000/tcp": [{ HostIp: "0.0.0.0", HostPort: "49152" }] } } }, /published ports/],
    [{ inspect: { Ports: {} } }, /no port/],
    [{ inspect: { State: { Status: "exited", Running: false, ExitCode: 1 } } }, /did not stay running/],
    [{ failStart: true }, /could not be started/],
  ] as const) {
    const r = await rig(true);
    r.lie(behaviour);
    await assert.rejects(r.backend.serve(r.request()), { code: "ISOLATION_UNAVAILABLE", message: why });
    assert.deepEqual(r.containers(), [], JSON.stringify(behaviour));
    assert.deepEqual(readdirSync(r.own), []);
  }
});

test("a server ends with its cancellation or its time limit", async () => {
  const r = await rig(true);
  const controller = new AbortController();
  await r.backend.serve(r.request({ signal: controller.signal }));
  controller.abort();
  await r.backend.settled();
  assert.deepEqual(r.containers(), []);

  await assert.rejects(r.backend.serve(r.request({ signal: controller.signal })), { code: "ISOLATION_UNAVAILABLE", message: /cancelled/ });
  assert.deepEqual(r.containers(), []);

  await r.backend.serve(r.request({ timeoutMs: 50 }));
  await until(() => r.containers().length === 0);
  await r.backend.settled();
});
