// A role's configuration box says when its choices are not what runs (pscr 9.1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { installFakeDom, textOf } from "../../testkit/fakedom.ts";
import { connectionNotice } from "../../ui/public/config-editor.js";

installFakeDom();

const shown = { note: "SYNTHETIC: this role uses a provider connection, not the team's choice.", connectionName: "Stand-in, build and check" };

test("a role that uses a provider connection is said to, by name, and the team's choice is said not to be what runs", () => {
  const notice = connectionNotice(shown);
  assert.ok(notice);
  const said = textOf(notice as never);
  assert.match(said, /^SYNTHETIC: this role uses a provider connection, not the team's choice\./);
  assert.match(said, /Stand-in, build and check/);
  assert.match(said, /below .*not what runs/);
});

test("nothing is said of a role that runs what the team chose, a billing note included", () => {
  for (const other of [undefined, { note: null, connectionName: "x" }, { note: "This model can draw paid usage credits.", connectionName: "x" }]) assert.equal(connectionNotice(other), null);
});

test("the configuration box puts it above the choices", () => {
  const app = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "app.js"), "utf8");
  const box = app.slice(app.indexOf("function drawConfig()"), app.indexOf("function renderPopAccess()"));
  assert.match(box, /connectionNotice\(p\.team\[pop\.role\]\)/);
  assert.ok(box.indexOf("connectionNotice(") < box.indexOf("choiceEditor("), "it is read before the choices");
});
