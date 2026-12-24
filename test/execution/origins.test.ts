// A run's development server is reached at a port NEXUS itself owns (NEXUS-08): a server that lets its port go, or is
// stopped, leaves nothing behind that anyone else could take, so nothing has to be watched and nobody has to be ended.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { BrowserLaunchOptions, BrowserLauncher, BrowserSession } from "../../src/execution/types.ts";
import { ProcessSupervisor, type ProcessSpec } from "../../src/execution/process.ts";
import { owner, setup, until } from "./helpers.ts";

// Listens, says where, stops listening when told to and listens there again when told to, staying alive throughout.
const SERVER = `import { createServer } from "node:http"; import { existsSync } from "node:fs";
let s = createServer((q, r) => r.end("own")); await new Promise((done) => s.listen(0, "127.0.0.1", done));
const port = s.address().port;
console.log("http://127.0.0.1:" + port);
let state = "open";
setInterval(() => {
  if (state === "open" && existsSync("let-go")) { state = "closed"; s.close(); s.closeAllConnections(); }
  if (state === "closed" && existsSync("again")) { state = "reopened"; s = createServer((q, r) => r.end("own again")); s.listen(port, "127.0.0.1"); }
}, 50);`;
// Waits to be told, then asks the address it was given when it was started.
const LATER = `import { existsSync } from "node:fs"; const t = setInterval(() => { if (!existsSync("go")) return; clearInterval(t);
fetch(process.argv[2]).then(async (r) => console.log("got " + await r.text()), (e) => console.log("refused " + (e.cause?.code ?? e.message))); }, 50);`;
const FILES = { "package.json": `{"type":"module"}`, "server.js": SERVER, "later.js": LATER };

/** Whether something else on this computer could take the port. It lets go again at once. */
async function free(port: number): Promise<boolean> {
  const s = createServer();
  const got = await new Promise<boolean>((done) => { s.once("error", () => done(false)); s.listen(port, "127.0.0.1", () => done(true)); });
  if (got) await new Promise((done) => s.close(done));
  return got;
}
const says = async (url: string): Promise<string> => { try { return await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text(); } catch { return "nothing"; } };

/** A run with a server, a browser, and a program that asks the server only when told to. */
async function running(supervisor?: ProcessSupervisor) {
  const launched: BrowserLaunchOptions[] = [];
  const launchBrowser: BrowserLauncher = async (opts) => { launched.push(opts); return { version: "fake/1", close: async () => undefined } as unknown as BrowserSession; };
  const s = setup({ launchBrowser, ...(supervisor ? { supervisor } : {}) });
  s.host.createWorkspace("P1", FILES);
  const session = await s.host.openSession(owner());
  const server = await session.startServer({ script: "server.js" });
  await session.openBrowser();
  const reading = session.run({ tool: "node-script", script: "later.js", args: [server.origin] });
  await until(() => s.host.records({ kind: "process" }).length === 2);
  const tell = (what: string) => writeFileSync(join(s.host.workspaceOf("P1")!, what), "");
  const port = Number(new URL(server.origin).port);
  const records = () => s.host.records({ kind: "process" });
  return { s, session, server, port, reading, browser: launched[0]!, tell, records };
}

test("a server that stops listening keeps nobody waiting and gives its port to nobody: it can take it up again", { timeout: 90_000 }, async () => {
  const r = await running();
  assert.equal(await r.browser.confirmOrigin!(r.server.origin), true);
  assert.equal(await r.browser.confirmOrigin!("http://127.0.0.1:1"), false, "a port the run never had");
  assert.deepEqual(r.browser.allowedOrigins(), [r.server.origin]);
  r.tell("let-go");
  await until(() => !r.browser.allowedOrigins().length);
  assert.equal(await r.browser.confirmOrigin!(r.server.origin), false);
  assert.equal(await free(r.port), false, "the port is still the run's");
  r.tell("go");
  assert.match((await r.reading).stdout, /refused ECONNREFUSED/, "the program that asks is told nothing is there, and runs on");
  assert.equal(r.records()[0]!.outcome, "running", "the server holds nothing anyone else could take, so it is left alone");
  r.tell("again");
  await until(() => r.browser.allowedOrigins().length === 1);
  assert.equal(await says(r.server.origin), "own again");
  await r.s.cleanup();
});

test("after a server is stopped its port is still the run's: nothing else can answer there, and no program is ended", { timeout: 90_000 }, async () => {
  const r = await running();
  await r.server.stop();
  assert.deepEqual(r.browser.allowedOrigins(), []);
  assert.equal(await r.browser.confirmOrigin!(r.server.origin), false);
  assert.equal(await free(r.port), false);
  assert.equal(await says(r.server.origin), "nothing");
  assert.equal(r.records().at(-1)!.outcome, "running");
  r.tell("go");
  const result = await r.reading;
  assert.equal(result.outcome, "succeeded");
  assert.match(result.stdout, /refused ECONNREFUSED/);
  await r.session.close();
  assert.equal(await free(r.port), true, "it goes when the run ends");
  await r.s.cleanup();
});

test("a server being stopped serves nothing from that moment, however late its end is noticed", { timeout: 90_000 }, async () => {
  class Late extends ProcessSupervisor {
    override start(spec: ProcessSpec) {
      const handle = super.start(spec);
      if (spec.kind !== "server") return handle;
      return { ...handle, done: handle.done.then(async (r) => { await new Promise((late) => setTimeout(late, 2500)); return r; }) };
    }
  }
  const r = await running(new Late());
  const stopped = r.server.stop();
  assert.deepEqual(r.browser.allowedOrigins(), [], "at once, before the process is seen to have ended");
  assert.equal(await r.browser.confirmOrigin!(r.server.origin), false);
  assert.equal(await free(r.port), false);
  assert.equal(await says(r.server.origin), "nothing");
  await stopped;
  assert.equal(r.records().at(-1)!.outcome, "running", "the program that had the address is not ended for it");
  r.tell("go");
  assert.match((await r.reading).stdout, /refused ECONNREFUSED/);
  await r.s.cleanup();
});

test("a run that ends frees its ports and leaves no program, listener or address behind", { timeout: 90_000 }, async () => {
  const r = await running();
  const reading = assert.rejects(r.reading, { code: "EXECUTION_CANCELLED" }).catch(async () => assert.notEqual((await r.reading).outcome, "succeeded"));
  await r.s.host.stopAll("halt");
  await reading;
  assert.deepEqual(r.browser.allowedOrigins(), []);
  assert.equal(await r.browser.confirmOrigin!(r.server.origin), false);
  assert.equal(await free(r.port), true);
  assert.ok(r.records().every((p) => p.outcome !== "running"));
  assert.equal(existsSync(join(r.s.root, "runs", owner().runId)), false);
  await r.s.cleanup();
});
