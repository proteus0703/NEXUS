// Not a test: a NEXUS host that restart.test.ts starts as its own process and then kills, in the middle of a provider
// run. SYNTHETIC provider and owner.
import { answer } from "../../testkit/rig.ts";
import { nexusWorld, P } from "../../testkit/provider/world.ts";

const [dir = ""] = process.argv.slice(2);
const w = await nexusWorld(dir);
await w.approve();
const a = w.create();
w.engine.start(P, a.id);
await w.engine.runToWait(P, a.id);
answer(w.engine, P, a.id);
w.scenarios.implementer = "hang";
void w.engine.step(P, a.id);
const pid = await w.providerRunning();
console.log(`READY ${JSON.stringify({ pid, assignmentId: a.id, runId: w.store.runs().at(-1)!.runId })}`);
setInterval(() => {}, 1000);
