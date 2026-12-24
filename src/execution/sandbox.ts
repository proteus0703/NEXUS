/**
 * The Node flags every agent process runs under. The caller of the execution layer can add none.
 *
 * The permission model alone is not enough on Node 24.12 (each case is in test/execution/sandbox.test.ts):
 *  - node:sqlite opens any file whatever the permissions, so the module is switched off;
 *  - V8 flags, the heap-limit snapshot and trace events write files without asking, and process._debugProcess opens a
 *    debugger in ANOTHER process (NEXUS itself) that can then be driven over loopback. A preload removes those functions
 *    before any agent code runs. This is hardening inside the same JavaScript realm, not an operating-system boundary.
 * The permission model does not restrict the network at all: a second preload denies it (test/isolation/network.test.ts).
 * That too is application enforcement inside the program's own process.
 * A program that was given the gateway's pipes (gateway.ts) may open no TCP listener at all; a third preload carries its
 * loopback servers and connections over the pipes instead.
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import { NexusError } from "../errors.ts";

/** The preloads, source files of their own so that they are read, type-checked and scanned like the rest. */
const GUARD_PATH = fileURLToPath(new URL("./sandbox-guard.mts", import.meta.url));
const NETWORK_GUARD_PATH = fileURLToPath(new URL("./network-guard.mts", import.meta.url));
const GATEWAY_CLIENT_PATH = fileURLToPath(new URL("./gateway-client.mts", import.meta.url));

/**
 * What a program may reach beyond the loopback ports it listens on itself: nothing unless named here. `deny` wins: a
 * denied port can be neither listened on nor connected to (NEXUS's own ports). `gateway`: the program is given NEXUS's
 * pipes as descriptors 3 and 4; it then listens on no TCP port of its own, and its loopback servers and connections
 * are carried over the pipes.
 */
export interface NetworkGrant { connect?: readonly number[]; deny?: readonly number[]; gateway?: boolean }

/** A comma or a star would make an --allow-fs flag mean more than the one folder. */
function flagPath(path: string): string {
  if (/[*,]/.test(path)) throw new NexusError("WORKSPACE_REFUSED", `the folder ${path} cannot be named exactly in a permission flag`);
  return path;
}

export function sandboxArgs(folders: { read: string[]; write: string[] }, network: NetworkGrant = {}): string[] {
  const grant = Buffer.from(JSON.stringify({ connect: network.connect ?? [], deny: network.deny ?? [], ...(network.gateway ? { gateway: true } : {}) })).toString("base64url");
  const preloads = [NETWORK_GUARD_PATH, ...(network.gateway ? [GATEWAY_CLIENT_PATH] : [])];
  return [
    "--permission",
    ...folders.read.map((p) => `--allow-fs-read=${flagPath(p)}`),
    `--allow-fs-read=${flagPath(GUARD_PATH)}`,
    ...preloads.map((p) => `--allow-fs-read=${flagPath(p)}`),
    ...folders.write.map((p) => `--allow-fs-write=${flagPath(p)}`),
    "--no-experimental-sqlite",
    "--no-addons",
    "--disable-warning=ExperimentalWarning",
    "--import", pathToFileURL(GUARD_PATH).href,
    ...preloads.flatMap((p) => ["--import", `${pathToFileURL(p).href}?grant=${grant}`]),
  ];
}
