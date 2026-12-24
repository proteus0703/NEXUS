// NEXUS-06, Stream G item D: what each divider answers to, and that it can be seen and found.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { splitByKey } from "../../ui/public/layout.js";

const PUBLIC = join(import.meta.dirname, "..", "..", "ui", "public");

test("the column divider answers to left and right, the row divider to up and down, both to Home, End and Enter", () => {
  assert.equal(splitByKey(50, "ArrowLeft", "col"), 48);
  assert.equal(splitByKey(50, "ArrowUp", "col"), null);
  assert.equal(splitByKey(50, "ArrowDown", "col"), null);
  assert.equal(splitByKey(50, "ArrowDown", "row"), 52);
  assert.equal(splitByKey(50, "ArrowLeft", "row"), null);
  for (const axis of ["col", "row"] as const) {
    assert.equal(splitByKey(60, "Home", axis), 25);
    assert.equal(splitByKey(60, "End", axis), 75);
    assert.equal(splitByKey(60, "Enter", axis), 50);
  }
});

test("dividers state their range, carry a visible grip, and the crossing moves both", () => {
  const html = readFileSync(join(PUBLIC, "index.html"), "utf8");
  for (const id of ["split-col", "split-row"]) {
    const tag = new RegExp(`<div id="${id}"[^>]*>`).exec(html)![0];
    assert.match(tag, /role="separator"/);
    assert.match(tag, /tabindex="0"/);
    assert.match(tag, /aria-valuemin="25"/);
    assert.match(tag, /aria-valuemax="75"/);
    assert.match(tag, /title="[^"]*[Dd]rag[^"]*"/);
  }
  assert.match(html, /<div id="split-cross"[^>]*aria-hidden="true"/);
  const css = readFileSync(join(PUBLIC, "style.css"), "utf8");
  assert.ok(css.includes(".splitter::after"), "a grip is drawn");
  assert.ok(css.includes("#split-cross { grid-area: 2 / 2"), "the crossing is its own target");
});
