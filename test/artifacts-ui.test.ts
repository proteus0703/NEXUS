// The owner's two acts about generated files (NEXUS-L02), as the page sends them, and what the page is given to show them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROUTES } from "../src/ui/actions.ts";

test("both acts have a route, need the owner's password again and say what they will do", () => {
  const stepUp = readFileSync("src/auth/step-up.ts", "utf8"), confirmation = readFileSync("src/ui/confirmation.ts", "utf8");
  for (const route of ["artifact-folders", "remove-generated-files"] as const) {
    assert.ok((ROUTES as readonly string[]).includes(route), route);
    assert.match(stepUp, new RegExp(`"${route}": \\["files\\.`));
    assert.match(confirmation, new RegExp(`case "${route}":`));
  }
});

test("the page offers the removal where files are listed, and the folders among the project's settings", () => {
  const sheets = readFileSync("ui/public/sheets.js", "utf8"), page = readFileSync("ui/public/normal.js", "utf8"), app = readFileSync("ui/public/app.js", "utf8");
  assert.match(sheets, /\/api\/artifact-folders/);
  assert.match(page, /d\.leftovers/);
  assert.match(app, /\/api\/remove-generated-files/);
});
