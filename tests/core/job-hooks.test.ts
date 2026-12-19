import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";
import { Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { useDataDir } from "../support.ts";
import { runAfterRun, runBeforePrompt, runProgress } from "../../plugins/opencode/src/core/job-hooks.ts";
import { checkLimits, startWatch } from "../../plugins/opencode/src/core/job-hooks/cost-limits.ts";
import { runStepEvent } from "../../plugins/opencode/src/core/step-hooks.ts";
import { StepEvent } from "../../plugins/opencode/src/core/domain/step-events.ts";
import type { JobContext, ProgressSnapshot, RunResult } from "../../plugins/opencode/src/core/domain/hooks.ts";
import { createClient } from "../../plugins/opencode/src/lib/opencode-server.ts";
import { createJobContext, listJobHooks, registerJobHook, unregisterJobHook } from "../../plugins/opencode/src/lib/job-hooks.ts";
import { runAfterRunHooks, runJobHooks, runStepHooks } from "../promise-api/jobs.ts";
import { toPromise } from "../../plugins/opencode/src/core/promise.ts";
import { listStepHooks, registerStepHook, unregisterStepHook } from "../../plugins/opencode/src/lib/step-hooks.ts";

afterEach(() => {
  for (const hook of listJobHooks()) unregisterJobHook(hook.id);
  for (const hook of listStepHooks()) unregisterStepHook(hook.id);
});

function context(t: TestContext, flags: Record<string, unknown> = {}): { readonly ctx: JobContext; readonly logs: string[] } {
  const dir = createTmpDir("opencode-job-hooks");
  useDataDir(t, dir);
  const workspace = createTmpDir("opencode-job-hooks-ws");
  t.after(() => cleanupTmpDir(workspace));
  const logs: string[] = [];
  const ctx = createJobContext({
    job: { id: "task-1" }, workspace, client: createClient("http://127.0.0.1:9"), sessionId: "s", options: { taskText: "x", flags }, log: (line) => void logs.push(line),
  });
  return { ctx, logs };
}

const progress = { terminal: false } as unknown as ProgressSnapshot;

test("a hook may return a value, a promise or an Effect, and they run in order, late hooks last", async (t) => {
  const { ctx } = context(t);
  const order: string[] = [];
  registerJobHook({ id: "z-late", late: true, onBeforePrompt: () => Effect.sync(() => void order.push("late")) });
  registerJobHook({ id: "a-value", onBeforePrompt: () => void order.push("value") });
  registerJobHook({ id: "b-promise", onBeforePrompt: () => new Promise<void>((resolve) => setTimeout(() => resolve(void order.push("promise")), 10)) });
  registerJobHook({ id: "c-effect", onBeforePrompt: () => Effect.sleep(Duration.millis(5)).pipe(Effect.andThen(Effect.sync(() => void order.push("effect")))) });
  await runJobHooks("onBeforePrompt", ctx);
  assert.deepEqual(order, ["value", "promise", "effect", "late"]);
});

test("the first abort reason wins, the other hooks of the event still run, and the run stops after the last", async (t) => {
  const { ctx } = context(t);
  const seen: string[] = [];
  registerJobHook({ id: "one", onProgress: (hookCtx) => Effect.sync(() => hookCtx.abort("timeout: first")) });
  registerJobHook({ id: "two", onProgress: (hookCtx) => Effect.sync(() => {
    seen.push("two");
    hookCtx.abort("budget: second");
  }) });
  const exit = await Effect.runPromiseExit(runProgress(ctx, progress));
  assert.equal(exit._tag, "Failure");
  assert.deepEqual(seen, ["two"]);
  assert.equal(ctx.stopReason, "timeout: first");
  await assert.rejects(runJobHooks("onProgress", ctx, progress), /timeout: first/);
});

test("every onAfterRun hook runs after one fails, whether it throws, rejects or fails as an Effect", async (t) => {
  const { ctx } = context(t);
  const seen: boolean[] = [];
  registerJobHook({ id: "a", onAfterRun: () => Effect.fail(new Error("effect failed")) });
  registerJobHook({ id: "b", onAfterRun: (_ctx, result) => void seen.push(result.ok) });
  registerJobHook({ id: "c", onAfterRun: () => Promise.reject(new Error("promise failed")) });
  registerJobHook({ id: "d", onAfterRun: () => {
    throw new Error("threw");
  } });
  registerJobHook({ id: "e", onAfterRun: (_ctx, result) => void seen.push(result.ok) });
  const result: RunResult = { ok: true };
  await runAfterRunHooks(ctx, result);
  assert.deepEqual(seen, [false, false]);
  assert.equal(result.ok, false);
  assert.equal(result.error?.message, "effect failed");
});

test("a hook that fails before the prompt stops the run with its own error", async (t) => {
  const { ctx } = context(t);
  const after: string[] = [];
  registerJobHook({ id: "a", onBeforePrompt: () => Effect.fail(new Error("no prompt")) });
  registerJobHook({ id: "b", onBeforePrompt: () => void after.push("b") });
  await assert.rejects(runJobHooks("onBeforePrompt", ctx), /no prompt/);
  assert.deepEqual(after, []);
});

test("interrupting a run interrupts the Effect hook that runs and starts no later hook", async (t) => {
  const { ctx } = context(t);
  const events: string[] = [];
  registerJobHook({ id: "a", onBeforePrompt: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void events.push("interrupted")))) });
  registerJobHook({ id: "b", onBeforePrompt: () => void events.push("later") });
  const fiber = Effect.runFork(runBeforePrompt(ctx));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.deepEqual(events, ["interrupted"]);
});

test("the signal of a promise caller interrupts the hook that runs", async (t) => {
  const { ctx } = context(t);
  const events: string[] = [];
  registerJobHook({ id: "a", onAfterRun: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void events.push("interrupted")))) });
  registerJobHook({ id: "b", onAfterRun: () => void events.push("later") });
  const controller = new AbortController();
  const running = toPromise(runAfterRun(ctx, { ok: true }), controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(running, /interrupted/);
  assert.deepEqual(events, ["interrupted"]);
});

test("a step hook that fails is logged, the others still see the event, and an Effect step hook runs", async (t) => {
  const { ctx, logs } = context(t);
  const seen: string[] = [];
  registerStepHook({ id: "broken", onStep: () => Effect.fail(new Error("boom")) });
  registerStepHook({ id: "effect", onStep: (event) => Effect.sync(() => void seen.push(event._tag)) });
  registerStepHook({ id: "other", events: ["RunEnded"], onStep: () => void seen.push("other") });
  const event = StepEvent.RunStarted({ jobId: "task-1", sessionId: "s", at: 1 });
  await runStepHooks(event, ctx);
  assert.deepEqual(seen, ["RunStarted"]);
  assert.match(logs.join("\n"), /\[step-hook\] broken failed on RunStarted: boom/);
  await Effect.runPromise(runStepEvent(event, ctx));
  assert.deepEqual(seen, ["RunStarted", "RunStarted"]);
});

test("the timeout watchdog counts time with the Effect clock", async (t) => {
  const { ctx } = context(t, { timeout: "1m" });
  const aborts: string[] = [];
  const watched: JobContext = { ...ctx, abort: (reason) => void aborts.push(reason) };
  await Effect.runPromise(Effect.gen(function* () {
    yield* startWatch(watched);
    yield* checkLimits(watched);
    assert.deepEqual(aborts, []);
    yield* TestClock.adjust(Duration.minutes(2));
    yield* checkLimits(watched);
  }).pipe(Effect.provide(TestClock.layer())));
  assert.equal(aborts.length, 1);
  assert.match(aborts[0] ?? "", /^timeout: /);
});
