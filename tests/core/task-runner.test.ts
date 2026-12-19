import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, test, type TestContext } from "node:test";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { useDataDir } from "../support.ts";
import { serveV2 } from "../v2-fixture.mjs";
import { makeWorld, type World } from "./fakes.ts";
import { runTask, trackedJob } from "../../plugins/opencode/src/core/task-runner.ts";
import { cancel } from "../../plugins/opencode/src/core/job-cancel.ts";
import { findJob } from "../../plugins/opencode/src/lib/job-control.ts";
import { listJobHooks, registerJobHook, unregisterJobHook, type JobContext } from "../../plugins/opencode/src/lib/job-hooks.ts";
import { createJobRecord } from "../../plugins/opencode/src/lib/tracked-jobs.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../plugins/opencode/src/lib/config.ts";
import { recordAudit } from "../../plugins/opencode/src/lib/audit.ts";
import { jobDataPath, upsertJob } from "../../plugins/opencode/src/lib/state.ts";
import { emptyUsage } from "../../plugins/opencode/src/lib/usage.ts";

afterEach(() => {
  for (const hook of listJobHooks()) unregisterJobHook(hook.id);
});

const REQUEST = { taskText: "Do it", agentName: "build", isWrite: true, resumeSessionId: null, model: null, flags: {} };

/** A workspace with a recorded task, a fake server for its client, and a prompt that runs until it is interrupted. */
async function setup(t: TestContext, world: World = {}) {
  useDataDir(t, createTmpDir("opencode-core-runner"));
  const workspace = createTmpDir("opencode-core-runner-ws");
  t.after(() => cleanupTmpDir(workspace));
  const server = await serveV2(t);
  const job = createJobRecord(workspace, "task", { request: REQUEST });
  const started = Deferred.makeUnsafe<void>();
  const state = { interrupted: false };
  const prompt = () => Deferred.succeed(started, undefined).pipe(
    Effect.andThen(Effect.never),
    Effect.onInterrupt(() => Effect.sync(() => {
      state.interrupted = true;
    })),
  );
  const { layer, recorder } = makeWorld({ client: { ...server.client, serverInfo: { url: server.baseUrl } }, prompt, ...world });
  return { workspace, job, started, state, layer, recorder };
}

test("a hook's abort interrupts the running prompt and fails the job with a watchdog error", async (t) => {
  const { workspace, job, started, state, layer, recorder } = await setup(t);
  let captured: JobContext | undefined;
  registerJobHook({ id: "capture", onBeforePrompt: (ctx) => void (captured = ctx) });

  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(runTask(workspace, job.id, REQUEST)));
    yield* Deferred.await(started);
    yield* Effect.sync(() => captured?.abort("budget: cost $1.00 passed --max-cost $0.50"));
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(layer)));

  assert.ok(Exit.isFailure(exit));
  const failure = Cause.findErrorOption(exit.cause);
  assert.equal(Option.isSome(failure) ? failure.value._tag : null, "BudgetExceededError");
  assert.equal(state.interrupted, true);
  const stored = findJob(workspace, job.id);
  assert.equal(stored?.status, "failed");
  assert.equal(stored?.stopReason, "budget: cost $1.00 passed --max-cost $0.50");
  assert.equal(stored?.errorMessage, "budget: cost $1.00 passed --max-cost $0.50");
  assert.deepEqual(recorder.audited, [job.id]);
  assert.deepEqual(recorder.sessions, [`Task ${job.id}`]);
  assert.ok(recorder.upserts.some((entry) => entry.job["opencodeSessionId"] === "session-1"));
});

test("interrupting a run releases its prompt, marks the job failed and audits it", async (t) => {
  const { workspace, job, started, state, layer, recorder } = await setup(t);

  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runTask(workspace, job.id, REQUEST));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(layer)));

  assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
  assert.equal(state.interrupted, true);
  assert.equal(findJob(workspace, job.id)?.status, "failed");
  assert.equal(findJob(workspace, job.id)?.errorMessage, "The task run was interrupted.");
  assert.deepEqual(recorder.audited, [job.id]);
});

test("cancel stops a live worker and waits for it to exit, on the TestClock", async (t) => {
  const { workspace, job, layer, recorder } = await setup(t, { companionPids: [4242], alivePids: [4242] });
  upsertJob(workspace, { id: job.id, status: "running", pid: 4242 });
  const stored = findJob(workspace, job.id);
  assert.ok(stored);

  const cancelled = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(cancel(workspace, stored));
    yield* TestClock.adjust("2 seconds");
    assert.equal(fiber.pollUnsafe(), undefined, "still waiting for the worker");
    yield* TestClock.adjust("1 second");
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(Layer.mergeAll(layer, TestClock.layer()))));

  assert.deepEqual(cancelled, [job.id]);
  assert.deepEqual(recorder.killed, [4242]);
  assert.ok(recorder.upserts.some((entry) => entry.job.id === job.id && entry.job["status"] === "cancelled"));
  assert.deepEqual(recorder.audited, [job.id]);
});

test("cancel leaves a pid alone that no longer runs the companion", async (t) => {
  const { workspace, job, layer, recorder } = await setup(t, { alivePids: [4343] });
  upsertJob(workspace, { id: job.id, status: "running", pid: 4343 });
  const stored = findJob(workspace, job.id);
  assert.ok(stored);
  const cancelled = await Effect.runPromise(cancel(workspace, stored).pipe(Effect.provide(layer)));
  assert.deepEqual(cancelled, [job.id]);
  assert.deepEqual(recorder.killed, []);
});

test("a task that crosses --max-cost mid-run is aborted, fails with a budget stop reason and is audited", async (t) => {
  const spent = { ...emptyUsage(), costUSD: 0.9, steps: 2 };
  const { workspace, job, started, state, layer, recorder } = await setup(t, { usages: [emptyUsage(), spent], partialOutput: "half done" });
  const request = { ...REQUEST, flags: { "max-cost": "0.5" } };

  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(runTask(workspace, job.id, request)));
    yield* Deferred.await(started);
    for (let step = 0; step < 6 && fiber.pollUnsafe() === undefined; step++) yield* TestClock.adjust("10 seconds");
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide([layer, TestClock.layer()])));

  assert.ok(Exit.isFailure(exit));
  const failure = Cause.findErrorOption(exit.cause);
  assert.equal(Option.isSome(failure) ? failure.value._tag : null, "BudgetExceededError");
  assert.equal(state.interrupted, true);
  assert.deepEqual(recorder.aborted, [recorder.prompts[0]?.sessionId]);
  const stored = findJob(workspace, job.id);
  assert.equal(stored?.status, "failed");
  assert.match(String(stored?.errorMessage), /^budget: job cost \$0\.90 passed the limit of \$0\.50/);
  assert.match(String(recorder.upserts.find((entry) => entry.job["stopReason"])?.job["stopReason"]), /^budget: job cost \$0\.90 passed the limit of \$0\.50/);
  assert.deepEqual(JSON.parse(fs.readFileSync(jobDataPath(workspace, job.id), "utf8")), { rendered: "half done", summary: "half done" });
  assert.deepEqual(recorder.audited, [job.id]);
});

/** A later turn of the run (a verify fix-up) that lasts until its signal is aborted. */
function laterTurn() {
  const turn = { started: Deferred.makeUnsafe<void>(), aborted: false };
  registerJobHook({
    id: "later-turn",
    onAfterRun: (ctx) => ctx.watchTurn((signal) => new Promise<never>((_resolve, reject) => {
      const stop = () => {
        turn.aborted = true;
        reject(new Error("turn aborted"));
      };
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
      Effect.runSync(Deferred.succeed(turn.started, undefined));
    }), ctx.signal),
  });
  return turn;
}

const answered = () => Effect.succeed({ id: "m" } as never);

test("a later turn of the run (a verify fix-up) is stopped by --max-cost like the first prompt", async (t) => {
  const spent = { ...emptyUsage(), costUSD: 0.9, steps: 2 };
  const { workspace, job, layer, recorder } = await setup(t, { prompt: answered, usages: [emptyUsage(), spent] });
  const turn = laterTurn();
  const request = { ...REQUEST, flags: { "max-cost": "0.5" } };

  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(runTask(workspace, job.id, request)));
    yield* Deferred.await(turn.started);
    for (let step = 0; step < 6 && fiber.pollUnsafe() === undefined; step++) yield* TestClock.adjust("10 seconds");
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide([layer, TestClock.layer()])));

  assert.ok(Exit.isFailure(exit));
  const failure = Cause.findErrorOption(exit.cause);
  assert.equal(Option.isSome(failure) ? failure.value._tag : null, "BudgetExceededError");
  assert.equal(turn.aborted, true);
  assert.ok(recorder.aborted.length > 0, "the session was aborted");
  const stored = findJob(workspace, job.id);
  assert.equal(stored?.status, "failed");
  assert.match(String(stored?.errorMessage), /^budget: job cost \$0\.90 passed the limit of \$0\.50/);
});

test("interrupting a run during a later turn aborts that turn and its session before the run ends", async (t) => {
  const { workspace, job, layer, recorder } = await setup(t, { prompt: answered });
  const turn = laterTurn();

  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runTask(workspace, job.id, REQUEST));
    yield* Deferred.await(turn.started);
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(layer)));

  assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
  assert.equal(turn.aborted, true);
  assert.deepEqual(recorder.aborted, [recorder.prompts[0]?.sessionId]);
  assert.equal(findJob(workspace, job.id)?.errorMessage, "The task run was interrupted.");
});

test("a run that was cancelled leaves the audit line to the cancel", async (t) => {
  const { workspace, job, layer, recorder } = await setup(t);
  const cancelled = trackedJob(workspace, job.id, () => Effect.suspend(() => {
    upsertJob(workspace, { id: job.id, status: "cancelled" });
    return Effect.interrupt;
  }));
  assert.ok(Exit.isFailure(await Effect.runPromise(Effect.exit(cancelled).pipe(Effect.provide(layer)))));
  assert.deepEqual(recorder.audited, []);
});

test("a task that starts over the daily budget never sends its prompt", async (t) => {
  const { workspace, job, layer, recorder } = await setup(t);
  setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 1);
  const earlier = createJobRecord(workspace, "task", { request: REQUEST });
  upsertJob(workspace, { id: earlier.id, status: "completed", completedAt: new Date().toISOString(), usage: { ...emptyUsage(), costUSD: 2 } });
  recordAudit(workspace, earlier.id);

  const exit = await Effect.runPromise(Effect.exit(runTask(workspace, job.id, REQUEST)).pipe(Effect.provide(layer)));

  assert.ok(Exit.isFailure(exit));
  const failure = Cause.findErrorOption(exit.cause);
  assert.equal(Option.isSome(failure) ? failure.value._tag : null, "BudgetExceededError");
  assert.deepEqual(recorder.prompts, []);
  const stored = findJob(workspace, job.id);
  assert.equal(stored?.status, "failed");
  assert.match(String(stored?.errorMessage), /already reached the daily budget of \$1\.00/);
  assert.match(String(recorder.upserts.find((entry) => entry.job["stopReason"])?.job["stopReason"]), /already reached the daily budget of \$1\.00/);
});

test("a resumed session counts only what it spends after the run started, a new one counts whole", async (t) => {
  const run = async (resumeSessionId: string | null) => {
    const { workspace, job, layer, recorder } = await setup(t, { prompt: () => Effect.succeed({ id: "m" } as never) });
    await Effect.runPromise(Effect.exit(Effect.gen(function* () {
      yield* TestClock.setTime(1_700_000_000_000);
      return yield* runTask(workspace, job.id, { ...REQUEST, resumeSessionId, flags: { "max-cost": "5" } });
    })).pipe(Effect.provide([layer, TestClock.layer()])));
    return recorder.usageSince;
  };
  assert.ok((await run("ses_old")).every((since) => since === 1_700_000_000_000));
  assert.ok((await run(null)).every((since) => since === 0));
});
