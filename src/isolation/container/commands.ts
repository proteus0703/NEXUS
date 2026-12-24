/**
 * Every wslc command line NEXUS builds, and nowhere else. UNVERIFIED: they follow Microsoft's documentation and the public
 * microsoft/WSL source (read 19 December 2026) and have never been run; the owner's verification steps are the first time.
 *
 * Nothing here mounts anything, adds a capability or a device, or gives a container a network except to publish a server.
 */

/** Set empty so that a proxy of the computer, which may carry a password, is not handed to a container (WSL 3.1 does that). */
const PROXY_NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "WSL_PAC_URL"];

export interface ContainerSpec {
  name: string;
  image: string;
  labels: Record<string, string>;
  /** `publish`: the port inside the container that a loopback port of the computer is to reach. */
  network: "none" | { publish: number };
  /** A user id of this container alone, never root: `nproc` counts by user across the session. */
  user: number;
  memoryMb: number;
  cpus: number;
  threads: number;
  env: Record<string, string>;
  /** What `/usr/bin/env` runs: the program's name first, never an option. */
  command: string[];
}

export const commands = {
  version: (): string[] => ["version", "--format", "json"],
  imageInspect: (image: string): string[] => ["image", "inspect", image],
  create(c: ContainerSpec): string[] {
    return [
      "container", "create", "--name", c.name, "--pull", "never",
      ...Object.entries(c.labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
      "--network", c.network === "none" ? "none" : "bridge",
      ...(c.network === "none" ? [] : ["--publish", `127.0.0.1::${c.network.publish}`]),
      "--cap-drop", "ALL", "--user", `${c.user}:${c.user}`,
      "--memory", `${c.memoryMb}M`, "--cpus", String(c.cpus), "--ulimit", `nproc=${c.threads}:${c.threads}`,
      ...PROXY_NAMES.flatMap((name) => ["--env", `${name}=`]),
      ...Object.entries(c.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      "--entrypoint", "/usr/bin/env", c.image, ...c.command,
    ];
  },
  inspect: (...names: string[]): string[] => ["container", "inspect", ...names],
  /** The folder arrives under `/` with its own name. */
  copyIn: (folder: string, name: string): string[] => ["container", "cp", folder, `${name}:/`],
  /** As a tar stream on standard output, so that nothing but NEXUS ever unpacks what a container made. */
  copyOut: (name: string, path: string): string[] => ["container", "cp", `${name}:${path}`, "-"],
  start: (name: string, attach: boolean): string[] => ["container", "start", ...(attach ? ["--attach"] : []), name],
  remove: (name: string): string[] => ["container", "remove", "--force", "--volumes", name],
  list: (): string[] => ["container", "list", "--all", "--quiet", "--no-trunc"],
};
