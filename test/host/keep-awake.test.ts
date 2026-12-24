// NEXUS-09: the owner may have this computer kept from sleeping while work runs. It is held only while work runs, is let
// go when the work ends, pauses or is halted, and says what it cannot do.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KeepAwake, windowsHold, type Hold } from "../../src/host/keep-awake.ts";

function fake(start: "held" | "failed" = "held") {
  const world = { enabled: false, working: false, started: 0, released: 0 };
  const hold = (): Hold => {
    world.started += 1;
    let released = false;
    return {
      ready: Promise.resolve(start === "held" ? null : "Windows refused"),
      release: () => { if (!released) { released = true; world.released += 1; } },
    };
  };
  const awake = new KeepAwake({ enabled: () => world.enabled, working: () => world.working, hold });
  const settle = () => new Promise<void>((r) => setImmediate(r));
  return { world, awake, settle };
}

test("nothing is held unless the owner switched it on and work is running", async () => {
  const f = fake();
  f.world.working = true;
  f.awake.check();
  assert.equal(f.awake.status().state, "off");
  f.world.enabled = true; f.world.working = false;
  f.awake.check();
  assert.equal(f.awake.status().state, "idle");
  assert.equal(f.world.started, 0);
});

test("held while work runs, once, and let go when it ends, or the setting is taken back, or NEXUS closes", async () => {
  const f = fake();
  f.world.enabled = true; f.world.working = true;
  f.awake.check(); f.awake.check();
  await f.settle();
  assert.deepEqual([f.world.started, f.awake.status().state], [1, "active"]);
  f.world.working = false;
  f.awake.check();
  assert.deepEqual([f.world.released, f.awake.status().state], [1, "idle"]);
  f.world.working = true; f.awake.check(); await f.settle();
  f.world.enabled = false; f.awake.check();
  assert.deepEqual([f.world.released, f.awake.status().state], [2, "off"]);
  f.world.enabled = true; f.awake.check(); await f.settle();
  f.awake.close(); f.awake.check();
  assert.deepEqual([f.world.started, f.world.released], [3, 3]);
});

test("a hold that fails is said, and is not tried again until the work has ended", async () => {
  const f = fake("failed");
  f.world.enabled = true; f.world.working = true;
  f.awake.check();
  await f.settle();
  f.awake.check(); f.awake.check();
  assert.equal(f.world.started, 1);
  assert.deepEqual([f.awake.status().state, /Windows refused/.test(f.awake.status().detail)], ["failed", true]);
  assert.match(f.awake.status().limits, /restart|update/i);
  f.world.working = false; f.awake.check();
  f.world.working = true; f.awake.check();
  assert.equal(f.world.started, 2);
});

// The real thing, briefly: a program of Windows's own holds the request while its input is open. No setting is changed.
test("on Windows the request is taken and ends with the program that holds it", { skip: process.platform !== "win32" }, async () => {
  const hold = windowsHold();
  assert.equal(await hold.ready, null);
  hold.release();
  assert.equal(await hold.ended, true);
});
