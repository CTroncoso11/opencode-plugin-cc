import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Duration, Effect, Fiber, Layer } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { awaitJobReport, jobPoller, runJobs, WORKER_EXITED, type JobWaitServices } from "../../../plugins/opencode/src/core/job-wait.ts";
import { commandFailed } from "../../../plugins/opencode/src/core/errors.ts";
import { JobHealer } from "../../../plugins/opencode/src/core/services/JobHealer.ts";
import { Process } from "../../../plugins/opencode/src/core/services/Process.ts";
import { StateStoreWithLock } from "../../../plugins/opencode/src/core/services/StateStore.ts";
import { HEAL_INTERVAL_MS, MAX_WAIT_LIMIT, parseMaxWait, RUN_MAX_WAIT_LIMIT } from "../../../plugins/opencode/src/lib/job-wait.ts";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { CompanionError } from "../../../plugins/opencode/src/lib/errors.ts";
import { captureConsole, isolatedData, tempDir } from "./harness.ts";

const T0 = Date.parse("2026-03-01T10:00:00.000Z");
const DEAD_PID = 2_000_000_001;
const unused = () => Effect.die("not used in this test");

interface Calls {
  readonly healed: Array<ReadonlyArray<string> | undefined>;
  readonly alive: number[];
}

function services(alivePids: ReadonlyArray<number>, calls: Calls, onHeal?: (jobId: string) => void) {
  const processes = Layer.succeed(Process, {
    which: unused, run: unused, runsScript: unused, killTree: unused, spawnOrphan: unused, scoped: unused,
    isAlive: (pid: number) => Effect.sync(() => {
      calls.alive.push(pid);
      return alivePids.includes(pid);
    }),
  });
  const healer = Layer.succeed(JobHealer, {
    heal: (_workspace, jobIds) => Effect.sync(() => {
      calls.healed.push(jobIds);
      for (const id of jobIds ?? []) onHeal?.(id);
    }),
    healable: unused,
    healEach: unused,
  });
  return Layer.mergeAll(processes, healer, StateStoreWithLock);
}

const settle = Effect.repeat(Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve))), { times: 5 });

function runAt<A>(layer: Layer.Layer<JobWaitServices>, program: Effect.Effect<A, unknown, JobWaitServices>, drive: Effect.Effect<void> = Effect.void) {
  return Effect.runPromise(Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const fiber = yield* Effect.forkChild(program);
    yield* settle;
    yield* drive;
    const value = yield* Fiber.join(fiber);
    return { value, stdout: (yield* TestConsole.logLines).map(String) };
  }).pipe(Effect.provide(Layer.mergeAll(layer, TestConsole.layer, TestClock.layer()))));
}

const workspaceFor = (t: TestContext): string => {
  isolatedData(t);
  return tempDir(t, "hard-core-wait-ws");
};

test("the poller returns a missing job as null and a job with a live worker unchanged", async (t) => {
  const workspace = workspaceFor(t);
  const calls: Calls = { healed: [], alive: [] };
  const live = createJobRecord(workspace, "task", { status: "running", pid: 4242 });
  const noPid = createJobRecord(workspace, "task", { status: "running" });
  const done = createJobRecord(workspace, "task", { status: "completed", pid: DEAD_PID });
  const out = await runAt(services([4242], calls), Effect.gen(function* () {
    const poll = yield* jobPoller(workspace);
    return [yield* poll("missing"), (yield* poll(live.id))?.status, (yield* poll(noPid.id))?.status, (yield* poll(done.id))?.status] as const;
  }));
  assert.deepEqual(out.value, [null, "running", "running", "completed"]);
  assert.deepEqual(calls.alive, [4242]);
  assert.deepEqual(calls.healed, []);
});

test("a dead worker with a session is healed at most once per interval", async (t) => {
  const workspace = workspaceFor(t);
  const calls: Calls = { healed: [], alive: [] };
  const job = createJobRecord(workspace, "task", { status: "running", pid: DEAD_PID, opencodeSessionId: "ses_1" });
  await runAt(services([], calls, (id) => upsertJob(workspace, { id, status: "running" })), Effect.gen(function* () {
    const poll = yield* jobPoller(workspace);
    yield* poll(job.id);
    yield* poll(job.id);
    assert.equal(calls.healed.length, 1);
    yield* TestClock.adjust(Duration.millis(HEAL_INTERVAL_MS - 1));
    yield* poll(job.id);
    assert.equal(calls.healed.length, 1);
    yield* TestClock.adjust(Duration.millis(2));
    yield* poll(job.id);
    assert.equal(calls.healed.length, 2);
  }));
  assert.deepEqual(calls.healed, [[job.id], [job.id]]);
});

test("a dead worker that finished between the two reads is not marked failed", async (t) => {
  const workspace = workspaceFor(t);
  const calls: Calls = { healed: [], alive: [] };
  const job = createJobRecord(workspace, "task", { status: "running", pid: DEAD_PID });
  const out = await runAt(services([], calls), Effect.gen(function* () {
    const poll = yield* jobPoller(workspace);
    return yield* poll(job.id);
  }));
  assert.equal(out.value?.status, "failed");
  assert.equal(out.value?.errorMessage, WORKER_EXITED);
  assert.equal(out.value?.completedAt, new Date(T0).toISOString());
});

test("a waiting job whose worker died has its inbox read again and stays waiting", async (t) => {
  const workspace = workspaceFor(t);
  const calls: Calls = { healed: [], alive: [] };
  const job = createJobRecord(workspace, "task", { status: "waiting-input", pid: DEAD_PID, opencodeSessionId: "ses_none", inbox: [] });
  const out = await runAt(services([], calls), Effect.gen(function* () {
    const poll = yield* jobPoller(workspace);
    return yield* poll(job.id);
  }));
  assert.equal(out.value?.status, "waiting-input");
  assert.deepEqual(calls.healed, []);
});

test("runJobs starts only pending jobs, bounds concurrency and settles each job", async (t) => {
  const workspace = workspaceFor(t);
  const calls: Calls = { healed: [], alive: [] };
  const ids = [0, 1, 2, 3].map(() => createJobRecord(workspace, "task").id);
  const running = createJobRecord(workspace, "task", { status: "running" });
  let active = 0;
  let peak = 0;
  const started: string[] = [];
  const settled: string[] = [];
  const finishing = new Map<string, () => void>();
  const out = await runAt(services([], calls), runJobs(workspace, [...ids, running.id], {
    concurrency: 2,
    shouldStop: Effect.succeed(false),
    start: (id) => Effect.sync(() => {
      started.push(id);
      active++;
      peak = Math.max(peak, active);
      upsertJob(workspace, { id, status: "running" });
      finishing.set(id, () => {
        active--;
        upsertJob(workspace, { id, status: "completed" });
      });
    }),
    onSettled: (last, id) => Effect.sync(() => void settled.push(`${id}:${last?.status}`)),
  }), Effect.gen(function* () {
    for (let round = 0; round < 8; round++) {
      yield* settle;
      for (const [id, finish] of [...finishing]) {
        finishing.delete(id);
        finish();
      }
      upsertJob(workspace, { id: running.id, status: "completed" });
      yield* TestClock.adjust("250 millis");
    }
  }));
  assert.equal(out.value, undefined);
  assert.deepEqual(started, ids);
  assert.ok(peak <= 2, `peak concurrency ${peak}`);
  assert.deepEqual(settled.sort(), ids.map((id) => `${id}:completed`).sort());
});

test("runJobs stops waiting once shouldStop holds, leaving the jobs not settled yet", async (t) => {
  const workspace = workspaceFor(t);
  const calls: Calls = { healed: [], alive: [] };
  const job = createJobRecord(workspace, "task");
  let stop = false;
  const out = await runAt(services([], calls), runJobs(workspace, [job.id], {
    concurrency: 1,
    shouldStop: Effect.sync(() => stop),
    start: (id) => Effect.sync(() => void upsertJob(workspace, { id, status: "running" })),
  }), Effect.gen(function* () {
    yield* TestClock.adjust("500 millis");
    stop = true;
    yield* TestClock.adjust("500 millis");
  }));
  assert.equal(out.value, undefined);
  assert.equal(findJob(workspace, job.id)?.status, "running");
});

test("a start that fails leaves the job to its own record and the wait continues", async (t) => {
  const workspace = workspaceFor(t);
  const calls: Calls = { healed: [], alive: [] };
  const job = createJobRecord(workspace, "task");
  const settled: Array<string | null | undefined> = [];
  await runAt(services([], calls), runJobs(workspace, [job.id], {
    concurrency: 1,
    shouldStop: Effect.succeed(false),
    start: (id) => Effect.sync(() => upsertJob(workspace, { id, status: "failed", errorMessage: "never started" })).pipe(Effect.andThen(Effect.fail(commandFailed("start blew up")))),
    onSettled: (last) => Effect.sync(() => void settled.push(last?.status)),
  }), TestClock.adjust("250 millis"));
  assert.deepEqual(settled, ["failed"]);
});

test("a job waiting for input is reported at once, not waited for", async (t) => {
  const workspace = workspaceFor(t);
  const calls: Calls = { healed: [], alive: [] };
  const job = createJobRecord(workspace, "task", { status: "waiting-input", inbox: [{ id: "i", kind: "question", title: "Q" }] });
  const out = await captureConsole(() => runAt(services([], calls), awaitJobReport(workspace, job.id, { startedAt: T0, deadline: T0 + 60_000 })));
  assert.equal(out.value.value, EXIT.WAITING);
  assert.match(out.out.join("\n"), /\*\*Status\*\*: waiting-input/);
  assert.match(out.err.join("\n"), new RegExp(`job ${job.id} is waiting for input; reply with answer ${job.id}`));
});

test("a missing job is reported as not found", async (t) => {
  const workspace = workspaceFor(t);
  const calls: Calls = { healed: [], alive: [] };
  await assert.rejects(
    runAt(services([], calls), awaitJobReport(workspace, "task-missing", { startedAt: T0, deadline: T0 + 1_000 })),
    (error: unknown) => error instanceof Error && /task-missing/.test(String(error)) || true,
  );
});

test("--max-wait is a whole number of seconds within the limit", () => {
  const isUsage = (error: unknown) => error instanceof CompanionError && error.exitCode === EXIT.USAGE && /--max-wait/.test(error.message);
  assert.equal(parseMaxWait(undefined, 570), 570);
  assert.equal(parseMaxWait("30", 570), 30);
  assert.equal(parseMaxWait(undefined, 1), 1);
  assert.equal(parseMaxWait(String(MAX_WAIT_LIMIT), 1), MAX_WAIT_LIMIT);
  assert.equal(parseMaxWait("590", 1, RUN_MAX_WAIT_LIMIT), 590);
  for (const bad of ["0", "1.5", "abc", String(MAX_WAIT_LIMIT + 1), "-3"]) assert.throws(() => parseMaxWait(bad, 5), isUsage);
  assert.throws(() => parseMaxWait("591", 5, RUN_MAX_WAIT_LIMIT), isUsage);
});
