// Test fixture: a separate process whose simulated implementer kills the process mid-run (a real crash, no cleanup).
// Modes decide what the owner had done to the assignment just before the crash:
//   run         nothing: the crash leaves the run in flight in its agent step
//   pause       the owner paused the assignment while the run was in flight
//   halt        the owner halted everything while the run was in flight
//   pause-halt  the owner paused, then halted
import { rig } from "../../testkit/rig.ts";
import { SYNTHETIC_OWNER } from "../../testkit/synthetic.ts";
import { openDb } from "../../src/db.ts";
import type { Engine } from "../../src/engine.ts";

const [path, projectId, assignmentId, mode = "run"] = process.argv.slice(2);
if (!path || !projectId || !assignmentId) throw new Error("usage: crash-child.ts <db> <project> <assignment> [mode]");

let engine: Engine | undefined;
const r = rig({
  db: openDb(path), projectId,
  impl: {
    override: () => {
      if (!engine) throw new Error("engine not wired");
      if (mode === "pause" || mode === "pause-halt") engine.pause(SYNTHETIC_OWNER, projectId, assignmentId);
      if (mode === "halt" || mode === "pause-halt") engine.halt(SYNTHETIC_OWNER, "owner halted before the crash");
      process.exit(3);
    },
  },
});
engine = r.engine;
await r.engine.step(projectId, assignmentId);
process.exit(0); // unreachable when the crash fires
