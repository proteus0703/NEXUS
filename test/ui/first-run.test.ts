// Before there is anything: the page says there is no project, not no assignment, and offers to make one. On a phone the
// project list, which holds the only other "New project", is behind a button (NEXUS-07, Stream H).
import { test } from "node:test";
import assert from "node:assert/strict";
import { byTag, installFakeDom, textOf } from "../../testkit/fakedom.ts";
import { nothingYet } from "../../ui/public/normal.js";

installFakeDom();

test("with no project at all it says so and offers New project", () => {
  let asked = 0;
  const shown = nothingYet({ hasProject: false, loading: false, newProject: () => { asked++; } });
  assert.match(textOf(shown), /No project yet\./);
  assert.doesNotMatch(textOf(shown), /assignment yet/i);
  const [button] = byTag(shown, "button");
  assert.equal(button!.textContent, "New project");
  assert.equal(asked, 0);
  button!.click();
  assert.equal(asked, 1);
  assert.equal(byTag(nothingYet({ hasProject: false, loading: false }), "button").length, 0, "the conversations only say it");
});

test("with a project and no assignment it asks for one, and while one loads it says so", () => {
  const text = (hasProject: boolean, loading: boolean) => textOf(nothingYet({ hasProject, loading, newProject: () => {} }));
  assert.match(text(true, false), /No assignment yet\. Choose New assignment to create one\./);
  assert.match(text(true, true), /Loading the conversation/);
  assert.equal(byTag(nothingYet({ hasProject: true, loading: false, newProject: () => {} }), "button").length, 0);
});
