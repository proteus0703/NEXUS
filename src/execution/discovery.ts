/** Finds the tools NEXUS runs itself. Only absolute PATH entries count, so the working folder can never supply one. */
import { statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export function findGit(pathValue: string = process.env.PATH ?? ""): string | null {
  const name = process.platform === "win32" ? "git.exe" : "git";
  for (const folder of pathValue.split(delimiter)) {
    if (!isAbsolute(folder)) continue;
    const candidate = join(folder, name);
    try { if (statSync(candidate).isFile()) return candidate; }
    catch { /* not here */ }
  }
  return null;
}
