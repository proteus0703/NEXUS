// One NEXUS per data folder: a second one would treat the first one's work in progress as left over from a crash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { claimDataFolder } from "../../src/ui/instance.ts";
import { tempDir } from "../../testkit/tmp.ts";

test("a data folder is held by one instance at a time", () => {
  const t = tempDir("instance-");
  const first = claimDataFolder(t.dir);
  assert.throws(() => claimDataFolder(t.dir), { code: "ALREADY_RUNNING" });
  first.release();
  claimDataFolder(t.dir).release();
  t.cleanup();
});
