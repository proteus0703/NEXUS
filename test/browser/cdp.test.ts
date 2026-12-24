// NEXUS-08 review C (RC-4): what a page prints cannot fill NEXUS's memory. The DevTools connection, spoken to directly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { CdpConnection, MAX_SAID_BYTES, type CdpEvent } from "../../src/browser/cdp.ts";
import { Logs } from "../../src/browser/logs.ts";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

function connection() {
  const input = Object.assign(new EventEmitter(), { paused: 0, resumed: 0, pause() { this.paused++; }, resume() { this.resumed++; } });
  let failed = 0;
  const cdp = new CdpConnection({ write: () => true, end: () => undefined, on: () => undefined }, input, () => { failed++; });
  const events: CdpEvent[] = [];
  cdp.onEvent((e) => events.push(e));
  /** A message of the browser's, arriving as a pipe delivers it: in pieces of 64 KiB. */
  const say = (message: unknown): void => {
    const bytes = Buffer.from(JSON.stringify(message) + "\0");
    for (let at = 0; at < bytes.length; at += 65_536) input.emit("data", bytes.subarray(at, at + 65_536));
  };
  return { cdp, input, events, say, failed: () => failed };
}
const huge = "z".repeat(MAX_SAID_BYTES + 1);

test("a console message too large to keep is left out as it arrives, and said to have been, at its level", () => {
  const c = connection();
  c.say({ method: "Runtime.consoleAPICalled", params: { type: "error", args: [{ type: "string", value: huge }] }, sessionId: "S" });
  c.say({ method: "Runtime.consoleAPICalled", params: { type: "warning", args: [{ type: "string", value: huge }] }, sessionId: "S" });
  c.say({ method: "Log.entryAdded", params: { entry: { source: "javascript", level: "info", text: huge } }, sessionId: "S" });
  c.say({ method: "Runtime.exceptionThrown", params: { exceptionDetails: { text: huge } }, sessionId: "S" });
  c.say({ method: "Runtime.consoleAPICalled", params: { type: "log", args: [{ type: "string", value: "small" }] }, sessionId: "S" });
  const logs = new Logs();
  for (const e of c.events) logs.event(e.method, e.params);
  const said = logs.console();
  assert.deepEqual(said.map((e) => [e.level, e.from ?? "page"]), [["error", "nexus"], ["warning", "nexus"], ["info", "nexus"], ["error", "nexus"], ["log", "page"]]);
  assert.match(said[0]!.text, /too large to keep/);
  assert.equal(said[4]!.text, "small");
  assert.equal(c.failed(), 0);
});

test("a message over the size limit still ends the connection, whether it would have been held or not", () => {
  const c = connection();
  c.say({ method: "Runtime.consoleAPICalled", params: { type: "log", args: [{ type: "string", value: "z".repeat(65 * 1024 * 1024) }] } });
  assert.equal(c.failed(), 1);
});

test("a large network event, which NEXUS does not read, is dropped; a large answer or paused request is not", async () => {
  const c = connection();
  c.say({ method: "Network.webSocketFrameReceived", params: { response: { payloadData: huge } }, sessionId: "S" });
  assert.equal(c.events.length, 0);
  c.say({ method: "Fetch.requestPaused", params: { requestId: "1", request: { url: huge, method: "GET" } }, sessionId: "S" });
  assert.equal(c.events[0]!.method, "Fetch.requestPaused");
  const answer = c.cdp.send<{ data: string }>("Page.captureScreenshot");
  c.say({ id: 1, result: { data: huge } });
  assert.equal((await answer).data.length, huge.length);
});

test("a browser whose messages keep coming is held until NEXUS's other work has had a turn", async () => {
  const c = connection();
  const say = (): void => c.say({ method: "Page.loadEventFired", params: {} });
  say();
  assert.equal(c.input.paused, 0, "an ordinary message costs no holding");
  const until = Date.now() + 1000;
  while (!c.input.paused && Date.now() < until) say(); // no turn of the loop in between
  assert.deepEqual([c.input.paused, c.input.resumed], [1, 0], "held");
  for (let i = 0; i < 2; i++) await new Promise((done) => setImmediate(done));
  assert.equal(c.input.resumed, 1, "and read again after a turn");
});

test("what is kept of long messages does not keep them whole", () => {
  const logs = new Logs();
  gc();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 100; i++) {
    const text = Buffer.alloc(500_000, 65 + (i % 26)).toString("latin1"); // below the size Node keeps outside the heap
    logs.say("log", text);
    logs.request("GET", text, false);
  }
  gc();
  const grown = process.memoryUsage().heapUsed - before;
  assert.ok(grown < 20 * 1024 * 1024, `${Math.round(grown / 1048576)} MiB held for 200 entries of 2000 characters`);
  assert.equal(logs.console().length, 100);
});
