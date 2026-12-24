// Panel split arithmetic: whole percentages between 25 and 75, from a pointer position or the keyboard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clampSplit, splitAt, splitByKey } from "../../ui/public/layout.js";
import { SPLIT_MAX, SPLIT_MIN } from "../../src/ui/preferences.ts";

test("splits are whole numbers kept inside the same range the server accepts", () => {
  assert.equal(clampSplit(50.4), 50);
  assert.equal(clampSplit(3), SPLIT_MIN);
  assert.equal(clampSplit(99), SPLIT_MAX);
  assert.equal(clampSplit(Number.NaN), 50);
});

test("a pointer position becomes a percentage of the grid; an unmeasured grid keeps the middle", () => {
  assert.equal(splitAt(300, 100, 800), 25);
  assert.equal(splitAt(580, 100, 800), 60);
  assert.equal(splitAt(0, 100, 800), SPLIT_MIN);
  assert.equal(splitAt(580, 100, 0), 50);
});

test("arrow keys move a splitter, Home and End go to the limits, Enter resets, other keys are ignored", () => {
  assert.equal(splitByKey(50, "ArrowLeft"), 48);
  assert.equal(splitByKey(50, "ArrowUp"), 48);
  assert.equal(splitByKey(50, "ArrowRight"), 52);
  assert.equal(splitByKey(50, "ArrowDown"), 52);
  assert.equal(splitByKey(74, "ArrowRight"), SPLIT_MAX);
  assert.equal(splitByKey(60, "Home"), SPLIT_MIN);
  assert.equal(splitByKey(60, "End"), SPLIT_MAX);
  assert.equal(splitByKey(60, "Enter"), 50);
  assert.equal(splitByKey(60, "a"), null);
});

test("the stylesheet has a rule for every split value, because the page may not set inline styles", () => {
  const css = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "style.css"), "utf8");
  for (let n = SPLIT_MIN; n <= SPLIT_MAX; n++) {
    assert.ok(css.includes(`[data-col="${n}"] { --col-a: ${n}fr; --col-b: ${100 - n}fr; }`), `column ${n}`);
    assert.ok(css.includes(`[data-row="${n}"] { --row-a: ${n}fr; --row-b: ${100 - n}fr; }`), `row ${n}`);
  }
});
