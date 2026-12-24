/**
 * Which Node.js a start of NEXUS uses, and which rights it asks for (NEXUS-08). Only decides; tools/launch.ts starts.
 *
 * NEXUS's own copy is a folder beside the repository (`../runtime`, or NEXUS_RUNTIME_DIR), on no PATH. It is run only if
 * its node.exe has the pinned SHA-256. Without it nothing is started (NEXUS-09): another Node.js is never used quietly.
 * NEXUS_RUNTIME=system asks for the computer's own, and only one at least as new as the pinned release is accepted.
 * Where no pinned copy exists for the system at all (not Windows x64), such a Node.js is used and that is said.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export interface Pin { node: string; folder: string; nodeExeSha256: string; archiveSha256: string; source: string }
export interface RuntimeChoice { node: string; which: "nexus" | "system"; note: string }
export type Rights = "standard" | "inherit";

/** A start that is refused: the message says what to do. */
export class LaunchRefused extends Error {}

export const WAY_BACK = "To use the computer's Node.js for one start, if it is as new, set NEXUS_RUNTIME=system.";

export function runtimeDir(repo: string, env: NodeJS.ProcessEnv): string {
  const named = env.NEXUS_RUNTIME_DIR ?? "";
  if (named === "") return resolve(repo, "..", "runtime");
  if (!isAbsolute(named)) throw new LaunchRefused("NEXUS_RUNTIME_DIR has to be a full path.");
  return named;
}

/** Whether release `have` is `need` or later. */
function atLeast(have: string, need: string): boolean {
  const a = have.split(".").map(Number), b = need.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

export function chooseRuntime(o: { pin: Pin; dir: string; wanted: string | undefined; systemNode: string; systemVersion?: string; platform?: NodeJS.Platform; arch?: string }): RuntimeChoice {
  const wanted = o.wanted ?? "";
  if (wanted !== "" && wanted !== "nexus" && wanted !== "system") throw new LaunchRefused(`NEXUS_RUNTIME is "nexus" (the default) or "system".`);
  const system = (why: string): RuntimeChoice => {
    const version = o.systemVersion ?? process.versions.node;
    if (!atLeast(version, o.pin.node)) throw new LaunchRefused(`The computer's Node.js ${version} is older than ${o.pin.node}, which NEXUS needs, so it is not used. Install NEXUS's own copy (docs/install.md).`);
    return { node: o.systemNode, which: "system", note: why };
  };
  if (wanted === "system") return system("the computer's Node.js, as asked (NEXUS_RUNTIME=system)");
  if ((o.platform ?? process.platform) !== "win32" || (o.arch ?? process.arch) !== "x64") {
    if (wanted === "nexus") throw new LaunchRefused(`NEXUS's own Node.js ${o.pin.node} is for Windows x64 only. ${WAY_BACK}`);
    return system("the computer's Node.js: NEXUS's own copy is for Windows x64 only");
  }
  const node = join(o.dir, o.pin.folder, "node.exe");
  if (!existsSync(node)) {
    const why = existsSync(join(o.dir, "runtime.json")) ? `is not there: ${node}` : `is not installed: ${node}`;
    throw new LaunchRefused(`The pinned Node.js ${o.pin.node} ${why}. Install it (docs/install.md). ${WAY_BACK}`);
  }
  const sum = createHash("sha256").update(readFileSync(node)).digest("hex");
  if (sum !== o.pin.nodeExeSha256) throw new LaunchRefused(`${node} differs from the Node.js ${o.pin.node} that was verified, so it is not run. ${WAY_BACK}`);
  return { node, which: "nexus", note: `NEXUS's own Node.js ${o.pin.node}` };
}

/** The script's choice (`--rights`), unless the owner's variable NEXUS_RIGHTS says otherwise. */
export function rightsWanted(option: string | undefined, variable: string | undefined): Rights {
  const value = variable !== undefined && variable !== "" ? variable : option ?? "inherit";
  if (value !== "standard" && value !== "inherit") throw new LaunchRefused(`${variable ? "NEXUS_RIGHTS" : "--rights"} is "standard" or "inherit".`);
  return value;
}
