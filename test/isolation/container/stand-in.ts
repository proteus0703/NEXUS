// Not a test: the synthetic driver. Each engine command becomes a run of the stand-in engine (fake-wslc.ts).
import { join } from "node:path";
import { baseEnv } from "../../../src/execution/process.ts";
import type { ContainerDriver } from "../../../src/isolation/container/driver.ts";

const ENGINE = join(import.meta.dirname, "fake-wslc.ts");

export function standInDriver(state: string): ContainerDriver {
  return {
    describe: () => ({ standIn: state }),
    spec: (args, run) => ({ ...run, executable: process.execPath, args: ["--disable-warning=ExperimentalWarning", ENGINE, state, ...args], env: baseEnv(run.cwd) }),
  };
}
