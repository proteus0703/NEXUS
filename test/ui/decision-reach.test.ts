// NEXUS-09 (decision 12): on a small screen "Review decision" brings the decision's buttons into view, without putting the
// keyboard on one of them. Layout itself is not checked here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bringToDecision } from "../../ui/public/view.js";

test("the heading takes the keyboard, and the last button of the decision is scrolled into view", () => {
  const done: string[] = [];
  const thing = (name: string) => ({ focus: () => done.push(`focus ${name}`), scrollIntoView: (o: { block: string }) => done.push(`scroll ${name} ${o.block}`), tabIndex: 0 });
  const title = thing("title"), approve = thing("approve"), reject = thing("reject");
  bringToDecision({ querySelectorAll: () => [approve, reject] } as never, title as never);
  assert.deepEqual(done, ["focus title", "scroll reject nearest"]);
  assert.equal(title.tabIndex, -1);
  done.length = 0;
  bringToDecision({ querySelectorAll: () => [] } as never, title as never);
  assert.deepEqual(done, ["focus title"]);
});
