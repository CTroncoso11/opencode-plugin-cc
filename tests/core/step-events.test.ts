import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { Deferred, Effect, Stream } from "effect";
import { TestClock } from "effect/testing";
import { serveV2 } from "../v2-fixture.mjs";
import { makeWorld } from "./fakes.ts";
import type { StepEvent } from "../../plugins/opencode/src/core/domain/step-events.ts";
import { stepEventStream, withStepEvents } from "../../plugins/opencode/src/core/step-events.ts";
import { createJobContext } from "../../plugins/opencode/src/lib/job-hooks.ts";
import { listStepHooks, registerStepHook, unregisterStepHook } from "../../plugins/opencode/src/lib/step-hooks.ts";

afterEach(() => {
  for (const hook of listStepHooks()) unregisterStepHook(hook.id);
});

const RUN = { jobId: "task-1", sessionId: "s1" };
const ids = { sessionID: "s1", assistantMessageID: "m1" };
const RAW = [
  { type: "session.step.started", created: 1000, data: { ...ids, model: { providerID: "p", id: "m" }, started: 1000 } },
  { type: "session.tool.input.started", created: 1050, data: { ...ids, id: "c1", name: "bash" } },
  { type: "session.tool.called", created: 1100, data: { ...ids, id: "c1", input: { command: "ls" }, executed: true } },
  { type: "session.tool.called", created: 1100, data: { sessionID: "other", assistantMessageID: "x", id: "c9", input: {} } },
  { type: "session.tool.success", created: 1400, data: { ...ids, id: "c1", content: [], executed: true } },
  { type: "session.step.ended", created: 2000, data: { ...ids, finish: "stop", cost: 0.01, tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 3, write: 0 } }, files: ["a.ts"] } },
  { type: "session.tool.failed", data: { ...ids, id: "c2" } },
  "not an event",
];

const summary = (event: StepEvent): string => {
  switch (event._tag) {
    case "StepStarted":
      return `start ${event.step} ${event.model}`;
    case "ToolCalled":
      return `call ${event.tool} ${event.callId}`;
    case "ToolEnded":
      return `end ${event.tool ?? "?"} ${event.ok} ${event.durationMs}`;
    case "StepEnded":
      return `step ${event.step} ${event.durationMs} ${event.tokens.input}/${event.tokens.output}/${event.tokens.cacheRead} ${event.costUSD}`;
    case "FilesChanged":
      return `files ${event.files.join(",")}`;
    case "RunStarted":
      return "run";
    case "RunEnded":
      return `ran ${event.ok}`;
  }
};

test("the tracker turns server events into step events with timings, tool names and tokens", async () => {
  const events = await Effect.runPromise(Stream.runCollect(stepEventStream(Stream.fromIterable(RAW), RUN)).pipe(Effect.provide(TestClock.layer())));
  assert.deepEqual(events.map(summary), [
    "start 1 p/m",
    "call bash c1",
    "end bash true 300",
    "step 1 1000 10/5/3 0.01",
    "files a.ts",
    "end ? false 0",
  ]);
});

test("step hooks follow a run from start to end without changing the runner", async (t) => {
  const server = await serveV2(t);
  const seen: StepEvent[] = [];
  const done = Deferred.makeUnsafe<void>();
  registerStepHook({
    id: "timeline",
    onStep: (event) => {
      seen.push(event);
      if (event._tag === "FilesChanged") Deferred.doneUnsafe(done, Effect.void);
    },
  });
  registerStepHook({ id: "broken", events: ["StepStarted"], onStep: () => {
    throw new Error("boom");
  } });
  const logged: string[] = [];
  const ctx = createJobContext({ job: { id: RUN.jobId }, workspace: "/w", client: server.client, sessionId: RUN.sessionId, options: {}, log: (line) => void logged.push(line) });
  const { layer } = makeWorld({ events: Stream.fromIterable(RAW).pipe(Stream.map((raw) => ({ type: typeof raw === "string" ? raw : raw.type, ...(typeof raw === "string" ? {} : raw) }))) });
  const value = await Effect.runPromise(withStepEvents(ctx, server.client, Deferred.await(done).pipe(Effect.as("answer"))).pipe(Effect.provide(layer)));
  assert.equal(value, "answer");
  assert.equal(seen[0]?._tag, "RunStarted");
  const last = seen.at(-1);
  assert.equal(last?._tag === "RunEnded" && last.ok, true);
  assert.ok(seen.some((event) => event._tag === "StepEnded"));
  assert.match(logged.join("\n"), /\[step-hook\] broken failed on StepStarted: boom/);
});

test("without step hooks the body runs alone and the events are not read", async (t) => {
  const server = await serveV2(t);
  let subscribed = false;
  const ctx = createJobContext({ job: { id: RUN.jobId }, workspace: "/w", client: server.client, sessionId: RUN.sessionId, options: {} });
  const { layer } = makeWorld({ events: Stream.fromEffect(Effect.sync(() => {
    subscribed = true;
    return { type: "session.idle" };
  })) });
  assert.equal(await Effect.runPromise(withStepEvents(ctx, server.client, Effect.succeed(7)).pipe(Effect.provide(layer))), 7);
  assert.equal(subscribed, false);
});
