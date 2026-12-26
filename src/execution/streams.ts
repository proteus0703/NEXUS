/**
 * Windows files and folders can carry named data streams ("app.js:payload"). Node cannot list them, and they are no part
 * of a file's size, contents or name: no fingerprint, diff, listing or disk count sees them, while a program reads one as
 * easily as the file itself. So a workspace that holds one is refused. `dir /r` is asked, from inside the folder, so that
 * no path goes on a command line.
 */
import { NexusError } from "../errors.ts";
import { baseEnv, systemTool, type ProcessSupervisor } from "./process.ts";
import type { Owner } from "./types.ts";
import { inPassedOver, isSelectedRoot } from "./workspace.ts";

/** The streams in a `dir /s /r /a` listing, as "name:stream". Those of the folder above are not of this tree. */
export function namedStreams(listing: string): string[] {
  const found = new Set<string>();
  for (const line of listing.split("\n")) {
    const text = line.trim();
    if (!text.endsWith(":$DATA")) continue;
    const name = text.slice(0, -":$DATA".length).replace(/^\d[\d.,'\u00a0\u202f ]*?\s+/, "");
    if (!name.startsWith("..:")) found.add(name);
  }
  return [...found];
}

/**
 * As `namedStreams`, for a folder the owner selected: each stream with the folder it is in, and none of those in what NEXUS does not
 * look into there (version-control data, installed dependencies). The listing names each folder on a line of its own, by its full path,
 * before that folder's entries; the words before the path depend on the language of Windows, so only the path is read.
 */
export function namedStreamsOutside(listing: string, folder: string): string[] {
  const found = new Set<string>();
  const base = folder.toLowerCase();
  let inside = "";
  for (const line of listing.split("\n")) {
    const text = line.trim();
    if (!text.endsWith(":$DATA")) {
      const at = text.toLowerCase().indexOf(base);
      if (at >= 0) inside = text.slice(at + folder.length).replace(/^[\\/]+/, "");
      continue;
    }
    const name = text.slice(0, -":$DATA".length).replace(/^\d[\d.,'\u00a0\u202f ]*?\s+/, "");
    // `inside` is a folder: one of the passed-over names in it is a directory. The entry itself may be a file of such a name, and is kept.
    if (name.startsWith("..:") || inPassedOver(inside, folder)) continue;
    found.add(inside ? `${inside.replaceAll("\\", "/")}/${name}` : name);
  }
  return [...found];
}

/** The named streams under `folder`. Refuses when they could not be listed: an unexamined folder is not a clean one. */
export async function findStreams(supervisor: ProcessSupervisor, folder: string, owner: Owner, signal?: AbortSignal): Promise<string[]> {
  if (process.platform !== "win32") return [];
  const r = await supervisor.start({
    executable: systemTool("cmd.exe"), args: ["/d", "/c", "dir", "/s", "/r", "/a"], cwd: folder, env: baseEnv(folder),
    owner, internal: true, kind: "tool", timeoutMs: 30_000, signal, maxOutputBytes: 32 * 1024 * 1024,
  }).done;
  if (signal?.aborted) return [];
  if (r.outcome !== "exited" || r.exitCode !== 0 || r.truncated || r.stderr.trim()) {
    throw new NexusError("WORKSPACE_REFUSED", "the workspace could not be examined for named data streams");
  }
  return isSelectedRoot(folder) ? namedStreamsOutside(r.stdout, folder) : namedStreams(r.stdout);
}

export const streamProblem = (found: string[]): string =>
  `files carry a named data stream, which nothing here would show or check: ${found.slice(0, 10).join(", ")}`;
