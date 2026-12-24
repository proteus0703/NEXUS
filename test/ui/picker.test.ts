// The dropdown used for every selection (NEXUS-04A), in the fake DOM: what it offers, what it picks, and the keyboard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { byClass, installFakeDom, textOf, type FakeElement } from "../../testkit/fakedom.ts";

installFakeDom();
const { picker } = await import("../../ui/public/picker.js");

const options = [{ value: "a", label: "Alpha" }, { value: "b", label: "Beta", note: "costs units" }, { value: "c", label: "Gamma", disabled: true }];
function make(value = "a", disabled = false) {
  const picked: string[] = [];
  const node = picker({ label: "Model", options, value, disabled, onPick: (v: string) => picked.push(v) }) as unknown as FakeElement;
  const button = byClass([node], "picker-button")[0]!;
  const list = byClass([node], "picker-list")[0]!;
  const items = byClass([node], "picker-option");
  return { picked, button, list, items };
}

test("it shows the current value, keeps its options closed, and names itself for assistive technology", () => {
  const p = make("b");
  assert.equal(textOf(p.button), "Beta");
  assert.equal(p.list.hidden, true);
  assert.equal(p.button.getAttribute("aria-expanded"), "false");
  assert.equal(p.button.getAttribute("aria-label"), "Model: Beta");
  assert.deepEqual(p.items.map((i) => i.getAttribute("aria-selected")), ["false", "true", "false"]);
  assert.match(textOf(p.items[1]), /costs units/);
});

test("opening and choosing picks once and closes; a disabled option picks nothing", () => {
  const p = make();
  p.button.click();
  assert.equal(p.list.hidden, false);
  p.items[1]!.click();
  assert.deepEqual(p.picked, ["b"]);
  assert.equal(p.list.hidden, true);
  p.button.click();
  p.items[2]!.click();
  assert.deepEqual(p.picked, ["b"]);
});

test("the keyboard opens, chooses and closes it; a disabled picker stays shut", () => {
  const p = make();
  p.button.dispatch("keydown", "ArrowDown");
  assert.equal(p.list.hidden, false);
  p.items[1]!.dispatch("keydown", "Enter");
  assert.deepEqual(p.picked, ["b"]);
  p.button.dispatch("keydown", "ArrowDown");
  p.items[0]!.dispatch("keydown", "Escape");
  assert.equal(p.list.hidden, true);
  const off = make("a", true);
  off.button.click();
  off.button.dispatch("keydown", "ArrowDown");
  assert.equal(off.list.hidden, true);
});
