// Not a test: a NEXUS of its own that starts an agent program which never ends, and waits to be killed.
// Arguments: the execution root, whose project P1 already has a workspace with forever.js.
import { ExecutionHost } from "../../src/execution/host.ts";

const host = new ExecutionHost({ root: process.argv[2]! });
const session = await host.openSession({ projectId: "P1", assignmentId: "A-1", runId: "RUN-crash", role: "implementer" });
const command = session.run({ tool: "node-script", script: "forever.js" });
// Said once the program's own id is on record.
const waiting = setInterval(() => {
  const record = host.records({ kind: "process" })[0];
  if (record?.pid) {
    clearInterval(waiting);
    console.log(`PROGRAM ${record.pid}`);
  }
}, 20);
await command;
