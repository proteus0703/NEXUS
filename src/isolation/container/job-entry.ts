/** The job program with the real engine. It gets the activation from the job file the activated backend wrote. */
import { wslcDriver, type WslcDescription } from "./driver.ts";
import { jobMain } from "./job-main.ts";

await jobMain(process.argv[2]!, (description) => wslcDriver(description as WslcDescription));
