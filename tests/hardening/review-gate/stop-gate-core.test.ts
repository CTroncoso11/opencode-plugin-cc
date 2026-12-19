import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "../../helpers.mjs";
import { useDataDir } from "../../support.ts";
import { serveV2, type V2Options } from "../../v2-fixture.mjs";
import { makeWorld, realTime, run, type World } from "../../core/fakes.ts";
import { buildStopReviewPrompt, gateOutcome, gateReview } from "../../../plugins/opencode/src/core/stop-gate.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { failureTag, finalAnswer } from "./review-world.ts";

async function setup(t: TestContext, options: V2Options, world: World = {}) {
  useDataDir(t, createTmpDir("opencode-hard-gate"));
  const workspace = createTmpDir("opencode-hard-gate-ws");
  t.after(() => cleanupTmpDir(workspace));
  const server = await serveV2(t, options);
  const answer = (await server.client.readSessionResult(server.sessionID)).message;
  assert.ok(answer);
  const { layer, recorder } = makeWorld({
    client: { ...server.client, serverInfo: { url: server.baseUrl } }, prompt: () => Effect.succeed(answer), ...world,
  });
  return { workspace, layer, recorder };
}

/** A prompt that never finishes; `started` opens once it runs and `state.interrupted` flips when it is interrupted. */
function hangingPrompt() {
  const started = Deferred.makeUnsafe<void>();
  const state = { interrupted: false };
  const prompt = () => Deferred.succeed(started, undefined).pipe(
    Effect.andThen(Effect.never),
    Effect.onInterrupt(() => Effect.sync(() => {
      state.interrupted = true;
    })),
  );
  return { started, state, prompt };
}

async function withEnv(name: string, value: string, body: () => Promise<void>): Promise<void> {
  const previous = process.env[name];
  process.env[name] = value;
  try {
    await body();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

describe("gate review deadline", () => {
  it("counts the timeout from the hook's start, so time already spent shortens the wait", async (t) => {
    const { started, state, prompt } = hangingPrompt();
    const { workspace, layer } = await setup(t, {}, { prompt });
    const drive = Effect.gen(function* () {
      yield* Deferred.await(started);
      yield* TestClock.adjust("1999 millis");
      assert.equal(state.interrupted, false);
      yield* TestClock.adjust("1 millis");
    });
    const { value } = await run(Effect.exit(gateReview({ workspace, startedAt: -1_000, timeoutMs: 3_000 })), layer, drive);
    assert.equal(failureTag(value), "TimeoutExceededError");
    assert.equal(state.interrupted, true);
  });

  it("gives a review that started late at least one millisecond", async (t) => {
    const { started, state, prompt } = hangingPrompt();
    const { workspace, layer } = await setup(t, {}, { prompt });
    const drive = Effect.gen(function* () {
      yield* Deferred.await(started);
      yield* TestClock.adjust("1 millis");
    });
    const { value } = await run(Effect.exit(gateReview({ workspace, startedAt: -10_000, timeoutMs: 1_000 })), layer, drive);
    assert.equal(failureTag(value), "TimeoutExceededError");
    assert.equal(state.interrupted, true);
  });

  it("reads the timeout from OPENCODE_GATE_TIMEOUT_MS", async (t) => {
    const { started, state, prompt } = hangingPrompt();
    const { workspace, layer } = await setup(t, {}, { prompt });
    await withEnv("OPENCODE_GATE_TIMEOUT_MS", "250", async () => {
      const drive = Effect.gen(function* () {
        yield* Deferred.await(started);
        yield* TestClock.adjust("249 millis");
        assert.equal(state.interrupted, false);
        yield* TestClock.adjust("1 millis");
      });
      const { value } = await run(Effect.exit(gateReview({ workspace, startedAt: 0 })), layer, drive);
      assert.equal(failureTag(value), "TimeoutExceededError");
      assert.equal(state.interrupted, true);
    });
  });

  it("falls back to 840 seconds when the variable is not a number", async (t) => {
    const { started, state, prompt } = hangingPrompt();
    const { workspace, layer } = await setup(t, {}, { prompt });
    await withEnv("OPENCODE_GATE_TIMEOUT_MS", "soon", async () => {
      const drive = Effect.gen(function* () {
        yield* Deferred.await(started);
        yield* TestClock.adjust("839999 millis");
        assert.equal(state.interrupted, false);
        yield* TestClock.adjust("1 millis");
      });
      const { value } = await run(Effect.exit(gateReview({ workspace, startedAt: 0 })), layer, drive);
      assert.equal(failureTag(value), "TimeoutExceededError");
      assert.equal(state.interrupted, true);
    });
  });

  it("audits a timed-out review as failed, with the TestClock time", async (t) => {
    const { started, prompt } = hangingPrompt();
    const { workspace, layer, recorder } = await setup(t, {}, { prompt });
    const drive = Effect.gen(function* () {
      yield* Deferred.await(started);
      yield* TestClock.adjust("2 seconds");
    });
    await run(Effect.exit(gateReview({ workspace, startedAt: 0, timeoutMs: 2_000 })), layer, drive);
    const [audit] = recorder.appended;
    assert.equal(audit?.record["status"], "failed");
    assert.equal(audit?.record["createdAt"], "1970-01-01T00:00:00.000Z");
    assert.equal(audit?.record["completedAt"], "1970-01-01T00:00:02.000Z");
    assert.equal(audit?.record["agent"], "plan");
    assert.equal(audit?.record["title"], "Stop review gate");
  });
});

describe("gate review outcomes", () => {
  it("reports a gate model that is not available on stderr and still reviews", async (t) => {
    const { workspace, layer, recorder } = await setup(t, { text: "ALLOW: ok" });
    setConfigValue(GLOBAL_SCOPE, "gate.model", "nobody/model");
    const { value, stderr } = await run(gateReview({ workspace, startedAt: 0 }), layer, realTime);
    assert.deepEqual(value, { ok: true, model: undefined });
    assert.match(stderr.join("\n"), /The gate model nobody\/model \(config gate\.model\) is not available.*Using the OpenCode default model\./);
    assert.equal(recorder.prompts.length, 1);
  });

  it("returns the chosen model with an allowed stop", async (t) => {
    const { workspace, layer } = await setup(t, { text: "ALLOW: ok" });
    setConfigValue(GLOBAL_SCOPE, "gate.model", "vendor/requested");
    const { value, stderr } = await run(gateReview({ workspace, startedAt: 0 }), layer);
    assert.deepEqual(value, { ok: true, model: "vendor/requested" });
    assert.deepEqual(stderr, []);
  });

  it("blocks on an empty answer, and still audits the review as completed", async (t) => {
    const { workspace, layer, recorder } = await setup(t, { text: "" });
    const { value } = await run(gateReview({ workspace, startedAt: 0 }), layer);
    assert.equal(value.ok, false);
    assert.match(value.ok ? "" : value.reason, /returned no final output/);
    assert.equal(recorder.appended.length, 1);
  });

  it("blocks on an answer without content", async (t) => {
    const answer = await finalAnswer(t);
    const { content: _content, ...bare } = answer as typeof answer & { content?: unknown };
    const { workspace, layer } = await setup(t, {}, { prompt: () => Effect.succeed(bare as typeof answer) });
    const { value } = await run(gateReview({ workspace, startedAt: 0 }), layer);
    assert.equal(value.ok, false);
    assert.match(value.ok ? "" : value.reason, /returned no final output/);
  });

  it("turns a failed prompt into a reason to block and audits it as failed", async (t) => {
    const { workspace, layer, recorder } = await setup(t, {}, { prompt: () => Effect.die(new Error("socket closed")) });
    const { value } = await run(gateOutcome({ workspace, startedAt: 0 }), layer);
    assert.deepEqual(value, { ok: false, reason: "The stop-time OpenCode review failed: socket closed" });
    assert.equal(recorder.appended[0]?.record["status"], "failed");
  });

  it("a timeout becomes a reason to block with the limit in it", async (t) => {
    const { started, prompt } = hangingPrompt();
    const { workspace, layer } = await setup(t, {}, { prompt });
    const drive = Effect.gen(function* () {
      yield* Deferred.await(started);
      yield* TestClock.adjust("5 seconds");
    });
    const { value } = await run(gateOutcome({ workspace, startedAt: 0, timeoutMs: 5_000 }), layer, drive);
    assert.deepEqual(value, { ok: false, reason: "The stop-time OpenCode review failed: timeout: the review did not finish within 5000 ms" });
  });

  it("two gates at once review and audit independently", async (t) => {
    const { workspace, layer, recorder } = await setup(t, { text: "ALLOW: ok" });
    const { value } = await run(Effect.all([
      gateOutcome({ workspace, startedAt: 0 }), gateOutcome({ workspace, startedAt: 0 }),
    ], { concurrency: 2 }), layer);
    assert.deepEqual(value, [{ ok: true, model: undefined }, { ok: true, model: undefined }]);
    assert.equal(recorder.sessions.length, 2);
    assert.equal(recorder.appended.length, 2);
  });
});

describe("stop prompt", () => {
  it("trims the Claude response and drops the block when it is blank", () => {
    assert.match(buildStopReviewPrompt("\n  Done.  \n"), /Previous Claude response:\nDone\.\n?/);
    assert.doesNotMatch(buildStopReviewPrompt("   "), /Previous Claude response/);
    assert.doesNotMatch(buildStopReviewPrompt(""), /Previous Claude response/);
  });
});
