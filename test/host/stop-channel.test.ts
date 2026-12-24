// The stop requests of NEXUS's launcher (NEXUS-08): a NEXUS started without administrator rights has no console to take
// Ctrl+C from, so the launcher says it on standard input.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { STOP_LINE, listenForStop } from "../../src/host/stop-channel.ts";

const settle = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

function channel(env: Record<string, string> = { NEXUS_STOP_CHANNEL: "stdin" }): { input: PassThrough; asked: () => number; listening: boolean } {
  const input = new PassThrough();
  let asked = 0;
  const listening = listenForStop(input, () => { asked++; }, env);
  return { input, asked: () => asked, listening };
}

test("each stop line asks once, however it is cut up; anything else asks nothing", async () => {
  const c = channel();
  assert.equal(c.listening, true);
  c.input.write("hello\nnot " + STOP_LINE + "\n" + STOP_LINE.slice(0, 3));
  await settle();
  assert.equal(c.asked(), 0);
  c.input.write(STOP_LINE.slice(3) + "\r\n");
  await settle();
  assert.equal(c.asked(), 1);
  c.input.write(STOP_LINE + "\n" + STOP_LINE + "\n");
  await settle();
  assert.equal(c.asked(), 3, "a second request is what stops without waiting");
});

test("the launcher going away is a request to stop, but not a second one after a line", async () => {
  const gone = channel();
  gone.input.end();
  await settle();
  await settle();
  assert.equal(gone.asked(), 1);

  const after = channel();
  after.input.end(STOP_LINE + "\n");
  await settle();
  await settle();
  assert.equal(after.asked(), 1);
});

test("without the launcher's variable standard input is left alone", async () => {
  for (const env of [{}, { NEXUS_STOP_CHANNEL: "" }, { NEXUS_STOP_CHANNEL: "file" }]) {
    const c = channel(env as Record<string, string>);
    assert.equal(c.listening, false);
    c.input.write(STOP_LINE + "\n");
    c.input.end();
    await settle();
    assert.equal(c.asked(), 0);
  }
});
