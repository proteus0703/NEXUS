/**
 * How the optional WSL container backend is configured, and the explicit activation without which the real engine is never
 * started: two settings in NEXUS's environment, one naming the engine and one naming a configuration file of the owner's.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { NexusError } from "../../errors.ts";

export const ACTIVATION_SETTING = "NEXUS_CONTAINER_BACKEND";
export const CONFIG_SETTING = "NEXUS_CONTAINER_CONFIG";
export const ACTIVATION = "wslc";

export interface ContainerConfig {
  /** `repository@sha256:...`. A tag can be moved to other content, so none is accepted. */
  image: string;
  /** The Node version the image is expected to hold, checked before the backend is offered. */
  nodeVersion: string;
  /** A session the owner opened for NEXUS. Absent: the user's default session, shared with any other use of wslc. */
  session?: string;
  /** Whether a development server may be run with a published loopback port, which gives it a network. */
  publishServers: boolean;
  /** Bounds of what is copied in and of what is taken back. */
  inputMb: number;
  inputFiles: number;
  transferMb: number;
  /** `nproc` of the program's own user: it counts threads, so it is a brake and not the run's process limit. */
  threads: number;
}

const IMAGE = /^(?:[a-z0-9][a-z0-9.-]*(?::\d{1,5})?\/)?(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*@sha256:[0-9a-f]{64}$/;
const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const SESSION = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const NUMBERS = { inputMb: [1, 1024, 64], inputFiles: [1, 50_000, 5000], transferMb: [1, 64, 16], threads: [16, 4096, 128] } as const;

export function parseConfig(input: unknown): ContainerConfig {
  const invalid = (why: string): never => { throw new NexusError("INVALID_INPUT", `the container configuration is refused: ${why}`); };
  if (typeof input !== "object" || input === null || Array.isArray(input)) return invalid("it is not an object");
  const given = input as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (!["image", "nodeVersion", "session", "publishServers", ...Object.keys(NUMBERS)].includes(key)) invalid(`there is no setting called ${key.slice(0, 40)}`);
  }
  const text = (key: string, pattern: RegExp): string => {
    const value = given[key];
    return typeof value === "string" && value.length <= 300 && pattern.test(value) ? value : invalid(`${key} is missing or not in the expected form`);
  };
  const number = (key: keyof typeof NUMBERS): number => {
    const [low, high, standard] = NUMBERS[key];
    const value = given[key] ?? standard;
    return typeof value === "number" && Number.isInteger(value) && value >= low && value <= high ? value : invalid(`${key} must be a whole number from ${low} to ${high}`);
  };
  const publish = given.publishServers ?? false;
  if (typeof publish !== "boolean") invalid("publishServers must be true or false");
  return {
    image: text("image", IMAGE), nodeVersion: text("nodeVersion", VERSION),
    ...(given.session === undefined ? {} : { session: text("session", SESSION) }),
    publishServers: publish as boolean, inputMb: number("inputMb"), inputFiles: number("inputFiles"), transferMb: number("transferMb"), threads: number("threads"),
  };
}

/** A small file, read whole; null when it is not there or larger than `max`. */
export function readSmall(path: string, max = 64 * 1024): string | null {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return null;
    const data = Buffer.alloc(max);
    return data.toString("utf8", 0, readSync(fd, data, 0, max, 0));
  } finally { closeSync(fd); }
}

export function loadConfig(path: string): ContainerConfig {
  const text = readSmall(path);
  if (text === null) throw new NexusError("INVALID_INPUT", "the container configuration file cannot be read");
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new NexusError("INVALID_INPUT", "the container configuration file is not JSON"); }
  return parseConfig(value);
}

/** Null unless the owner activated the real engine for this NEXUS process. */
export function activationFrom(env: NodeJS.ProcessEnv): { activation: typeof ACTIVATION; configPath: string } | null {
  const configPath = env[CONFIG_SETTING];
  return env[ACTIVATION_SETTING] === ACTIVATION && configPath ? { activation: ACTIVATION, configPath } : null;
}
