/**
 * The exportable evidence package of one project, or of one assignment of it (NEXUS-06, Stream G).
 *
 * A .zip holding report.html, evidence.json, the captured evidence files, manifest.json, manifest.sha256 and, when there is
 * a key to sign with, manifest.sig. The only thing it writes to the record is the seal of its history (chain.ts). All text that leaves passes one cleaning step: secrets, host paths and user names are removed
 * and long text is cut. Pictures cannot be cleaned: screenshots are left out unless the caller asks for them (NEXUS-07).
 * The digests in the manifest detect change. Its signature (NEXUS-08) shows the holder of this installation's key made it:
 * docs/integrity.md says what that is worth, and tools/verify-package.ts checks it.
 *
 * The caller must have authenticated the owner: this function hands the whole record of the named project to whoever asks.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { Db } from "../db.ts";
import { NexusError } from "../errors.ts";
import { knownHostRights, rightsSentence, type HostRights } from "../host/elevation.ts";
import { checkingRecord, sealRecord, type ChainHead } from "./chain.ts";
import { DatabaseSync } from "node:sqlite";
import { ProjectRegistry } from "../registry.ts";
import { inOneGo, inSlices, type Steps } from "./steps.ts";
import { signingKey, type SigningKey } from "./signing.ts";
import { Redactor, REDACTED, scrubNames, scrubPaths, type KnownRoot } from "../redact.ts";
import { hasUnresolved, liveState, STANDIN_PROVIDER_NAME, type LiveUse } from "../runner/names.ts";
import type { ProviderRecords } from "../runner/service.ts";
import { Actors, collect, isRecord, newest, type Missing, type RecordOfProject, type Truncation } from "./collect.ts";
import { collectExecution, DEFAULT_LIMITS, type ExecutionSection, type ExecutionSource, type PackageLimits } from "./execution.ts";
import { renderReport } from "./report.ts";
import { zipping, type ZipEntry } from "./zip.ts";

export type { ExecutionSource, PackageLimits } from "./execution.ts";

export interface EvidenceOptions {
  db: Db;
  projectId: string;
  assignmentId?: string;
  /** Without it the package says that execution evidence is missing. */
  executionService?: ExecutionSource;
  /** The record of provider runs, approvals and tool requests. Without it, a project that had such runs says they are missing. */
  providerSource?: { records(projectId: string, assignmentId?: string): ProviderRecords | null };
  /** An IANA time zone shown beside UTC in the report. */
  timeZone?: string;
  /** Exact values that must not appear: the access key, session tokens. */
  secrets?: readonly string[];
  /** Further user names to remove; those of this process's environment are always removed. */
  userNames?: readonly string[];
  /** NEXUS's own rights as src/host found them. Without it, what has already been found in this process is used. */
  host?: HostRights;
  /** Screenshots cannot be checked or redacted: they are left out unless this is exactly true. */
  includeScreenshots?: boolean;
  /** NEXUS's data folder, where its signing key is (made there when there is none). Without it the package is not signed. */
  keyDir?: string;
  /** Added to the built-in list of known limitations. */
  limitations?: readonly string[];
  limits?: Partial<PackageLimits>;
  now?: () => Date;
}

export interface ManifestFile { path: string; bytes: number; sha256: string }
export interface EvidenceManifest {
  schema: "nexus.evidence-manifest/2"; generatedAt: string; projectId: string; assignmentId: string | null;
  algorithm: "SHA-256"; note: string;
  /** The head of the chain over the record's history when the package was made; null when it could not be sealed. */
  record: { scheme: "nexus.record-chain/1"; chain: ChainHead | null };
  signing: { algorithm: "Ed25519"; publicKey: string; fingerprint: string } | null;
  files: ManifestFile[];
}

export interface PackageModel extends Pick<RecordOfProject, "requirements" | "assignments" | "securityEvents" | "holds"> {
  schema: "nexus.evidence-package/1";
  generatedAt: string;
  timeZone: { recorded: "UTC"; shownAlsoIn: string | null };
  project: { id: string; name: string; createdAt: string; limits: unknown };
  scope: { assignmentId: string | null };
  simulation: { simulatedRuns: number; totalRuns: number; syntheticDecisions: number; totalDecisions: number; statement: string };
  execution: ExecutionSection;
  /** Provider runs (NEXUS-07): null when there are none, or when the provider record was not open. */
  providers: ProviderRecords | null;
  /** NEXUS itself at the time the package was made: its rights (R14) and its runtime (R16). */
  host: { administratorRights: HostRights["state"]; integrity: HostRights["integrity"]; nodeVersion: string; statement: string };
  screenshots: { included: boolean; inPackage: number; leftOut: number; statement: string };
  knownLimitations: string[];
  integrity: { chain: ChainHead | null; sealProblems: number | null; signingKeyFingerprint: string | null; statement: string };
  missing: Missing[];
  excluded: string[];
  truncations: Truncation[];
}

const LIMITATIONS = [
  "Programs of agents are not run in a virtual machine or container. Their network access and their reading of files are restricted only from inside the program, not by the operating system. The execution records say what held each program.",
  "Processor, memory and process caps are applied by Windows where the record says so. There is no disk quota by the operating system.",
  "NEXUS itself, the browser it drives and git run with the full rights of the Windows user.",
  "Windows keeps agent programs from writing the user's own files; that one project's program cannot write another's folders is enforced only inside the program. Where Windows held the browser to limits on memory, processor time and processes, its record says so.",
  "Owner authentication in the demonstration is synthetic: a synthetic approval does not show that a person approved.",
  "The engine's records and the evidence files are not tamper-proof: whoever can write them can rewrite them. A later change to the sealed history is found only against a chain head noted outside this computer. This package shows what they held when it was made.",
  "A deterministic reviewer is a fixed script: its verdict says what the script observed, not that the software is good.",
  "Secrets are removed by their shape or exact known value. A secret with no recognisable shape can remain: read the package before passing it on.",
  "Screenshots are not scanned or redacted: one shows whatever the page showed. They are left out unless asked for.",
];
// Each of these is the whole statement about provider runs for one state of the record (runner/names.ts liveState). None is
// joined to STAND_IN_LIMITATION, which says that every provider run was the stand-in's and that no model was called.
const NAMED = "The provider section names each run in its class: requested and not started, requested with nothing known of the program, program started without a model call being shown, and model call shown.";
const UNCONFINED = "The operating system did not confine the vendor's program: what it could do was limited by the vendor's own permission rules, which NEXUS passed and whose tool names it recorded.";
const USAGE = "Usage figures are given only where the program reported them, and a cost is its own estimate, not a charge: what was charged or taken from a subscription's allowance is not in this package.";
const STAND_IN_RUNS = "Any provider run in this package on a connection whose transport is synthetic was made by NEXUS's stand-in program, which is held by NEXUS and Node's permission model and, on Windows, where that could be set up, by a job: for such a run no model was called and its usage figures are made up.";
const MODEL_CALLED_LIMITATION = `Provider runs in this package include runs for which a vendor's own program (Standard Mode) reported a turn, a tool use or token usage: for those a model was called. ${NAMED} For a run in any other class this package does not show that a model was called. ${USAGE} ${UNCONFINED} ${STAND_IN_RUNS}`;
const STARTED_LIMITATION = `For at least one provider run in this package a vendor's own program (Standard Mode) is shown to have started, and no turn, tool use or token usage of it is on record: whether a model was called for it, and what it used, cannot be told from this package. No provider run in this package is shown to have called a model. ${NAMED} ${USAGE} ${UNCONFINED} ${STAND_IN_RUNS}`;
const UNCONFIRMED_LIMITATION = `For at least one provider run in this package, NEXUS recorded that it asked a vendor's own program (Standard Mode) and nothing that program reported is on record: whether it ran, called a model or used anything cannot be told from this package. No provider run in this package is shown to have started a vendor's program or to have called a model. ${NAMED} ${STAND_IN_RUNS}`;
const CONFIGURED_ONLY_LIMITATION = `A connection that starts a vendor's own program (Standard Mode) is set up for this project, and that program was not started for any provider run in this package: no model was called by any provider run recorded here. A run that was requested and refused at its start is named as such in the provider section. ${STAND_IN_RUNS}`;
// The same state where the package also holds runs that cannot be classed: what is said of the program not starting, and of no model being
// called, is said of the runs whose connection is on record, and of no others. Nothing is said of all recorded runs.
const CONFIGURED_WITH_UNCLASSED_LIMITATION = `A connection that starts a vendor's own program (Standard Mode) is set up for this project. For the provider runs in this package whose connection is on record, that program was not started and no model was called. That is established for those runs only: it is not said of the runs that are not classified, which follow. A run that was requested and refused at its start is named as such in the provider section. ${STAND_IN_RUNS}`;
const STAND_IN_LIMITATION = "Provider runs in this package were made by NEXUS's SYNTHETIC stand-in program. It is held by NEXUS and Node's permission model and, on Windows, where that could be set up, by a job that stops its writes and limits its memory, processor time and processes. The operating system did not restrict its reading of files or its network. Where it is recorded, a run's boundary says what held it. No model was called and its usage figures are made up.";
// A run whose connection is on no record that says what it was. Such a package is never said to be the stand-in's as a whole.
const UNRESOLVED_RUNS = "what made them cannot be told from this package: they are not shown to be a real provider's and not shown to be the stand-in's, and whether a model was called for them, and whether their usage figures are a vendor's or made up, is not known. The provider section and the providers part of evidence.json name them (not classified).";
const UNRESOLVED_ONLY_LIMITATION = `This package holds provider runs whose connection is on no record that says what it was: ${UNRESOLVED_RUNS} No provider run in this package is shown to have started a vendor's program or to have called a model, and the package does not say that none did. ${STAND_IN_RUNS}`;
const UNRESOLVED_ALSO_LIMITATION = `Besides the runs classed above, this package holds provider runs whose connection is on no record that says what it was: ${UNRESOLVED_RUNS}`;
/** What a package says of its provider runs: one statement for the state of the record, and one more where some runs cannot be classed. */
function providerLimitations(live: LiveUse): string[] {
  const state = liveState(live);
  const first = { "model-called": MODEL_CALLED_LIMITATION, started: STARTED_LIMITATION, unconfirmed: UNCONFIRMED_LIMITATION, configured: CONFIGURED_ONLY_LIMITATION, unresolved: UNRESOLVED_ONLY_LIMITATION, none: STAND_IN_LIMITATION }[state];
  if (state === "unresolved" || !hasUnresolved(live)) return [first];
  // Only the configured state speaks of every recorded run ("no model was called by any provider run recorded here"). The other real states
  // say what is shown, which a run that cannot be classed does not contradict.
  return [state === "configured" ? CONFIGURED_WITH_UNCLASSED_LIMITATION : first, UNRESOLVED_ALSO_LIMITATION];
}
const NOTE = "Detects a file damaged, or changed by someone who did not also rewrite this manifest. It is not a signature and does not prove who made the package. manifest.sig, when there is one, is a signature of this file by the key named in it: compare that key's fingerprint with one noted elsewhere, since a package could name any key.";
const SECRET_KEY = /password|passwd|secret|api[_-]?key|access[_-]?key|authorization|cookie|credential|token/i;
const DIGEST = /^(sha256:)?[0-9a-f]{64}$/;
/** Account names that identify nobody, and would take ordinary words out of the record. */
const COMMON_NAMES = new Set(["user", "users", "admin", "administrator", "owner", "root", "test", "agent", "engine", "public", "default"]);
const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const segment = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60);

function zone(timeZone: string | undefined): string | null {
  if (timeZone === undefined) return null;
  const refuse = (): never => { throw new NexusError("INVALID_INPUT", "that is not a known time zone"); };
  if (typeof timeZone !== "string" || !/^[A-Za-z0-9_+/-]{1,64}$/.test(timeZone)) return refuse();
  try { new Intl.DateTimeFormat("en-GB", { timeZone }); } catch { return refuse(); }
  return timeZone;
}

function screenshotStatement(inPackage: number, leftOut: number): string {
  if (inPackage > 0) return `SCREENSHOTS: ${inPackage} screenshot(s) are in this package as they were recorded. They were NOT scanned: NEXUS cannot read what a picture shows, so nothing in them was redacted. Look at each one before passing the package on.`;
  if (leftOut > 0) return `${leftOut} screenshot(s) were recorded and left out of this package, because NEXUS cannot check what a picture shows.`;
  return "No screenshot is in this package.";
}

/** The provider record of the project, its owner ids told apart without naming them, or a note of what is missing. */
function providerRecords(options: EvidenceOptions, record: RecordOfProject, actors: Actors, max: number, missing: Missing[], truncations: Truncation[]): ProviderRecords | null {
  if (!options.providerSource) {
    const runs = record.assignments.flatMap((a) => a.runs).filter((r) => r.providerRun !== null || r.configured?.startsWith(STANDIN_PROVIDER_NAME)).length;
    if (runs > 0) missing.push({ item: "provider records", reason: `providers were switched off when this package was made: the provider record of ${runs} run(s) is not in it` });
    return null;
  }
  const found = options.providerSource.records(options.projectId, options.assignmentId);
  if (!found) return null;
  return {
    ...found,
    connections: found.connections.map((c) => ({ ...c, approvals: c.approvals.map((a) => ({ ...a, by: actors.label("owner", a.by) })) })),
    runs: newest(found.runs, max, "provider runs", truncations),
  };
}

export interface EvidencePackage { fileName: string; bytes: Buffer; manifest: EvidenceManifest & { digest: string } }
/** Seals the record's history and says what its head then is. */
type Seal = () => ChainHead;

const sealing = (options: EvidenceOptions): Seal => () => {
  const sealed = sealRecord(options.db, options.now);
  return { entries: sealed.entries, head: sealed.head };
};

/** The package, made in one piece: nothing else in this process happens until it is made. */
export function buildEvidencePackage(options: EvidenceOptions): EvidencePackage {
  return inOneGo(building(options, options.db, sealing(options)));
}

/** One package at a time is made in the background: each holds all it has read until it is done. */
let making: Promise<unknown> = Promise.resolve();

/**
 * The same package, made a little at a time, so that NEXUS goes on answering while a large record is exported, the
 * emergency halt above all. It is the record as it stands when the work begins: the history is sealed, and then read
 * through a connection of its own that sees nothing written afterwards. A record that is not kept in a file cannot be read
 * that way, and is made in one piece.
 */
export function buildEvidencePackageAsync(options: EvidenceOptions): Promise<EvidencePackage> {
  const work = making.then(async () => {
    const path = options.db.location();
    if (!path) return buildEvidencePackage(options);
    // What is not read through the snapshot is read now, in the same turn as the seal.
    const { projectId, assignmentId, executionService, providerSource } = options;
    // Nothing is sealed for a project that is not there, as nothing was before it was known to be.
    if (!new ProjectRegistry(options.db).getProject(projectId)) return buildEvidencePackage(options);
    let seal: Seal;
    try { const head = sealing(options)(); seal = () => head; }
    catch (e) { seal = () => { throw e; }; }
    const held: EvidenceOptions = { ...options };
    if (executionService) {
      const { host } = executionService;
      const records = host.records({ projectId }), evidence = host.evidence(projectId);
      held.executionService = { host: { root: host.root, records: () => records, evidence: () => evidence, readEvidence: (project, id) => host.readEvidence(project, id) } };
    }
    if (providerSource) {
      const found = providerSource.records(projectId, assignmentId);
      held.providerSource = { records: () => found };
    }
    const snapshot = new DatabaseSync(path, { readOnly: true });
    try {
      snapshot.exec("BEGIN");
      snapshot.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get(); // the first read fixes what the transaction sees
      await new Promise((resolve) => { setImmediate(resolve); });
      return await inSlices(building(held, snapshot, seal));
    } finally { snapshot.close(); }
  });
  making = work.catch(() => undefined);
  return work;
}

function* building(options: EvidenceOptions, db: Db, seal: Seal): Steps<EvidencePackage> {
  const { projectId, assignmentId, executionService } = options;
  const limits: PackageLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const shownZone = zone(options.timeZone);
  const generatedAt = (options.now ?? (() => new Date()))().toISOString();
  const missing: Missing[] = [];
  const truncations: Truncation[] = [];
  const excluded: string[] = [];
  const actors = new Actors();
  const record = yield* collect(db, projectId, assignmentId, actors, limits.maxItems, truncations);
  const providers = providerRecords(options, record, actors, limits.maxItems, missing, truncations);

  const redactor = new Redactor();
  for (const secret of options.secrets ?? []) redactor.register(secret);
  const roots: KnownRoot[] = [{ path: record.project.workspaceRoot, label: "<workspace>" }];
  if (executionService) roots.push({ path: executionService.host.root, label: "<execution-root>" });
  const names = [process.env.USERNAME, process.env.USER, basename(process.env.USERPROFILE ?? ""), basename(process.env.HOME ?? ""), ...(options.userNames ?? []), ...actors.ownerIds]
    .filter((n): n is string => typeof n === "string" && n.length >= 3 && !COMMON_NAMES.has(n.toLowerCase()));
  const scrub = (text: string): string => scrubNames(scrubPaths(redactor.text(text), roots), names);

  // Requirements, assignments and versions: what is not there is said, not filled in.
  if (record.requirements.length === 0) missing.push({ item: "requirements", reason: "no requirements have been frozen" });
  if (record.assignments.length === 0) missing.push({ item: "assignments", reason: "none has been created" });
  for (const a of record.assignments) {
    const need = (ok: boolean, item: string): void => { if (!ok) missing.push({ item: `${item} (${a.id})`, reason: `not recorded; the assignment is ${a.state}` }); };
    need(a.plan !== null, "architect plan");
    need(a.implementations.length > 0, "implementation");
    need(a.reviews.length > 0, "independent review");
    need(a.assessments.length > 0, "architect assessment");
    need(a.decisions.length > 0, "owner decisions");
  }

  const includeScreenshots = options.includeScreenshots === true;
  const { section, files, screenshotsLeftOut } = yield* collectExecution({
    source: executionService, projectId, assignmentId, runs: record.runs, limits, screenshots: includeScreenshots, clean: scrub, missing, truncations, excluded,
  });
  const pictured = files.filter((f) => f.name.endsWith(".png")).length;

  const runs = record.assignments.flatMap((a) => a.runs);
  const decisions = record.assignments.flatMap((a) => a.decisions);
  const simulatedRuns = runs.filter((r) => r.simulated).length;
  const syntheticDecisions = decisions.filter((d) => d.assurance === "synthetic").length;
  const statement = `SIMULATED content: ${simulatedRuns} of ${runs.length} agent runs were made by simulated agents (no AI model was called for them). ` +
    `SYNTHETIC approvals: ${syntheticDecisions} of ${decisions.length} recorded decisions come from a synthetic owner credential and are not proof of a person.` +
    (section.records.length > 0 ? " Files, tests, servers and browser sessions in the execution record did run on this computer, whatever drove them." : "");

  // What was read is under the seal. Made in one piece, it is sealed here: nothing in this process runs in between. Made a
  // little at a time, it was sealed before the reading began.
  let chain: ChainHead | null = null;
  let sealProblems: number | null = null;
  try {
    chain = seal();
    // Only how many: the rows may be another project's. tools/verify-package.ts names them.
    sealProblems = (yield* checkingRecord(db)).problemCount;
  } catch { missing.push({ item: "record chain", reason: "the record's history could not be sealed" }); }
  let key: SigningKey | null = null;
  if (options.keyDir !== undefined) {
    // The message of the failure may name a host path; it is not repeated.
    try { key = signingKey(options.keyDir); }
    catch { missing.push({ item: "signature", reason: "the signing key in NEXUS's data folder could not be used; the file was left as it is" }); }
  }
  const integrity = {
    chain, sealProblems, signingKeyFingerprint: key?.fingerprint ?? null,
    statement: (sealProblems ? `THE RECORD DOES NOT AGREE WITH ITS SEAL: ${sealProblems} problem(s), in this project or another. Something sealed was changed or removed. ` : "") +
      `${chain ? `RECORD CHAIN HEAD: ${chain.head} (${chain.entries} entries).` : "No record chain head: the history could not be sealed."} ` +
      `${key ? `SIGNING KEY: ${key.fingerprint}.` : "This package is NOT SIGNED."}`,
  };

  const rights = options.host ?? knownHostRights();
  const model: PackageModel = {
    schema: "nexus.evidence-package/1", generatedAt, timeZone: { recorded: "UTC", shownAlsoIn: shownZone },
    project: { id: record.project.id, name: record.project.name, createdAt: record.project.createdAt, limits: record.project.config },
    scope: { assignmentId: assignmentId ?? null },
    simulation: { simulatedRuns, totalRuns: runs.length, syntheticDecisions, totalDecisions: decisions.length, statement },
    requirements: record.requirements, assignments: record.assignments, securityEvents: record.securityEvents, holds: record.holds,
    execution: section, providers,
    host: { administratorRights: rights?.state ?? "unknown", integrity: rights?.integrity ?? null, nodeVersion: process.versions.node, statement: rightsSentence(rights) },
    screenshots: { included: includeScreenshots, inPackage: pictured, leftOut: screenshotsLeftOut, statement: screenshotStatement(pictured, screenshotsLeftOut) },
    knownLimitations: [...LIMITATIONS, ...(providers ? providerLimitations(providers.live) : []), ...(options.limitations ?? [])], integrity, missing, excluded, truncations,
  };

  // The one way out. Redaction comes before cutting, so that a cut can never leave half a secret unrecognised.
  let shortened = 0;
  const clean = (value: unknown, key: string): unknown => {
    if (typeof value === "string") {
      if (SECRET_KEY.test(key)) return REDACTED;
      const safe = scrub(value);
      if (safe.length <= limits.maxTextLength || DIGEST.test(safe)) return safe;
      shortened++;
      return `${safe.slice(0, limits.maxTextLength)} [truncated]`;
    }
    if (Array.isArray(value)) return value.map((x) => clean(x, key));
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, k)]));
    return value;
  };
  /** The same, a list element at a time down to the lists of each assignment. */
  function* cleaning(value: unknown, key: string, depth: number): Steps<unknown> {
    if (depth > 0 && Array.isArray(value)) {
      const list: unknown[] = [];
      for (const x of value) { list.push(yield* cleaning(x, key, depth - 1)); yield; }
      return list;
    }
    if (depth > 0 && isRecord(value)) {
      const of: Array<[string, unknown]> = [];
      for (const [k, v] of Object.entries(value)) of.push([k, yield* cleaning(v, k, depth - 1)]);
      return Object.fromEntries(of);
    }
    return clean(value, key);
  }
  const safe = (yield* cleaning(model, "", 4)) as PackageModel;
  if (shortened) safe.truncations.push({ what: "long text", detail: `${shortened} value(s) cut at ${limits.maxTextLength} characters` });
  safe.timeZone.shownAlsoIn = shownZone;

  const pictures = new Map(files.filter((f) => f.name.endsWith(".png")).map((f) => [f.name, f.data] as const));
  const report = Buffer.from(yield* renderReport(safe, pictures, limits.maxEmbeddedBytes), "utf8");
  yield;
  const json = Buffer.from(`${JSON.stringify(safe, null, 2)}\n`, "utf8");
  yield;
  const entries: ZipEntry[] = [{ name: "report.html", data: report }, { name: "evidence.json", data: json }, ...files];
  const manifest: EvidenceManifest = {
    schema: "nexus.evidence-manifest/2", generatedAt, projectId: safe.project.id, assignmentId: safe.scope.assignmentId, algorithm: "SHA-256", note: NOTE,
    record: { scheme: "nexus.record-chain/1", chain },
    signing: key ? { algorithm: "Ed25519", publicKey: key.publicKey, fingerprint: key.fingerprint } : null,
    files: entries.map((e) => ({ path: e.name, bytes: e.data.length, sha256: sha256(e.data) })),
  };
  yield;
  const manifestData = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const digest = sha256(manifestData);
  entries.push({ name: "manifest.json", data: manifestData }, { name: "manifest.sha256", data: Buffer.from(`${digest}  manifest.json\n`) });
  if (key) entries.push({ name: "manifest.sig", data: Buffer.from(`${key.sign(manifestData).toString("base64")}\n`) });

  yield;
  const stamp = generatedAt.replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const fileName = `nexus-evidence-${segment(projectId)}${assignmentId ? `-${segment(assignmentId)}` : ""}-${stamp}.zip`;
  return { fileName, bytes: yield* zipping(entries, new Date(generatedAt)), manifest: { ...manifest, digest } };
}
