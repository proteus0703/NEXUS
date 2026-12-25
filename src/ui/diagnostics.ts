/**
 * What is said of a failure NEXUS did not expect (NXR-6): its kind and where in NEXUS it happened, under a reference. Never its message
 * or a full path: either may carry what was being worked on, or a name. The location is part of the answer itself, since a desktop
 * launch has no window that shows it.
 */
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

export interface Failure { reference: string; kind: string; at: string[] }

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const plain = (path: string): string => path.replaceAll("\\", "/");
const decoded = (line: string): string => { try { return decodeURIComponent(line); } catch { return line; } };

export function describeFailure(e: unknown, root: string = ROOT): Failure {
  const name = e instanceof Error ? e.constructor.name : typeof e;
  const stack = e instanceof Error ? e.stack ?? "" : "";
  const base = `${plain(root).replace(/\/$/, "")}/src/`.toLowerCase();
  // Only the lines of the stack itself, and of those only NEXUS's own files, named from their src folder on.
  const at = stack.split("\n").filter((line) => /^\s+at /.test(line)).flatMap((line) => {
    const whole = plain(decoded(line));
    const start = whole.toLowerCase().indexOf(base);
    const found = start < 0 ? null : /^([\w./-]+\.(?:ts|js)):(\d+)/.exec(whole.slice(start + base.length));
    return found ? [`src/${found[1]}:${found[2]}`] : [];
  });
  return { reference: randomBytes(4).toString("hex"), kind: /^\w{1,60}$/.test(name) ? name : "Error", at: at.slice(0, 5) };
}
