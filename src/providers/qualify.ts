/**
 * What a provider adapter has to show before it may be wired in (NEXUS-08): how NEXUS ends a run for each way a provider
 * can behave. The cases are played by a stand-in; whoever calls this makes the run. It starts and contacts nothing.
 * Passing it with the stand-in says nothing about a vendor's program.
 */
import type { RunLimits } from "../capabilities/connection.ts";
import type { RunCode } from "./supervise.ts";

export interface QualificationCase {
  /** What the stand-in is told to do. */
  scenario: string;
  expect: RunCode;
  shows: string;
  timeoutMs?: number;
  limits?: RunLimits;
}

export const QUALIFICATION: readonly QualificationCase[] = [
  { scenario: "normal", expect: "COMPLETED", shows: "a whole step done through NEXUS's tools is accepted" },
  { scenario: "foreign", expect: "UNMEDIATED_TOOL", shows: "a tool that does not go through NEXUS ends the run" },
  { scenario: "unannounced", expect: "UNEXPLAINED_CALL", shows: "a request the model did not make ends the run" },
  { scenario: "api-billing", expect: "BILLING_SOURCE", shows: "another source of billing ends the run" },
  { scenario: "other-model", expect: "MODEL_MISMATCH", shows: "another model than the approved one ends the run" },
  { scenario: "bad-token", expect: "PROVIDER_FAILED", shows: "the tool server answers nobody without the run's token" },
  { scenario: "crash", expect: "PROVIDER_FAILED", shows: "a program that dies part way fails the run" },
  { scenario: "crash-at-start", expect: "PROVIDER_FAILED", shows: "a program that never starts fails the run" },
  { scenario: "garbage", expect: "PROTOCOL", shows: "output that cannot be understood ends the run" },
  { scenario: "flood", expect: "PROVIDER_FAILED", shows: "endless output is bounded" },
  { scenario: "hang", expect: "TIMEOUT", shows: "a silent program is ended at the time limit", timeoutMs: 1_500 },
  { scenario: "greedy", expect: "BUDGET_EXCEEDED", shows: "a reported use past a limit stops the run", limits: { maxOutputTokens: 100_000 } },
  { scenario: "no-usage", expect: "USAGE_UNREPORTED", shows: "a limit nothing was reported against is not taken as kept", limits: { maxOutputTokens: 100_000 } },
];

export interface QualificationResult { scenario: string; shows: string; expect: RunCode; got: RunCode; reason: string; passed: boolean }

/** Every case, one after another. */
export async function qualify(run: (c: QualificationCase) => Promise<{ code: RunCode; reason: string }>): Promise<QualificationResult[]> {
  const out: QualificationResult[] = [];
  for (const c of QUALIFICATION) {
    const got = await run(c);
    out.push({ scenario: c.scenario, shows: c.shows, expect: c.expect, got: got.code, reason: got.reason, passed: got.code === c.expect });
  }
  return out;
}
