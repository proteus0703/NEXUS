/** The two programs NEXUS puts into a container: the script that runs the workload, and the collector that runs after it. */
import { fileURLToPath } from "node:url";

/**
 * A shell inside the container, never on the computer. NEXUS writes it itself, so its line ends are what a shell expects.
 * Everything the workload is given reaches the program as separate arguments (`"$@"`): nothing of it is read as script.
 * `timeout` is a backstop for when NEXUS itself is gone; NEXUS's own timer is the duration limit.
 */
export const ENTRY_SCRIPT = [
  "#!/bin/sh",
  "# Written by NEXUS. The program works on a copy of what was sent; what changed is collected after it.",
  'mkdir -p "$NEXUS_TMP/work" "$NEXUS_TMP/home" "$NEXUS_TMP/out" || exit 125',
  'cp -R --no-preserve=mode "$NEXUS_JOB/work/." "$NEXUS_TMP/work/" || exit 125',
  'cd "$NEXUS_TMP/work" || exit 125',
  'timeout -k 5 "$NEXUS_BACKSTOP_S" node "$@"',
  "code=$?",
  'node "$NEXUS_JOB/nexus/collect.mjs"',
  'exit "$code"',
  "",
].join("\n");

export const COLLECTOR_PATH = fileURLToPath(new URL("./guest/collect.mjs", import.meta.url));

/** Where the workload's copy is inside the container. */
export const GUEST_WORK = "/tmp/nexus/work";
export const guestCommand = (args: string[]): string[] => ["sh", "/job/nexus/entry.sh", ...args];
/** The container's own environment: nothing of this computer's. */
export const guestEnv = (backstopMs: number): Record<string, string> => ({
  HOME: "/tmp/nexus/home", TMPDIR: "/tmp/nexus/home", NEXUS_JOB: "/job", NEXUS_TMP: "/tmp/nexus", NEXUS_BACKSTOP_S: String(Math.ceil(backstopMs / 1000)),
});
