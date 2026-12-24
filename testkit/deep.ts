// A folder tree deeper than anything a program should need, as a hostile one can make it.
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";

/**
 * Makes `path` a tree of `chains` thousand folders, one inside the other. Built from chains moved under one another:
 * making or moving a folder costs as much as it is deep, so one level at a time would take minutes.
 */
export function deepTree(path: string, chains: number): void {
  const link = Array.from({ length: 999 }, () => "d");
  mkdirSync(join(path, ...link), { recursive: true });
  for (let i = 1; i < chains; i++) {
    const above = `${path}-above`;
    mkdirSync(join(above, ...link), { recursive: true });
    renameSync(path, join(above, ...link, "d"));
    renameSync(above, path);
  }
}
