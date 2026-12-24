import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, digestOf } from "../src/digest.ts";

test("canonicalJson sorts object keys recursively", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
});

test("digestOf is independent of key order", () => {
  assert.equal(digestOf({ a: 1, b: [1, 2] }), digestOf({ b: [1, 2], a: 1 }));
});

test("digestOf changes when content changes", () => {
  assert.notEqual(digestOf({ a: 1 }), digestOf({ a: 2 }));
});

test("digestOf is a sha256 hex string", () => {
  assert.match(digestOf({ a: 1 }), /^sha256:[0-9a-f]{64}$/);
});

test("canonicalJson rejects values JSON cannot represent faithfully", () => {
  assert.throws(() => canonicalJson({ a: undefined }), /undefined/);
  assert.throws(() => canonicalJson({ a: Number.NaN }), /finite/);
});
