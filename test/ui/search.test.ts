// Searching the conversation on screen (NEXUS-04B §5.4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { countText, splitMatches, stepMatch } from "../../ui/public/search.js";

test("text is split into the parts that match and the parts that do not, ignoring case", () => {
  assert.deepEqual(splitMatches("Exit code and exit status", "exit"), [
    { text: "Exit", hit: true }, { text: " code and ", hit: false }, { text: "exit", hit: true }, { text: " status", hit: false },
  ]);
  assert.deepEqual(splitMatches("nothing here", "zzz"), [{ text: "nothing here", hit: false }]);
  assert.deepEqual(splitMatches("as is", ""), [{ text: "as is", hit: false }]);
  assert.deepEqual(splitMatches("a.b (c)", "."), [{ text: "a", hit: false }, { text: ".", hit: true }, { text: "b (c)", hit: false }], "the query is plain text, not a pattern");
  assert.deepEqual(splitMatches("aaaa", "aa"), [{ text: "aa", hit: true }, { text: "aa", hit: true }]);
  assert.equal(splitMatches("İstanbul exit", "exit").map((p) => p.text).join(""), "İstanbul exit", "nothing is lost when lower-casing changes a length");
});

test("previous and next wrap around the matches", () => {
  assert.equal(stepMatch(0, 3, 1), 1);
  assert.equal(stepMatch(2, 3, 1), 0);
  assert.equal(stepMatch(0, 3, -1), 2);
  assert.equal(stepMatch(5, 0, 1), 0);
  assert.equal(stepMatch(7, 3, 0), 2, "an index past the end is pulled back when matches disappear");
});

test("the match count says where you are", () => {
  assert.equal(countText("", 0, 0), "");
  assert.equal(countText("x", 0, 0), "No matches");
  assert.equal(countText("x", 0, 1), "1 of 1");
  assert.equal(countText("x", 2, 5), "3 of 5");
});
