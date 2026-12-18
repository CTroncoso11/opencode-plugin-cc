import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Cause, Deferred, Effect, Exit, Option } from "effect";
import { TestClock } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { useDataDir } from "../support.ts";
import { serveV2, type V2Options } from "../v2-fixture.mjs";
import { makeWorld, run, type World } from "./fakes.ts";
import { buildStopReviewPrompt, gateOutcome, gateReview } from "../../plugins/opencode/src/core/stop-gate.ts";

/** A workspace, a fake server for the client, and its final answer for the gate's prompt. */
async function setup(t: TestContext, options: V2Options, world: World = {}) {
  useDataDir(t, createTmpDir("opencode-core-gate"));
  const workspace = createTmpDir("opencode-core-gate-ws");
  t.after(() => cleanupTmpDir(workspace));
  const server = await serveV2(t, options);
  const answer = (await server.client.readSessionResult(server.sessionID)).message;
  assert.ok(answer);
  const { layer, recorder } = makeWorld({
    client: { ...server.client, serverInfo: { url: server.baseUrl } },
    prompt: () => Effect.succeed(answer),
    ...world,
  });
  return { workspace, layer, recorder };
}

const failureTag = <A, E extends { readonly _tag: string }>(exit: Exit.Exit<A, E>): string | null => {
  if (Exit.isSuccess(exit)) return null;
  const failure = Cause.findErrorOption(exit.cause);
  return Option.isSome(failure) ? failure.value._tag : null;
};

test("the gate allows a stop on ALLOW and audits the completed review", async (t) => {
  const { workspace, layer, recorder } = await setup(t, { text: "ALLOW: only status output" });
  const { value } = await run(gateReview({ workspace, lastAssistantMessage: "Edited app.js.", startedAt: 0 }), layer);
  assert.deepEqual(value, { ok: true, model: undefined });
  assert.deepEqual(recorder.sessions, ["Stop Review Gate"]);
  assert.match(recorder.prompts[0]?.text ?? "", /Previous Claude response:\nEdited app\.js\./);
  const [audit] = recorder.appended;
  assert.equal(audit?.workspace, workspace);
  assert.equal(audit?.record["type"], "gate");
  assert.equal(audit?.record["status"], "completed");
  assert.equal(audit?.record["opencodeSessionId"], "session-1");
});

test("the gate blocks a stop on BLOCK with the reviewer's reason", async (t) => {
  const { workspace, layer } = await setup(t, { text: "BLOCK: app.js lost its export\nmore detail" });
  const { value } = await run(gateReview({ workspace, startedAt: 0 }), layer);
  assert.deepEqual(value, {
    ok: false,
    reason: "OpenCode stop-time review found issues that still need fixes before ending the session: app.js lost its export",
  });
});

test("the gate's watchdog interrupts a review that passes the deadline, on the TestClock, and still audits it", async (t) => {
  const started = Deferred.makeUnsafe<void>();
  const state = { interrupted: false };
  const prompt = () => Deferred.succeed(started, undefined).pipe(
    Effect.andThen(Effect.never),
    Effect.onInterrupt(() => Effect.sync(() => {
      state.interrupted = true;
    })),
  );
  const { workspace, layer, recorder } = await setup(t, {}, { prompt });
  const drive = Effect.gen(function* () {
    yield* Deferred.await(started);
    yield* TestClock.adjust("999 millis");
    assert.equal(state.interrupted, false, "still within the deadline");
    yield* TestClock.adjust("1 millis");
  });
  const { value: exit } = await run(Effect.exit(gateReview({ workspace, startedAt: 0, timeoutMs: 1_000 })), layer, drive);
  assert.equal(failureTag(exit), "TimeoutExceededError");
  assert.equal(state.interrupted, true);
  assert.equal(recorder.appended[0]?.record["status"], "failed");
});

test("a defect in the gate review blocks the stop with its message and still audits it", async (t) => {
  const { workspace, layer, recorder } = await setup(t, {}, { prompt: () => Effect.die(new Error("stop template missing")) });
  const { value } = await run(gateOutcome({ workspace, startedAt: 0 }), layer);
  assert.deepEqual(value, { ok: false, reason: "The stop-time OpenCode review failed: stop template missing" });
  assert.equal(recorder.appended[0]?.record["status"], "failed");
});

test("the stop prompt carries the last Claude response, or nothing", () => {
  assert.match(buildStopReviewPrompt("  Changed $& and $1.  "), /Previous Claude response:\nChanged \$& and \$1\./);
  const empty = buildStopReviewPrompt(undefined);
  assert.doesNotMatch(empty, /Previous Claude response|\{\{/);
});
