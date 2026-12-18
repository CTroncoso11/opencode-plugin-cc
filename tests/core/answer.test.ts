import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit, Option } from "effect";
import { TestClock } from "effect/testing";
import { answer } from "../../plugins/opencode/src/core/commands/answer.ts";
import { exitCodeOf } from "../../plugins/opencode/src/core/errors.ts";
import type { InboxItem } from "../../plugins/opencode/src/core/domain/inbox.ts";
import { formItem, permissionItem } from "../../plugins/opencode/src/lib/inbox.ts";
import { isRecord } from "../../plugins/opencode/src/lib/json.ts";
import { jsonField } from "../support.ts";
import { job, makeWorld, run, WORKSPACE, type World } from "./fakes.ts";

const T0 = Date.parse("2026-03-01T10:00:00.000Z");

const question = formItem({
  id: "frm_color", title: "Questions", metadata: { kind: "question" },
  fields: [{ key: "q0", type: "string", title: "Color", options: [{ value: "Red", label: "Red" }, { value: "Blue", label: "Blue" }] }],
});
const permission = permissionItem({ id: "per_shell", action: "shell", resources: ["npm test"], save: ["npm *"] });

const waiting = job({ id: "task-ask1", type: "task", status: "waiting-input", opencodeSessionId: "ses_1" });
const isolated = job({ ...waiting, id: "task-iso1", worktree: { path: "/work/wt", branch: "opencode/task-iso1", base: "abc" } });

const world = (inbox: ReadonlyArray<InboxItem> | undefined, jobs = [waiting, isolated]): World => ({
  states: { [WORKSPACE]: { jobs } },
  ...(inbox ? { inbox } : {}),
});

const answerAt = (argv: ReadonlyArray<string>) => Effect.andThen(TestClock.setTime(T0), answer(argv));

const failureOf = async (inbox: ReadonlyArray<InboxItem> | undefined, argv: ReadonlyArray<string>, jobs?: ReturnType<typeof job>[]) => {
  const { layer, recorder } = makeWorld(world(inbox, jobs));
  const out = await run(Effect.exit(answerAt(argv)), layer);
  const failure = Exit.findErrorOption(out.value);
  assert.ok(Option.isSome(failure), "the command fails");
  return { error: failure.value, recorder };
};

test("answer replies to the first waiting item and lists what still waits", async () => {
  const { layer, recorder } = makeWorld(world([permission, question]));
  const out = await run(answerAt(["task-ask", "yes", "go", "ahead"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(recorder.inboxReads, [{ directory: WORKSPACE, sessionId: "ses_1" }]);
  assert.deepEqual(recorder.inboxReplies, [
    { sessionId: "ses_1", itemId: "per_shell", reply: { decision: "once", message: "go ahead", summary: "once (go ahead)" } },
  ]);
  assert.deepEqual(recorder.inboxSaves, [{ workspace: WORKSPACE, jobId: "task-ask1", items: [question], answered: ["per_shell"] }]);
  assert.deepEqual(out.stdout, [[
    "Answered permission per_shell of job task-ask1: once (go ahead).",
    "",
    "Still waiting:",
    "- Question `frm_color`: Color",
    "  Options: 1) Red; 2) Blue",
  ].join("\n")]);
});

test("answer --json picks an item by prefix and prints the reply, in the job's worktree", async () => {
  const { layer, recorder } = makeWorld(world([permission, question]));
  const out = await run(answerAt(["task-iso1", "--item", "frm", "--json", "2"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(recorder.inboxReads, [{ directory: "/work/wt", sessionId: "ses_1" }]);
  const printed = out.stdout.join("\n");
  assert.deepEqual(jsonField(printed), {
    jobId: "task-iso1", workspace: WORKSPACE, item: { id: "frm_color", kind: "question" },
    reply: { answer: { q0: "Blue" } }, summary: "q0 = Blue", remaining: [permission],
  });
  const parsed: unknown = JSON.parse(printed);
  assert.ok(isRecord(parsed));
  assert.deepEqual(Object.keys(parsed), ["jobId", "workspace", "item", "reply", "summary", "remaining"]);
});

test("answer --reject dismisses a question and records when, from the clock", async () => {
  const { layer, recorder } = makeWorld(world([question]));
  const out = await run(answerAt(["task-ask1", "--reject", "decide", "yourself"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(recorder.inboxReplies.map((entry) => entry.reply), [
    { dismissed: true, message: "decide yourself", summary: "dismissed (decide yourself)" },
  ]);
  assert.deepEqual(recorder.upserts, [{
    workspace: WORKSPACE, job: { id: "task-ask1", dismissedInput: { id: "frm_color", at: new Date(T0).toISOString() } },
  }]);
  assert.match(out.stdout.join("\n"), /ends OpenCode's current step[\s\S]*wait-and-result task-ask1\n[\s\S]*followup task-ask1 "<message>"/);
  assert.doesNotMatch(out.stdout.join("\n"), /OpenCode continues/);
});

test("answer with the last item says OpenCode continues", async () => {
  const { layer } = makeWorld(world([question]));
  const out = await run(answerAt(["task-ask1", "red"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(out.stdout, [
    "Answered question frm_color of job task-ask1: q0 = Red.\nOpenCode continues. Wait for the result with: wait-and-result task-ask1",
  ]);
});

test("answer checks its arguments before it reads any job", async () => {
  for (const [argv, pattern] of [[[], /needs a job ID/], [["task-ask1"], /Give the answer text/]] as const) {
    const { error, recorder } = await failureOf([question], argv);
    assert.equal(error._tag, "UsageError");
    assert.match(error.message, pattern);
    assert.equal(exitCodeOf(error), 3);
    assert.deepEqual(recorder.inboxReads, []);
  }
});

test("answer reports a missing job, a finished job and a job without a session", async () => {
  const missing = await failureOf([question], ["task-missing", "yes"]);
  assert.equal(missing.error._tag, "NotFoundError");
  assert.equal(exitCodeOf(missing.error), 4);

  const done = await failureOf([question], ["task-done1", "yes"], [job({ id: "task-done1", status: "completed", opencodeSessionId: "ses_2" })]);
  assert.equal(done.error.message, "Job task-done1 is completed; nothing waits for an answer.");
  assert.equal(exitCodeOf(done.error), 1);

  const fresh = await failureOf([question], ["task-new1", "yes"], [job({ id: "task-new1", status: "running" })]);
  assert.equal(fresh.error.message, "Job task-new1 has no OpenCode session yet.");
  assert.deepEqual(fresh.recorder.inboxReads, []);
});

test("answer clears a stale inbox when nothing waits, and sends nothing for an answer that does not fit", async () => {
  const empty = await failureOf([], ["task-ask1", "yes"]);
  assert.equal(empty.error.message, "Job task-ask1 has no question or permission request waiting.");
  assert.deepEqual(empty.recorder.inboxSaves, [{ workspace: WORKSPACE, jobId: "task-ask1", items: [], answered: [] }]);

  const bad = await failureOf([question], ["task-ask1", "green"]);
  assert.equal(bad.error._tag, "UsageError");
  assert.match(bad.error.message, /"green" is not an option for Color/);
  assert.deepEqual(bad.recorder.inboxReplies, []);
  assert.deepEqual(bad.recorder.inboxSaves, []);

  const unknown = await failureOf([question], ["task-ask1", "--item", "zzz", "red"]);
  assert.match(unknown.error.message, /No waiting item matches --item zzz\. Waiting: frm_color\./);
});

test("answer fails like the service when OpenCode cannot be reached", async () => {
  const { error } = await failureOf(undefined, ["task-ask1", "yes"]);
  assert.equal(error._tag, "OpenCodeError");
  assert.equal(exitCodeOf(error), 1);
});
