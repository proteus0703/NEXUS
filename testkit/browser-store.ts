// Test-kit only: a made-up browser version laid out as tools/browser.ts leaves one in NEXUS's browser folder. The files are
// not programs: a test that starts the "browser" does so through the launcher's `host` hook (substitute.ts).
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface FakeInstall { dir: string; executable: string; record: Record<string, unknown> }

const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex");

export const FILES: Record<string, string> = {
  "chrome-win64/chrome.exe": "not a program",
  "chrome-win64/chrome.dll": "not a library",
  "chrome-win64/locales/en-US.pak": "not a resource",
};

export function fakeInstall(store: string, version: string, { current = true, files = FILES, record = {} as Record<string, unknown> } = {}): FakeInstall {
  const dir = join(store, "chrome-for-testing", version);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  const full = {
    schema: "nexus.browser-install/1", product: "chrome-for-testing", version, platform: "win64", executable: "chrome-win64/chrome.exe",
    source: "made up by a test", archive: { size: 1, sha256: "0".repeat(64), md5: "0".repeat(32), pinned: "sha256" }, publisher: null,
    installedAt: "2026-01-01T00:00:00.000Z",
    files: Object.entries(files).map(([path, content]) => ({ path, size: Buffer.byteLength(content), sha256: sha256(content) })),
    ...record,
  };
  writeFileSync(join(dir, "nexus-browser.json"), JSON.stringify(full));
  if (current) writeFileSync(join(store, "chrome-for-testing", "current.json"), JSON.stringify({ schema: "nexus.browser-current/1", current: version, previous: null, changedAt: "2026-01-01T00:00:00.000Z" }));
  return { dir, executable: join(dir, "chrome-win64", "chrome.exe"), record: full };
}
