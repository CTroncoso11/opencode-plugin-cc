import assert from "node:assert/strict";
import fs from "node:fs";
import { test, type TestContext } from "node:test";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { useDataDir } from "../support.ts";
import { serveV2 } from "../v2-fixture.mjs";
import { makeWorld, type World } from "./fakes.ts";
import { exitCodeOf, OpenCodeError, type CompanionFailure } from "../../plugins/opencode/src/core/errors.ts";
import { afterSpending, withBudgetWatch, type BudgetPlan, type BudgetWatchInput } from "../../plugins/opencode/src/core/budget-watch.ts";
import type { Usage } from "../../plugins/opencode/src/core/domain/usage.ts";
import type { ConnectedClient } from "../../plugins/opencode/src/lib/opencode-server.ts";
import { jobDataPath, upsertJob } from "../../plugins/opencode/src/lib/state.ts";
import { EXIT } from "../../plugins/opencode/src/lib/errors.ts";
import { emptyUsage } from "../../plugins/opencode/src/lib/usage.ts";

const costing = (costUSD: number, steps = 1): Usage => ({ ...emptyUsage(), costUSD, steps });

const PLAN: BudgetPlan = { limits: { maxCostUSD: 0.5 }, dailyUSD: null, spentBeforeUSD: 0, reason: null };

interface Fixture {
  readonly input: BudgetWatchInput;
  readonly logs: string[];
  readonly world: ReturnType<typeof makeWorld>;
}

async function fixture(t: TestContext, world: World, plan: BudgetPlan = PLAN): Promise<Fixture> {
  useDataDir(t, createTmpDir("opencode-budget"));
  const workspace = createTmpDir("opencode-budget-ws");
  t.after(() => cleanupTmpDir(workspace));
  const logs: string[] = [];
  const server = await serveV2(t);
  const client: ConnectedClient = { ...server.client, serverInfo: { url: server.baseUrl } };
  return { input: { workspace, jobId: "job-1", client, sessionId: "session-1", plan, sinceMs: 0, log: (message) => void logs.push(message) }, logs, world: makeWorld(world) };
}

interface Started {
  readonly run: Effect.Effect<string>;
  readonly state: { started: boolean; interrupted: boolean };
}

/** A run that lasts `ms` and records whether it started and was interrupted. */
function lasting(ms: number): Started {
  const state = { started: false, interrupted: false };
  const run = Effect.sync(() => void (state.started = true)).pipe(
    Effect.andThen(Effect.sleep(ms)),
    Effect.as("finished"),
    Effect.onInterrupt(() => Effect.sync(() => void (state.interrupted = true))),
  );
  return { run, state };
}

/** Run the watched effect on the TestClock, one poll interval at a time, until it ends. */
const drive = <A, R>(effect: Effect.Effect<A, CompanionFailure, R>, steps: number) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(effect));
    for (let step = 0; step < steps && fiber.pollUnsafe() === undefined; step++) yield* TestClock.adjust("10 seconds");
    return yield* Fiber.join(fiber);
  });

const failureOf = (exit: Exit.Exit<unknown, CompanionFailure>): CompanionFailure | undefined => {
  assert.ok(Exit.isFailure(exit));
  return Option.getOrUndefined(Cause.findErrorOption(exit.cause));
};

test("a run under every limit finishes and is not aborted", async (t) => {
  const { input, world } = await fixture(t, { usages: [costing(0.1), costing(0.2), costing(0.3)] });
  const { run, state } = lasting(25_000);
  const exit = await Effect.runPromise(drive(withBudgetWatch(input, run), 8).pipe(Effect.provide([world.layer, TestClock.layer()])));
  assert.ok(Exit.isSuccess(exit));
  assert.equal(exit.value, "finished");
  assert.equal(state.interrupted, false);
  assert.deepEqual(world.recorder.aborted, []);
  assert.ok(world.recorder.usageReads.length >= 2);
});

test("a run that crosses the limit mid-run is aborted, keeps its partial output and records the spend", async (t) => {
  const { input, logs, world } = await fixture(t, { usages: [costing(0.1), costing(0.4), costing(0.9, 3)], partialOutput: "half an answer" });
  const { run, state } = lasting(3_600_000);
  const exit = await Effect.runPromise(drive(withBudgetWatch(input, run), 10).pipe(Effect.provide([world.layer, TestClock.layer()])));
  const failure = failureOf(exit);
  assert.equal(failure?._tag, "BudgetExceededError");
  assert.equal(failure && exitCodeOf(failure), EXIT.BUDGET);
  assert.match(failure?.message ?? "", /^budget: job cost \$0\.90 passed the limit of \$0\.50/);
  assert.equal(state.interrupted, true);
  assert.deepEqual(world.recorder.aborted, ["session-1"]);
  assert.equal(world.recorder.usageReads.length, 3);
  assert.deepEqual(world.recorder.upserts.map((entry) => entry.job), [
    { id: "job-1", usage: costing(0.1) },
    { id: "job-1", usage: costing(0.4) },
    { id: "job-1", usage: costing(0.9, 3) },
    { id: "job-1", stopReason: failure?.message, usage: costing(0.9, 3) },
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(jobDataPath(input.workspace, "job-1"), "utf8")), { rendered: "half an answer", summary: "half an answer" });
  assert.ok(logs.some((line) => line.startsWith("[stopped] budget:")));
});

test("the daily budget counts what the day spent before the run", async (t) => {
  const plan: BudgetPlan = { limits: {}, dailyUSD: 1, spentBeforeUSD: 0.8, reason: null };
  const { input, world } = await fixture(t, { usages: [costing(0.1), costing(0.3)] }, plan);
  const exit = await Effect.runPromise(drive(withBudgetWatch(input, lasting(3_600_000).run), 10).pipe(Effect.provide([world.layer, TestClock.layer()])));
  assert.match(failureOf(exit)?.message ?? "", /^budget: today's spend \$1\.10 passed the daily budget of \$1\.00/);
});

test("the daily budget counts what concurrent jobs spend while the run goes on", async (t) => {
  const plan: BudgetPlan = { limits: {}, dailyUSD: 1, spentBeforeUSD: 0, reason: null, plannedAtMs: Date.now() };
  const { input, world } = await fixture(t, { usages: [costing(0.1), costing(0.3)] }, plan);
  const now = new Date().toISOString();
  upsertJob("/sibling/workspace", { id: "task-sibling", status: "running", updatedAt: now, usage: costing(0.8) });
  upsertJob("/sibling/workspace", { id: "fanout-parent", status: "running", parallel: {}, usage: costing(5) });
  upsertJob("/sibling/workspace", { id: "task-audited", status: "completed", auditedAt: now, usage: costing(5) });
  upsertJob(input.workspace, { id: input.jobId, status: "running", usage: costing(5) });
  const exit = await Effect.runPromise(drive(withBudgetWatch(input, lasting(3_600_000).run), 10).pipe(Effect.provide([world.layer, TestClock.layer()])));
  assert.match(failureOf(exit)?.message ?? "", /^budget: today's spend \$1\.10 passed the daily budget of \$1\.00/);
});

test("a run that starts over the daily budget never starts", async (t) => {
  const reason = "budget: today's spend $2.00 already reached the daily budget of $1.00";
  const { input, world } = await fixture(t, { partialOutput: "" }, { ...PLAN, dailyUSD: 1, spentBeforeUSD: 2, reason });
  const { run, state } = lasting(1_000);
  const exit = await Effect.runPromise(drive(withBudgetWatch(input, run), 2).pipe(Effect.provide([world.layer, TestClock.layer()])));
  assert.equal(failureOf(exit)?.message, reason);
  assert.equal(state.started, false);
  assert.equal(world.recorder.usageReads.length, 0);
  assert.deepEqual(world.recorder.upserts.map((entry) => entry.job), [{ id: "job-1", stopReason: reason }]);
});

test("an event wakes the check before the poll, and a stream that drops falls back to polling", async (t) => {
  const dropped = new OpenCodeError({ message: "the event stream closed" });
  const { input, logs, world } = await fixture(t, {
    usages: [costing(0.1), costing(0.7)],
    activity: Stream.make(undefined).pipe(Stream.concat(Stream.fail(dropped))),
  });
  const { run } = lasting(3_600_000);
  const exit = await Effect.runPromise(drive(withBudgetWatch(input, run), 10).pipe(Effect.provide([world.layer, TestClock.layer()])));
  assert.equal(failureOf(exit)?._tag, "BudgetExceededError");
  assert.equal(world.recorder.usageReads.length, 2);
  assert.ok(logs.some((line) => line === "[watchdog] the event stream dropped, polling instead: the event stream closed"));
});

test("an event triggers a check without the clock moving", async (t) => {
  const { input, world } = await fixture(t, { usages: [costing(0.9)], activity: Stream.make(undefined).pipe(Stream.concat(Stream.never)) });
  const exit = await Effect.runPromise(Effect.exit(withBudgetWatch(input, lasting(3_600_000).run)).pipe(Effect.provide([world.layer, TestClock.layer()])));
  assert.equal(failureOf(exit)?._tag, "BudgetExceededError");
  assert.equal(world.recorder.usageReads.length, 1);
});

test("a run that fails because the abort reached it still ends as the budget failure", async (t) => {
  const aborted = Deferred.makeUnsafe<void>();
  const { input, world } = await fixture(t, {
    usages: [costing(0.9)], partialOutput: "half an answer", abortSession: Effect.sync(() => void Deferred.doneUnsafe(aborted, Effect.void)),
  });
  const run = Deferred.await(aborted).pipe(Effect.andThen(Effect.fail(new OpenCodeError({ message: "the session was aborted" }))));
  const exit = await Effect.runPromise(drive(withBudgetWatch(input, run), 10).pipe(Effect.provide([world.layer, TestClock.layer()])));
  const failure = failureOf(exit);
  assert.equal(failure?._tag, "BudgetExceededError");
  assert.match(failure?.message ?? "", /^budget: job cost \$0\.90/);
  const stored = world.recorder.upserts.map((entry) => entry.job).find((job) => job["stopReason"]);
  assert.equal(stored?.["stopReason"], failure?.message);
  assert.deepEqual(JSON.parse(fs.readFileSync(jobDataPath(input.workspace, "job-1"), "utf8")), { rendered: "half an answer", summary: "half an answer" });
});

test("a session is not counted twice when its usage is recorded elsewhere", async (t) => {
  const { input, world } = await fixture(t, { usages: [costing(0.9)] });
  const exit = await Effect.runPromise(drive(withBudgetWatch({ ...input, recordUsage: false }, lasting(3_600_000).run), 10).pipe(Effect.provide([world.layer, TestClock.layer()])));
  assert.equal(failureOf(exit)?._tag, "BudgetExceededError");
  assert.ok(world.recorder.upserts.every((entry) => !("usage" in entry.job)));
});

test("a second session of the job gets what the first one left", () => {
  const plan: BudgetPlan = { limits: { maxCostUSD: 1, maxSteps: 5 }, dailyUSD: 3, spentBeforeUSD: 1, reason: null };
  assert.deepEqual(afterSpending(plan, costing(0.4, 2)), { limits: { maxCostUSD: 0.6, maxSteps: 3 }, dailyUSD: 3, spentBeforeUSD: 1.4, reason: null });
  assert.deepEqual(afterSpending({ ...plan, limits: {} }, costing(0.4, 2)).limits, {});
  assert.ok((afterSpending(plan, costing(2, 9)).limits.maxCostUSD ?? 0) > 0);
});

test("a session that cannot be aborted still ends the run with the budget failure", async (t) => {
  const { input, logs, world } = await fixture(t, {
    usages: [costing(0.9)], abortSession: Effect.fail(new OpenCodeError({ message: "the server refused" })),
  });
  const { run, state } = lasting(3_600_000);
  const exit = await Effect.runPromise(drive(withBudgetWatch(input, run), 10).pipe(Effect.provide([world.layer, TestClock.layer()])));
  assert.equal(failureOf(exit)?._tag, "BudgetExceededError");
  assert.equal(state.interrupted, true);
  assert.deepEqual(world.recorder.aborted, ["session-1"]);
  assert.ok(logs.some((line) => line === "[watchdog] the session could not be aborted: the server refused"));
});

test("a usage read that fails is skipped, not fatal", async (t) => {
  const { input, logs, world } = await fixture(t, { usages: [new OpenCodeError({ message: "unreadable" }), costing(0.2)] });
  const { run } = lasting(25_000);
  const exit = await Effect.runPromise(drive(withBudgetWatch(input, run), 8).pipe(Effect.provide([world.layer, TestClock.layer()])));
  assert.ok(Exit.isSuccess(exit));
  assert.ok(logs.some((line) => line === "[watchdog] budget check skipped: unreadable"));
});

test("without a limit the run is not watched", async (t) => {
  const { input, world } = await fixture(t, {}, { limits: {}, dailyUSD: null, spentBeforeUSD: 0, reason: null });
  const exit = await Effect.runPromise(drive(withBudgetWatch(input, lasting(25_000).run), 8).pipe(Effect.provide([world.layer, TestClock.layer()])));
  assert.ok(Exit.isSuccess(exit));
  assert.equal(world.recorder.usageReads.length, 0);
});
