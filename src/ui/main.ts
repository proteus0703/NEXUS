/**
 * `npm run ui`: starts the disposable showcase demonstration and the loopback-only workspace (NORMAL and EXPERT modes).
 *   --port N    listen on 127.0.0.1:N (default 4780)
 *   --fresh     delete and recreate the demonstration database first
 *   --delay MS  simulated think-time per agent step (default 2500, long enough to see an agent working)
 *   --execution switch on local execution (NEXUS-05): deterministic fixtures write, test, serve and browse in disposable
 *               workspaces. Start it with `npm run ui:execution`, which also passes --disable-sigusr1 to Node.
 *   --providers  with --execution: a project's roles may be set to NEXUS's SYNTHETIC stand-in provider, which runs as a
 *               separate program through approval, readiness and run records. No model or vendor program is used.
 *   --operational  sign in as a real owner (first run: register one). Records live in var/operational, apart from the
 *               demonstration. Agents are still simulated. Start it with `npm start`.
 *   --remote-url https://host[:port]   also answer a remote browser at this address (requirement B1; with --operational).
 *               Alone: an HTTPS proxy or tunnel on this computer forwards to NEXUS on loopback. With --remote-listen ip[:port],
 *               --remote-cert file and --remote-key file: NEXUS serves HTTPS itself there. --remote-public: may be reached from
 *               public internet addresses. A remote device is paired with a code made on this computer.
 *   --require-standard-rights  do not start if NEXUS has administrator rights, or that cannot be found out (NEXUS-08). So
 *               does a NEXUS_REQUIRE_STANDARD_RIGHTS variable of any value; the npm scripts set it (tools/launch.ts).
 *   --desktop    started by the desktop icon (tools/desktop.ts): print no access key, since the output goes to a file.
 *   --no-browser do not open a browser when the desktop icon asks for the page.
 * Opens a browser only when the desktop icon asks for it. AI reasoning is simulated.
 */
import { claimDataFolder } from "./instance.ts";
import { serveDesktopControl, type DesktopControl } from "./desktop-control.ts";
import { openAddressOnDesktop } from "../execution/process.ts";
import { stopWorkspace } from "./shutdown.ts";
import { join } from "node:path";
import { createDemoEnv, DEMO_ROOT, SYNTHETIC_OWNER_LABEL } from "./demo-env.ts";
import { createUiServer, DEFAULT_PORT, LOOPBACK } from "./server.ts";
import { openOwnerAuth } from "../auth/service.ts";
import { OPERATIONAL_ROOT } from "./confine.ts";
import { createOperationalEnv, recordLine } from "./operational-env.ts";
import { setupProvider } from "./setup-inputs.ts";
import { startupAdvice } from "./recovery.ts";
import { hostRights, rightsRefusal, rightsStartupLines, standardRightsRequired } from "../host/elevation.ts";
import { listenForStop } from "../host/stop-channel.ts";
import { remoteAccess } from "../auth/remote.ts";
import { readFileSync } from "node:fs";
import { detectFolderAccess, folderStartupLines } from "../host/folder-access.ts";
import { integrityStartupLines } from "../export/startup.ts";
import { fileURLToPath } from "node:url";

function usage(message: string): never {
  console.error(`${message}\nusage: npm run ui -- [--port N] [--fresh] [--delay MS] [--execution [--providers]] [--operational] [--require-standard-rights] [--remote-url https://... [--remote-listen ip[:port] --remote-cert file --remote-key file] [--remote-public]]`);
  process.exit(2);
}

let port = DEFAULT_PORT;
let fresh = false;
let delayMs = 2500;
let host: string | undefined;
let execution = false;
let operational = false;
let providers = false;
let desktop = false;
let noBrowser = false;
let standardRights = standardRightsRequired(); // src/ui reads nothing from the environment itself
const remoteArgs: { url?: string; listen?: string; cert?: string; key?: string; public?: boolean } = {};
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const value = (): string => { const v = args[++i]; if (v === undefined) usage(`${a} needs a value`); return v; };
  if (a === "--port") { port = Number(value()); if (!Number.isInteger(port) || port < 0 || port > 65535) usage("--port must be an integer between 0 and 65535"); }
  else if (a === "--fresh") fresh = true;
  else if (a === "--delay") { delayMs = Number(value()); if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 60_000) usage("--delay must be an integer number of milliseconds"); }
  else if (a === "--host") host = value();
  else if (a === "--execution") execution = true;
  else if (a === "--operational") operational = true;
  else if (a === "--providers") providers = true;
  else if (a === "--require-standard-rights") standardRights = true;
  else if (a === "--desktop") desktop = true;
  else if (a === "--no-browser") noBrowser = true;
  else if (a === "--confirm-every-change") continue; // read where the sign-in record is opened
  else if (a === "--remote-url") remoteArgs.url = value();
  else if (a === "--remote-listen") remoteArgs.listen = value();
  else if (a === "--remote-cert") remoteArgs.cert = value();
  else if (a === "--remote-key") remoteArgs.key = value();
  else if (a === "--remote-public") remoteArgs.public = true;
  else usage(`unknown argument ${String(a)}`);
}

// The application (operational) always works with real provider connections in project workspaces: there is no operational start without them.
if (operational) { execution = true; providers = true; }
if (Object.keys(remoteArgs).length > 0 && (!operational || remoteArgs.url === undefined)) usage("remote access needs --operational (owner sign-in) and --remote-url");
if (providers && !execution) usage("--providers needs --execution: the stand-in provider is a program that acts in a project's workspace");
if (operational && fresh) usage("--fresh is for the demonstration only: operational records are never deleted by the launcher");

// Without this flag another program running as the same user can open a debugger inside NEXUS and act as the owner.
if ((execution || operational) && !process.execArgv.includes("--disable-sigusr1")) usage("local execution and owner sign-in need Node's --disable-sigusr1: start with `npm run ui:execution` or `npm start`");

// Before anything is opened, claimed or started.
if (standardRights) {
  const refusal = rightsRefusal(await hostRights());
  if (refusal) {
    console.error(refusal);
    process.exit(3);
  }
}

// A folder of its own, so that a demonstration record from an earlier version is left as it is. NEXUS-04B changed no stored
// format, so it keeps using NEXUS-04A's folder and the record in it. Local execution has a record of its own.
const DIR = operational ? OPERATIONAL_ROOT : join(DEMO_ROOT, execution ? "nexus-05" : "nexus-04a");

const bar = "=".repeat(78);
console.log(`${bar}
NEXUS workspace
  ${operational ? "AI: a role calls a model only through a provider connection you chose for it and consented to.\n  A role with no connection is Not configured and runs nothing." : "TEST ENVIRONMENT, NOT THE APPLICATION: AI REASONING IS SIMULATED BY NEXUS'S OWN SCRIPTS."}
  ${operational ? "WORKSPACES: a provider's program reads, writes and runs in the project's workspace folder on this computer." : `LOCAL EXECUTION IS ${execution ? "ON: fixed scripts really write, test, serve and browse, in disposable workspaces." : "OFF: nothing is run on this computer."}`}${providers ? (operational ? `
  PROVIDERS: open Providers for what is on this computer (Claude Code, OpenAI Codex, Ollama), your connections, their models,
  your consent, and which connection each role uses. Provider runs has what ran, what it used and what you were asked.` : `
  PROVIDERS: NEXUS's SYNTHETIC stand-in only. This test environment cannot give consent for a real provider: use npm start.`) : ""}
  ${operational ? `You sign in as the owner. Records are kept under
  ${DIR}.` : `APPROVALS ARE SYNTHETIC: ${SYNTHETIC_OWNER_LABEL}.
  They cannot authorise real agent work. This is a disposable test and demonstration
  environment under ${DIR}. To use NEXUS, start it with: npm start`}
  This is not production software and shows no production readiness.
${bar}`);

try {
  // Checked before anything is opened: a remote setting that cannot be used stops the start, never silently falls back.
  const pem = (file: string | undefined): Buffer | undefined => (file === undefined ? undefined : readFileSync(file));
  const remote = remoteArgs.url === undefined ? undefined : remoteAccess({ url: remoteArgs.url, listen: remoteArgs.listen, cert: pem(remoteArgs.cert), key: pem(remoteArgs.key), public: remoteArgs.public });
  const instance = claimDataFolder(DIR); // before recovery, before --fresh deletes anything, and before sessions are ended
  const auth = operational ? openOwnerAuth({ dir: DIR, confirmEvery: process.argv.includes("--confirm-every-change") }) : undefined;
  const env = auth ? createOperationalEnv({ dir: DIR, auth, delayMs, execution, providers }) : await createDemoEnv({ dir: DIR, fresh, delayMs, showcase: true, execution, providers });
  const orphans = await env.execution?.recoverBrowsers();
  if (orphans && orphans.killed.length > 0) console.log(`Recovered:       ended ${orphans.killed.length} browser process(es) left by an earlier run.`);
  if (orphans && orphans.problems.length > 0) console.log(`WARNING:         browser cleanup: ${orphans.problems.join("; ")}`);
  // Who else can change NEXUS's folders is looked at once: the terminal and the setup guide say the same.
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const access = await detectFolderAccess([root, join(root, "src"), DIR]);
  const setup = await setupProvider({ mode: operational ? "operational" : "demonstration", execution: env.execution, auth, providers: env.providers, probes: { folders: async () => access } });
  const server = await createUiServer({ engine: env.engine, db: env.db, ...(auth ? { auth } : { credential: env.credential }), setup, port, host, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true, remote });
  const running = env.startActivity();
  // Readiness without a button (NEXUS-15): in operational use NEXUS looks once, at its start, for the providers on this computer. It asks each
  // program for its version and Ollama for its models, calls no model, and never holds the start up; the page can look again at any time.
  if (operational && env.providers) void env.providers.discover().catch(() => undefined);
  console.log("");
  console.log(`Runtime:         Node.js ${process.versions.node} (${process.execPath})`);
  for (const line of rightsStartupLines(await hostRights())) console.log(line);
  for (const line of folderStartupLines(access)) console.log(line);
  console.log(`\nWorkspace:       ${desktop ? server.url : server.openUrl}   (bound to ${LOOPBACK} only)`);
  console.log(desktop ? "                 Open it with the NEXUS icon: the address alone does not carry this session's access key."
    : "                 Open exactly that address: it carries this session's access key. Do not share it.");
  if (remote) console.log(`Remote access:   ON at ${remote.origin}${server.remote ? `, NEXUS serving HTTPS on ${server.remote.address} port ${server.remote.port}` : `, through your HTTPS proxy to 127.0.0.1 port ${server.port}`}.
                 ${remote.public ? "Public internet addresses are allowed." : "Public internet addresses are refused."} Pair a device from Security and sessions on this computer.`);
  if (auth && !auth.registered()) console.log("First run:       the page will ask you to choose the owner password.");
  const left = env.execution?.recovery;
  if (left && left.interrupted.length > 0) console.log(`Recovered:       ${left.interrupted.length} unfinished execution record(s) marked interrupted; nothing was restarted.`);
  if (left && left.stillAlive.length > 0) console.log(`WARNING:         recorded process id(s) still in use, not touched: ${left.stillAlive.map((r) => r.pid).join(", ")}`);
  console.log(recordLine(env.dbPath, env.seeded, operational));
  for (const line of integrityStartupLines(env.db)) console.log(line);
  if (running.length > 0) console.log(`Simulated work set running for the demonstration: ${running.join(", ")}`);
  console.log(desktop ? "To stop it: Stop NEXUS in the Start menu.\n" : "Press Ctrl+C to stop. No browser is opened automatically.\n");
  let stopping = false;
  let control: DesktopControl | null = null;
  const stop = async (): Promise<void> => {
    if (stopping) process.exit(1); // asked a second time: something is not letting go, so do not wait for it
    stopping = true;
    console.log("\nStopping the workspace... (Ctrl+C again stops without waiting)");
    let code = 0;
    // Closed before the records are let go, so that a NEXUS started right after can have the same pipe.
    await control?.close();
    await stopWorkspace({ env, server, auth, instance })
      .catch((e: Error) => { code = 1; console.error(`Stopping was not clean: ${e.message}`); });
    process.exit(code);
  };
  // The desktop icon's line: operational use on Windows only. Without it NEXUS runs as before.
  if (operational && process.platform === "win32") {
    control = await serveDesktopControl(DIR, {
      port: server.port, registered: () => auth?.registered() === true, stop: () => { void stop(); },
      // The bare address: the access key is never put where another program could read it.
      open: () => { console.log(`Desktop:         page asked for ${server.url}`); if (!noBrowser) openAddressOnDesktop(server.url); },
    }).catch((e: Error) => { console.log(`WARNING:         the desktop icon cannot reach this NEXUS: ${e.message}`); return null; });
  }
  process.on("SIGINT", () => { void stop(); });
  process.on("SIGTERM", () => { void stop(); });
  // Started without administrator rights by the launcher, Ctrl+C arrives as a request on standard input.
  listenForStop(process.stdin, () => { void stop(); });
} catch (e) {
  console.error(`\nThe workspace did not start: ${e instanceof Error ? e.message : String(e)}`);
  for (const line of startupAdvice(e, DIR)) console.error(line);
  process.exit(1);
}
