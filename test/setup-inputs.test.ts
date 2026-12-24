// What the setup guide is told about this computer (NEXUS-07, Stream H). The looks at rights, folder permissions and the
// browser are stood in for: nothing is started here and no real browser is looked at.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserReadiness } from "../src/browser/readiness.ts";
import { DEMO_ROOT, OPERATIONAL_ROOT } from "../src/ui/confine.ts";
import { setupProvider } from "../src/ui/setup-inputs.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const browser = (more: Partial<BrowserReadiness> = {}): BrowserReadiness => ({
  available: true, backend: "managed", source: "nexus-folder", path: "x", version: "1.2.3.4", versionFrom: "install record",
  integrity: "as installed", publisher: "not checked", detail: "d", ...more,
});
function probes(found: BrowserReadiness = browser()) {
  const asked: string[] = [];
  const folders: string[][] = [];
  return {
    asked, folders,
    probes: {
      rights: async () => { asked.push("rights"); return { state: "elevated" as const, integrity: "high" as const }; },
      folders: async (given: string[]) => { asked.push("folders"); folders.push(given); return { state: "shared" as const, others: ["Some Group"] }; },
      browser: async () => { asked.push("browser"); return found; },
    },
  };
}
type Report = Awaited<ReturnType<typeof setupProvider>> extends () => infer R ? R : never;
const items = (r: Report, id: string) => r.sections.find((s) => s.id === id)!.items;

test("rights, folder access, the database and the default team are looked at once and reported", async () => {
  const p = probes();
  const report = await setupProvider({ mode: "demonstration", probes: p.probes });
  const r = report();
  report();
  assert.deepEqual([...p.asked].sort(), ["browser", "folders", "rights"], "each is looked at once per launch");
  const security = items(r, "security");
  assert.equal(security.find((i) => i.label === "Running without administrator rights")!.state, "unavailable");
  assert.match(security.find((i) => i.label === "Who can change NEXUS's files")!.detail, /Some Group/);
  assert.equal(items(r, "components").find((i) => i.label === "Records database")!.state, "ready");
  const team = items(r, "team")[0]!;
  assert.match(team.detail, /Architect: ChatGPT Codex \(OpenAI\), automatic effort\./);
  assert.match(team.detail, /Implementer: Claude Sonnet \(Anthropic\), automatic effort\./);
  // NEXUS-08 (D9: nothing chargeable is selected by default): the default reviewer was Claude Fable, listed as drawing paid
  // usage credits, and the report said so. It is Claude Opus, and no role says it is chargeable.
  assert.match(team.detail, /Reviewer: Claude Opus \(Anthropic\), automatic effort\./);
  assert.doesNotMatch(team.detail, /paid usage credits/);
});

test("the folders looked at are NEXUS's own, its source and the data folder of the mode in use", async () => {
  const looked = async (mode: "demonstration" | "operational") => {
    const p = probes();
    await setupProvider({ mode, probes: p.probes });
    return p.folders[0]!;
  };
  assert.deepEqual(await looked("operational"), [ROOT, join(ROOT, "src"), OPERATIONAL_ROOT]);
  assert.deepEqual(await looked("demonstration"), [ROOT, join(ROOT, "src"), join(DEMO_ROOT, "nexus-04a")]);
});

test("the browser is reported as its readiness found it", async () => {
  const shown = async (found: BrowserReadiness) => items((await setupProvider({ mode: "demonstration", probes: probes(found).probes }))(), "browser")[0]!;
  const managed = await shown(browser());
  assert.deepEqual([managed.label, managed.state], ["Chrome for Testing", "ready"]);
  const configured = await shown(browser({ source: "configured", integrity: "not checked", version: null }));
  assert.deepEqual([configured.label, configured.state], ["Configured browser", "unverified"]);
  assert.match(configured.detail, /Version not determined/);
  const installed = await shown(browser({ source: "installed", backend: "installed", integrity: "not checked" }));
  assert.deepEqual([installed.label, installed.state], ["Google Chrome", "unverified"]);
  const differs = await shown(browser({ available: false, integrity: "differs", detail: "it is not as it was installed: chrome.exe" }));
  assert.equal(differs.state, "unavailable");
  assert.match(differs.detail, /not as it was installed/);
});

test("the launcher looks at folder access once and hands the guide what it saw, and the providers if it has them", () => {
  const main = readFileSync(join(ROOT, "src", "ui", "main.ts"), "utf8");
  assert.equal(main.split("detectFolderAccess(").length - 1, 1, "one look per launch");
  assert.match(main, /setupProvider\(\{[^\n]*providers: env\.providers, probes: \{ folders: async \(\) => access \} \}\)/);
  assert.match(main, /folderStartupLines\(access\)/);
});

test("without the provider infrastructure the guide lists no provider, only that every agent is simulated", async () => {
  const r = (await setupProvider({ mode: "demonstration", probes: probes().probes }))();
  assert.deepEqual(items(r, "providers").map((i) => [i.label, i.state]), [["AI providers", "simulated"]]);
});
