// Not a test: a NEXUS of its own that waits to be killed. The backend is a stand-in; Windows confines nothing here.
// Arguments: the execution root and what to do there. "work": opens the workspace of P1 to a program, as an implementer's
// run does. "recover": recovers, with a release that never ends.
import { ExecutionHost } from "../../src/execution/host.ts";
import { fakeBackend } from "../isolation/fake-backend.ts";

const [root = "", mode = ""] = process.argv.slice(2);
const backend = fakeBackend();
if (mode === "recover") backend.release = () => { console.log("READY"); return new Promise<void>(() => {}); };
const host = new ExecutionHost({ root, backends: [backend] });
if (mode === "recover") host.recover();
else {
  const session = await host.openSession({ projectId: "P1", assignmentId: "A-1", runId: "RUN-crash", role: "implementer" });
  await session.run({ tool: "node-script", script: "idle.js" });
  console.log("READY");
}
setInterval(() => {}, 1000);
