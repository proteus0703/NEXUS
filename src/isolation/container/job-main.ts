/**
 * The process NEXUS's supervisor starts for a workload in a container: NEXUS's own code, on the computer, which gives the
 * engine its commands one after the other. Its output is the container's, and its report is for the backend alone. When it
 * is ended from outside (time, output, cancellation), the backend removes the container: killing this kills only the
 * engine's command, not the container.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ProcessSupervisor } from "../../execution/process.ts";
import type { Owner } from "../../execution/types.ts";
import type { ContainerDriver } from "./driver.ts";
import { runJob, type Job, type JobResult } from "./lifecycle.ts";

export interface JobFile { driver: unknown; owner: Owner; job: Job; reportPath: string }
export interface JobReport extends Partial<JobResult> { container: string; state: "starting" | "finished" }

function writeReport(path: string, report: JobReport): void {
  writeFileSync(`${path}.part`, JSON.stringify(report));
  renameSync(`${path}.part`, path);
}

export function readReport(path: string): JobReport | undefined {
  try { return JSON.parse(readFileSync(path, "utf8")) as JobReport; }
  catch { return undefined; }
}

export async function jobMain(jobPath: string, driverFrom: (description: unknown) => ContainerDriver): Promise<void> {
  const { driver, owner, job, reportPath } = JSON.parse(readFileSync(jobPath, "utf8")) as JobFile;
  const container = job.container.name;
  writeReport(reportPath, { container, state: "starting" });
  const engine = { driver: driverFrom(driver), supervisor: new ProcessSupervisor(), cwd: dirname(jobPath), owner };
  const result = await runJob(engine, job, { stdout: (chunk) => { process.stdout.write(chunk); }, stderr: (chunk) => { process.stderr.write(chunk); } });
  writeReport(reportPath, { container, state: "finished", ...result });

  const { provenance } = result;
  const back = !job.writeBack ? "not written back: this run may not change the folder"
    : `${Object.keys(provenance.returned).length} written back, ${provenance.removed.length} removed`;
  const failure = result.notStarted ?? result.discarded;
  process.stderr.write(`\n[nexus] ran in a WSL container from ${provenance.image} (Node ${provenance.node}, wslc ${provenance.engine}): ` +
    `${Object.keys(provenance.sent).length} files sent, ${failure === undefined ? back : `nothing taken back: ${failure}`}\n`);
  // 125 is what container engines use for a failure of their own.
  process.exitCode = failure === undefined && result.exitCode !== null ? result.exitCode : 125;
}
