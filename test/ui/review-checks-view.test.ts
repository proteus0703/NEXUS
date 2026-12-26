// The Reviewer's check of each requirement, as the conversation shows it (AE-3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewText } from "../../ui/public/conversation.js";

test("a review shows how each requirement stood, how it was checked and where, and what was not checked", () => {
  const said = reviewText({ verdict: "pass", findings: [], checks: [{ requirementId: "R-1", result: "unverified", method: "no browser here", evidence: [{ kind: "file", ref: "src/a.js" }] }], notPerformed: ["the browser test"] });
  for (const part of ["Passed", "R-1", "unverified", "no browser here", "src/a.js", "Not checked", "the browser test"]) assert.ok(said.includes(part), part);
  assert.match(reviewText({ verdict: "pass", findings: [] }), /No check of each requirement was recorded/);
});
