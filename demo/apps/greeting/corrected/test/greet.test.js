import { test } from "node:test";
import assert from "node:assert/strict";
import { greet } from "../src/greet.js";

test("a name is greeted", () => {
  assert.deepEqual(greet("Ada"), { ok: true, message: "Hello, Ada!" });
});

test("an empty name is refused", () => {
  assert.equal(greet("").ok, false);
});

test("a name of spaces is refused", () => {
  assert.deepEqual(greet("   "), { ok: false, message: "Please enter a name." });
});

test("spaces around a name are not part of it", () => {
  assert.equal(greet("  Ada ").message, "Hello, Ada!");
});
