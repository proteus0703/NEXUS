// Not a test: a NEXUS host that recovery.test.ts starts as its own process and then kills, to leave work unfinished.
import { ExecutionHost } from "../../src/execution/host.ts";

const [root = ""] = process.argv.slice(2);
const host = new ExecutionHost({ root });
host.createWorkspace("P1", { "package.json": `{"type":"module"}`, "server.js": `import { createServer } from "node:http"; const s = createServer(); await new Promise((done) => { s.once("error", done); s.listen(0, "127.0.0.1", done); }); console.log("http://127.0.0.1:" + s.address().port); setInterval(() => {}, 1000);` });
const implementer = await host.openSession({ projectId: "P1", assignmentId: "A-1", runId: "RUN-impl", role: "implementer" });
await implementer.startServer({ script: "server.js" });
await host.openSession({ projectId: "P1", assignmentId: "A-1", runId: "RUN-review", role: "reviewer" });
console.log(`READY ${JSON.stringify(host.records().filter((r) => r.kind === "process").map((r) => r.pid))}`);
setInterval(() => {}, 1000);
