import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import {
  COALESCE_MS, EVENT_FALLBACK_POLL_MS, MIN_WAKE_GAP_MS, SETTLE_POLL_MS, SETTLE_RETRIES,
} from "../../plugins/opencode/src/lib/session-events.ts";
import { watchSession, type SessionWake } from "../../plugins/opencode/src/core/opencode/session-wake.ts";
import { FakeEventStream, flush } from "../hardening/runtime-ux/helpers.ts";

const SESSION = "ses_1";
const POLL = 40;
const forSession = (type: string, sessionID: string = SESSION) => ({ type, data: { sessionID } });

type Scenario<A> = (stream: FakeEventStream) => Effect.Effect<A, never, Scope.Scope>;

/** Run a scenario on the TestClock with a stream the test drives; the scope ends with it. */
const scenario = <A>(body: Scenario<A>): Promise<A> => {
  const stream = new FakeEventStream();
  return Effect.runPromise(body(stream).pipe(Effect.scoped, Effect.provide(TestClock.layer())));
};

/** Move the TestClock, then let the promise work of the stream run. */
const advance = (ms: number) => TestClock.adjust(ms).pipe(Effect.andThen(Effect.promise(flush)));
const settle = Effect.promise(flush);

const isDone = (fiber: Fiber.Fiber<unknown, unknown>): boolean => fiber.pollUnsafe() !== undefined;

const start = (wake: SessionWake, pollMs = 10_000) => Effect.forkChild(wake.next(pollMs));

/** A watch whose stream has connected and whose first wake and minimum gap are over. */
const connected = (stream: FakeEventStream) =>
  Effect.gen(function* () {
    const wake = yield* watchSession(stream.subscribeEvents, SESSION);
    const first = yield* start(wake, POLL);
    yield* settle;
    stream.push({ type: "server.connected" });
    yield* settle;
    yield* advance(COALESCE_MS);
    yield* Fiber.join(first);
    yield* advance(MIN_WAKE_GAP_MS);
    return wake;
  });

describe("watchSession without an event stream", () => {
  it("polls: next ends after the poll interval and the watch is never live", () => scenario(() => Effect.gen(function* () {
    const wake = yield* watchSession(undefined, SESSION);
    const wait = yield* start(wake, POLL);
    yield* advance(POLL - 1);
    assert.equal(isDone(wait), false);
    yield* advance(1);
    assert.equal(isDone(wait), true);
    assert.equal(yield* wake.live, false);
  })));

  it("an interrupted wait leaves no timer behind", () => scenario(() => Effect.gen(function* () {
    const wake = yield* watchSession(undefined, SESSION);
    const wait = yield* start(wake);
    yield* advance(20);
    yield* Fiber.interrupt(wait);
    assert.equal(isDone(wait), true);
    const again = yield* start(wake, 30);
    yield* advance(30);
    assert.equal(isDone(again), true);
  })));
});

describe("watchSession with an event stream", () => {
  it("subscribes with an abort signal and the wake types, and closes the connection with the scope", async () => {
    const stream = new FakeEventStream();
    await Effect.runPromise(Effect.gen(function* () {
      yield* watchSession(stream.subscribeEvents, SESSION);
      yield* settle;
      const [options] = stream.subscriptions;
      assert.ok(options?.signal instanceof AbortSignal);
      assert.ok(options.types?.includes("session.idle"));
      assert.ok(options.types?.includes("experimental.job.updated"));
      assert.equal(options.signal?.aborted, false);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())));
    assert.equal(stream.subscriptions[0]?.signal?.aborted, true);
  });

  it("is live after server.connected and wakes the loop as soon as the events coalesce", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* watchSession(stream.subscribeEvents, SESSION);
    assert.equal(yield* wake.live, false);
    const wait = yield* start(wake);
    yield* settle;
    stream.push({ type: "server.connected" });
    yield* settle;
    assert.equal(isDone(wait), false);
    yield* advance(COALESCE_MS);
    assert.equal(isDone(wait), true);
    assert.equal(yield* wake.live, true);
  })));

  it("a second server.connected wakes the loop again and the watch stays live", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    const wait = yield* start(wake);
    yield* settle;
    stream.push({ type: "server.connected" });
    yield* settle;
    yield* advance(COALESCE_MS);
    assert.equal(isDone(wait), true);
    assert.equal(yield* wake.live, true);
  })));

  it("waits the fallback interval, not the short poll, while the stream is live", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    const wait = yield* start(wake, 30);
    yield* advance(EVENT_FALLBACK_POLL_MS - 1);
    assert.equal(isDone(wait), false);
    yield* advance(1);
    assert.equal(isDone(wait), true);
  })));

  it("ignores events of other sessions and types the loop does not wake on", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    stream.push(forSession("session.idle", "other"));
    stream.push(forSession("message.part.delta"));
    stream.push({ type: "session.idle" });
    yield* settle;
    const wait = yield* start(wake);
    yield* advance(EVENT_FALLBACK_POLL_MS - 1);
    assert.equal(isDone(wait), false);
    yield* advance(1);
    assert.equal(isDone(wait), true);
  })));

  it("wakes for an event that ends a run, then re-checks every settle interval", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    const first = yield* start(wake);
    yield* settle;
    stream.push(forSession("session.idle"));
    yield* settle;
    yield* advance(COALESCE_MS);
    assert.equal(isDone(first), true);
    const second = yield* start(wake);
    yield* advance(SETTLE_POLL_MS - 1);
    assert.equal(isDone(second), false);
    yield* advance(1);
    assert.equal(isDone(second), true);
  })));

  it("the settle re-checks run out after SETTLE_RETRIES, then the normal interval is back", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    const first = yield* start(wake);
    yield* settle;
    stream.push(forSession("session.execution.succeeded"));
    yield* settle;
    yield* advance(COALESCE_MS);
    assert.equal(isDone(first), true);
    for (let i = 0; i < SETTLE_RETRIES; i++) {
      const recheck = yield* start(wake);
      yield* advance(SETTLE_POLL_MS);
      assert.equal(isDone(recheck), true, `re-check ${i + 1}`);
    }
    const normal = yield* start(wake);
    yield* advance(EVENT_FALLBACK_POLL_MS - 1);
    assert.equal(isDone(normal), false);
    yield* advance(1);
    assert.equal(isDone(normal), true);
  })));

  it("a settle event renews the settle re-checks", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    for (let round = 0; round < 2; round++) {
      const woken = yield* start(wake);
      yield* settle;
      stream.push(forSession("session.idle"));
      yield* settle;
      yield* advance(COALESCE_MS);
      assert.equal(isDone(woken), true);
      const recheck = yield* start(wake);
      yield* advance(SETTLE_POLL_MS);
      assert.equal(isDone(recheck), true);
    }
  })));

  it("wakes for a job event that names the session in data.info", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    const wait = yield* start(wake);
    yield* settle;
    stream.push({ type: "experimental.job.updated", data: { info: { sessionID: SESSION } } });
    yield* settle;
    yield* advance(COALESCE_MS);
    assert.equal(isDone(wait), true);
  })));

  it("limits activity wakes to one per minimum gap", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    const first = yield* start(wake);
    yield* settle;
    stream.push(forSession("session.tool.called"));
    yield* settle;
    yield* advance(COALESCE_MS);
    assert.equal(isDone(first), true);
    const second = yield* start(wake);
    yield* settle;
    stream.push(forSession("session.tool.success"));
    yield* settle;
    yield* advance(MIN_WAKE_GAP_MS + COALESCE_MS - 1);
    assert.equal(isDone(second), false);
    yield* advance(1);
    assert.equal(isDone(second), true);
  })));

  it("an event that ends a run skips the minimum gap", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    const first = yield* start(wake);
    yield* settle;
    stream.push(forSession("session.tool.called"));
    yield* settle;
    yield* advance(COALESCE_MS);
    assert.equal(isDone(first), true);
    const urgent = yield* start(wake);
    yield* settle;
    stream.push(forSession("session.execution.failed"));
    yield* settle;
    yield* advance(COALESCE_MS);
    assert.equal(isDone(urgent), true);
  })));

  for (const order of [["session.tool.called", "session.idle"], ["session.idle", "session.tool.called"]] as const) {
    it(`two events that coalesce keep the settle flag of either: ${order.join(" then ")}`, () => scenario((stream) => Effect.gen(function* () {
      const wake = yield* connected(stream);
      const first = yield* start(wake);
      yield* settle;
      stream.push(forSession("session.tool.called"));
      yield* settle;
      yield* advance(COALESCE_MS);
      assert.equal(isDone(first), true);
      const woken = yield* start(wake);
      yield* settle;
      for (const type of order) stream.push(forSession(type));
      yield* settle;
      yield* advance(COALESCE_MS);
      assert.equal(isDone(woken), true, "no minimum gap wait");
      const recheck = yield* start(wake);
      yield* advance(SETTLE_POLL_MS);
      assert.equal(isDone(recheck), true, "the settle re-checks are on");
    })));
  }

  it("returns after the coalesce delay, not the poll, when an event arrived between two calls", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    stream.push(forSession("permission.asked"));
    yield* settle;
    const wait = yield* start(wake);
    yield* advance(COALESCE_MS);
    assert.equal(isDone(wait), true);
  })));

  it("an interruption during the wait for the minimum gap ends the wait", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    const first = yield* start(wake);
    yield* settle;
    stream.push(forSession("session.tool.called"));
    yield* settle;
    yield* advance(COALESCE_MS);
    yield* Fiber.join(first);
    const gapped = yield* start(wake);
    yield* settle;
    stream.push(forSession("session.tool.success"));
    yield* settle;
    yield* advance(MIN_WAKE_GAP_MS / 2);
    assert.equal(isDone(gapped), false);
    yield* Fiber.interrupt(gapped);
    assert.equal(isDone(gapped), true);
  })));

  it("an interruption during the coalesce delay ends the wait", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    const wait = yield* start(wake);
    yield* settle;
    stream.push(forSession("session.status"));
    yield* settle;
    yield* advance(COALESCE_MS / 2);
    assert.equal(isDone(wait), false);
    yield* Fiber.interrupt(wait);
    assert.equal(isDone(wait), true);
  })));

  it("falls back to polling when the stream ends", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    assert.equal(yield* wake.live, true);
    stream.end();
    yield* settle;
    assert.equal(yield* wake.live, false);
    const wait = yield* start(wake, 30);
    yield* advance(29);
    assert.equal(isDone(wait), false);
    yield* advance(1);
    assert.equal(isDone(wait), true);
  })));

  it("falls back to polling when the stream throws, and the stream's end wakes a waiting loop", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* connected(stream);
    const wait = yield* start(wake);
    yield* settle;
    stream.fail(new Error("socket closed"));
    yield* settle;
    yield* advance(COALESCE_MS);
    assert.equal(isDone(wait), true);
    assert.equal(yield* wake.live, false);
  })));

  it("a stream that throws before server.connected never goes live and the loop keeps polling", () => scenario((stream) => Effect.gen(function* () {
    const wake = yield* watchSession(stream.subscribeEvents, SESSION);
    stream.fail(new Error("refused"));
    yield* settle;
    assert.equal(yield* wake.live, false);
    const wait = yield* start(wake, POLL);
    yield* advance(POLL - 1);
    assert.equal(isDone(wait), false);
    yield* advance(1);
    assert.equal(isDone(wait), true);
    assert.equal(yield* wake.live, false);
  })));
});
