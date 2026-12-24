/**
 * What the engine says, read and checked. The shapes follow the schema in the microsoft/WSL source and are unverified
 * against a real engine: anything unexpected is refused, so a difference stops the backend instead of passing.
 */
import { NexusError } from "../../errors.ts";
import type { ContainerSpec } from "./commands.ts";

export interface Inspected {
  Id?: string;
  Name?: string;
  Labels?: Record<string, string> | null;
  Config?: { Image?: string; User?: string; Labels?: Record<string, string> | null };
  HostConfig?: { NetworkMode?: string; Memory?: number; NanoCpus?: number; CapDrop?: string[] | null; CapAdd?: string[] | null };
  Mounts?: unknown[] | null;
  Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | null;
  NetworkSettings?: { Networks?: Record<string, unknown> | null } | null;
  State?: { Status?: string; Running?: boolean; ExitCode?: number };
}

const unusable = (why: string): NexusError => new NexusError("ISOLATION_UNAVAILABLE", why);

function list(stdout: string): unknown[] {
  let value: unknown;
  try { value = JSON.parse(stdout); }
  catch { throw unusable("the engine's answer is not JSON"); }
  if (!Array.isArray(value) || value.some((v) => typeof v !== "object" || v === null)) throw unusable("the engine's answer is not a list");
  return value;
}

export const parseContainers = (stdout: string): Inspected[] => list(stdout) as Inspected[];

/** `3.0.5.0` out of `wslc version --format json`. */
export function parseVersion(stdout: string, least: readonly number[]): string {
  let version: unknown;
  try { version = (JSON.parse(stdout) as { Client?: { Version?: unknown } }).Client?.Version; }
  catch { throw unusable("the engine's version cannot be read"); }
  const found = typeof version === "string" ? /^(\d+)\.(\d+)\.(\d+)(\.\d+)?$/.exec(version) : null;
  if (!found) throw unusable("the engine's version cannot be read");
  const parts = [1, 2, 3].map((i) => Number(found[i]));
  const older = parts.findIndex((part, i) => part !== least[i]);
  if (older >= 0 && parts[older]! < least[older]!) throw unusable(`wslc ${least.join(".")} or later is needed, and this is ${found[0]}`);
  return found[0];
}

export function parseImage(stdout: string, image: string): { id: string; architecture: string } {
  const [found] = list(stdout) as Array<{ Id?: unknown; RepoDigests?: unknown; Os?: unknown; Architecture?: unknown }>;
  if (!found) throw unusable("the pinned image is not there; NEXUS downloads none");
  const digest = image.slice(image.indexOf("@"));
  if (!Array.isArray(found.RepoDigests) || !found.RepoDigests.some((d) => typeof d === "string" && d.endsWith(digest))) {
    throw unusable("the image the engine holds does not carry the pinned digest");
  }
  if (found.Os !== "linux") throw unusable("the pinned image is not a Linux image");
  return { id: String(found.Id), architecture: String(found.Architecture) };
}

/** The port of this computer behind which a published server is, on 127.0.0.1. */
export function publishedPort(made: Inspected, port: number): number {
  const host = Number(made.Ports?.[`${port}/tcp`]?.find((b) => b.HostIp === "127.0.0.1")?.HostPort);
  if (!Number.isInteger(host) || host < 1 || host > 65535) throw unusable("the engine reports no port of this computer for the server");
  return host;
}

/** What of the asked container the engine does not report back. Each entry stops the run. */
export function unapplied(made: Inspected, spec: ContainerSpec): string[] {
  const host = made.HostConfig ?? {};
  const network = spec.network === "none" ? "none" : "bridge";
  const bindings = Object.values(made.Ports ?? {}).flatMap((b) => b ?? []);
  const wrong: Array<[string, boolean]> = [
    ["network", host.NetworkMode !== network || Object.keys(made.NetworkSettings?.Networks ?? {}).some((name) => name !== network)],
    ["published ports", spec.network === "none" ? bindings.length > 0 : bindings.some((b) => b.HostIp !== "127.0.0.1")],
    ["memory", host.Memory !== spec.memoryMb * 1048576],
    ["processors", host.NanoCpus !== spec.cpus * 1e9],
    ["dropped capabilities", !(host.CapDrop ?? []).some((c) => /^(CAP_)?ALL$/i.test(c))],
    ["added capabilities", (host.CapAdd ?? []).length > 0],
    ["user", made.Config?.User !== `${spec.user}:${spec.user}`],
    ["mounts", (made.Mounts ?? []).length > 0],
  ];
  return wrong.filter(([, bad]) => bad).map(([name]) => name);
}
