import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Effect, Fiber, Layer } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { jsonField, useDataDir } from "../support.ts";
import {
  awaitJobReport, awaitJobReportPromise, jobPoller, jobPollerPromise, layer as waitLayer, runJobs, WORKER_EXITED, type JobWaitServices,
} from "../../plugins/opencode/src/core/job-wait.ts";
import { EXIT } from "../../plugins/opencode/src/lib/errors.ts";
import { findJob } from "../../plugins/opencode/src/lib/job-control.ts";
import { runCommand } from "../../plugins/opencode/src/lib/process.ts";
import { upsertJob } from "../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../plugins/opencode/src/lib/tracked-jobs.ts";

const T0 = Date.parse("2026-03-01T10:00:00.000Z");

function workspaceFor(t: TestContext): string {
  useDataDir(t, createTmpDir("opencode-core-wait"));
  const workspace = createTmpDir("opencode-core-wait-ws");
  t.after(() => cleanupTmpDir(workspace));
  return workspace;
}

/** Let promise callbacks (a job's `start`, `onSettled`) run; TestClock does not move. */
const realTick = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
const settle = Effect.repeat(realTick, { times: 5 });

/** Run a wait program at T0 on the TestClock with the live job-wait services; `drive` moves the clock. */
function runAtT0<A>(program: Effect.Effect<A, unknown, JobWaitServices>, drive: Effect.Effect<void> = Effect.void) {
  return Effect.runPromise(Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const fiber = yield* Effect.forkChild(program);
    yield* settle;
    yield* drive;
    const value = yield* Fiber.join(fiber);
    return { value, stdout: (yield* TestConsole.logLines).map(String) };
  }).pipe(Effect.provide(Layer.mergeAll(waitLayer, TestConsole.layer, TestClock.layer()))));
}

/** Capture the report printJobReport writes with console.log. */
function captureReports(t: TestContext): string[] {
  const reports: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => void reports.push(args.map(String).join(" "));
  t.after(() => {
    console.log = log;
  });
  return reports;
}

test("awaitJobReport stops at the deadline of the TestClock and prints the job as running", async (t) => {
  const workspace = workspaceFor(t);
  const job = createJobRecord(workspace, "task", { status: "running" });
  const out = await runAtT0(awaitJobReport(workspace, job.id, { startedAt: T0 - 2_000, deadline: T0 + 1_000 }), TestClock.adjust("1 second"));
  assert.equal(out.value, EXIT.RUNNING);
  const line = out.stdout.at(-1) ?? "";
  assert.equal(jsonField(line, "status"), "running");
  assert.equal(jsonField(line, "elapsed"), 3);
  assert.equal(jsonField(line, "task_id"), job.id);
  assert.equal(jsonField(line, "next"), `wait-and-result ${job.id} --cwd "${workspace}"`);
});

test("awaitJobReport follows a failed --escalate job to its retry and reports the retry", async (t) => {
  const workspace = workspaceFor(t);
  const reports = captureReports(t);
  const retry = createJobRecord(workspace, "task", { status: "running" });
  const first = createJobRecord(workspace, "task", { status: "failed", routing: { escalation: { to: retry.id } } });
  const drive = Effect.gen(function* () {
    yield* TestClock.adjust("250 millis");
    yield* Effect.sync(() => upsertJob(workspace, { id: retry.id, status: "completed" }));
    yield* TestClock.adjust("250 millis");
  });
  const out = await runAtT0(awaitJobReport(workspace, first.id, { startedAt: T0, deadline: T0 + 60_000 }), drive);
  assert.equal(out.value, EXIT.OK);
  assert.deepEqual(out.stdout, []);
  assert.equal(reports.length, 1);
  assert.match(reports[0] ?? "", new RegExp(retry.id));
  assert.doesNotMatch(reports[0] ?? "", new RegExp(first.id));
});

test("the poller marks a job failed when its worker exited before it opened a session", async (t) => {
  const workspace = workspaceFor(t);
  const exited = await runCommand(process.execPath, ["-e", "console.log(process.pid)"]);
  const job = createJobRecord(workspace, "task", { status: "running", pid: Number(exited.stdout.trim()) });
  const out = await runAtT0(Effect.flatMap(jobPoller(workspace), (poll) => poll(job.id)));
  assert.equal(out.value?.status, "failed");
  assert.equal(out.value?.errorMessage, WORKER_EXITED);
  assert.equal(out.value?.completedAt, new Date(T0).toISOString());
});

test("runJobs starts at most `concurrency` jobs, skips jobs that are no longer pending, and waits for every one", async (t) => {
  const workspace = workspaceFor(t);
  const [a, b, c] = [1, 2, 3].map(() => createJobRecord(workspace, "task"));
  const skipped = createJobRecord(workspace, "task", { status: "cancelled" });
  assert.ok(a && b && c);
  const started: string[] = [];
  const settled: string[] = [];
  const start = (id: string) => {
    started.push(id);
    upsertJob(workspace, { id, status: "running" });
  };
  const complete = (...ids: string[]) => Effect.sync(() => {
    for (const id of ids) upsertJob(workspace, { id, status: "completed" });
  });
  const tick = Effect.andThen(TestClock.adjust("250 millis"), settle);

  const drive = Effect.gen(function* () {
    assert.deepEqual(started, [a.id, b.id]);
    yield* complete(a.id);
    yield* tick;
    assert.deepEqual(started, [a.id, b.id, c.id]);
    yield* complete(b.id, c.id);
    yield* tick;
  });
  const program = runJobs(workspace, [a.id, skipped.id, b.id, c.id], {
    start, concurrency: 2, onSettled: (_job, id) => void settled.push(id),
  });
  const out = await runAtT0(program, drive);
  assert.deepEqual(out.value.map((job) => job?.status), ["completed", "cancelled", "completed", "completed"]);
  assert.deepEqual([...settled].sort(), [a.id, b.id, c.id].sort());
  assert.equal(findJob(workspace, skipped.id)?.status, "cancelled");
});

test("runJobs stops waiting when shouldStop turns true", async (t) => {
  const workspace = workspaceFor(t);
  const job = createJobRecord(workspace, "task");
  let stop = false;
  const settled: string[] = [];
  const drive = Effect.gen(function* () {
    stop = true;
    yield* TestClock.adjust("250 millis");
  });
  const out = await runAtT0(runJobs(workspace, [job.id], {
    start: (id) => upsertJob(workspace, { id, status: "running" }), shouldStop: () => stop, onSettled: (_job, id) => void settled.push(id),
  }), drive);
  assert.deepEqual(out.value.map((record) => record?.status), ["running"]);
  assert.deepEqual(settled, []);
});

test("a JavaScript wait stopped by its run signal rejects as interrupted", async (t) => {
  const workspace = workspaceFor(t);
  const job = createJobRecord(workspace, "task", { status: "running" });
  const controller = new AbortController();
  const wait = awaitJobReportPromise(workspace, job.id, { startedAt: Date.now(), deadline: Date.now() + 60_000 }, controller.signal);
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(wait, { message: "interrupted" });
});

test("the JavaScript poller reads job records with the services it keeps", async (t) => {
  const workspace = workspaceFor(t);
  const poll = jobPollerPromise(workspace);
  const job = createJobRecord(workspace, "task", { status: "running" });
  assert.equal((await poll(job.id))?.status, "running");
  upsertJob(workspace, { id: job.id, status: "completed" });
  assert.equal((await poll(job.id))?.status, "completed");
  assert.equal(await poll("missing"), null);
});

test("runJobs settles a job when the last attempt of its escalation chain does", async (t) => {
  const workspace = workspaceFor(t);
  const first = createJobRecord(workspace, "task");
  const retry = createJobRecord(workspace, "task", { status: "running" });
  const settled: Array<string | undefined> = [];
  const drive = Effect.gen(function* () {
    yield* Effect.sync(() => upsertJob(workspace, { id: first.id, status: "failed", routing: { escalation: { to: retry.id } } }));
    yield* TestClock.adjust("250 millis");
    yield* settle;
    assert.deepEqual(settled, []);
    yield* Effect.sync(() => upsertJob(workspace, { id: retry.id, status: "completed" }));
    yield* TestClock.adjust("250 millis");
    yield* settle;
  });
  await runAtT0(runJobs(workspace, [first.id], {
    start: (id) => upsertJob(workspace, { id, status: "running" }), onSettled: (last) => void settled.push(last?.id),
  }), drive);
  assert.deepEqual(settled, [retry.id]);
});
