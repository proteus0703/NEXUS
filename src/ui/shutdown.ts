/** What stopping the workspace lets go of, and in what order. */
import { runAll } from "../cleanup.ts";

export interface Stopping {
  env: { engine: { shutDown(): void }; scheduler: { close(): void }; closeExecution(): Promise<void>; close(): void };
  server: { close(): Promise<void> };
  auth?: { close(): void };
  instance: { release(): void };
}

/**
 * The scheduler first: the runs that end while the rest closes free their slots, and nothing is to take them. Then the
 * engine, before anything is ended: it records the runs under way as cut off, so that what one says once its programs are
 * ended is not taken for its result. Every step is taken whatever the others did; what failed is thrown at the end.
 */
export function stopWorkspace({ env, server, auth, instance }: Stopping): Promise<void> {
  return runAll(() => env.scheduler.close(), () => env.engine.shutDown(), () => server.close(), () => env.closeExecution(), () => env.close(), () => auth?.close(), () => instance.release());
}
