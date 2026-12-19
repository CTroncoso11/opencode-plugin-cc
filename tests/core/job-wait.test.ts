import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Effect, Fiber, Layer } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { withEnv } from "../hardening/runtime-ux/helpers.ts";
import { jsonField, useDataDir } from "../support.ts";
import { awaitJobReport, jobPoller, layer as waitLayer, runJobs, waitForJob, WORKER_EXITED, type JobWaitServices } from "../../plugins/opencode/src/core/job-wait.ts";
import { awaitJobReportPromise } from "../promise-api/jobs.ts";
import { JobHealer } from "../../plugins/opencode/src/core/services/JobHealer.ts";
import { ProcessLive } from "../../plugins/opencode/src/core/services/Process.ts";
import { StateStoreWithLock } from "../../plugins/opencode/src/core/services/StateStore.ts";
import { permissionItem, WAITING_STATUS } from "../../plugins/opencode/src/lib/inbox.ts";
import { HEAL_INTERVAL_MS } from "../../plugins/opencode/src/lib/job-wait.ts";
import { awaitJobReport as awaitJobReportLib } from "../promise-api/jobs.ts";
import { serveV2 } from "../v2-fixture.mjs";
import { EXIT } from "../../plugins/opencode/src/lib/errors.ts";
import { findJob } from "../../plugins/opencode/src/lib/job-control.ts";
import { runCommand } from "../promise-api/process.ts";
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

test("waitForJob returns a running job at the deadline of the TestClock, and a settled one as soon as it ends", async (t) => {
  const workspace = workspaceFor(t);
  const running = createJobRecord(workspace, "task", { status: "running" });
  const late = await runAtT0(waitForJob(workspace, running.id, { startedAt: T0, deadline: T0 + 2_000 }), TestClock.adjust("2 seconds"));
  assert.deepEqual(late.value, { kind: "running", jobId: running.id });
  assert.deepEqual(late.stdout, [], "the API wait prints nothing");

  const drive = Effect.gen(function* () {
    yield* TestClock.adjust("250 millis");
    yield* Effect.sync(() => upsertJob(workspace, { id: running.id, status: "completed" }));
    yield* TestClock.adjust("250 millis");
  });
  const settled = await runAtT0(waitForJob(workspace, running.id, { startedAt: T0, deadline: T0 + 60_000 }), drive);
  assert.deepEqual(settled.value, { kind: "report", jobId: running.id });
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

test("a promise-based wait stopped by its run signal rejects as interrupted", async (t) => {
  const workspace = workspaceFor(t);
  const job = createJobRecord(workspace, "task", { status: "running" });
  const controller = new AbortController();
  const wait = awaitJobReportPromise(workspace, job.id, { startedAt: Date.now(), deadline: Date.now() + 60_000 }, controller.signal);
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(wait, { message: "interrupted" });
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
    start: (id) => Effect.sync(() => upsertJob(workspace, { id, status: "running" })),
    concurrency: 1,
    shouldStop: Effect.succeed(false),
    onSettled: (last) => Effect.sync(() => void settled.push(last?.id)),
  }), drive);
  assert.deepEqual(settled, [retry.id]);
});

async function deadPid(): Promise<number> {
  const exited = await runCommand(process.execPath, ["-e", "console.log(process.pid)"]);
  return Number(exited.stdout.trim());
}

/** Run a program at T0 with the given healer instead of the live one. */
function runWithHealer<A>(heals: string[][], program: Effect.Effect<A, unknown, JobWaitServices>, drive: Effect.Effect<void> = Effect.void) {
  const healer = Layer.succeed(JobHealer, {
    heal: (_workspace, jobIds) => Effect.sync(() => void heals.push([...(jobIds ?? [])])),
    healable: () => Effect.succeed([]),
    healEach: () => Effect.succeed([]),
  });
  return Effect.runPromise(Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const fiber = yield* Effect.forkChild(program);
    yield* settle;
    yield* drive;
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(Layer.mergeAll(healer, ProcessLive, StateStoreWithLock, TestClock.layer()))));
}

test("a waiting job with a dead worker is read from the server again and goes back to running", async (t) => {
  const workspace = workspaceFor(t);
  const server = await serveV2(t);
  withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl, OPENCODE_SERVER_PASSWORD: "fixture", OPENCODE_SERVER_USERNAME: "opencode" });
  const job = createJobRecord(workspace, "task", {
    status: WAITING_STATUS, pid: await deadPid(), opencodeSessionId: server.sessionID,
    inbox: [permissionItem({ id: "per_1", action: "bash", resources: ["ls"] })],
  });
  const out = await runAtT0(Effect.flatMap(jobPoller(workspace), (poll) => poll(job.id)));
  assert.equal(out.value?.status, "running");
  assert.ok(server.calls.some((call) => call.path.endsWith("/permission")));
});

test("a waiting job with a dead worker stays waiting while the server cannot be reached", async (t) => {
  const workspace = workspaceFor(t);
  withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:9" });
  const job = createJobRecord(workspace, "task", {
    status: WAITING_STATUS, pid: await deadPid(), opencodeSessionId: "ses_gone",
    inbox: [permissionItem({ id: "per_1", action: "bash", resources: ["ls"] })],
  });
  const out = await runAtT0(Effect.flatMap(jobPoller(workspace), (poll) => poll(job.id)));
  assert.equal(out.value?.status, WAITING_STATUS);
});

test("a job with a live worker is returned as it is, without healing", async (t) => {
  const workspace = workspaceFor(t);
  const job = createJobRecord(workspace, "task", { status: "running", pid: process.pid, opencodeSessionId: "ses_live" });
  const heals: string[][] = [];
  const value = await runWithHealer(heals, Effect.flatMap(jobPoller(workspace), (poll) => poll(job.id)));
  assert.equal(value?.status, "running");
  assert.deepEqual(heals, []);
});

test("the poller heals a job with a session and a dead worker at most once per interval", async (t) => {
  const workspace = workspaceFor(t);
  const job = createJobRecord(workspace, "task", { status: "running", pid: await deadPid(), opencodeSessionId: "ses_done" });
  const heals: string[][] = [];
  const program = Effect.flatMap(jobPoller(workspace), (poll) => Effect.gen(function* () {
    yield* poll(job.id);
    yield* poll(job.id);
    yield* TestClock.adjust(HEAL_INTERVAL_MS - 1);
    yield* poll(job.id);
    assert.equal(heals.length, 1);
    yield* TestClock.adjust(1);
    yield* poll(job.id);
    yield* poll(job.id);
  }));
  await runWithHealer(heals, program);
  assert.deepEqual(heals, [[job.id], [job.id]]);
});

test("the heal throttle is kept per job", async (t) => {
  const workspace = workspaceFor(t);
  const pid = await deadPid();
  const first = createJobRecord(workspace, "task", { status: "running", pid, opencodeSessionId: "ses_a" });
  const second = createJobRecord(workspace, "task", { status: "running", pid, opencodeSessionId: "ses_b" });
  const heals: string[][] = [];
  await runWithHealer(heals, Effect.flatMap(jobPoller(workspace), (poll) => Effect.gen(function* () {
    yield* poll(first.id);
    yield* poll(second.id);
    yield* poll(first.id);
  })));
  assert.deepEqual(heals, [[first.id], [second.id]]);
});

test("the lib wrapper awaitJobReport waits through the core and returns the exit code", async (t) => {
  const workspace = workspaceFor(t);
  const reports = captureReports(t);
  const job = createJobRecord(workspace, "task", { status: "completed" });
  assert.equal(await awaitJobReportLib(workspace, job.id, { startedAt: Date.now(), deadline: Date.now() + 60_000 }), EXIT.OK);
  assert.equal(reports.length, 1);
  assert.match(reports[0] ?? "", new RegExp(job.id));
});
