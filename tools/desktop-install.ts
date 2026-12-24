/**
 * `npm run desktop:install [-- start options]` and `npm run desktop:uninstall`: a desktop shortcut and Start menu entries for
 * the current user. No administrator rights, nothing that starts with Windows, nothing downloaded.
 *
 * It builds native/desktop.cs and native/shortcut.cs with the C# compiler of Windows into var/desktop, writes there which
 * Node.js to use and which start options were given, and makes the shortcuts. Installing again keeps the options given
 * before: one given again replaces its old value, and --reset forgets them all first. Removing takes away the shortcuts and
 * var/desktop, never a record.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { checkStartArgs, configuredPort, DESKTOP_DIR, mergeStartArgs, removeTree, REPO, terminalStart } from "./desktop.ts";

const EXE = join(DESKTOP_DIR, "NEXUS.exe");
const LINKER = join(DESKTOP_DIR, "shortcut.exe");
const CONFIG = join(DESKTOP_DIR, "config.json");

function folders(desktop: string | undefined, menu: string | undefined): { desktop: string; menu: string } {
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const known = (name: string): string => execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetFolderPath($env:NEXUS_FOLDER)"],
    { env: { ...process.env, NEXUS_FOLDER: name }, encoding: "utf8", windowsHide: true }).trim();
  return { desktop: resolve(desktop ?? known("Desktop")), menu: resolve(menu ?? known("Programs")) };
}

function compile(source: string, out: string, options: string[]): void {
  const compiler = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  if (!existsSync(compiler)) throw new Error("the C# compiler of the .NET Framework that comes with Windows was not found");
  mkdirSync(DESKTOP_DIR, { recursive: true });
  try {
    execFileSync(compiler, ["/nologo", "/optimize+", "/platform:x64", "/warnaserror+", "/utf8output", ...options, `/out:${out}`, join(REPO, "native", source)], { encoding: "utf8", windowsHide: true, stdio: "pipe" });
  } catch (e) {
    throw new Error(`${source} could not be built (is NEXUS running its icon from this folder just now?): ${String((e as { stdout?: string }).stdout ?? (e as Error).message).trim().slice(0, 500)}`);
  }
}

const shortcut = (...args: string[]): string => execFileSync(LINKER, args, { encoding: "utf8", windowsHide: true, stdio: "pipe" });
const targetOf = (link: string): string | null => (existsSync(link) ? shortcut("target", link) : null);

const linksIn = (at: { desktop: string; menu: string }) => [
  { path: join(at.desktop, "NEXUS.lnk"), args: "", description: "Open NEXUS" },
  { path: join(at.menu, "NEXUS", "NEXUS.lnk"), args: "", description: "Open NEXUS" },
  { path: join(at.menu, "NEXUS", "Stop NEXUS.lnk"), args: "--stop", description: "Stop the NEXUS running in the background" },
];

/** The options of the installation that is there, if any. Unreadable ones are not dropped without being told to. */
function kept(): string[] {
  if (!existsSync(CONFIG)) return [];
  try { return checkStartArgs((JSON.parse(readFileSync(CONFIG, "utf8")) as { args: string[] }).args); }
  catch (e) { throw new Error(`the start options of the earlier installation cannot be read (${(e as Error).message}). To forget them: npm run desktop:install -- --reset, then the options you want`); }
}

function install(at: { desktop: string; menu: string }, given: string[], reset: boolean): void {
  const before = reset ? [] : kept();
  const startArgs = mergeStartArgs(before, given);
  const first = !existsSync(CONFIG);
  let portBefore: number | null = null;
  try { if (!first) portBefore = configuredPort(kept()); } catch { /* --reset over options that cannot be read */ }
  const links = linksIn(at);
  const made: string[] = [];
  try {
    compile("shortcut.cs", LINKER, ["/target:exe"]);
    for (const l of links) {
      const target = targetOf(l.path);
      if (target !== null && !/[\\/]NEXUS\.exe$/i.test(target)) throw new Error(`${l.path} is already there and is not a NEXUS shortcut; it was not replaced`);
    }
    compile("desktop.cs", EXE, ["/target:winexe", "/r:System.Windows.Forms.dll", `/win32icon:${join(REPO, "assets", "nexus.ico")}`]);
    writeFileSync(join(DESKTOP_DIR, "node.txt"), process.execPath);
    try {
      for (const l of links) {
        const had = existsSync(l.path);
        mkdirSync(dirname(l.path), { recursive: true });
        shortcut("make", l.path, EXE, l.args, REPO, l.description);
        if (!had) made.push(l.path);
      }
    } catch (e) {
      throw new Error(`the shortcuts could not be made: ${String((e as { stderr?: string }).stderr || (e as Error).message).trim().split("\n")[0]}`);
    }
    writeFileSync(CONFIG, JSON.stringify({ args: startArgs }));
  } catch (e) {
    // Taken back: what this run made. An installation that was there before stays as it was.
    for (const link of made) removeTree(link);
    if (first) removeTree(DESKTOP_DIR);
    throw e;
  }
  console.log(`Shortcuts made:\n${links.map((l) => `  ${l.path}`).join("\n")}`);
  if (before.length > 0) console.log(`Kept from before unless given again: ${before.join(" ")}`);
  console.log(startArgs.length > 0 ? `NEXUS starts from the icon with: ${startArgs.join(" ")}` : "NEXUS starts from the icon on this computer only, as npm start does.");
  console.log(`To choose your password or sign in from a terminal, in ${REPO} (stop the icon's NEXUS first):\n  ${terminalStart(startArgs)}\nCopy the printed address into your browser rather than clicking it.`);
  if (portBefore !== null && portBefore !== configuredPort(startArgs)) console.log(`The port changed from ${portBefore} to ${configuredPort(startArgs)}: your browser must sign in again, with the command above.`);
}

function remove(at: { desktop: string; menu: string }): void {
  let options: string[] = [];
  try { options = kept(); } catch { /* they go with the folder either way */ }
  if (!existsSync(LINKER)) compile("shortcut.cs", LINKER, ["/target:exe"]);
  for (const l of linksIn(at)) {
    const target = targetOf(l.path);
    if (target === null) continue;
    if (target.toLowerCase() !== EXE.toLowerCase()) { console.log(`Left alone, it opens another program: ${l.path}`); continue; }
    unlinkSync(l.path);
    console.log(`Removed ${l.path}`);
  }
  try { rmdirSync(join(at.menu, "NEXUS")); } catch { /* not empty, or not there */ }
  try { removeTree(DESKTOP_DIR); }
  catch { console.log("var\\desktop could not be removed: stop NEXUS and delete that folder."); }
  if (options.length > 0) console.log(`These start options are removed with it; give them again when you next install: ${options.join(" ")}`);
  console.log("Your projects, settings, sign-in and history were not touched.");
}

try {
  if (process.platform !== "win32") throw new Error("the desktop icon is for Windows");
  const rest = process.argv.slice(2);
  const take = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    return i < 0 ? undefined : rest.splice(i, 2)[1];
  };
  const desktopDir = take("--desktop-dir"), menuDir = take("--start-menu-dir");
  const flag = (name: string): boolean => rest.includes(name);
  const removing = flag("--remove"), reset = flag("--reset");
  const given = checkStartArgs(rest.filter((a) => a !== "--remove" && a !== "--reset" && a !== "--"));
  const at = folders(desktopDir, menuDir);
  if (removing) remove(at); else install(at, given, reset);
} catch (e) {
  console.error(`NEXUS desktop: ${(e as Error).message}`);
  process.exitCode = 1;
}
