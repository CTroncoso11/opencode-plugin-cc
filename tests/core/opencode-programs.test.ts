import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { Cause, Deferred, Effect, Exit, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { OpenCodeError } from "../../plugins/opencode/src/core/errors.ts";
import { apiOf } from "../../plugins/opencode/src/core/opencode/client.ts";
import { listModelsSettled } from "../../plugins/opencode/src/core/opencode/models.ts";
import { isTimedOut } from "../../plugins/opencode/src/core/opencode/request.ts";
import { sendPrompt, waitForSession } from "../../plugins/opencode/src/core/opencode/session-wait.ts";
import type { RecordedCall } from "../v2-fixture.d.mts";
import { serveV2 } from "../v2-fixture.mjs";

const interrupts = (calls: ReadonlyArray<RecordedCall>, sessionID: string) =>
  calls.filter((call) => call.path === `/api/session/${sessionID}/interrupt`).length;

/** Wait on real time until the fixture has seen a request. */
const seen = (calls: ReadonlyArray<RecordedCall>, match: (call: RecordedCall) => boolean) =>
  Effect.promise(async () => {
    for (let tries = 0; tries < 200 && !calls.some(match); tries++) await sleep(10);
    assert.ok(calls.some(match), "the request never arrived");
  });

const failureOf = <A>(exit: Exit.Exit<A, OpenCodeError>): OpenCodeError => {
  assert.ok(Exit.isFailure(exit));
  const failure = Cause.findErrorOption(exit.cause);
  assert.ok(Option.isSome(failure));
  return failure.value;
};

test("a prompt request that is interrupted may have been admitted, so the session is interrupted", async (t) => {
  const never = new Promise<never>(() => undefined);
  const { client, calls, sessionID } = await serveV2(t, { active: true, onPrompt: () => never });
  const api = apiOf(client);
  await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(sendPrompt(api, sessionID, "go"));
    yield* seen(calls, (call) => call.path.endsWith("/prompt"));
    yield* Fiber.interrupt(fiber);
  }));
  assert.equal(interrupts(calls, sessionID), 1);
});

test("a prompt the server rejected was not admitted, so nothing is interrupted", async (t) => {
  const { client, calls, sessionID } = await serveV2(t, { onPrompt: () => ({ error: "busy", status: 409 }) });
  const exit = await Effect.runPromiseExit(sendPrompt(apiOf(client), sessionID, "go"));
  assert.ok(Exit.isFailure(exit));
  assert.equal(interrupts(calls, sessionID), 0);
});

test("the wait times out on the TestClock, interrupts the session once and reports the timeout", async (t) => {
  const { client, calls, sessionID } = await serveV2(t, { active: true, stall: true });
  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(waitForSession(apiOf(client), sessionID, 0, { timeoutMs: 5_000 })));
    yield* seen(calls, (call) => call.path.endsWith("/context"));
    yield* TestClock.adjust("5 seconds");
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer())));
  const failure = failureOf(exit);
  assert.ok(isTimedOut(failure));
  assert.match(failure.message, /timed out after 5000 ms/);
  assert.equal(interrupts(calls, sessionID), 1);
});

test("an interrupted wait closes the event connection and interrupts the session", async (t) => {
  const { client, calls, sessionID } = await serveV2(t, { active: true, events: true });
  const signals: AbortSignal[] = [];
  const subscribe: typeof client.subscribeEvents = (options) => {
    if (options?.signal) signals.push(options.signal);
    return client.subscribeEvents(options);
  };
  await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(waitForSession(apiOf(client), sessionID, 0, { subscribe }));
    yield* seen(calls, (call) => call.path.endsWith("/context"));
    yield* seen(calls, (call) => call.path.endsWith("/event"));
    yield* Fiber.interrupt(fiber);
  }));
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, true);
  assert.equal(interrupts(calls, sessionID), 1);
});

test("a finished wait closes the event connection and does not interrupt the session", async (t) => {
  const { client, calls, sessionID } = await serveV2(t, { events: true });
  const signals: AbortSignal[] = [];
  const subscribe: typeof client.subscribeEvents = (options) => {
    if (options?.signal) signals.push(options.signal);
    return client.subscribeEvents(options);
  };
  const message = await Effect.runPromise(sendPrompt(apiOf(client), sessionID, "go", { subscribe }));
  assert.equal(message.id, "msg_final");
  assert.equal(signals[0]?.aborted, true);
  assert.equal(interrupts(calls, sessionID), 0);
});

test("a request in flight is aborted when its effect is interrupted", async (t) => {
  const { client, calls, sessionID } = await serveV2(t, { stall: true });
  const started = Date.now();
  await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(apiOf(client).readSessionResult(sessionID));
    yield* seen(calls, (call) => call.path.endsWith("/context"));
    yield* Fiber.interrupt(fiber);
  }));
  assert.ok(Date.now() - started < 5_000, "the interruption did not wait for the stalled request");
});

test("a list that never settles is read twelve times, a quarter second apart", async () => {
  let reads = 0;
  const read = () => Effect.sync(() => Array.from({ length: ++reads }, (_, i) => ({ providerID: "p", id: `m${i}` })));
  const settled = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(listModelsSettled(read, { first: [] }));
    yield* Effect.yieldNow;
    yield* TestClock.adjust("249 millis");
    assert.equal(reads, 0, "the first read waits one interval");
    yield* TestClock.adjust("1 millis");
    assert.equal(reads, 1);
    for (let step = 0; step < 30 && fiber.pollUnsafe() === undefined; step++) {
      yield* Effect.yieldNow;
      yield* TestClock.adjust("250 millis");
    }
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer())));
  assert.equal(settled.settled, false);
  assert.equal(settled.data.length, 12);
  assert.equal(reads, 12);
});

test("a list that stops changing settles at once, and an empty one does not count as settled", async () => {
  const lists = [[], [], [{ providerID: "p", id: "a" }], [{ providerID: "p", id: "b" }]];
  let reads = 0;
  const read = () => Effect.sync(() => lists[Math.min(reads++, lists.length - 1)] ?? []);
  const settled = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(listModelsSettled(read));
    yield* TestClock.adjust("1 second");
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer())));
  assert.equal(settled.settled, true);
  assert.equal(reads, 4);
});

test("an interrupted list read stops reading", async () => {
  let reads = 0;
  const read = () => Effect.sync((): never[] => {
    reads++;
    return [];
  });
  await Effect.runPromise(Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(Effect.andThen(Deferred.succeed(started, undefined), listModelsSettled(read, { first: [] })));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    yield* TestClock.adjust("10 seconds");
  }).pipe(Effect.provide(TestClock.layer())));
  assert.equal(reads, 0);
});
