/**
 * One browser of one run. Every target (tab, popup, frame, worker) is attached paused, set up, and only then allowed to
 * run. A target that cannot be set up, and every shared or service worker, stays paused.
 */
import type { CreateTargetResult, EvaluateResult, NavigateResult, ScreenshotResult, SessionEvent, TargetsResult, VersionResult } from "./protocol.ts";
import { NexusError } from "../errors.ts";
import type { ProcessHandle } from "../execution/process.ts";
import type { BrowserLaunchOptions, BrowserSession, ConsoleEntry, EvidenceItem, EvidenceKind, NetworkEntry, Owner, TabInfo } from "../execution/types.ts";
import { CdpConnection, type CdpEvent } from "./cdp.ts";
import { writeEvidence } from "./evidence.ts";
import * as input from "./input.ts";
import { clip, type Logs } from "./logs.ts";
import { FETCH_PATTERNS, Interceptor } from "./network.ts";
import { runAll } from "../cleanup.ts";
import { removeProfile, type Places } from "./profile.ts";
import { originAllowed, REMOVE_PEER_CONNECTIONS } from "./policy.ts";
import { SANDBOX_PAGE, sandboxReportProblem } from "./sandbox-report.ts";

const MAX_TABS = 16;
/** How long the sandbox report is waited for, within the time a start has. */
const QUALIFY_MS = 10_000;
/** Kept free for the record written beside a screenshot: its address and title are each cut to 2000 characters. */
const RECORD_ROOM = 32 * 1024;
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

export interface SessionParts {
  /** Default time limit of navigation and waiting. */
  timeoutMs: number;
  /** Shared with the gate, which writes what it refused into the network log. */
  logs: Logs;
  /** Ends what served this browser; runs once, after the browser process is gone and before its profile is removed. */
  release: () => Promise<void>;
  kind: "managed" | "installed" | "explicit" | "none";
  /** The fingerprint of the candidate under view, asked for at each screenshot. */
  candidate?: () => string | Promise<string>;
  /** All the evidence this session may write. */
  maxEvidenceBytes: number;
  /** What the browser's job holds it to, and which of that it reached, in words; for a browser that runs in one. */
  caps?: { memoryMb: number; cpuPercent: number; processes: number };
  capReached?: () => string | null;
}

/** What one browser session used. NEXUS counts what passes through it; it does not measure the browser's memory or processor time. */
export interface BrowserUsage {
  owner: Owner;
  pid: number;
  headless: boolean;
  startedAt: string;
  endedAt: string | null;
  /** null while it runs. "cancelled": the run's signal ended it and nothing had closed it. "crashed": it ended on its own. */
  ended: "closed" | "cancelled" | "crashed" | null;
  exitCode: number | null;
  screenshots: number;
  evidenceBytes: number;
  /** The most open at once. */
  tabs: number;
  requests: number;
  refused: number;
  /** Log entries dropped to keep memory bounded. */
  dropped: { console: number; network: number };
}

export class ChromeSession implements BrowserSession {
  version = "";
  readonly caps: BrowserSession["caps"];
  #cdp: CdpConnection;
  #handle: ProcessHandle;
  /** The browser's own process id: the handle's, unless it runs in a job, whose host the handle's is. */
  #pid: number;
  #places: Places;
  #opts: BrowserLaunchOptions;
  #timeoutMs: number;
  #logs: Logs;
  #parts: SessionParts;
  /** The record of how each screenshot was taken, by the screenshot's id. */
  #records = new Map<string, EvidenceItem>();
  #release: () => Promise<void>;
  /** While the browser's sandbox report is read, its own tab is not one of the session's. */
  #qualifying = false;
  /** Set when the browser ended and NEXUS had not asked it to. */
  #failure: string | null = null;
  /** Resolves only if the browser ends without having been closed or cancelled: it died. */
  readonly crashed: Promise<string>;
  #interceptor: Interceptor;
  /** Page targets in the order they appeared: target id to debugging session id. */
  #tabs = new Map<string, string>();
  #targets = new Map<string, { targetId: string; type: string }>();
  #loaded = new Set<string>();
  /** Loaders each tab's main frame has moved to, oldest first. */
  #committed = new Map<string, string[]>();
  #active = "";
  #viewport: { width: number; height: number } | null = null;
  #closed = false;
  #dead = false;
  #cleanup: Promise<void> | null = null;
  #end: Pick<BrowserUsage, "ended" | "endedAt" | "exitCode"> = { ended: null, endedAt: null, exitCode: null };
  #screenshots = 0;
  #evidenceBytes = 0;
  #peakTabs = 0;
  /** Resolves once the processes are gone and the profile has been dealt with. */
  #disposed: Promise<void>;
  #cleared: () => void = () => undefined;

  private constructor(handle: ProcessHandle, places: Places, opts: BrowserLaunchOptions, parts: SessionParts) {
    this.#handle = handle;
    this.#pid = handle.pid;
    this.#places = places;
    this.#opts = opts;
    this.#timeoutMs = parts.timeoutMs;
    this.#logs = parts.logs;
    this.#parts = parts;
    this.#release = parts.release;
    this.caps = parts.caps;
    this.#disposed = new Promise((resolve) => { this.#cleared = resolve; });
    this.#cdp = new CdpConnection(handle.toChild!, handle.fromChild!, () => void handle.terminate("the debugging connection ended").catch(() => undefined));
    this.#interceptor = new Interceptor(this.#cdp, this.#logs, opts.allowedOrigins);
    this.#cdp.onEvent((event) => this.#event(event));
    // A browser that ends on its own (abort, crash) leaves nothing behind either.
    let died: (why: string) => void = () => undefined;
    this.crashed = new Promise((resolve) => { died = resolve; });
    void handle.done.then((result) => {
      this.#dead = true;
      const ended = this.#closed ? "closed" : this.#opts.signal?.aborted ? "cancelled" : "crashed";
      this.#end = { ended, endedAt: new Date().toISOString(), exitCode: result.exitCode };
      if (ended === "crashed") {
        const cap = this.#parts.capReached?.();
        this.#failure = `the browser ended unexpectedly (exit code ${result.exitCode ?? "none"}${result.reason ? `, ${result.reason}` : ""})${cap ? `; it reached ${cap}` : ""}`;
        this.#logs.notice("error", this.#failure);
        died(this.#failure);
      }
      this.#cdp.fail(this.#ended());
      return this.#dispose();
    }).catch(() => undefined);
  }

  static async open(handle: ProcessHandle, places: Places, opts: BrowserLaunchOptions, parts: SessionParts): Promise<ChromeSession> {
    const session = new ChromeSession(handle, places, opts, parts);
    // One time limit for the whole start, not one for each thing that is asked.
    const deadline = Date.now() + parts.timeoutMs;
    const left = (): number => Math.max(1, deadline - Date.now());
    const ask = <T = unknown>(method: string, params: Record<string, unknown> = {}) => session.#cdp.send<T>(method, params, undefined, left());
    session.version = (await ask<VersionResult>("Browser.getVersion")).product;
    session.#pid = handle.workerPid(); // it has answered, so a job host has said which process it is
    await ask("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
    // Granting nothing refuses every permission that is asked for.
    await ask("Browser.grantPermissions", { permissions: [] });
    // Before anything can be asked of this browser, and so before it is given any address of a project.
    if (process.platform === "win32") await session.#qualify(left);
    await ask("Target.setAutoAttach", AUTO_ATTACH);
    await session.#until(() => session.#active !== "", left(), "the first tab did not appear");
    return session;
  }

  /**
   * Refuses a browser that does not report itself sandboxed. A report that cannot be read, or does not come, is a
   * refusal too. It is looked at once, at the start: a browser that gives up its sandbox later is not seen.
   */
  async #qualify(left: () => number): Promise<void> {
    const ask = <T = unknown>(method: string, params: Record<string, unknown>, sessionId?: string) => this.#cdp.send<T>(method, params, sessionId, left());
    let problem: string | null | undefined;
    this.#qualifying = true;
    try {
      const { targetId } = await ask<CreateTargetResult>("Target.createTarget", { url: SANDBOX_PAGE });
      const { sessionId } = await ask<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      // Half of what is left at most: what follows the wait has to be answered within the start's limit too.
      for (const until = Date.now() + Math.min(left() / 2, QUALIFY_MS); ;) {
        const read = await ask<EvaluateResult>("Runtime.evaluate", { expression: "document.body?.innerText ?? ''", returnByValue: true }, sessionId);
        problem = sandboxReportProblem(String(read.result?.value ?? ""));
        if (problem !== undefined || Date.now() >= until) break;
        await new Promise((resolve) => { setTimeout(resolve, 100); });
      }
      await ask("Target.closeTarget", { targetId });
      while ((await ask<TargetsResult>("Target.getTargets", {})).targetInfos.some((t) => t.targetId === targetId)) {
        await new Promise((resolve) => { setTimeout(resolve, 50); });
      }
    } catch (e) {
      throw new NexusError("BROWSER_FAILED", `the browser is not used: whether its sandbox stands could not be read (${(e as Error).message})`);
    } finally { this.#qualifying = false; }
    if (problem !== null) {
      throw new NexusError("BROWSER_FAILED", `the browser is not used: ${problem ?? "its sandbox report did not name its network service"}. See "Qualifying the browser" in the installation guide`);
    }
  }

  // ---- targets and events

  #event(event: CdpEvent): void {
    const { method, sessionId } = event;
    const params = event.params as unknown as SessionEvent;
    if (method === "Fetch.requestPaused") {
      void this.#interceptor.paused(event).catch(() => undefined); // the target went away
    } else if (method === "Target.attachedToTarget") {
      if (this.#qualifying) return;
      void this.#attached(params.sessionId, params.targetInfo).catch((e) => this.#logs.notice("error", `a new ${params.targetInfo.type} could not be set up and was not run: ${(e as Error).message}`));
    } else if (method === "Target.detachedFromTarget") {
      this.#detached(params.sessionId);
    } else if (method === "Network.webSocketCreated") {
      // Refused sockets never get this far (the content policy stops them in the page); these are the open ones.
      this.#logs.request("GET", params.url, false);
    } else if (method === "Page.lifecycleEvent" && params.name === "load") {
      this.#loaded.add(`${sessionId}:${params.loaderId}`);
      if (this.#loaded.size > 200) this.#loaded.delete(this.#loaded.values().next().value!);
    } else if (method === "Page.frameNavigated" && !params.frame.parentId) {
      const history = this.#committed.get(sessionId!) ?? [];
      this.#committed.set(sessionId!, [...history.slice(-20), params.frame.loaderId]);
    } else if (method === "Page.javascriptDialogOpening") {
      // Leaving a page is allowed; every question a page asks is answered "no".
      const accept = params.type === "beforeunload";
      this.#logs.notice("warning", `${params.type} dialog ${accept ? "accepted" : "dismissed"}: ${params.message}`);
      void this.#cdp.send("Page.handleJavaScriptDialog", { accept }, sessionId).catch(() => undefined);
    } else if (method === "Page.fileChooserOpened") {
      this.#logs.notice("warning", "a file chooser was requested and refused");
    } else if (method === "Browser.downloadWillBegin") {
      this.#logs.notice("warning", `download denied: ${params.url}`);
    } else {
      this.#logs.event(method, event.params);
    }
  }

  async #attached(sessionId: string, info: { targetId: string; type: string }): Promise<void> {
    const { targetId, type } = info;
    this.#targets.set(sessionId, { targetId, type });
    // These run apart from any page, so a page's interception and policy would not hold for them: they are not run.
    if (type === "service_worker" || type === "shared_worker") {
      this.#logs.notice("warning", `a ${type.replace("_", " ")} was requested and is not run`);
      return;
    }
    const send = (method: string, params: Record<string, unknown> = {}) => this.#cdp.send(method, params, sessionId);
    const optional = (method: string, params: Record<string, unknown> = {}) => send(method, params).catch(() => undefined);
    const frame = type === "page" || type === "iframe";
    const setup: Array<Promise<unknown>> = [];
    if (frame) {
      setup.push(send("Page.enable"), send("Page.setLifecycleEventsEnabled", { enabled: true }), send("Page.setInterceptFileChooserDialog", { enabled: true }), optional("Log.enable"));
      // No page may be served by a service worker: its answers would not pass interception.
      setup.push(send("Network.enable"), send("Network.setBypassServiceWorker", { bypass: true }));
      setup.push(send("Page.addScriptToEvaluateOnNewDocument", { source: REMOVE_PEER_CONNECTIONS, runImmediately: true }));
      if (type === "page" && this.#viewport) setup.push(send("Emulation.setDeviceMetricsOverride", metrics(this.#viewport)));
    }
    setup.push(optional("Runtime.enable"), optional("Target.setAutoAttach", AUTO_ATTACH));
    if (type === "worker") setup.push(optional("Network.enable")); // for its WebSockets in the log
    // Dedicated workers have no Fetch domain: their requests pass through the frame that started them.
    if (type !== "worker") await send("Fetch.enable", { patterns: FETCH_PATTERNS });
    await optional("Runtime.runIfWaitingForDebugger");
    await Promise.all(setup);
    if (type === "page" && !this.#tabs.has(targetId) && this.#targets.has(sessionId)) {
      this.#tabs.set(targetId, sessionId);
      this.#peakTabs = Math.max(this.#peakTabs, this.#tabs.size);
      this.#active ||= targetId;
    }
  }

  #detached(sessionId: string): void {
    const target = this.#targets.get(sessionId);
    this.#targets.delete(sessionId);
    this.#cdp.forget(sessionId);
    if (target && this.#tabs.get(target.targetId) === sessionId) {
      this.#tabs.delete(target.targetId);
      if (this.#active === target.targetId) this.#active = [...this.#tabs.keys()].pop() ?? "";
    }
  }

  // ---- plumbing

  #ended(): NexusError {
    if (this.#opts.signal?.aborted) return new NexusError("EXECUTION_CANCELLED", "the run was cancelled");
    return new NexusError("BROWSER_FAILED", this.#failure ?? (this.#closed ? "the browser session is closed" : "the browser ended unexpectedly"));
  }

  get #over(): boolean { return this.#closed || this.#dead || this.#opts.signal?.aborted === true; }

  /** Every operation goes through here, so that one on a finished browser says why it finished. */
  async #op<T>(work: () => Promise<T>): Promise<T> {
    if (this.#over) throw this.#ended();
    try { return await work(); }
    catch (e) { throw this.#over ? this.#ended() : this.#capped(failed(e)); }
  }

  /** A browser at a cap of its job can go on running and only stop answering: what failed then says which cap. */
  #capped(error: NexusError): NexusError {
    const cap = error.code === "BROWSER_FAILED" ? this.#parts.capReached?.() : null;
    return cap ? new NexusError(error.code, `${error.message}; during this session it reached ${cap}`) : error;
  }

  async #until(done: () => boolean | Promise<boolean>, timeoutMs: number, failure: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.#over) throw this.#ended();
      if (await done()) return;
      if (Date.now() >= deadline) throw new NexusError("BROWSER_FAILED", failure);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /** The active tab, brought to the front: a tab in the background does not take input. */
  async #tab(): Promise<input.Tab & { sessionId: string }> {
    const sessionId = this.#tabs.get(this.#active);
    if (sessionId === undefined) throw new NexusError("BROWSER_FAILED", "there is no open tab");
    const send = <T = unknown>(method: string, params: Record<string, unknown> = {}) => this.#cdp.send<T>(method, params, sessionId, this.#timeoutMs);
    await send("Page.bringToFront");
    const evaluate = async (expression: string): Promise<unknown> => {
      for (let attempt = 0; ; attempt++) {
        try {
          const { result, exceptionDetails } = await send<EvaluateResult>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
          if (exceptionDetails) throw new NexusError("BROWSER_FAILED", `the page refused: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
          return result.value;
        } catch (e) {
          // A navigation in progress takes the old page away from under the question; ask the new one.
          if (attempt >= 20 || !/context (was destroyed|with specified id)|Cannot find context|navigated or closed|Promise was collected/i.test((e as Error).message)) throw e;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
    };
    return { sessionId, send, evaluate };
  }

  #dispose(): Promise<void> {
    this.#cleanup ??= runAll(() => this.#release(), () => removeProfile(this.#places.profile)).finally(() => this.#cleared());
    return this.#cleanup;
  }

  // ---- accounting

  usage(): BrowserUsage {
    return {
      owner: { ...this.#opts.owner }, pid: this.#pid, headless: this.#opts.headless, startedAt: this.#handle.startedAt, ...this.#end,
      screenshots: this.#screenshots, evidenceBytes: this.#evidenceBytes, tabs: this.#peakTabs,
      requests: this.#logs.requests, refused: this.#logs.refused, dropped: this.#logs.dropped,
    };
  }

  /** Tells of the session once it is over: after its processes and its profile are gone. */
  reportWhenOver(report: (usage: BrowserUsage) => void): void {
    void this.#disposed.then(() => report(this.usage()))
      .catch((e) => process.emitWarning(`the end of a browser session could not be observed: ${(e as Error).message}`));
  }

  #room(bytes: number): void {
    const most = this.#parts.maxEvidenceBytes;
    if (this.#evidenceBytes + bytes > most) throw new NexusError("LIMIT_REACHED", `one browser writes at most ${most} bytes of evidence; this one has written ${this.#evidenceBytes}`);
  }

  #write(kind: EvidenceKind, label: string, content: Buffer, extension: "png" | "json"): EvidenceItem {
    const item = writeEvidence(this.#places, kind, label, content, extension);
    this.#evidenceBytes += item.bytes;
    return item;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#cdp.fail(this.#ended());
    // Ends the whole process tree; the profile is thrown away, so there is nothing to shut down gracefully.
    await runAll(() => this.#handle.terminate("browser session closed"), () => this.#dispose());
  }

  // ---- the page

  #requireAllowed(url: string): string {
    if (!originAllowed(url, this.#opts.allowedOrigins())) {
      this.#logs.request("GET", url, true, "origin not allowed");
      throw new NexusError("ORIGIN_REFUSED", `the browser may not load ${url}`);
    }
    return new URL(url).href;
  }

  async #navigate(url: string): Promise<void> {
    const href = this.#requireAllowed(url);
    const tab = await this.#tab();
    const deadline = Date.now() + this.#timeoutMs;
    const late = `${url} did not finish loading within ${this.#timeoutMs} ms`;
    try {
      const { errorText, loaderId } = await tab.send<NavigateResult>("Page.navigate", { url: href });
      // The address itself was allowed, so a blocked navigation means it redirected somewhere that is not.
      if (errorText === "net::ERR_BLOCKED_BY_CLIENT") throw new NexusError("ORIGIN_REFUSED", `${url} leads to an origin the browser may not load`);
      if (errorText) throw new NexusError("BROWSER_FAILED", `${url} could not be loaded: ${errorText}`);
      if (loaderId) await this.#until(() => this.#finished(tab.sessionId, loaderId), deadline - Date.now(), late);
    } catch (e) {
      await tab.send("Page.stopLoading").catch(() => undefined);
      throw e;
    }
  }

  /** The load we started has finished, or one the page went on to from there. */
  #finished(sessionId: string, loaderId: string): boolean {
    const history = this.#committed.get(sessionId) ?? [];
    const ours = history.indexOf(loaderId);
    const since = ours < 0 ? [loaderId] : history.slice(ours);
    return since.some((id) => this.#loaded.has(`${sessionId}:${id}`));
  }

  goto(url: string): Promise<void> { return this.#op(() => this.#navigate(url)); }
  click(selector: string): Promise<void> { return this.#op(async () => input.click(await this.#tab(), selector, this.#timeoutMs)); }
  type(selector: string, text: string): Promise<void> { return this.#op(async () => input.type(await this.#tab(), selector, text)); }
  press(key: "Enter" | "Tab" | "Escape"): Promise<void> { return this.#op(async () => input.press(await this.#tab(), key)); }

  text(selector: string): Promise<string | null> {
    return this.#op(async () => (await this.#tab()).evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`) as Promise<string | null>);
  }

  waitFor(selector: string, opts: { text?: string; timeoutMs?: number } = {}): Promise<void> {
    return this.#op(async () => {
      const timeoutMs = opts.timeoutMs ?? this.#timeoutMs;
      const wanted = opts.text === undefined ? "" : ` containing ${JSON.stringify(opts.text)}`;
      await this.#until(async () => {
        const found: string | null = await this.text(selector);
        return found !== null && (opts.text === undefined || found.includes(opts.text));
      }, timeoutMs, `nothing matching ${selector}${wanted} appeared within ${timeoutMs} ms`);
    });
  }

  setViewport(width: number, height: number): Promise<void> {
    return this.#op(async () => {
      const fits = (n: number, min: number) => Number.isInteger(n) && n >= min && n <= 4096;
      if (!fits(width, 320) || !fits(height, 200)) throw new NexusError("BROWSER_FAILED", `a viewport of ${width}x${height} is not supported (320x200 to 4096x4096)`);
      this.#viewport = { width, height };
      await Promise.all([...this.#tabs.values()].map((sessionId) => this.#cdp.send("Emulation.setDeviceMetricsOverride", metrics(this.#viewport!), sessionId)));
    });
  }

  screenshot(label: string): Promise<EvidenceItem> {
    return this.#op(async () => {
      const tab = await this.#tab();
      const { data } = await tab.send<ScreenshotResult>("Page.captureScreenshot", { format: "png" });
      const image = Buffer.from(data, "base64");
      this.#room(image.length + RECORD_ROOM);
      const shot = this.#write("screenshot", label, image, "png");
      this.#screenshots++;
      this.#records.set(shot.id, await this.#record(shot, image));
      return shot;
    });
  }

  /** The record written for a screenshot of this session, to be indexed with it. */
  metadataOf(screenshotId: string): EvidenceItem | undefined { return this.#records.get(screenshotId); }

  /** How a screenshot was taken. Sizes come from the image itself and the address from the browser, not from the page. */
  async #record(shot: EvidenceItem, image: Buffer): Promise<EvidenceItem> {
    const { targetInfos } = await this.#cdp.send<TargetsResult>("Target.getTargets");
    const page = targetInfos.find((t) => t.targetId === this.#active);
    const size = { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
    let candidate: string | null = null;
    try { candidate = (await this.#parts.candidate?.()) ?? null; }
    catch { /* a candidate that cannot be read is recorded as unknown */ }
    // Reading it can take a while: a browser closed or a run ended meanwhile has no record to give.
    if (this.#over) throw this.#ended();
    const { projectId, assignmentId, runId, role } = this.#opts.owner;
    const record = {
      schema: "nexus.screenshot-metadata/1",
      screenshot: { file: shot.file, sha256: shot.sha256, bytes: shot.bytes, label: shot.label },
      capturedAt: shot.createdAt,
      owner: { projectId, assignmentId, runId, role },
      candidate,
      viewport: { ...(this.#viewport ?? size), deviceScaleFactor: 1, mobile: false },
      image: size,
      page: { url: clip(page?.url ?? ""), title: clip(page?.title ?? "") },
      browser: { product: this.version, kind: this.#parts.kind, headless: this.#opts.headless },
    };
    return this.#write("note", `metadata: ${shot.label}`, Buffer.from(JSON.stringify(record, null, 2), "utf8"), "json");
  }

  // ---- tabs

  newTab(url?: string): Promise<string> {
    return this.#op(async () => {
      if (url !== undefined) this.#requireAllowed(url);
      if (this.#tabs.size >= MAX_TABS) throw new NexusError("BROWSER_FAILED", `the limit of ${MAX_TABS} tabs is reached`);
      const { targetId } = await this.#cdp.send<CreateTargetResult>("Target.createTarget", { url: "about:blank" });
      await this.#until(() => this.#tabs.has(targetId), this.#timeoutMs, "the new tab did not appear");
      this.#active = targetId;
      if (url !== undefined) await this.#navigate(url);
      return targetId as string;
    });
  }

  selectTab(id: string): Promise<void> {
    return this.#op(async () => {
      if (!this.#tabs.has(id)) throw new NexusError("BROWSER_FAILED", `there is no tab ${id}`);
      this.#active = id;
      await this.#tab();
    });
  }

  closeTab(id: string): Promise<void> {
    return this.#op(async () => {
      if (!this.#tabs.has(id)) throw new NexusError("BROWSER_FAILED", `there is no tab ${id}`);
      if (this.#tabs.size === 1) throw new NexusError("BROWSER_FAILED", "the last tab cannot be closed; close the session instead");
      await this.#cdp.send("Target.closeTarget", { targetId: id });
      await this.#until(() => !this.#tabs.has(id), this.#timeoutMs, "the tab did not close");
    });
  }

  tabs(): Promise<TabInfo[]> {
    return this.#op(async () => {
      const { targetInfos } = await this.#cdp.send<TargetsResult>("Target.getTargets");
      const known = new Map(targetInfos.map((t) => [t.targetId, t]));
      return [...this.#tabs.keys()].flatMap((id) => {
        const t = known.get(id);
        return t ? [{ id, url: t.url, title: t.title, active: id === this.#active }] : [];
      });
    });
  }

  // ---- logs (still readable and savable after close)

  console(): ConsoleEntry[] { return this.#logs.console(); }
  network(): NetworkEntry[] { return this.#logs.network(); }

  async saveLogs(label: string): Promise<EvidenceItem[]> {
    const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2), "utf8");
    try {
      const said = this.#logs.console();
      const dropped = this.#logs.dropped;
      // A saved record that is not the whole story says so, where a reader of it starts.
      if (dropped.console + dropped.network > 0) {
        said.unshift({ level: "warning", from: "nexus", at: new Date().toISOString(), text: `${dropped.console} earlier console entries and ${dropped.network} earlier network entries were dropped to keep memory bounded; these records hold the newest` });
      }
      const [messages, requests] = [json(said), json(this.#logs.network())];
      this.#room(messages.length + requests.length);
      return [this.#write("console", label, messages, "json"), this.#write("network", label, requests, "json")];
    } catch (e) { throw failed(e); }
  }
}

function failed(e: unknown): NexusError {
  return e instanceof NexusError ? e : new NexusError("BROWSER_FAILED", (e as Error).message);
}

function metrics({ width, height }: { width: number; height: number }): Record<string, unknown> {
  return { width, height, deviceScaleFactor: 1, mobile: false };
}
