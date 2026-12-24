// Not a test: a stand-in for wslc.exe. It understands exactly the commands NEXUS builds, keeps "containers" as folders in a
// state folder, and runs a workload's Node program on this computer in place of Linux. It ISOLATES NOTHING: it exists so
// that the lifecycle, the transfer and the clean-up can be exercised. `behaviour.json` in the state folder makes it lie.
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ProcessSupervisor, baseEnv } from "../../../src/execution/process.ts";
import { makeTar } from "./make-tar.ts";

const [state, ...given] = process.argv.slice(2) as [string, ...string[]];
const behaviour = existsSync(join(state, "behaviour.json")) ? JSON.parse(readFileSync(join(state, "behaviour.json"), "utf8")) : {};
appendFileSync(join(state, "log.jsonl"), `${JSON.stringify(given)}\n`);
const args = given[0] === "--session" ? given.slice(2) : given;

const fail = (why: string, code = 1): never => { process.stderr.write(`${why}\n`); process.exit(code); };
const folderOf = (name: string): string => join(state, "containers", name);
interface Meta {
  name: string; image: string; command: string[]; labels: Record<string, string>; env: Record<string, string>;
  network?: string; publish?: string; user?: string; capDrop: string[]; memory: number; cpus: number; entrypoint?: string;
  state: { Status: string; Running: boolean; ExitCode: number };
}
const metaOf = (name: string): Meta => JSON.parse(readFileSync(join(folderOf(name), "meta.json"), "utf8"));
const save = (meta: Meta): void => writeFileSync(join(folderOf(meta.name), "meta.json"), JSON.stringify(meta));

/** A path inside the container, as a folder of this computer. */
const map = (name: string, value: string): string => /^\/(job|tmp)(\/|$)/.test(value) ? join(folderOf(name), "root", ...value.split("/")) : value;

const WITH_VALUE = ["--name", "--pull", "--label", "--network", "--publish", "--cap-drop", "--user", "--memory", "--cpus", "--ulimit", "--env", "--entrypoint"];

function create(rest: string[]): void {
  const options: Record<string, string[]> = {};
  let at = 0;
  for (; at < rest.length && rest[at]!.startsWith("-"); at += 2) {
    if (!WITH_VALUE.includes(rest[at]!)) fail(`unknown flag ${rest[at]}`, 2);
    (options[rest[at]!] ??= []).push(rest[at + 1]!);
  }
  const [image = "", ...command] = rest.slice(at);
  const pairs = (list: string[] = []): Record<string, string> => Object.fromEntries(list.map((v) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]));
  const name = options["--name"]![0]!;
  mkdirSync(join(folderOf(name), "root", "tmp"), { recursive: true });
  save({
    name, image, command, labels: pairs(options["--label"]), env: pairs(options["--env"]), network: options["--network"]?.[0],
    publish: options["--publish"]?.[0], user: options["--user"]?.[0], capDrop: options["--cap-drop"] ?? [],
    memory: parseInt(options["--memory"]?.[0] ?? "0", 10) * 1048576, cpus: Number(options["--cpus"]?.[0] ?? 0), entrypoint: options["--entrypoint"]?.[0],
    state: { Status: "created", Running: false, ExitCode: 0 },
  });
  process.stdout.write(`${name}\n`);
}

function inspected(name: string): object {
  const m = metaOf(name);
  const port = m.publish ? m.publish.slice(m.publish.lastIndexOf(":") + 1) : null;
  const plain = {
    Id: name, Name: name, Labels: m.labels, Config: { Image: m.image, User: m.user, Labels: m.labels },
    HostConfig: { NetworkMode: m.network, Memory: m.memory, NanoCpus: m.cpus * 1e9, CapDrop: m.capDrop, CapAdd: null },
    Mounts: [], Ports: port ? { [`${port}/tcp`]: [{ HostIp: "127.0.0.1", HostPort: "49152" }] } : {},
    NetworkSettings: { Networks: { [m.network ?? ""]: {} } }, State: m.state,
  };
  const lie = behaviour.inspect ?? {};
  return { ...plain, ...lie, HostConfig: { ...plain.HostConfig, ...lie.HostConfig }, Config: { ...plain.Config, ...lie.Config } };
}

async function runNode(name: string, nodeArgs: string[], cwd: string): Promise<number> {
  const meta = metaOf(name);
  const env = Object.fromEntries(Object.entries(meta.env).map(([k, v]) => [k, map(name, v)]));
  const handle = new ProcessSupervisor().start({
    executable: process.execPath, args: nodeArgs.map((a) => map(name, a)), cwd, env: { ...baseEnv(join(folderOf(name), "root", "tmp")), ...env },
    owner: { projectId: "stand-in", assignmentId: "none", runId: "none", role: "implementer" }, kind: "tool", timeoutMs: 60_000, maxOutputBytes: 8 * 1048576,
  });
  let sent = 0;
  handle.onOutput((all) => { if (!behaviour.mute) process.stdout.write(all.slice(sent)); sent = all.length; });
  const result = await handle.done;
  process.stderr.write(result.stderr);
  return result.exitCode ?? 1;
}

/** What the entry script does, done here in Node: copy, run in the copy, collect. */
async function start(name: string, attach: boolean): Promise<void> {
  if (behaviour.failStart) fail("the container could not be started");
  const meta = metaOf(name);
  meta.state = { Status: "running", Running: true, ExitCode: 0 };
  save(meta);
  if (!attach) { process.stdout.write(`${name}\n`); return; }
  let code: number;
  if (meta.command[0] === "sh" && meta.command[1] === "/job/nexus/entry.sh") {
    for (const part of ["work", "home", "out"]) mkdirSync(map(name, `/tmp/nexus/${part}`), { recursive: true });
    cpSync(map(name, "/job/work"), map(name, "/tmp/nexus/work"), { recursive: true });
    code = await runNode(name, meta.command.slice(2), map(name, "/tmp/nexus/work"));
    // Which Node the image holds is the stand-in's to say too: the probe asks by way of answer.txt.
    if (meta.command[2] === "/tmp/nexus/work/probe.cjs") writeFileSync(join(map(name, "/tmp/nexus/work"), "answer.txt"), behaviour.nodeVersion ?? "v24.12.0");
    await runNode(name, ["/job/nexus/collect.mjs"], map(name, "/tmp/nexus"));
  } else code = fail(`cannot run ${meta.command.join(" ")}`);
  meta.state = { Status: "exited", Running: false, ExitCode: code };
  save(meta);
  process.exitCode = behaviour.attachExitCode ?? code;
}

const [group, verb, ...rest] = args;
if (group === "version") {
  process.stdout.write(`${JSON.stringify({ Client: { Version: behaviour.version ?? "3.0.5.0" } })}\n`);
} else if (group === "image" && verb === "inspect") {
  if (behaviour.noImage) { process.stdout.write("[]\n"); fail("image not found"); }
  const digest = rest[0]!.slice(rest[0]!.indexOf("@"));
  process.stdout.write(JSON.stringify([{ Id: `sha256:${"1".repeat(64)}`, RepoDigests: behaviour.repoDigests ?? [`node${digest}`], Os: behaviour.os ?? "linux", Architecture: "amd64" }]));
} else if (group === "container" && verb === "create") {
  if (behaviour.failCreate) fail("no such option");
  create(rest);
} else if (group === "container" && verb === "inspect") {
  const found = rest.filter((name) => existsSync(folderOf(name)));
  process.stdout.write(JSON.stringify(found.map(inspected)));
  if (found.length < rest.length) fail("object not found");
  if (behaviour.failInspectAfterStart && found.some((name) => metaOf(name).state.Status !== "created")) fail("the engine did not answer");
} else if (group === "container" && verb === "cp") {
  const [from, to] = rest as [string, string];
  if (to.endsWith(":/") && behaviour.failCopyIn) fail("the copy failed");
  else if (to.endsWith(":/")) cpSync(from, join(folderOf(to.slice(0, -2)), "root", basename(from)), { recursive: true });
  else {
    const name = from.slice(0, from.indexOf(":"));
    const path = map(name, from.slice(name.length + 1));
    if (to !== "-" || !existsSync(path)) fail("no such file");
    const data = behaviour.bundle === undefined ? readFileSync(path) : Buffer.from(behaviour.bundle);
    process.stdout.write(makeTar([{ name: basename(path), data, type: behaviour.tarType ?? "0" }]));
  }
} else if (group === "container" && verb === "start") {
  await start(rest.at(-1)!, rest[0] === "--attach");
} else if (group === "container" && verb === "remove") {
  if (behaviour.failRemove) fail("the engine did not answer");
  for (const name of rest.filter((a) => !a.startsWith("-"))) rmSync(folderOf(name), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
} else if (group === "container" && verb === "list") {
  const all = join(state, "containers");
  if (existsSync(all)) process.stdout.write(readdirSync(all).map((name) => `${name}\n`).join(""));
} else fail(`unknown command ${args.join(" ")}`, 2);
