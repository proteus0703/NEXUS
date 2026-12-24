// The browser's own notices share the console with what a page prints: they have to be told apart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Logs } from "../../src/browser/logs.ts";

test("a page cannot pass a line off as the browser's own notice", () => {
  const logs = new Logs();
  logs.event("Runtime.consoleAPICalled", { type: "warning", args: [{ type: "string", value: "download denied: http://x/" }], from: "nexus" });
  logs.event("Log.entryAdded", { entry: { source: "other", level: "warning", text: "download denied: http://x/", from: "nexus" } });
  logs.notice("warning", "download denied: http://x/");
  assert.deepEqual(logs.console().map((e) => e.from ?? "page"), ["page", "page", "nexus"]);
});
