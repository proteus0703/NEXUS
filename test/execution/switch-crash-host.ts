// Not a test: a NEXUS host that git-interrupted.test.ts starts as its own process, and kills once git has moved HEAD and
// before anything of the switch is written into the workspace.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExecutionHost } from "../../src/execution/host.ts";
import type { GitOp } from "../../src/execution/types.ts";

const [root = "", git = ""] = process.argv.slice(2);
const host = new ExecutionHost({ root, gitExecutable: git }); // this process's environment has no PATH to find git on
const ws = host.createWorkspace("P1", { "package.json": "{}" });
const session = await host.openSession({ projectId: "P1", assignmentId: "A-1", runId: "RUN-impl", role: "implementer" });
const all = (text: string): void => { for (let i = 0; i < 2000; i++) writeFileSync(join(ws, `f${i}`), text); };
const ok = async (op: GitOp): Promise<void> => { const r = await session.git(op); if (r.outcome !== "succeeded") throw new Error(`${op.op}: ${r.stderr}`); };
all("main\n");
await ok({ op: "init" });
await ok({ op: "commit", message: "main" });
await ok({ op: "branch-create", name: "other" });
await ok({ op: "switch", name: "other" });
all("other\n");
await ok({ op: "commit", message: "other" });
console.log("SWITCHING");
await session.git({ op: "switch", name: "main" });
setInterval(() => {}, 1000);
