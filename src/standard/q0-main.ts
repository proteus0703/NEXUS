/**
 * Owner-run, OFFLINE: prints the Q0 report for a connection. It starts no program, reads no credential and contacts nothing.
 *   node src/standard/q0-main.ts [--role implementer|reviewer] [--workspace <folder>] [--help-file <text of claude --help>]
 *                                [--tools Read,Edit,"Bash(npm test:*)"] [--mode dontAsk|plan]
 */
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { draftConnection } from "../providers/catalogue.ts";
import { q0Report, renderQ0 } from "./q0.ts";

const rest = process.argv.slice(2);
const flag = (n: string): string | undefined => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
const role = flag("--role") === "reviewer" ? "reviewer" : "implementer";
const rules = (flag("--tools") ?? "Read,Glob,Grep,Edit,Write,Bash(npm test:*),Bash(git status:*),Bash(git diff:*)").split(/,(?![^()]*\))/).map((t) => t.trim()).filter(Boolean);
const c = draftConnection({
  id: "CONN-q0", name: "q0", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: rules, acceptCharges: true,
  ...(flag("--mode") ? { permissionMode: flag("--mode")! } : {}),
}).connection;
const help = flag("--help-file") ? readFileSync(resolve(flag("--help-file")!), "utf8") : undefined;
const report = q0Report(c, role, resolve(flag("--workspace") ?? "."), process.env, help);
console.log(renderQ0(report));
process.exitCode = report.ok ? 0 : 1;
