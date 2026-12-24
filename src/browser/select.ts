/**
 * Which browser NEXUS starts. The managed choice, which is the default, uses, in this order: a browser the owner supplies
 * and names by its full path; otherwise the version in use in NEXUS's own browser folder (store.ts). Nothing else: there is
 * no fallback, and a choice that cannot be honoured is not replaced by another. The Google Chrome installed for a person's
 * own use is started only when the owner asks for it by name (NEXUS-07). The product never downloads or updates a browser.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { currentBrowser, DEFAULT_STORE, type Installed } from "./store.ts";

/** The setting that names the managed browser's executable. */
export const BROWSER_PATH_SETTING = "NEXUS_BROWSER_PATH";
/** "managed" (the default) or "installed": the owner's explicit choice to use the Google Chrome installed on this computer. */
export const BROWSER_BACKEND_SETTING = "NEXUS_BROWSER_BACKEND";

export interface BrowserSelection {
  kind: "managed" | "installed" | "none";
  path: string | null;
  /** Why a configured browser or setting is not used, when it is not. */
  problem: string | null;
  detail: string;
  /** The version from NEXUS's browser folder, when that is what was selected. */
  installed?: Installed;
}

/** Where a Google Chrome installed for a person's use would be on this computer. */
export function installedLocations(): string[] {
  const { env, platform } = process;
  return platform === "win32"
    ? [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].flatMap((base) => (base ? [join(base, "Google", "Chrome", "Application", "chrome.exe")] : []))
    : platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome"];
}

/** The installed Google Chrome, or null. Only its presence is looked at; it is not started. */
export function installedChrome(): string | null {
  return installedLocations().find((path) => existsSync(path)) ?? null;
}

/** Where browsers installed for a person's own use are: none of these, or anything beside them, passes as a managed one. */
export function personalLocations(): string[] {
  const { env, platform } = process;
  const others = [
    ["Google", "Chrome Beta", "Application", "chrome.exe"], ["Google", "Chrome Dev", "Application", "chrome.exe"], ["Google", "Chrome SxS", "Application", "chrome.exe"],
    ["Microsoft", "Edge", "Application", "msedge.exe"], ["Microsoft", "Edge Beta", "Application", "msedge.exe"], ["Microsoft", "Edge Dev", "Application", "msedge.exe"],
    ["Microsoft", "Edge SxS", "Application", "msedge.exe"], ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"], ["Chromium", "Application", "chrome.exe"],
  ];
  return platform === "win32"
    ? [...installedLocations(), ...[env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].flatMap((base) => (base ? others.map((parts) => join(base, ...parts)) : []))]
    : installedLocations();
}

const isFile = (path: string): boolean => {
  try { return statSync(path).isFile(); }
  catch { return false; }
};

/** One spelling of a path, so that another spelling of the same place compares equal. */
function canonical(path: string): string {
  let real = resolve(path);
  try { real = realpathSync.native(real); } catch { /* a place that is not there compares as written */ }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/** Whether a path is a personal installation, or on Windows anything kept in its program folder. */
function isPersonal(path: string, locations: readonly string[]): boolean {
  const wanted = canonical(path);
  return locations.some((location) => {
    const personal = canonical(location);
    return wanted === personal || (process.platform === "win32" && wanted.startsWith(dirname(personal) + sep));
  });
}

export function selectBrowser(
  configured: string | undefined = process.env[BROWSER_PATH_SETTING],
  installed: () => string | null = installedChrome,
  backend: string | undefined = process.env[BROWSER_BACKEND_SETTING],
  personal: () => readonly string[] = personalLocations,
  store: string = DEFAULT_STORE,
): BrowserSelection {
  const choice = backend?.trim() || "managed";
  const none = (problem: string | null, detail: string): BrowserSelection => ({ kind: "none", path: null, problem, detail: problem === null ? detail : `${problem}; ${detail}` });
  if (choice !== "managed" && choice !== "installed") return none(`${BROWSER_BACKEND_SETTING} is ${JSON.stringify(choice)}, which is neither "managed" nor "installed"`, "no browser is used");

  const wanted = configured?.trim() ? configured : null;
  let problem: string | null = null;
  if (wanted !== null) {
    if (!isAbsolute(wanted) || !isFile(wanted)) problem = `the configured browser ${wanted} is not the full path of a program on this computer`;
    else if (choice === "managed" && isPersonal(wanted, personal())) problem = `the configured browser ${wanted} is the Google Chrome installed for personal use, which NEXUS starts only when ${BROWSER_BACKEND_SETTING}=installed says so`;
    else return { kind: "managed", path: wanted, problem: null, detail: `the browser NEXUS was configured with: ${wanted}` };
  }
  if (choice === "managed") {
    if (wanted === null) {
      try {
        const found = currentBrowser(store);
        if (found !== null) {
          if (!isPersonal(found.executable, personal())) {
            return { kind: "managed", path: found.executable, problem: null, detail: `Chrome for Testing ${found.version} in NEXUS's browser folder: ${found.executable}`, installed: found };
          }
          problem = `what is in NEXUS's browser folder leads to a browser installed for personal use (${found.executable})`;
        }
      } catch (e) { problem = `NEXUS's browser folder cannot be used: ${(e as Error).message}`; }
    }
    return none(problem, `no browser is set up for NEXUS: name one with ${BROWSER_PATH_SETTING}, put one in NEXUS's browser folder with tools/browser.ts, or choose the installed Google Chrome with ${BROWSER_BACKEND_SETTING}=installed`);
  }

  const path = installed();
  if (path === null) return none(problem, "Google Chrome is not installed and no other browser is configured");
  const detail = `the installed Google Chrome: ${path}`;
  return { kind: "installed", path, problem, detail: problem === null ? detail : `${problem}; ${detail}` };
}

/** The executable a launch would use, or null. */
export function findChrome(configured?: string): string | null {
  return selectBrowser(configured).path;
}
