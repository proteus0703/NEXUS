// Test-kit only: makes NEXUS see a configured browser where only its presence is looked at (readiness, guided setup). The
// file is not a program, so a test that tried to start a browser with it would fail instead of starting anything.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./tmp.ts";

export function standInBrowser(): { path: string; restore(): void } {
  const t = tempDir("standin-");
  const path = join(t.dir, "standin-browser.exe");
  writeFileSync(path, "not a program");
  const before = process.env.NEXUS_BROWSER_PATH;
  process.env.NEXUS_BROWSER_PATH = path;
  return {
    path,
    restore: () => {
      if (before === undefined) delete process.env.NEXUS_BROWSER_PATH;
      else process.env.NEXUS_BROWSER_PATH = before;
      t.cleanup();
    },
  };
}
