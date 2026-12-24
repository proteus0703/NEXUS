// The container backend's configuration, the engine settings it insists on, the command lines it builds and the gate in
// front of the real engine. Nothing here starts an engine: no test sets the activation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ACTIVATION_SETTING, CONFIG_SETTING, activationFrom, parseConfig } from "../../../src/isolation/container/config.ts";
import { commands, type ContainerSpec } from "../../../src/isolation/container/commands.ts";
import { wslcDriver } from "../../../src/isolation/container/driver.ts";
import { checkEngineSettings } from "../../../src/isolation/container/settings.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `docker.io/library/node@${DIGEST}`;
const owner = { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" as const };

test("the image must be named by its digest, and nothing unknown is accepted in the configuration", () => {
  const config = parseConfig({ image: IMAGE, nodeVersion: "24.12.0" });
  assert.deepEqual(config, { image: IMAGE, nodeVersion: "24.12.0", publishServers: false, inputMb: 64, inputFiles: 5000, transferMb: 16, threads: 128 });
  assert.equal(parseConfig({ image: IMAGE, nodeVersion: "24.12.0", session: "nexus-ctr" }).session, "nexus-ctr");
  for (const bad of [
    null, [], {}, { image: IMAGE }, { nodeVersion: "24.12.0" },
    { image: "docker.io/library/node:24.12.0-slim", nodeVersion: "24.12.0" }, // a tag can be moved
    { image: `docker.io/library/node:24@${DIGEST}`, nodeVersion: "24.12.0" },
    { image: `node@sha256:${"a".repeat(63)}`, nodeVersion: "24.12.0" },
    { image: `--privileged@${DIGEST}`, nodeVersion: "24.12.0" },
    { image: IMAGE, nodeVersion: "latest" },
    { image: IMAGE, nodeVersion: "24.12.0", session: "--system" },
    { image: IMAGE, nodeVersion: "24.12.0", publishServers: "yes" },
    { image: IMAGE, nodeVersion: "24.12.0", volumes: ["C:\\:/host"] },
    { image: IMAGE, nodeVersion: "24.12.0", inputMb: 0 },
    { image: IMAGE, nodeVersion: "24.12.0", threads: 1.5 },
  ]) assert.throws(() => parseConfig(bad), { code: "INVALID_INPUT" }, JSON.stringify(bad));
});

test("activation needs both the setting that names the engine and a configuration file", () => {
  assert.equal(activationFrom({}), null);
  assert.equal(activationFrom({ [ACTIVATION_SETTING]: "wslc" }), null);
  assert.equal(activationFrom({ [CONFIG_SETTING]: "c.json" }), null);
  assert.equal(activationFrom({ [ACTIVATION_SETTING]: "1", [CONFIG_SETTING]: "c.json" }), null);
  assert.deepEqual(activationFrom({ [ACTIVATION_SETTING]: "wslc", [CONFIG_SETTING]: "c.json" }), { activation: "wslc", configPath: "c.json" });
  assert.equal(process.env[ACTIVATION_SETTING], undefined, "no test runs with the real engine activated");
});

test("the real engine cannot be had without the activation; with it, wslc.exe is named by its full path and gets no PATH search", () => {
  const env = { ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local", USERPROFILE: "C:\\Users\\someone", HTTP_PROXY: "http://u:p@proxy" };
  for (const activation of [undefined, "", "1", "WSLC"]) {
    assert.throws(() => wslcDriver({ activation: activation as "wslc", env }), { code: "ISOLATION_UNAVAILABLE" }, String(activation));
  }
  // Only builds the description of a process. Nothing is started.
  const spec = wslcDriver({ activation: "wslc", env, session: "nexus-ctr" }).spec(["version"], { cwd: "C:\\nexus", owner, kind: "tool", timeoutMs: 1000 });
  assert.match(spec.executable.replaceAll("\\", "/"), /^C:\/Program Files\/WSL\/wslc\.exe$/);
  assert.deepEqual(spec.args, ["--session", "nexus-ctr", "version"]);
  assert.equal(spec.env.LOCALAPPDATA, env.LOCALAPPDATA, "where the engine's own settings are");
  assert.equal(spec.env.HTTP_PROXY, undefined, "nothing else of NEXUS's environment goes along");
});

const container: ContainerSpec = {
  name: "nexus-0011223344556677", image: IMAGE, labels: { "org.nexus.job": "abc" }, network: "none", user: 23456,
  memoryMb: 512, cpus: 2, threads: 128, env: { HOME: "/tmp/nexus/home" }, command: ["sh", "/job/nexus/entry.sh", "/tmp/nexus/work/a.js"],
};
/** The options before the image: what comes after it is the program's own. */
const options = (args: string[]): string[] => args.slice(0, args.indexOf(IMAGE));

test("a container is created from the pinned image with no network, no capabilities, no mounts and no download", () => {
  const args = commands.create(container);
  assert.deepEqual(args.slice(0, 2), ["container", "create"]);
  const given = options(args);
  for (const [flag, value] of [["--pull", "never"], ["--network", "none"], ["--cap-drop", "ALL"], ["--user", "23456:23456"],
    ["--memory", "512M"], ["--cpus", "2"], ["--ulimit", "nproc=128:128"], ["--entrypoint", "/usr/bin/env"], ["--name", container.name]] as const) {
    assert.equal(given[given.indexOf(flag) + 1], value, flag);
  }
  for (const flag of ["-v", "--volume", "--mount", "--tmpfs", "--privileged", "--cap-add", "--gpus", "--device", "--publish", "-p", "--publish-all", "-P", "-i", "-t", "--interactive", "--tty", "--restart", "--rm"]) {
    assert.ok(!given.includes(flag), flag);
  }
  assert.deepEqual(args.slice(args.indexOf(IMAGE) + 1), container.command);
  // A proxy of the computer is not handed to the container: each name is set, empty.
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "WSL_PAC_URL"]) assert.ok(given.includes(`${name}=`), name);
});

test("a published server is the only thing with a network, and only on the loopback address of the computer", () => {
  const given = options(commands.create({ ...container, network: { publish: 8080 } }));
  assert.equal(given[given.indexOf("--network") + 1], "bridge");
  assert.equal(given[given.indexOf("--publish") + 1], "127.0.0.1::8080");
});

test("files go in and out with cp only, and a container is removed with what it holds", () => {
  assert.deepEqual(commands.copyIn("C:\\nexus\\stage\\job", container.name), ["container", "cp", "C:\\nexus\\stage\\job", `${container.name}:/`]);
  assert.deepEqual(commands.copyOut(container.name, "/tmp/nexus/out/bundle.json"), ["container", "cp", `${container.name}:/tmp/nexus/out/bundle.json`, "-"]);
  assert.deepEqual(commands.start(container.name, true), ["container", "start", "--attach", container.name]);
  assert.deepEqual(commands.remove(container.name), ["container", "remove", "--force", "--volumes", container.name]);
});

const SETTINGS = `# written by wslc settings
session:
  cpuCount: 4
  memorySize: 4GB   # in all
  maxStorageSize: 20GB
  storagePath: E:\\nexus store
  defaultBindingAddress: 127.0.0.1
  hostLoopback: none
credentialStore: wincred
`;

test("the engine settings must say each thing NEXUS relies on", () => {
  assert.deepEqual(checkEngineSettings(SETTINGS), { ok: true, cpuCount: 4, memoryMb: 4096, storageMb: 20480, storagePath: "E:\\nexus store" });
});

test("a missing, defaulted or unreadable setting is refused, because the engine would quietly use its own default", () => {
  const without = (line: string): string => SETTINGS.split("\n").filter((l) => !l.includes(line)).join("\n");
  for (const [text, about] of [
    [null, /no settings file/],
    [without("hostLoopback"), /hostLoopback/],
    [SETTINGS.replace("hostLoopback: none", "hostLoopback: host.wslc.internal"), /hostLoopback/],
    [SETTINGS.replace("hostLoopback: none", "hostLoopback: default"), /hostLoopback/],
    [without("defaultBindingAddress"), /defaultBindingAddress/],
    [SETTINGS.replace("127.0.0.1", "0.0.0.0"), /defaultBindingAddress/],
    [without("cpuCount"), /cpuCount/],
    [without("memorySize"), /memorySize/],
    [SETTINGS.replace("memorySize: 4GB", "memorySize: lots"), /memorySize/],
    [without("maxStorageSize"), /maxStorageSize/],
    [SETTINGS.replace("  hostLoopback", " \thostLoopback"), /line/],
    [SETTINGS.replace("credentialStore: wincred", "something: else"), /line|something/],
    [SETTINGS.replace("  hostLoopback: none", "  hostLoopback: none\n  hostLoopback: host.wslc.internal"), /twice/],
    [SETTINGS.replace("  cpuCount: 4", "  cpuCount: 4\n  surprise: 1"), /surprise/],
    [`${SETTINGS}session: {hostLoopback: host}\n`, /line|twice/],
  ] as const) {
    const checked = checkEngineSettings(text);
    assert.equal(checked.ok, false, String(text));
    if (!checked.ok) assert.match(checked.reason, about, checked.reason);
  }
});
