// Not a test: the job program with the synthetic driver in place of the real one.
import { jobMain } from "../../../src/isolation/container/job-main.ts";
import { standInDriver } from "./stand-in.ts";

await jobMain(process.argv[2]!, (description) => standInDriver((description as { standIn: string }).standIn));
