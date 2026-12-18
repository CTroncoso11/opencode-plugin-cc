import "./server-env.ts";
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { Deferred, Duration, Effect, Fiber, Layer } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { awaitJobReport, jobPoller, runJobs, WORKER_EXITED, type JobWaitServices } from "../../../plugins/opencode/src/core/job-wait.ts";
import { CommandFailedError } from "../../../plugins/opencode/src/core/errors.ts";
import { StateStoreWithLock } from "../../../plugins/opencode/src/core/services/StateStore.ts";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { jsonField } from "../../support.ts";
import { fakeHealer, fakeProcess } from "./fake-services.ts";
import { markJob, pendingJobs, serveFake, sleep, useWorkspace } from "./helpers.ts";

const POLL = "250 millis";
const T0 = Date.parse("2026-03-01T10:00:00.000Z");
const realTick = Effect.promise(() => sleep(25));

function runWith<A>(layer: Layer.Layer<JobWaitServices>, program: Effect.Effect<A, unknown, JobWaitServices>, drive: Effect.Effect<void> = Effect.void) {
  return Effect.runPromise(Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const fiber = yield* Effect.forkChild(program);
    yield* realTick;
    yield* drive;
    const value = yield* Fiber.join(fiber);
    return { value, stdout: (yield* TestConsole.logLines).map(String) };
  }).pipe(Effect.provide(Layer.mergeAll(layer, TestConsole.layer, TestClock.layer()))));
}

const withFakes = (alive: ReadonlyArray<number> = []) => {
  const healer = fakeHealer();
  return { healer, layer: Layer.mergeAll(healer.layer, fakeProcess(alive), StateStoreWithLock) };
};

const advance = (times: number, by: Duration.Input = POLL) => Effect.gen(function* () {
  for (let index = 0; index < times; index += 1) {
    yield* TestClock.adjust(by);
    yield* realTick;
  }
});

describe("jobPoller", () => {
  it("returns a missing job as null and a job with a live worker as it is", async (t) => {
    const workspace = useWorkspace(t);
    const { layer, healer } = withFakes([process.pid]);
    const live = createJobRecord(workspace, "task", { status: "running", pid: process.pid });
    const { value } = await runWith(layer, Effect.gen(function* () {
      const poll = yield* jobPoller(workspace);
      return [yield* poll("task-missing"), (yield* poll(live.id))?.status];
    }));
    assert.deepEqual(value, [null, "running"]);
    assert.deepEqual(healer.healed, []);
  });

  it("fails a job whose worker died before it opened a session", async (t) => {
    const workspace = useWorkspace(t);
    const { layer } = withFakes();
    const job = createJobRecord(workspace, "task", { status: "running", pid: 2_147_483_000 });
    await runWith(layer, Effect.gen(function* () {
      const poll = yield* jobPoller(workspace);
      return yield* poll(job.id);
    }));
    const stored = findJob(workspace, job.id);
    assert.equal(stored?.status, "failed");
    assert.equal(stored?.errorMessage, WORKER_EXITED);
  });

  it("heals a job with a session at most once every 30 seconds", async (t) => {
    const workspace = useWorkspace(t);
    const { layer, healer } = withFakes();
    const job = createJobRecord(workspace, "task", { status: "running", pid: 2_147_483_000, opencodeSessionId: "ses_fixture" });
    await runWith(layer, Effect.gen(function* () {
      const poll = yield* jobPoller(workspace);
      yield* poll(job.id);
      yield* poll(job.id);
      assert.equal(healer.healed.length, 1, "the second poll within 30 s does not heal again");
      yield* TestClock.adjust("29 seconds");
      yield* poll(job.id);
      assert.equal(healer.healed.length, 1);
      yield* TestClock.adjust("2 seconds");
      yield* poll(job.id);
      assert.equal(healer.healed.length, 2);
    }));
    assert.deepEqual(healer.healed[0], [job.id]);
  });

  it("reads the inbox of a waiting job whose worker is gone", async (t) => {
    const workspace = useWorkspace(t);
    const server = await serveFake(t);
    const { layer } = withFakes();
    const job = createJobRecord(workspace, "task", { status: "waiting-input", pid: 2_147_483_000, opencodeSessionId: server.sessionID });
    const { value } = await runWith(layer, Effect.gen(function* () {
      const poll = yield* jobPoller(workspace);
      return (yield* poll(job.id))?.id;
    }));
    assert.equal(value, job.id);
    assert.ok(server.calls.some((call) => call.path.includes("/permission") || call.path.includes("/form") || call.path.includes("/inbox")), "the server was asked what the session waits on");
  });
});

describe("runJobs concurrency", () => {
  /** Run jobs where each start marks the job running and the test decides when each one ends. */
  async function scenario(t: TestContext, count: number, concurrency: number) {
    const workspace = useWorkspace(t);
    const ids = pendingJobs(workspace, count);
    const running = new Set<string>();
    let peak = 0;
    const started: string[] = [];
    const settled: string[] = [];
    const { layer } = withFakes();
    return { workspace, ids, running, started, settled, layer, peak: () => peak, options: {
      start: (id: string) => Effect.sync(() => {
        started.push(id);
        running.add(id);
        peak = Math.max(peak, running.size);
        upsertJob(workspace, { id, status: "running" });
      }),
      concurrency,
      shouldStop: Effect.succeed(false),
      onSettled: (job: { readonly status?: string | null | undefined } | null, id: string) => Effect.sync(() => void settled.push(`${id}:${job?.status ?? "none"}`)),
    } };
  }

  it("never has more than `concurrency` jobs running, however many are queued", async (t) => {
    const s = await scenario(t, 7, 3);
    await runWith(s.layer, runJobs(s.workspace, s.ids, s.options), Effect.gen(function* () {
      for (let round = 0; round < 10 && s.settled.length < 7; round += 1) {
        for (const id of [...s.running]) {
          s.running.delete(id);
          markJob(s.workspace, id, round % 2 === 0 ? "completed" : "failed");
        }
        yield* advance(2);
      }
    }));
    assert.equal(s.peak(), 3);
    assert.equal(s.settled.length, 7);
    assert.deepEqual([...s.started].sort(), [...s.ids].sort());
  });

  it("runs one job at a time when the concurrency is zero or negative", async (t) => {
    for (const concurrency of [0, -4]) {
      const s = await scenario(t, 3, concurrency);
      await runWith(s.layer, runJobs(s.workspace, s.ids, s.options), Effect.gen(function* () {
        for (let round = 0; round < 8 && s.settled.length < 3; round += 1) {
          for (const id of [...s.running]) {
            s.running.delete(id);
            markJob(s.workspace, id, "completed");
          }
          yield* advance(2);
        }
      }));
      assert.equal(s.peak(), 1, `concurrency ${concurrency}`);
    }
  });

  it("settles a partial failure: failed and completed jobs both reach onSettled, in any order", async (t) => {
    const s = await scenario(t, 4, 4);
    await runWith(s.layer, runJobs(s.workspace, s.ids, s.options), Effect.gen(function* () {
      yield* advance(1);
      s.ids.forEach((id, index) => markJob(s.workspace, id, index % 2 === 0 ? "failed" : "completed"));
      yield* advance(3);
    }));
    assert.deepEqual([...s.settled].sort(), s.ids.map((id, index) => `${id}:${index % 2 === 0 ? "failed" : "completed"}`).sort());
  });

  it("goes on when start fails and when onSettled fails", async (t) => {
    const workspace = useWorkspace(t);
    const [broken = "", fine = ""] = pendingJobs(workspace, 2);
    const settled: string[] = [];
    const { layer } = withFakes();
    await runWith(layer, runJobs(workspace, [broken, fine], {
      start: (id) => id === broken
        ? Effect.fail(new CommandFailedError({ message: "no worker" })).pipe(Effect.tap(() => Effect.sync(() => markJob(workspace, id, "failed"))), Effect.tapError(() => Effect.sync(() => markJob(workspace, id, "failed"))))
        : Effect.sync(() => markJob(workspace, id, "completed")),
      concurrency: 2,
      shouldStop: Effect.succeed(false),
      onSettled: (_job, id) => {
        settled.push(id);
        return Effect.fail(new CommandFailedError({ message: "save failed" }));
      },
    }), advance(4));
    assert.deepEqual([...settled].sort(), [broken, fine].sort());
  });

  it("follows an --escalate retry created while polling, and settles on the last attempt", async (t) => {
    const workspace = useWorkspace(t);
    const [first = ""] = pendingJobs(workspace, 1);
    const settled: string[] = [];
    const { layer } = withFakes();
    const retry = createJobRecord(workspace, "task", { status: "pending" });
    await runWith(layer, runJobs(workspace, [first], {
      start: () => Effect.sync(() => markJob(workspace, first, "running")),
      concurrency: 1,
      shouldStop: Effect.succeed(false),
      onSettled: (job, id) => Effect.sync(() => void settled.push(`${id}->${job?.id}:${job?.status}`)),
    }), Effect.gen(function* () {
      yield* advance(1);
      markJob(workspace, first, "failed", { routing: { escalation: { to: retry.id } } });
      markJob(workspace, retry.id, "running");
      yield* advance(2);
      markJob(workspace, retry.id, "completed");
      yield* advance(3);
    }));
    assert.deepEqual(settled, [`${first}->${retry.id}:completed`]);
  });

  it("does not start a job that was cancelled before its turn, and settles nothing for it", async (t) => {
    const workspace = useWorkspace(t);
    const [a = "", b = ""] = pendingJobs(workspace, 2);
    markJob(workspace, b, "cancelled");
    const started: string[] = [];
    const settled: string[] = [];
    const { layer } = withFakes();
    await runWith(layer, runJobs(workspace, [a, b], {
      start: (id) => Effect.sync(() => {
        started.push(id);
        markJob(workspace, id, "completed");
      }),
      concurrency: 1,
      shouldStop: Effect.succeed(false),
      onSettled: (_job, id) => Effect.sync(() => void settled.push(id)),
    }), advance(3));
    assert.deepEqual(started, [a]);
    assert.deepEqual(settled, [a]);
  });
});

describe("runJobs cancellation", () => {
  it("stops waiting as soon as shouldStop holds, leaving running jobs alone and finishing the pending onSettled", async (t) => {
    const workspace = useWorkspace(t);
    const [done = "", hanging = ""] = pendingJobs(workspace, 2);
    const settled: string[] = [];
    const { layer } = withFakes();
    const stop = { value: false };
    await runWith(layer, runJobs(workspace, [done, hanging], {
      start: (id) => Effect.sync(() => markJob(workspace, id, id === done ? "completed" : "running")),
      concurrency: 2,
      shouldStop: Effect.sync(() => stop.value),
      onSettled: (_job, id) => Effect.sync(() => void settled.push(id)),
    }), Effect.gen(function* () {
      yield* advance(2);
      stop.value = true;
      yield* advance(2);
    }));
    assert.deepEqual(settled, [done]);
    assert.equal(findJob(workspace, hanging)?.status, "running");
  });

  it("interrupts cleanly: no onSettled runs after the interruption and the poller stops", async (t) => {
    const workspace = useWorkspace(t);
    const [a = ""] = pendingJobs(workspace, 1);
    const { layer } = withFakes();
    const settled: string[] = [];
    await runWith(layer, Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(runJobs(workspace, [a], {
        start: () => Effect.sync(() => markJob(workspace, a, "running")),
        concurrency: 1,
        shouldStop: Effect.succeed(false),
        onSettled: (_job, id) => Effect.sync(() => void settled.push(id)),
      }));
      yield* realTick;
      yield* TestClock.adjust(POLL);
      yield* Fiber.interrupt(fiber);
      markJob(workspace, a, "completed");
      yield* TestClock.adjust("5 seconds");
      yield* realTick;
    }));
    assert.deepEqual(settled, []);
  });

  it("does not interrupt an onSettled that runs when the stop arrives", async (t) => {
    const workspace = useWorkspace(t);
    const [a = ""] = pendingJobs(workspace, 1);
    const { layer } = withFakes();
    await runWith(layer, Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(runJobs(workspace, [a], {
        start: () => Effect.sync(() => markJob(workspace, a, "completed")),
        concurrency: 1,
        shouldStop: Effect.succeed(false),
        onSettled: () => Deferred.await(gate),
      }));
      yield* realTick;
      yield* TestClock.adjust(POLL);
      yield* realTick;
      assert.equal(fiber.pollUnsafe(), undefined, "waits for onSettled");
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(fiber);
    }));
  });
});

describe("awaitJobReport", () => {
  it("prints the report of a job that waits for input, and hands over to the retry of a failed --escalate job", async (t) => {
    const workspace = useWorkspace(t);
    const { layer } = withFakes();
    const logs: string[] = [];
    const errors: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => void errors.push(args.map(String).join(" "));
    t.after(() => {
      console.log = log;
      console.error = error;
    });
    const waiting = createJobRecord(workspace, "task", { status: "waiting-input" });
    const first = await runWith(layer, awaitJobReport(workspace, waiting.id, { startedAt: T0, deadline: T0 + 5_000 }));
    assert.equal(first.value, EXIT.WAITING);
    assert.ok(errors.some((line) => line.includes("is waiting for input")));

    const failed = createJobRecord(workspace, "task", { status: "failed" });
    const retry = createJobRecord(workspace, "task", { status: "completed" });
    upsertJob(workspace, { id: failed.id, routing: { escalation: { to: retry.id } } });
    const second = await runWith(layer, awaitJobReport(workspace, failed.id, { startedAt: T0, deadline: T0 + 5_000 }));
    assert.equal(second.value, EXIT.OK);
    assert.ok(logs.some((line) => line.includes(retry.id)));
  });

  it("keeps waiting until the deadline, then prints one JSON line with the elapsed seconds and the next command", async (t) => {
    const workspace = useWorkspace(t);
    const { layer } = withFakes([process.pid]);
    const job = createJobRecord(workspace, "task", { status: "running", pid: process.pid });
    const { value, stdout } = await runWith(layer, awaitJobReport(workspace, job.id, { startedAt: T0, deadline: T0 + 2_000 }), advance(12));
    assert.equal(value, EXIT.RUNNING);
    const line = stdout.at(-1) ?? "";
    assert.equal(jsonField(line, "elapsed"), 2);
    assert.match(String(jsonField(line, "next")), /^wait-and-result task-/);
    assert.equal(findJob(workspace, job.id)?.status, "running");
  });
});
