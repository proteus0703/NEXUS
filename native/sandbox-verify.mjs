// Owner-run, after activation (see docs/install.md): makes the AppContainer backend ready, which takes
// back what an interrupted run left and then makes, tries and removes two trial sandboxes, and prints what was found.
// Without activation it says so and changes nothing. Exit code 0 only when the real backend is ready and verified.
//
//   node --disable-warning=ExperimentalWarning --disable-sigusr1 tools/launch.ts --rights standard -- native/sandbox-verify.mjs
import { appContainerBackend } from "../src/isolation/appcontainer.ts";

const backend = appContainerBackend();
await backend.prepare();
const report = backend.report();
console.log(`${report.name}: ${report.state} (verified: ${report.verified})`);
console.log(report.detail);
for (const check of report.checks ?? []) console.log(`${check.passed ? "pass" : "FAIL"}  ${check.name}${check.detail ? `: ${check.detail}` : ""}`);
for (const warning of report.warnings ?? []) console.log(`warning: ${warning}`);
await backend.close();
process.exitCode = report.state === "ready" && report.verified ? 0 : 1;
