import { mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runScenarios } from "./scenarios.ts";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "var", "demo");
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

console.log("NEXUS prototype demonstration");
console.log("SIMULATED agents only. Synthetic projects only. No model, CLI, network or real workspace is used.");
console.log("Owner decisions come from a SYNTHETIC OWNER test credential. That is a fixture, not authentication.");
console.log("Logical controls only: no OS-enforced isolation and no production authentication exist yet.\n");

const results = await runScenarios(dir);
let passed = 0;
for (const r of results) {
  const ok = !r.error && r.checks.every((c) => c.ok);
  if (ok) passed++;
  console.log(`Scenario ${r.id}: ${r.title}  [${ok ? "PASS" : "FAIL"}]`);
  for (const c of r.checks) console.log(`   ${c.ok ? "ok  " : "FAIL"} ${c.what}`);
  for (const n of r.notes) console.log(`   note ${n}`);
  if (r.error) console.log(`   ERROR ${r.error}`);
  console.log();
}
console.log(`${passed} of ${results.length} scenarios passed.`);
console.log("This demonstrates prototype behaviour with simulated agents. It does not show that NEXUS meets any requirement in production.");
process.exit(passed === results.length ? 0 : 1);
