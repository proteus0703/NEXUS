/**
 * The owner's side of a provider connection: checking it, approving exactly that configuration (asked, then confirmed),
 * taking the approval back, and saying why it is or is not ready. Everything is recorded, refusals included.
 *
 * A check starts the provider program without any tool it could use. Live connections can be neither checked nor approved:
 * an approval must not look like an activation.
 */
import { runtimeVerdict } from "../providers/runtime.ts";
import { chargeableConnection } from "../workspace/catalogue.ts";
import { AUTOMATIC, DEFAULT_EFFORT_SETTINGS } from "../effort/policy.ts";
import { connectionEffort } from "../effort/store.ts";
import { modelMatches, type Catalogue } from "../providers/catalogue.ts";
import { createHash, randomBytes } from "node:crypto";
import type { OwnerAuthenticator, Principal } from "../approvals.ts";
import { PROMPT_TOOL } from "./prompts.ts";
import { canonicalMode, nativeAsks, configurationDigest, connectionReadiness, nativeToolName, NATIVE_PERMISSION_MODES, type Connection, type ConnectionFacts, type Evidence, type ConnectionReadiness, UNTIL_REVOKED } from "../capabilities/connection.ts";
import { acknowledgementProblem, standardDisclosureDigest } from "../standard/disclosure.ts";
import { explainReadiness, type Explanation } from "../capabilities/explain.ts";
import { NexusError } from "../errors.ts";
import { liveRightsRefusal, type HostRights } from "../host/elevation.ts";
import type { Owner } from "../execution/types.ts";
import type { BackendReport } from "../isolation/types.ts";
import { toolDefinitions } from "../providers/gateway.ts";
import { admissionProblem, disclosureProblem, LiveAdmissions, type Admission } from "../providers/admission.ts";
import { notStarted } from "../providers/supervise.ts";
import type { BillingSource, ProviderAdapter, ProviderEvent, ToolPort } from "../providers/types.ts";
import type { CheckedFacts, ProviderStore } from "./store.ts";

const CHECK_MS = 30_000;
const CHECK_EVENTS = 100;
const CONFIRM_MS = 5 * 60_000;
/** The longest an approval can be given for. */
const APPROVAL_DAYS = 31;
const PENDING = 100;
/** The sign-in layer's name for this kind of action. */
const STEP_UP = "connection.change";
const SETTLE_STEP_UP = "cost.reconcile";

export interface ConnectionsOptions {
  store: ProviderStore;
  authenticator: OwnerAuthenticator;
  /** Makes the adapter that starts the provider program for one check. */
  adapter(owner: Owner, connection: Connection): ProviderAdapter;
  backends?(): readonly BackendReport[];
  now?: () => string;
  /** NEXUS's own rights (host/elevation.ts). Without it, or unless it says ordinary, no live program is started. */
  rights?: () => Promise<HostRights>;
  /** The provider list as it is now, with what was found on this computer. */
  catalogue?: () => Catalogue;
  /**
   * Tests only (NEXUS-15C, F2): every live adapter this is given is a controlled stand-in (a scripted launcher, a scripted HTTP interface), so a
   * synthetic owner may consent to a live connection here. Never set by a NEXUS that can start a vendor's program: there, only the signed-in
   * owner of operational mode can.
   */
  standInProviders?: boolean;
}
interface Pending { by: string; configuration: string; connectionId: string; expiresAt: string; until: number }

const hash = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

export class ProviderConnections {
  #o: ConnectionsOptions;
  #now: () => string;
  #pending = new Map<string, Pending>();
  /** The owner's live authorisations (NEXUS-14): in memory only, so that a restart takes every one of them back. */
  readonly admissions: LiveAdmissions;
  /** Runs in flight, each to be told if no approval of its configuration is left. */
  #watching = new Set<{ connectionId: string; configuration: string; stop(): void }>();

  constructor(options: ConnectionsOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.admissions = new LiveAdmissions(this.#now, typeof options.store.liveConsents === "function"
      ? { load: () => options.store.liveConsents(), save: (all) => options.store.saveLiveConsents(all), usable: (a) => this.#operational(a) } : undefined);
    for (const id of this.admissions.dropped) this.#note("restore-consent", id, null, "rejected", "DEMONSTRATION_CONSENT_NOT_RESTORED");
  }

  /**
   * Whether a consent kept from an earlier start was given by an owner who may authorise a real run (NEXUS-15C, F2). One that says how its owner
   * was known is judged by that. One kept by an earlier version says nothing: it is judged by the approval made in the same act, the newest of
   * exactly its connection and configuration that was not taken back. A stand-in owner's, or one with no such approval, is not restored.
   */
  #operational(a: Admission): boolean {
    if (this.#o.standInProviders === true) return true;
    if (a.assurance !== undefined) return a.assurance !== "synthetic";
    let made: Array<{ configuration: string; assurance: string; revoked: boolean }>;
    try { made = this.#o.store.approvals(a.connectionId); } catch { return false; }
    const with_ = made.filter((x) => x.configuration === a.configuration && !x.revoked).at(-1);
    return with_ !== undefined && with_.assurance !== "synthetic";
  }

  /** How many operations, runs and checks, are in flight on a connection now: each can be told to stop by taking the consent back. */
  inFlight(connectionId: string): number { return [...this.#watching].filter((w) => w.connectionId === connectionId).length; }

  facts(c: Connection): ConnectionFacts {
    const configuration = configurationDigest(c);
    const now = this.#now();
    return {
      ...this.#o.store.evidence(c.id, configuration),
      records: this.#o.store.selfCheck(),
      backends: this.#o.backends?.() ?? [],
      approval: this.#o.store.activeApproval(c.id, configuration, now),
      ...(c.transport === "live" ? { liveAdmission: this.admissions.current(c) !== null } : {}),
      now,
    };
  }

  /** Calls `stop` when the approval of exactly this configuration is taken back. Returns how to stop watching. */
  watch(c: Connection, stop: () => void): () => void {
    const entry = { connectionId: c.id, configuration: configurationDigest(c), stop };
    this.#watching.add(entry);
    return () => { this.#watching.delete(entry); };
  }

  readiness(c: Connection): ConnectionReadiness { return connectionReadiness(c, this.facts(c)); }
  explain(c: Connection): Explanation { return explainReadiness(c, this.facts(c)); }

  /** Why a live program must not be started now: NEXUS's rights are elevated or not known to be ordinary. null: they are ordinary. */
  async rightsProblem(): Promise<string | null> {
    try { return liveRightsRefusal(this.#o.rights === undefined ? undefined : await this.#o.rights()); }
    catch { return liveRightsRefusal({ state: "unknown", integrity: null, reason: "the check failed" }); }
  }

  /**
   * Runs the provider's handshake and records what it showed about exactly this configuration. A check stopped by `halted`
   * ends its program and records nothing: what it saw by then is not an answer.
   */
  async check(c: Connection, halted?: AbortSignal): Promise<CheckedFacts> {
    const live = "live provider execution is not authorised";
    const stopped = "the check was stopped by the emergency halt: nothing of it is recorded";
    if (halted?.aborted) throw new NexusError("HALTED", stopped);
    // As the isolation gate: a Standard Mode connection that carries an earlier disclosure is not checked, with a stand-in or live. Nothing is started,
    // no authorisation is used and no evidence is recorded for it.
    const stale = disclosureProblem(c);
    if (stale !== null) throw new NexusError("RISK_NOT_ACKNOWLEDGED", stale);
    // Not authorised is told first; then the rights, before an authorisation is used up: a refusal for rights costs the owner none.
    if (c.transport !== "synthetic") {
      const why = admissionProblem(c, this.admissions.current(c), this.#now());
      if (why !== null) throw new NexusError("LIVE_NOT_AUTHORISED", why);
      const r = await this.rightsProblem();
      if (r !== null) throw new NexusError("RIGHTS_REFUSED", r);
    }
    // A live check is a real run of the vendor's program: it needs the owner's own authorisation for this configuration, and uses one of its runs.
    if (c.transport !== "synthetic" && this.admissions.consume(c) === null) throw new NexusError("LIVE_NOT_AUTHORISED", admissionProblem(c, this.admissions.current(c), this.#now()) ?? live);
    const owner: Owner = { projectId: "connection-check", assignmentId: c.id, runId: `CHECK-${randomBytes(5).toString("hex")}`, role: "architect" };
    const adapter = this.#o.adapter(owner, c);
    if (adapter.transport !== c.transport) throw new NexusError("LIVE_NOT_AUTHORISED", live);
    if (adapter.id !== c.adapterId) throw new NexusError("ADAPTER_MISMATCH", "the adapter is not the one the connection names");

    const chargeable = chargeableConnection(c);
    const { maxTotalCostUsdEstimate: cap, maxCostUsdEstimate: each } = c.limits ?? {};
    if (adapter.reportsCost === false && (cap !== undefined || each !== undefined)) throw new NexusError("LIMIT_REACHED", "this provider program cannot report what it costs, so a cost limit cannot be held for it");
    /** What this check may cost: its own limit, or less where less is left of the connection's. */
    let ceiling = each;
    if (cap !== undefined) {
      const spent = this.#o.store.connectionUsage(c.id);
      // Nothing is awaited between this look and the hold.
      const left = Math.round((cap - spent.reportedCostUsd - this.#o.store.heldCost(c.id)) * 1e9) / 1e9;
      // A check that could be charged is not started on nothing; any other is stopped at the first report past what is left.
      if (chargeable && (spent.unknownCost || left <= 0)) throw new NexusError("LIMIT_REACHED", `the total cost limit of this connection (USD ${cap}) is reached, held, or cannot be told: nothing is started on it`);
      ceiling = Math.max(0, Math.min(each ?? left, left));
    }
    const limited = cap !== undefined || each !== undefined;
    this.#o.store.holdCheck(owner.runId, c.id, ceiling ?? 0, chargeable);

    let used = false;
    const tools: ToolPort = {
      definitions: () => toolDefinitions(c.tools),
      call: async () => { used = true; return { ok: false, content: "TOOL_NOT_ALLOWED: a connection check may not use a tool" }; },
    };
    const stop = new AbortController();
    const late = new Promise<"late">((resolve) => { stop.signal.addEventListener("abort", () => resolve("late"), { once: true }); });
    const timer = setTimeout(() => stop.abort("TIMEOUT"), CHECK_MS);
    const halt = (): void => stop.abort("HALTED");
    halted?.addEventListener("abort", halt, { once: true });
    // As a run: told at once when the consent or the approval of exactly this configuration is taken back, or the connection is changed (NEXUS-15C, F3).
    let withdrawn = false;
    const unwatch = this.watch(c, () => { withdrawn = true; stop.abort("WITHDRAWN"); });
    const prompt = JSON.stringify({ schema: "nexus.provider-task/1", role: "architect", step: "PROBE", ids: { projectId: owner.projectId, assignmentId: c.id, sessionId: owner.runId }, input: {}, requirements: [] });
    let run: ReturnType<ProviderAdapter["start"]>;
    try {
      // A check runs a fixed setting as configured. Under AUTO it is administrative work: the least the model takes (NEXUS-10).
      let effort = c.effort ?? null;
      if (effort === AUTOMATIC) {
        const decided = connectionEffort({ connection: c, task: { step: "CONNECTION_CHECK", texts: [], cycle: 0 }, role: "architect", settings: DEFAULT_EFFORT_SETTINGS, grant: null, ...(this.#o.catalogue ? { catalogue: this.#o.catalogue() } : {}) });
        if (decided.status === "refused") throw new NexusError("INVALID_INPUT", decided.rationale.join("; "));
        effort = decided.applied;
      }
      run = adapter.start({ runId: owner.runId, model: c.model, prompt, signal: stop.signal, ...(effort === null ? {} : { effort }) }, tools);
    } catch (e) {
      // Nothing was started, so nothing is held or owed.
      clearTimeout(timer);
      halted?.removeEventListener("abort", halt);
      this.#o.store.endCheck(owner.runId, { ran: false, complete: false });
      throw e;
    }

    let started: Extract<ProviderEvent, { type: "started" }> | undefined;
    let model = "";
    let billing: CheckedFacts["billing"];
    const foreign: string[] = [];
    const seen = c.transport === "live" ? "observed" as const : "synthetic" as const;
    let completed = false;
    let problem = "";
    let cost = 0;
    let costless = false;
    let reported = false;
    try {
      const events = run.events[Symbol.asyncIterator]();
      for (let count = 0; count < CHECK_EVENTS; count++) {
        const next = await Promise.race([late, events.next()]);
        if (next === "late") { problem = "it did not answer in time"; break; }
        if (next.done) break;
        const e = next.value;
        if (e.type === "started") { started = e; model = e.model; foreign.push(...e.foreign); billing = billingSeen(c, e.billing, e.basis?.billing); }
        else if (e.type === "model") model = e.model;
        else if (e.type === "billing") billing = billingSeen(c, e.billing, undefined);
        // As the supervisor of a run does (NEXUS-15C, F3): a source the owner did not approve ends the check there, before anything more is asked.
        if ((e.type === "started" || e.type === "billing") && (e.billing === "unknown" || !c.billingAllowed.includes(e.billing))) { problem = `the billing source is ${e.billing}, which is not allowed: it was stopped`; break; }
        if (e.type === "started" || e.type === "model" || e.type === "billing") continue;
        if (e.type === "foreign-tool") foreign.push(e.name);
        else if (e.type === "usage") {
          const said = typeof e.costUsdEstimate === "number" && Number.isFinite(e.costUsdEstimate) && e.costUsdEstimate >= 0 ? e.costUsdEstimate : null;
          this.#o.store.noteCheckUsage(owner.runId, said);
          costless ||= said === null;
          reported ||= said !== null;
          cost = Math.round((cost + (said ?? 0)) * 1e9) / 1e9;
          // Where this could be charged and a limit has to hold, a cost that is not said ends it: what is left is unknown.
          if (said === null && chargeable && limited) { problem = "it did not say what it cost, so the cost limit cannot be held: it was stopped"; break; }
          if (ceiling !== undefined && cost > ceiling) { problem = `it reported a cost of USD ${cost}, more than the USD ${ceiling} this check could use: it was stopped`; break; }
        }
        else if (e.type === "tool-use") used = true;
        else if (e.type === "completed") completed = true;
        else if (e.type === "failed" || e.type === "invalid") problem ||= e.reason;
      }
    } catch (e) {
      problem ||= run.ran?.() === false ? notStarted(e) : "its output could not be read";
    } finally {
      clearTimeout(timer);
      unwatch();
      halted?.removeEventListener("abort", halt);
      stop.abort("the check is over");
      try { await run.cancel(); }
      finally {
        // A check that started a program may have cost something, however it ended: it counts toward the limits.
        this.#o.store.endCheck(owner.runId, { ran: run.ran?.() !== false, complete: completed && !problem && !costless });
      }
    }
    if (halted?.aborted) throw new NexusError("HALTED", stopped);
    if (withdrawn) throw new NexusError("NOT_APPROVED", "the check was stopped because your consent to this connection was taken back or the connection was changed: nothing of it is recorded");
    if (chargeable && limited && !reported) problem ||= "it did not say what it cost, so the cost limit cannot be shown to hold";

    const facts = started && completed && !problem && billing
      ? this.#found(c, started, model, billing, foreign, used)
      : failedCheck(c, problem || "it did not finish the handshake");
    this.#o.store.addEvidence(c.id, configurationDigest(c), facts);
    return facts;
  }

  #found(c: Connection, started: Extract<ProviderEvent, { type: "started" }>, model: string, billing: NonNullable<CheckedFacts["billing"]>, foreign: string[], used: boolean): CheckedFacts {
    // A connection that asks is given NEXUS's approval tool, which a check refuses everything through.
    const extra = started.tools.filter((t) => !c.tools.some((n) => n === t) && !(nativeAsks(c) && t === PROMPT_TOOL));
    // Standard Mode: the provider's own tools the owner approved are expected; any other is still a failure.
    const seen = c.transport === "live" ? "observed" as const : "synthetic" as const;
    const approved = new Set(c.execution === "native" ? (c.nativeTools ?? []).map(nativeToolName) : []);
    const unlisted = foreign.filter((t) => !approved.has(nativeToolName(t)));
    const planned = canonicalMode(c.permissionMode ?? "");
    const reported = started.permissionMode === undefined ? undefined : canonicalMode(started.permissionMode);
    const odd = c.execution === "native" ? [] : [...(started.context ?? []), ...(started.permissionMode !== undefined && started.permissionMode !== "dontAsk" ? [`permission-mode:${started.permissionMode}`] : [])];
    const version = runtimeVerdict(c.runtime, started.runtime);
    const wrong = [
      ...(c.execution === "native" && (reported === undefined || !NATIVE_PERMISSION_MODES.includes(reported) || reported !== planned) ? [`${started.basis?.permissionMode === "configured" ? "it was launched in" : "it reported"} the permission mode ${started.permissionMode ?? "none"}, not the approved ${c.permissionMode ?? "none"}`] : []),
      ...(odd.length ? [`it has settings NEXUS does not mediate: ${odd.join(", ")}`] : []),
      ...(unlisted.length ? [`it has tools ${c.execution === "native" ? "the owner did not approve" : "NEXUS does not mediate"}: ${unlisted.join(", ")}`] : []),
      ...(extra.length ? [`it lists tools the connection does not allow: ${extra.join(", ")}`] : []),
      ...(used ? ["it asked for a tool during a check"] : []),
      ...(version.ok ? [] : [version.why]),
    ];
    // What each fact rests on (NEXUS-15C, F5, F6): the program's own report in the run, or what NEXUS set or found out beforehand.
    const how = started.basis ?? {};
    const modelBasis = how.model ?? seen;
    const authentication: Evidence = c.transport !== "live" ? { result: "passed", basis: "synthetic", detail: "the stand-in has no sign-in: nothing was authenticated" }
      : c.adapterId === "ollama" ? (billing.source === "local"
        ? { result: "passed", basis: "configured", detail: "a model on this computer needs no sign-in: none was made and none was checked" }
        : { result: "passed", basis: "unreported", detail: "the model is served from elsewhere; how Ollama is signed in for it is not visible to NEXUS" })
      : how.billing === "detected" ? { result: "passed", basis: "detected", detail: "the vendor's own program said how it is signed in when NEXUS asked it before the run; NEXUS never saw the sign-in" }
      : { result: "passed", basis: "observed", detail: "the vendor's own program ran signed in by the owner and reported how it was paid for; NEXUS never saw the sign-in" };
    const toolsSaid = wrong.join("; ") || (how.tools === "unreported" ? "the program reports no list of its tools: each thing it does is judged as it does it"
      : c.execution === "native" ? "it has NEXUS's tools and only the provider tools the owner approved" : how.tools === "configured" ? "it was offered NEXUS's tools and has none of its own" : "it saw NEXUS's tools and no other");
    return {
      authentication,
      // The same test a run is held to: a vendor's alias stands for the current model of its family.
      model: { result: modelMatches(c.model, model) ? "passed" : "failed", basis: modelBasis, model,
        detail: modelBasis === "configured" ? `NEXUS asked for ${model || "no model"}; the program does not say which model answered` : modelBasis === "detected" ? `the provider listed ${model || "no model"} when asked` : `the program reported ${model || "no model"}` },
      toolMediation: { result: wrong.length ? "failed" : "passed", basis: wrong.length ? seen : how.tools ?? seen, detail: toolsSaid },
      billing,
    };
  }

  /**
   * `acknowledgement` is the owner's own act for a Standard Mode connection (NEXUS-13): the current disclosure's digest and the
   * sentence typed exactly. Without it no approval is asked for, and the refusal is recorded. Other connections need none.
   */
  requestApproval(credential: unknown, c: Connection, expiresAt: string, acknowledgement?: unknown): { token: string; configuration: string } {
    const owner = this.#owner(credential, "request-approval", c.id);
    // A live connection is approved like any other; running it is a separate authorisation (authoriseLive), which an approval is not.
    if (c.transport !== "synthetic" && c.execution !== "native") this.#refuse("request-approval", c.id, owner, "LIVE_NOT_AUTHORISED", "only a Standard Mode connection can be approved for the vendor's program");
    if (c.execution === "native") {
      const problem = acknowledgementProblem(acknowledgement);
      if (problem !== null) this.#refuse("acknowledge-standard-risks", c.id, owner, "RISK_NOT_ACKNOWLEDGED", problem);
      if (c.riskDisclosure !== standardDisclosureDigest()) this.#refuse("acknowledge-standard-risks", c.id, owner, "RISK_NOT_ACKNOWLEDGED", "this connection was made against an earlier disclosure: save it again, then acknowledge");
      this.#note("acknowledge-standard-risks", c.id, owner, "accepted", standardDisclosureDigest().slice(7, 19));
    }
    const now = Date.parse(this.#now());
    const until = Date.parse(expiresAt);
    if (!(until > now && until <= now + APPROVAL_DAYS * 86_400_000)) this.#refuse("request-approval", c.id, owner, "INVALID_INPUT", `an approval ends within ${APPROVAL_DAYS} days`);
    for (const [key, p] of this.#pending) if (p.until <= now || this.#pending.size >= PENDING) this.#pending.delete(key);
    const token = randomBytes(32).toString("base64url");
    const configuration = configurationDigest(c);
    this.#pending.set(hash(token), { by: owner.id, configuration, connectionId: c.id, expiresAt: new Date(until).toISOString(), until: now + CONFIRM_MS });
    this.#note("request-approval", c.id, owner, "accepted", "");
    return { token, configuration };
  }

  confirmApproval(credential: unknown, c: Connection, token: string): { approvalId: string } {
    const owner = this.#owner(credential, "confirm-approval", c.id);
    // Approving widens what can happen, so the owner gives the password again for it, as for any change of a connection.
    // Only the synthetic test owner, which has no password and is recorded as synthetic, does without.
    const fresh = (owner as Principal & { stepUp?: string | null }).stepUp;
    if (owner.assurance !== "synthetic" && fresh !== STEP_UP) this.#refuse("confirm-approval", c.id, owner, "STEP_UP_REQUIRED", "approving a connection needs the password again");
    const key = hash(String(token));
    const asked = this.#pending.get(key);
    if (!asked || asked.by !== owner.id || asked.connectionId !== c.id || asked.configuration !== configurationDigest(c) || asked.until <= Date.parse(this.#now())) {
      this.#refuse("confirm-approval", c.id, owner, "CONFIRMATION_INVALID", "there is nothing to confirm with this token for this configuration");
    }
    this.#pending.delete(key);
    const approvalId = `APR-${randomBytes(5).toString("hex")}`;
    this.#o.store.addApproval({ id: approvalId, connectionId: c.id, configuration: asked!.configuration, connection: c, by: owner.id, assurance: owner.assurance, expiresAt: asked!.expiresAt });
    this.#note("confirm-approval", c.id, owner, "accepted", "");
    return { approvalId };
  }

  /**
   * The owner's own authorisation of a live run of exactly this configuration of a native connection that holds an approval: for 1 to 3 runs
   * within 24 hours, held in memory only. It takes the password again, as an approval does, and it is recorded. It is not an approval.
   */
  authoriseLive(credential: unknown, c: Connection, runs: unknown, hours: unknown): Admission {
    const owner = this.#owner(credential, "authorise-live", c.id);
    const fresh = (owner as Principal & { stepUp?: string | null }).stepUp;
    if (owner.assurance !== "synthetic" && fresh !== STEP_UP) this.#refuse("authorise-live", c.id, owner, "STEP_UP_REQUIRED", "authorising a live run needs the password again");
    if (c.transport !== "live") this.#refuse("authorise-live", c.id, owner, "INVALID_INPUT", "only a live connection needs this");
    if (owner.assurance === "synthetic" && this.#o.standInProviders !== true) this.#refuse("authorise-live", c.id, owner, "LIVE_NOT_AUTHORISED", DEMONSTRATION_OWNER);
    // Before the approval is looked at: an approval of a configuration that carries an earlier disclosure is still on record, and is not an
    // acknowledgement of the current one.
    const stale = disclosureProblem(c);
    if (stale !== null) this.#refuse("authorise-live", c.id, owner, "RISK_NOT_ACKNOWLEDGED", stale);
    const configuration = configurationDigest(c);
    if (!this.#o.store.activeApproval(c.id, configuration, this.#now())) this.#refuse("authorise-live", c.id, owner, "NOT_APPROVED", "approve exactly this configuration first");
    if (typeof hours !== "number" || !Number.isFinite(hours) || hours <= 0) this.#refuse("authorise-live", c.id, owner, "INVALID_INPUT", "say for how many hours");
    try {
      const a = this.admissions.grant(c, runs as number, new Date(Date.parse(this.#now()) + hours * 3_600_000).toISOString(), owner.id, owner.assurance);
      this.#note("authorise-live", c.id, owner, "accepted", `${a.runsLeft} run(s) until ${a.expiresAt}`);
      return a;
    } catch (e) {
      if (e instanceof RangeError) this.#refuse("authorise-live", c.id, owner, "LIVE_NOT_AUTHORISED", e.message);
      throw e;
    }
  }

  /**
   * The owner's consent, in one act (NEXUS-15, owner decision 5): for a Standard Mode connection the typed acceptance of the current disclosure,
   * the approval of exactly this configuration, and, for a live one, how many runs it may make until when. It is kept across restarts, it is
   * recorded, and the owner can take it back at any time (withdraw). What a run may cost is the connection's own limit, which is part of what is
   * consented to. Nothing is started by it.
   */
  consent(credential: unknown, c: Connection, input: { acknowledgement?: unknown; runs?: unknown; days?: unknown }): { approvalId: string; runsLeft: number | null; expiresAt: string } {
    // No end and no number of runs unless one is asked for: a consent holds until it is taken back or the connection changes.
    const owner = this.#owner(credential, "consent", c.id);
    const fresh = (owner as Principal & { stepUp?: string | null }).stepUp;
    if (owner.assurance !== "synthetic" && fresh !== STEP_UP) this.#refuse("consent", c.id, owner, "STEP_UP_REQUIRED", "consenting to a connection needs you to be signed in");
    // Demonstration authorisation is not operational authorisation (NEXUS-15C, F2): a stand-in owner consents to stand-ins only.
    if (c.transport !== "synthetic" && owner.assurance === "synthetic" && this.#o.standInProviders !== true) this.#refuse("consent", c.id, owner, "LIVE_NOT_AUTHORISED", DEMONSTRATION_OWNER);
    // A live connection is the vendor's own program (Standard Mode), or a model that has only NEXUS's tools and runs no programs.
    if (c.transport !== "synthetic" && c.execution !== "native" && c.programs !== "none") this.#refuse("consent", c.id, owner, "LIVE_NOT_AUTHORISED", "only a connection that runs the provider's own program, or one that runs no programs, can be consented to");
    if (c.execution === "native") {
      const problem = acknowledgementProblem(input.acknowledgement);
      if (problem !== null) this.#refuse("acknowledge-standard-risks", c.id, owner, "RISK_NOT_ACKNOWLEDGED", problem);
      const stale = disclosureProblem(c);
      if (stale !== null) this.#refuse("acknowledge-standard-risks", c.id, owner, "RISK_NOT_ACKNOWLEDGED", stale);
      this.#note("acknowledge-standard-risks", c.id, owner, "accepted", standardDisclosureDigest().slice(7, 19));
    }
    const days = input.days;
    if (days !== undefined && (typeof days !== "number" || !Number.isFinite(days) || days <= 0 || days > APPROVAL_DAYS)) this.#refuse("consent", c.id, owner, "INVALID_INPUT", `a consent with an end is for up to ${APPROVAL_DAYS} days`);
    const expiresAt = days === undefined ? UNTIL_REVOKED : new Date(Date.parse(this.#now()) + (days as number) * 86_400_000).toISOString();
    let runsLeft: number | null = null;
    if (c.transport === "live") {
      try { runsLeft = this.admissions.grant(c, input.runs === undefined ? null : input.runs as number, expiresAt, owner.id, owner.assurance).runsLeft; }
      catch (e) { if (e instanceof RangeError) this.#refuse("consent", c.id, owner, "INVALID_INPUT", e.message); throw e; }
    }
    const approvalId = `APR-${randomBytes(5).toString("hex")}`;
    try { this.#o.store.addApproval({ id: approvalId, connectionId: c.id, configuration: configurationDigest(c), connection: c, by: owner.id, assurance: owner.assurance, expiresAt }); }
    catch (e) { this.admissions.revoke(c.id); throw e; }
    this.#note("consent", c.id, owner, "accepted", `${runsLeft === null ? "" : `${runsLeft} run(s) `}${expiresAt === UNTIL_REVOKED ? "until taken back" : `until ${expiresAt}`}`);
    return { approvalId, runsLeft, expiresAt };
  }

  /** The owner takes the consent back: every approval of the connection, and what was left of its runs. It only stops things, so it asks for no password; runs in flight on it are stopped. */
  withdraw(credential: unknown, c: Connection, ending?: () => void): { stopped: number } {
    const owner = this.#owner(credential, "withdraw-consent", c.id);
    // What was asked to run on this consent is ended first: stopping in between leaves less able to run, never more.
    ending?.();
    this.#o.store.atomically(() => { for (const a of this.#o.store.approvals(c.id).filter((x) => !x.revoked)) this.#o.store.revoke(a.id, owner.id, "the owner took the consent back"); });
    this.admissions.revoke(c.id);
    // Every operation in flight on the connection, a run or a check, is told to stop. How many were told is said; that each has ended is not claimed here.
    const told = [...this.#watching].filter((w) => w.connectionId === c.id);
    this.#note("withdraw-consent", c.id, owner, "accepted", `${told.length} in flight told to stop`);
    for (const w of told) w.stop();
    return { stopped: told.length };
  }

  /**
   * What the start of a real run showed about exactly this configuration (NEXUS-15, owner decision 5): the same facts a separate check records,
   * taken from the run the owner asked for, so that no extra call is made only to check. Called once the start report has passed every test.
   */
  observed(c: Connection, started: Extract<ProviderEvent, { type: "started" }>): void {
    const basis = c.transport === "live" ? "observed" as const : "synthetic" as const;
    void basis;
    const billing = billingSeen(c, started.billing, started.basis?.billing);
    this.#o.store.addEvidence(c.id, configurationDigest(c), this.#found(c, started, started.model, billing, [...started.foreign], false));
  }

  /**
   * The owner saves or removes a connection of theirs. As confirming an approval, it takes the password again. Every
   * approval of the connection is taken back, so that nothing approved before comes to hold for what it now is, and runs
   * in flight on it are stopped.
   */
  change(credential: unknown, action: "save-connection" | "remove-connection", connectionId: string, apply: (by: string) => void, then?: () => void): void {
    const owner = this.#owner(credential, action, connectionId);
    const fresh = (owner as Principal & { stepUp?: string | null }).stepUp;
    if (owner.assurance !== "synthetic" && fresh !== STEP_UP) this.#refuse(action, connectionId, owner, "STEP_UP_REQUIRED", "changing a connection needs the password again");
    const held = this.#o.store.approvals(connectionId).filter((a) => !a.revoked);
    for (const w of [...this.#watching]) if (w.connectionId === connectionId) w.stop();
    // The consent taken back and the change are kept together or not at all.
    this.#o.store.atomically(() => {
      for (const a of held) this.#o.store.revoke(a.id, owner.id, action === "save-connection" ? "the connection was changed" : "the connection was removed");
      apply(owner.id);
    });
    // What is kept elsewhere is written only once the consent is known to be gone.
    then?.();
    this.#note(action, connectionId, owner, "accepted", "");
  }

  /**
   * The owner settles what a run or check cost that was never reported in full, with the password given for this. It takes
   * no limit away and rewrites no record: the amount is added to what counts against every limit that covered it.
   */
  reconcile(credential: unknown, entry: { kind: "run" | "check"; ref: string; additionalUsd: number; evidence: string; reason: string }): void {
    const connectionId = [...this.#o.store.unknownCosts(), ...this.#o.store.settledCosts()].find((u) => u.kind === entry.kind && u.ref === entry.ref)?.connectionId ?? "";
    const owner = this.#owner(credential, "reconcile-cost", connectionId);
    const fresh = (owner as Principal & { stepUp?: string | null }).stepUp;
    if (owner.assurance !== "synthetic" && fresh !== SETTLE_STEP_UP) this.#refuse("reconcile-cost", connectionId, owner, "STEP_UP_REQUIRED", "settling a cost needs the password again");
    this.#o.store.reconcile({ ...entry, by: owner.id, assurance: owner.assurance });
    this.#note("reconcile-cost", connectionId, owner, "accepted", "");
  }

  revoke(credential: unknown, c: Connection, approvalId: string, reason: string, ending?: () => void): void {
    const owner = this.#owner(credential, "revoke-approval", c.id);
    if (!this.#o.store.approvals(c.id).some((a) => a.id === approvalId)) this.#refuse("revoke-approval", c.id, owner, "INVALID_INPUT", "this connection has no such approval");
    ending?.();
    this.#o.store.revoke(approvalId, owner.id, reason);
    this.admissions.revoke(c.id);
    this.#note("revoke-approval", c.id, owner, "accepted", "");
    const now = this.#now();
    for (const w of [...this.#watching]) if (w.connectionId === c.id && !this.#o.store.activeApproval(w.connectionId, w.configuration, now)) w.stop();
  }

  /** Whoever answers a provider's prompt is the authenticated owner, or it is refused and recorded as every other owner act is. */
  answering(credential: unknown, connectionId: string): Principal { return this.#owner(credential, "answer-prompt", connectionId); }
  /** The same for another act of the owner's that NEXUS carries out outside a connection; `about` names what it concerns. */
  authorising(credential: unknown, action: string, about: string): Principal { return this.#owner(credential, action, about); }

  #owner(credential: unknown, action: string, connectionId: string): Principal {
    let p: Principal | null = null;
    try { p = this.#o.authenticator.authenticate(credential); } catch { p = null; }
    if (!p) this.#refuse(action, connectionId, null, "UNAUTHENTICATED", `${action} requires an authenticated owner`);
    if (p!.kind !== "owner" || p!.assurance === "launcher-key") this.#refuse(action, connectionId, p, "PRINCIPAL_NOT_PERMITTED", `${action} requires an authenticated owner`);
    return p!;
  }

  #note(action: string, connectionId: string, principal: Principal | null, outcome: "accepted" | "rejected", code: string): void {
    this.#o.store.noteDecision({ action, connectionId, outcome, code, principal: principal ? { kind: principal.kind, id: principal.id } : null });
  }

  #refuse(action: string, connectionId: string, principal: Principal | null, code: string, message: string): never {
    this.#note(action, connectionId, principal, "rejected", code);
    throw new NexusError(code, message);
  }
}

const DEMONSTRATION_OWNER = "a demonstration owner cannot give consent for a real provider: nothing a stand-in owner approves authorises a real run. Start NEXUS in operational mode (npm run start:providers) and sign in as the owner";
/** What a start report says of what pays, with what that rests on: the program's own report, or NEXUS's question to the provider before the run. */
function billingSeen(c: Connection, source: BillingSource, basis: "configured" | "detected" | "unreported" | undefined): NonNullable<CheckedFacts["billing"]> {
  const seen = c.transport === "live" ? "observed" as const : "synthetic" as const;
  return { result: "passed", basis: basis ?? seen, detail: basis === "detected" ? `the provider said ${source} when NEXUS asked it before the run` : `the program reported ${source}`, source };
}

function failedCheck(c: Connection, why: string): CheckedFacts {
  const failed = { result: "failed" as const, basis: "synthetic" as const, detail: `the check did not complete: ${why.slice(0, 200)}` };
  return { authentication: failed, model: { ...failed, model: c.model }, toolMediation: failed, billing: { ...failed, source: "unknown" } };
}
