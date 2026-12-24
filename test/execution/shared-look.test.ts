import { test } from "node:test";
import assert from "node:assert/strict";
import { sharedLook } from "../../src/execution/shared-look.ts";

test("askers during a look share the next one, and are answered in the order they asked", async () => {
  const finish: Array<() => void> = [];
  let looks = 0;
  const ask = sharedLook(() => { const n = ++looks; return new Promise<number>((done) => finish.push(() => done(n))); });
  const order: string[] = [];
  const a = ask().then((n) => order.push(`a:${n}`));
  const b = ask().then((n) => order.push(`b:${n}`));
  const c = ask().then((n) => order.push(`c:${n}`));
  assert.equal(looks, 1, "one at a time");
  finish[0]!();
  await a;
  await new Promise((r) => setImmediate(r));
  assert.equal(looks, 2, "one more for those who asked meanwhile");
  finish[1]!();
  await Promise.all([b, c]);
  assert.deepEqual(order, ["a:1", "b:2", "c:2"]);
});

test("a look that fails fails those who waited for it, and the next one is made afresh", async () => {
  let looks = 0;
  const ask = sharedLook(async () => { if (++looks === 1) throw new Error("no listing"); return looks; });
  const first = ask();
  const second = ask();
  await assert.rejects(first, /no listing/);
  assert.equal(await second, 2);
  assert.equal(await ask(), 3);
});
