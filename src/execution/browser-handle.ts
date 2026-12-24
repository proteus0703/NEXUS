/**
 * The browser a run is given: the launched one, with the session's checks in front of every call and its evidence entered
 * in the index. The launcher is injected; this module knows only the BrowserSession contract.
 */
import type { BrowserSession, EvidenceItem } from "./types.ts";

export interface BrowserChecks {
  /** Throws when the session is over or the browser permission is gone. */
  allow(): void;
  adopt(item: EvidenceItem): EvidenceItem;
  /** Called once, when the browser has been closed. What it returns is waited for. */
  closed(failure: string | null): unknown;
}

const CLOSE_TIMEOUT_MS = 10_000;

/** A browser that can say it died: `crashed` resolves only when it ended without having been closed or cancelled. */
export interface CrashReporting { readonly crashed?: Promise<string> }
/** A browser that keeps a record of how each screenshot was taken. */
export interface ScreenshotRecords { metadataOf?(screenshotId: string): EvidenceItem | undefined }

export function guardBrowser(inner: BrowserSession, checks: BrowserChecks): BrowserSession {
  let closing: Promise<void> | null = null;
  let crash: string | null = null;
  const sync = <T>(call: () => T): T => {
    checks.allow();
    return call();
  };
  const guarded = async <T>(call: () => Promise<T>): Promise<T> => sync(call);
  const close = async (): Promise<void> => {
    let failure: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the browser did not close in time")), CLOSE_TIMEOUT_MS); });
    try { await Promise.race([inner.close(), tooLong]); }
    catch (e) { failure = (e as Error).message; }
    finally { clearTimeout(timer); }
    await checks.closed(crash ?? failure);
  };
  // A browser that dies is closed here and now, so that it is recorded and its place given back without waiting for
  // the run to notice.
  void (inner as BrowserSession & CrashReporting).crashed?.then((why) => {
    crash = why;
    return (closing ??= close());
  }).catch(() => undefined); // the record could not be written; recovery closes it later
  return {
    get version() { return inner.version; },
    goto: (url) => guarded(() => inner.goto(url)),
    click: (selector) => guarded(() => inner.click(selector)),
    type: (selector, text) => guarded(() => inner.type(selector, text)),
    press: (key) => guarded(() => inner.press(key)),
    text: (selector) => guarded(() => inner.text(selector)),
    waitFor: (selector, opts) => guarded(() => inner.waitFor(selector, opts)),
    setViewport: (width, height) => guarded(() => inner.setViewport(width, height)),
    screenshot: (label) => guarded(async () => {
      const shot = await inner.screenshot(label);
      const adopted = checks.adopt(shot);
      const record = (inner as BrowserSession & ScreenshotRecords).metadataOf?.(shot.id);
      if (record) checks.adopt(record);
      return adopted;
    }),
    newTab: (url) => guarded(() => inner.newTab(url)),
    selectTab: (id) => guarded(() => inner.selectTab(id)),
    closeTab: (id) => guarded(() => inner.closeTab(id)),
    tabs: () => guarded(() => inner.tabs()),
    console: () => sync(() => inner.console()),
    network: () => sync(() => inner.network()),
    saveLogs: (label) => guarded(async () => (await inner.saveLogs(label)).map((item) => checks.adopt(item))),
    close: () => (closing ??= close()),
    // Not part of BrowserSession: passed on for whoever wants to hear of it.
    ...((inner as CrashReporting).crashed ? { crashed: (inner as CrashReporting).crashed } : {}),
  };
}
