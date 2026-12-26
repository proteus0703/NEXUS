/**
 * The human-readable report: one HTML file, no scripts, no external references, every value escaped. It is rendered from
 * the same, already redacted, model that evidence.json holds.
 */
import { UNTIL_REVOKED } from "../capabilities/connection.ts";
import type { PackageModel } from "./package.ts";
import { hasUnresolved, liveState } from "../runner/names.ts";
import type { Steps } from "./steps.ts";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (c) => ENTITIES[c]!);

const CSS = `body{font:14px/1.45 system-ui,sans-serif;margin:2rem auto;max-width:72rem;padding:0 1rem;color:#111;background:#fff}
h2{border-bottom:2px solid #333;margin-top:2.5rem}h3{margin-top:1.8rem}table{border-collapse:collapse;width:100%;margin:.5rem 0}
th,td{border:1px solid #bbb;padding:.3rem .5rem;text-align:left;vertical-align:top;overflow-wrap:anywhere;white-space:pre-wrap}th{background:#eee}
.banner{border:2px solid #a15c00;background:#fff4e0;padding:.6rem 1rem;font-weight:600}.none{color:#666;font-style:italic}
code{overflow-wrap:anywhere}img{max-width:100%;border:1px solid #999}figure{margin:1rem 0}`;

/** A value that is already HTML. Everything else is escaped. */
interface Html { html: string }
const raw = (html: string): Html => ({ html });
const cell = (v: unknown): string => (typeof v === "object" && v !== null && "html" in v ? (v as Html).html : esc(Array.isArray(v) ? v.join(", ") : v));
const table = (headers: string[], rows: unknown[][]): string =>
  rows.length === 0 ? `<p class="none">Nothing recorded.</p>`
    : `<table><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join("")}</tr>${rows.map((r) => `<tr>${r.map((v) => `<td>${cell(v)}</td>`).join("")}</tr>`).join("")}</table>`;
const list = (items: string[], empty = "None recorded."): string =>
  items.length === 0 ? `<p class="none">${esc(empty)}</p>` : `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`;
const refs = (e: Array<{ kind: string; ref: string }>): string => e.map((x) => `${x.kind}: ${x.ref}`).join("\n");

function clock(timeZone: string | null): (at: string | null) => string {
  if (timeZone === null) return (at) => (at === UNTIL_REVOKED ? "until taken back" : at ?? "not recorded");
  const format = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short" });
  return (at) => {
    if (at === null) return "not recorded";
    // A consent or approval with no end is not a time.
    if (at === UNTIL_REVOKED) return "until taken back";
    if (Number.isNaN(Date.parse(at))) return at;
    const p = Object.fromEntries(format.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
    return `${at}\n(${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${p.timeZoneName} ${timeZone})`;
  };
}

export function* renderReport(model: PackageModel, pictures: ReadonlyMap<string, Buffer>, maxEmbedded: number): Steps<string> {
  const t = clock(model.timeZone.shownAlsoIn);
  const out: string[] = [];
  const h2 = (s: string): void => { out.push(`<h2>${esc(s)}</h2>`); };
  const h3 = (s: string): void => { out.push(`<h3>${esc(s)}</h3>`); };
  const p = (s: string): void => { out.push(`<p>${esc(s)}</p>`); };
  const sim = (flag: boolean | null): string => (flag === true ? "SIMULATED" : flag === false ? "not simulated" : "unknown");

  out.push(`<h1>NEXUS evidence package: ${esc(model.project.name)}</h1>`);
  out.push(`<p class="banner">${esc(model.simulation.statement)}</p>`);
  if (model.screenshots.inPackage > 0) out.push(`<p class="banner">${esc(model.screenshots.statement)}</p>`);
  if (model.host.administratorRights === "elevated") out.push(`<p class="banner">${esc(model.host.statement)}</p>`);
  else p(model.host.statement);
  p(`Made with Node.js ${model.host.nodeVersion}.`);
  out.push(table(["Project", "Assignment", "Made", "Times"], [[
    `${model.project.id}: ${model.project.name}`, model.scope.assignmentId ?? "all assignments of the project", t(model.generatedAt),
    `All times are recorded and written in UTC (ISO 8601, "Z").${model.timeZone.shownAlsoIn ? ` Also shown in ${model.timeZone.shownAlsoIn}.` : ""}`,
  ]]));

  h2("Requirements and version history");
  for (const s of model.requirements) {
    h3(`Version ${s.version}`);
    p(`Frozen ${t(s.frozenAt)}. Digest ${s.digest} (${s.digestCheck}). Used by: ${s.usedBy.join(", ") || "no assignment in this package"}.`);
    if (s.changes) p(`Since version ${model.requirements.find((v) => v.snapshotId === s.comparedWith)?.version ?? s.comparedWith}: added ${s.changes.added.join(", ") || "none"}; removed ${s.changes.removed.join(", ") || "none"}; changed ${s.changes.changed.join(", ") || "none"}.`);
    out.push(table(["Requirement", "Text"], s.requirements.map((r) => [r.id, r.text])));
  }
  if (model.requirements.length === 0) out.push(`<p class="none">No requirements were frozen.</p>`);

  for (const a of model.assignments) {
    h2(`Assignment ${a.id}: ${a.title}`);
    out.push(table(["State", "Created", "Last changed", "Correction cycles", "Agent runs"], [[a.state, t(a.createdAt), t(a.updatedAt), a.maxCorrectionCycles === null ? `${a.correctionCycle}` : `${a.correctionCycle} of ${a.maxCorrectionCycles}`, a.runCount]]));

    h3("Plan (architect)");
    if (a.plan) {
      p(a.plan.summary ?? "");
      out.push(table(["Task", "Description", "Requirements"], a.plan.tasks.map((x) => [x.id, x.description, x.requirementIds])));
      p(`Allowed paths: ${a.plan.allowedPaths.join(", ")}`);
    } else out.push(`<p class="none">No plan recorded.</p>`);

    h3("Implementations and candidate fingerprints");
    p("The fingerprint is the SHA-256 of the implementer's report, not of the files. A workspace fingerprint is what that report states.");
    for (const c of a.implementations) {
      out.push(table(["Candidate", "Made", "By", "Report fingerprint", "Workspace fingerprint stated"], [[`${c.candidateId}${c.current ? " (current)" : ""}`, t(c.createdAt), sim(c.simulated), `${c.fingerprint} (${c.digestCheck})`, c.workspaceFingerprints.join("\n") || "none"]]));
      p(c.summary ?? "");
      if (c.changes.length === 0) p("No application files changed.");
      else out.push(table(["Changed file", "Description"], c.changes.map((x) => [x.path, x.description])));
      out.push(table(["Requirement", "Reported status", "Cited evidence"], c.requirementCoverage.map((x) => [x.requirementId, x.status, refs(x.evidence)])));
      p(`Delivery instructions of ${c.candidateId}, as the implementer reported them:`);
      if (c.delivery) out.push(table(["Field", "Recorded"], Object.entries(c.delivery).map(([k, v]) => [k, Array.isArray(v) ? v.map(String).join("\n") : String(v)])));
      else out.push(`<p class="none">None recorded.</p>`);
    }
    if (a.implementations.length === 0) out.push(`<p class="none">No implementation recorded.</p>`);

    h3("Review verdicts, and findings of the Reviewer and the Architect");
    out.push(table(["At", "Candidate", "Verdict", "Findings", "By"], a.reviews.map((r) => [t(r.at), r.candidateId, r.verdict, r.findingCount, sim(r.simulated)])));
    out.push(table(["Finding", "Raised by", "Severity", "Candidate", "Requirements", "Description", "Cited evidence", "State"], a.findings.map((f) => [f.findingId,
      f.raisedBy === "architect" ? "Architect" : "Reviewer", f.severity, f.candidateId, f.requirementIds, f.description, refs(f.evidence),
      f.outstanding === null ? "-" : f.outstanding ? "Outstanding" : `Resolved by the assessment of ${f.resolvedByRunId}`])));

    h3("Corrections");
    out.push(table(["Cycle", "From", "To", "Status", "Application files", "Responses", "By"], a.corrections.map((c) => [c.cycle, c.fromCandidate, c.resultingCandidate ?? "none", c.status, c.resultingCandidate === null ? "-" : c.instructionsOnly ? "No application files changed (delivery instructions only)" : "changed", c.responses.map((r) => `${r.findingId} ${r.response}: ${r.rationale}`).join("\n"), sim(c.simulated)])));

    h3("Architect assessment");
    out.push(table(["At", "Candidate", "Overall", "Results and evidence", "Delivery instructions", "Rejection reasons", "For the owner to decide", "Why the Reviewer's failure was passed", "What had advanced", "By"], a.assessments.map((x) => [t(x.at), x.candidateId, x.overall,
      x.results.map((r) => `${r.requirementId}: ${r.result}\n${refs(r.evidence)}`).join("\n"),
      x.delivery ? `${x.delivery.result}\n${refs(x.delivery.evidence)}` : "not judged", x.delivery?.rejectionReasons.join("\n") || "-", x.ownerDecision ?? "-", x.reviewDisagreement ?? "-", x.progress ?? "-", sim(x.simulated)])));

    if (a.permissions.length > 0) {
      h3("Permission requests");
      out.push(table(["At", "Run", "Command (redacted)", "What became of it", "Why"], a.permissions.map((r) => [t(r.at), r.runId, r.command, r.disposition, r.why])));
    }

    h3("Approvals and decisions");
    out.push(table(["Asked", "Decision asked for", "Summary", "Status", "Resolved", "Candidate fingerprint"], a.approvals.map((r) => [t(r.createdAt), `${r.requestedDecision}${r.highImpact ? " (high impact)" : ""}`, r.summary, r.status, t(r.resolvedAt), r.candidateDigest ?? "-"])));
    out.push(table(["At", "Phase", "Verdict", "Outcome", "Refusal", "By", "Assurance"], a.decisions.map((d) => [t(d.at), d.phase, d.verdict, d.outcome, d.rejectCode ? `${d.rejectCode}: ${d.rejectDetail ?? ""}` : "", d.by, d.assurance === "synthetic" ? "SYNTHETIC" : d.assurance])));

    h3("History");
    out.push(table(["At", "From", "To", "Event", "By", "Reason"], a.transitions.map((x) => [t(x.at), x.from, x.to, x.event, x.by, x.reason])));
    out.push(table(["Run", "Step", "Role", "Status", "Started", "Ended", "Agent", "Configured", "Error"], a.runs.map((r) => [r.id, r.step, r.role, r.status, t(r.startedAt), t(r.endedAt), `${r.agentId} (${sim(r.simulated)})`, r.configured ?? "", r.error ?? ""])));

    h3("Open points");
    out.push(list(a.unresolved));
    yield;
  }
  if (model.assignments.length === 0) { h2("Assignments"); p("No assignment has been created."); }

  const x = model.execution;
  h2("Test results");
  p("Outcome and exit code were observed by NEXUS; the counts are what the test runner itself printed.");
  out.push(table(["At", "Assignment", "Command", "Outcome", "Exit code", "Tests", "Passed", "Failed"], x.testResults.map((r) => [t(r.at), r.assignmentId, r.command, r.outcome, r.exitCode, r.tests, r.passed, r.failed])));
  h2("Git references");
  out.push(table(["At", "Assignment", "Branch", "Commit", "Subject"], x.gitReferences.map((g) => [t(g.at), g.assignmentId, g.branch, raw(`<code>${esc(g.commit)}</code>`), g.subject])));
  h2("Execution record");
  const held = (h: (typeof x.records)[number]["heldBy"]): string =>
    h === null ? "" : `${h.backend}: ${h.enforces.privileges === "os" ? "no administrator rights, enforced by the operating system" : "the rights NEXUS had"}`;
  out.push(table(["Started", "Ended", "Role", "Kind", "What", "Outcome", "Held by"], x.records.map((r) => [t(r.startedAt), t(r.endedAt), r.role ?? "", r.kind, r.summary, r.outcome, held(r.heldBy)])));

  h2("Screenshots and captured output");
  p(model.screenshots.statement);
  let embedded = 0;
  for (const e of x.evidence) {
    const data = e.path ? pictures.get(e.path) : undefined;
    if (!data || embedded + data.length > maxEmbedded) continue;
    embedded += data.length;
    out.push(`<figure><img alt="${esc(e.label)}" src="data:image/png;base64,${data.toString("base64")}"><figcaption>${esc(`${e.label} (${e.assignmentId}, ${e.createdAt ?? "time not recorded"})`)}</figcaption></figure>`);
  }
  out.push(table(["At", "Kind", "What", "File in this package", "Note"], x.evidence.map((e) => [
    t(e.createdAt), e.kind, e.label, e.path ? raw(`<a href="${esc(e.path)}">${esc(e.path)}</a>`) : "not included",
    [e.note, e.alteredByRedaction ? "redacted" : null, e.truncated ? "cut or left out for size" : null].filter(Boolean).join("; "),
  ])));

  const provided = model.providers;
  if (provided) {
    const state = liveState(provided.live);
    const unclassed = hasUnresolved(provided.live);
    const HEADINGS = { "model-called": "Provider runs (a model call through a vendor's own program is shown for some)", started: "Provider runs (a vendor's program started; no model call is shown)", unconfirmed: "Provider runs (a vendor's program was asked; that it ran is not confirmed)", configured: "Provider runs (a live connection is set up; its program was not started)", unresolved: "Provider runs (not classified: what made some runs cannot be told from this record)", none: "Provider runs (SYNTHETIC stand-in)" };
    // With runs that cannot be classed, "its program was not started" is said of the runs whose connection is on record only, and no heading
    // of a real state speaks for the runs that are not classified.
    const also = state !== "unresolved" && unclassed;
    h2(also && state === "configured" ? "Provider runs (a live connection is set up; its program was not started for any run whose connection is on record; some runs are not classified)"
      : HEADINGS[state] + (also ? "; some runs are not classified" : ""));
    // Runs that cannot be classed are named in every state, under their own words: never among the stand-in's, never among a real provider's.
    if (unclassed) out.push(table(["Not classified: the connection is on no record that says what it was"], [[(provided.live.unresolved ?? []).join(", ")]]));
    if (state !== "none" && state !== "unresolved") {
      const l = provided.live, ids = (x: string[]) => x.join(", ") || "none";
      out.push(table(["Live connections set up", "Requested, not started", "Requested, nothing known of the program", "Program started, model call not shown", "Model call shown", "Usage the program reported (its estimate, not a charge)"],
        [[ids(l.configured), ids(l.requestedNotStarted), ids(l.unconfirmed), ids(l.startedOnly), ids(l.modelCalled), l.usageReported.map((u) => `${u.runId}: ${u.inputTokens} in, ${u.outputTokens} out, ${u.costUsdEstimate === null ? "no cost reported" : `USD ${u.costUsdEstimate}`}`).join("; ") || "none"]]));
    }
    out.push(`<p class="banner">${esc(provided.note)}</p>`);
    out.push(table(["Role", "Provider connection now"], Object.entries(provided.roles).map(([role, id]) => [role, id ?? "none: the role's execution adapter"])));
    out.push(table(["Connection", "Name", "Configuration", "Values"], provided.connections.map((c) => [c.id, c.name, c.configuration, JSON.stringify(c.values)])));
    h3("Approvals of those configurations");
    out.push(table(["Connection", "Approval", "Configuration", "By", "Assurance", "Given", "Ends", "Taken back"], provided.connections.flatMap((c) => c.approvals.map((a) => [c.id, a.id, a.configuration, a.by, a.assurance === "synthetic" ? "SYNTHETIC" : a.assurance, t(a.approvedAt), t(a.expiresAt), a.revoked ? "yes" : "no"]))));
    h3("Decisions and refusals about connections");
    out.push(table(["At", "Connection", "Action", "Outcome", "Refusal"], provided.connections.flatMap((c) => c.decisions.map((d) => [t(d.at), c.id, d.action, d.outcome, d.code]))));
    h3("Runs");
    out.push(table(["Run", "Assignment", "Role", "Step", "Connection", "Status", "Code", "Reason", "Tokens in / out", "Started", "Ended"], provided.runs.map((r) => [r.runId, r.assignmentId, r.role, r.step, r.connectionId, r.status, r.code, r.reason, r.usage?.reports ? `${r.usage.inputTokens}${r.usage.cachedInputTokens === undefined ? "" : ` (${r.usage.cachedPartial ? "at least " : ""}${r.usage.cachedInputTokens} from cache)`} / ${r.usage.outputTokens}` : "not reported", t(r.startedAt), t(r.endedAt)])));
    h3("Tool requests");
    out.push(table(["At", "Run", "Tool", "Subject", "Outcome", "Refusal"], provided.runs.flatMap((r) => r.calls.map((c) => [t(c.at), c.runId, c.tool, c.subject, c.outcome, c.code]))));
    h3("Tool server tokens");
    out.push(table(["At", "Run", "Event", "Reason"], provided.runs.flatMap((r) => r.tokenEvents.map((e) => [t(e.at), r.runId, e.type, e.reason]))));
    p(`Totals: ${provided.usage.runs} run(s), ${provided.usage.inputTokens} input and ${provided.usage.outputTokens} output tokens ${state === "none" ? "as the stand-in reports them" : unclassed ? "as they are on record, over every run: a real provider's are what its program reported, the stand-in's are made up, and for a run that is not classified which of the two they are cannot be told" : "as the stand-in reports them"}.${provided.usage.unreported ? ` Runs that reported no usage, and are not in these figures: ${provided.usage.unreported}.` : ""} Input includes what a model read again from its cache; a token count is not a charge.`);
  }

  h2("Security events");
  out.push(table(["At", "Assignment", "Type", "Detail"], model.securityEvents.map((e) => [t(e.at), e.assignmentId ?? "", e.type, e.detail])));
  h2("Current holds");
  p(`Workspace halted: ${model.holds.workspaceHalted ? "yes" : "no"}. Project halt: ${model.holds.projectHalt ? JSON.stringify(model.holds.projectHalt) : "none"}. Project pause: ${model.holds.projectPause ? JSON.stringify(model.holds.projectPause) : "none"}.`);

  h2("Known limitations");
  out.push(list(model.knownLimitations));
  h2("Not in this package");
  out.push(list(model.missing.map((m) => `Missing: ${m.item} (${m.reason})`), "Nothing expected is missing."));
  if (model.excluded.length) out.push(list(model.excluded));
  if (model.truncations.length) out.push(list(model.truncations.map((x2) => `Truncated: ${x2.what}: ${x2.detail}`)));

  h2("Integrity");
  out.push(`<p class="banner">${esc(model.integrity.statement)}</p>`);
  p("manifest.json lists the SHA-256 of every file in this package, and manifest.sha256 holds the SHA-256 of manifest.json. This detects a damaged file. manifest.sha256 is not a signature: anyone who changes the files can also write new hashes.");
  p("manifest.sig, when the package is signed, is an Ed25519 signature of manifest.json by a key NEXUS made and keeps as a file in its data folder. It shows that someone holding that key put this list together. Anyone who can read that folder, a program running as the same Windows user among them, can sign with it, and anyone can sign with a key of their own: the signature means something only when the key's fingerprint is the one noted elsewhere. It does not show that what is listed is true.");
  p("The record chain head stands for NEXUS's history (requirements, transitions, findings, candidates, decisions, security events, approval requests and judged runs) as sealed when the package was made. Checked later against the database, it shows whether any of that was changed or removed since. It does not cover current states, settings, the execution record, evidence files or provider records, nor a change made before a row was first sealed, and it does not show that this package's content is what the record held.");
  p("To check a copy of this package offline: node tools/verify-package.ts <file> --receipt <receipt noted when it was made>, or --key-fingerprint, or --manifest-digest. Note the manifest digest, the chain head and the key fingerprint outside this computer: whoever controls the running computer can rewrite the record, the chain, the key and every package kept on it.");
  p("A digest reported as matching means a record agrees with the digest stored beside it: that finds damage, not a deliberate change, because whoever can write the database can write both. NEXUS's records and evidence files are not tamper-proof.");
  p("To be able to tell later that a copy of this package is the one made now, keep the SHA-256 of manifest.json in a place NEXUS and the programs it runs cannot write, when the package is made. Later, compare it, then the SHA-256 of each file listed, and see that the package holds no other file. That shows whether the package changed, not that the record it was made from was never altered.");

  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">` +
    `<title>${esc(`NEXUS evidence: ${model.project.id}`)}</title><style>${CSS}</style></head><body>\n${out.join("\n")}\n</body></html>\n`;
}
