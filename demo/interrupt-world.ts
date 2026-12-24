// The engine and execution service shared by the two processes of the recovery demonstration.
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { ExecutionService, GREETING_REQUIREMENTS } from "../src/execution/service.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { answer } from "../testkit/rig.ts";
import { SyntheticAuthenticator } from "../testkit/synthetic.ts";
import { AGENTS } from "../testkit/world.ts";

export const CRASH_PROJECT = "DEMO-CRASH";

export function openCrashWorld(dir: string) {
  const db = openDb(join(dir, "nexus.db"));
  const service = new ExecutionService({ db, root: join(dir, "exec") });
  const engine = new Engine({
    db, authenticator: new SyntheticAuthenticator(),
    agents: service.route([new SimulatedArchitect(AGENTS.architect), new SimulatedImplementer(AGENTS.implementer), new SimulatedReviewer(AGENTS.reviewer)]),
  });
  return {
    db, service, engine,
    prepare: (workspaceRoot: string): string => {
      engine.registerProject({ id: CRASH_PROJECT, name: "Interrupted run", workspaceRoot, config: { runTimeoutMs: 120_000 } });
      engine.freezeRequirements(CRASH_PROJECT, GREETING_REQUIREMENTS);
      return engine.createAssignment(CRASH_PROJECT, { title: "Greeting page", agents: AGENTS }).id;
    },
    approve: (assignment: string) => answer(engine, CRASH_PROJECT, assignment),
  };
}
