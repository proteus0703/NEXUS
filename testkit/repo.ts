// Test-kit only: a folder laid out as a plain git repository, with no git run. For what NEXUS reads of one (delegation.ts).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function plainRepository(root: string, config = "[core]\n\trepositoryformatversion = 0\n\tbare = false\n"): string {
  mkdirSync(join(root, ".git", "objects"), { recursive: true });
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(root, ".git", "config"), config);
  return root;
}
