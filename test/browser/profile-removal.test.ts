// A browser's profile is removed without holding up anything else (review D, D-1). No browser is involved.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeProfile } from "../../src/browser/profile.ts";
import { tempDir } from "../../testkit/tmp.ts";

const t = tempDir("profile-");
after(() => t.cleanup());

test("the event loop goes on turning while a profile is removed", async () => {
  const profile = join(t.dir, "profile");
  const cache = join(profile, "Default", "Cache");
  mkdirSync(cache, { recursive: true });
  for (let i = 0; i < 200; i++) writeFileSync(join(cache, `f_${i}`), "x");
  let turns = 0, over = false;
  const turn = (): void => { if (!over) { turns++; setImmediate(turn); } };
  setImmediate(turn);
  await removeProfile(profile);
  over = true;
  assert.equal(existsSync(profile), false);
  assert.ok(turns > 0, "nothing else ran until the profile was gone");
});
