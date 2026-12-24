// Telling messages apart (NEXUS-04B §5.3): owner, agent, handover, system, approval request, error and warning.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { conversationFor, messageType } from "../../ui/public/conversation.js";
import { buildAssignmentModel } from "../../src/ui/readmodel.ts";
import type { DemoEnv } from "../../src/ui/demo-env.ts";
import { cleanupScratch, demoEnv } from "./harness.ts";

after(cleanupScratch);

const model = (env: DemoEnv, id: string) => buildAssignmentModel({ engine: env.engine, db: env.db, inFlight: new Set(), confirmable: () => true }, "DEMO-1", id)!;

test("approval requests, warnings, errors and plain notices are different types", async () => {
  const env = await demoEnv();
  assert.deepEqual([...new Set(conversationFor("architect", model(env, "A-2"), []).map(messageType))], ["handover", "agent", "owner", "approval"]);
  env.engine.halt(env.credential, "test");
  assert.equal(messageType(conversationFor("reviewer", model(env, "A-2"), []).at(-1)!), "warning", "a halt is a warning");
  const m = model(env, "A-2");
  m.panels.reviewer.runs[0]!.status = "failed";
  const failed = conversationFor("reviewer", m, []).find((i) => i.key.endsWith("-r"))!;
  assert.equal(messageType(failed), "error");
  assert.equal(messageType({ ...failed, level: undefined, tone: "done" }), "system");
  env.close();
});

test("a pause the owner made is a plain notice, not a warning", async () => {
  const env = await demoEnv();
  env.engine.start("DEMO-1", "A-3");
  env.engine.pause(env.credential, "DEMO-1", "A-3");
  assert.equal(messageType(conversationFor("reviewer", model(env, "A-3"), []).at(-1)!), "system");
  env.close();
});

test("an unsent message keeps the description of its attachments and stays marked as not sent", async () => {
  const env = await demoEnv();
  const note = { role: "architect" as const, at: "2999-01-01T00:00:00.000Z", text: "see file", files: [{ name: "a.md", size: 100, kind: "markdown" as const }] };
  const last = conversationFor("architect", model(env, "A-1"), [note]).at(-1)!;
  assert.equal(messageType(last), "note");
  assert.deepEqual(last.files, note.files);
  env.close();
});
