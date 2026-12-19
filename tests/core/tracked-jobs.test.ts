import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { useDataDir } from "../support.ts";
import { readAudit } from "../../plugins/opencode/src/lib/audit.ts";
import { findJob } from "../../plugins/opencode/src/lib/job-control.ts";
import { upsertJob } from "../../plugins/opencode/src/lib/state.ts";
import { createJobRecord, onJobFinished } from "../../plugins/opencode/src/lib/tracked-jobs.ts";
import { commandFailed } from "../../plugins/opencode/src/core/errors.ts";
import { AuditLog, AuditLogLive } from "../../plugins/opencode/src/core/services/AuditLog.ts";
import { StateStoreWithLock } from "../../plugins/opencode/src/core/services/StateStore.ts";
import { trackedJob } from "../../plugins/opencode/src/core/tracked-jobs.ts";

function setup(t: TestContext) {
  useDataDir(t, createTmpDir("opencode-tracked"));
  const workspace = createTmpDir("opencode-tracked-ws");
  t.after(() => cleanupTmpDir(workspace));
  const job = createJobRecord(workspace, "task", { request: {} });
  return { workspace, job };
}

/** The audit service, with a record of what the state file showed when each job was audited. */
function watchedAudit(workspace: string) {
  const statusWhenAudited: Array<string | null | undefined> = [];
  const layer = Layer.effect(AuditLog, Effect.gen(function* () {
    const real = yield* AuditLog;
    return {
      ...real,
      recordJobIn: (target: string, state: Parameters<typeof real.recordJobIn>[1], jobId: string) => {
        statusWhenAudited.push(findJob(workspace, jobId)?.status);
        return real.recordJobIn(target, state, jobId);
      },
    };
  })).pipe(Layer.provide(AuditLogLive));
  return { statusWhenAudited, layer: Layer.mergeAll(layer, StateStoreWithLock) };
}

const auditedIds = (workspace: string) => readAudit({ workspace }).map((entry) => entry["jobId"]);

test("a completed job is audited before its completed status is written, so a listener already finds the line", async (t) => {
  const { workspace, job } = setup(t);
  const seen: boolean[] = [];
  t.after(onJobFinished((finished, ws) => {
    seen.push(auditedIds(ws).includes(finished.id) && findJob(ws, finished.id)?.["auditedAt"] !== undefined);
  }));
  const { statusWhenAudited, layer } = watchedAudit(workspace);

  await Effect.runPromise(trackedJob(workspace, job.id, () => Effect.succeed({ summary: "done" })).pipe(Effect.provide(layer)));

  assert.deepEqual(statusWhenAudited, ["running"], "the line is written inside the update that completes the job");
  assert.deepEqual(seen, [true]);
  assert.deepEqual(auditedIds(workspace), [job.id]);
  assert.equal(findJob(workspace, job.id)?.status, "completed");
  assert.equal(readAudit({ workspace })[0]?.["outcome"], "completed");
});

test("a failed job is audited with its failed status before any listener runs", async (t) => {
  const { workspace, job } = setup(t);
  const seen: boolean[] = [];
  t.after(onJobFinished((finished, ws) => void seen.push(auditedIds(ws).includes(finished.id))));
  const { layer } = watchedAudit(workspace);

  const exit = await Effect.runPromiseExit(trackedJob(workspace, job.id, () => Effect.fail(commandFailed(new Error("boom")))).pipe(Effect.provide(layer)));

  assert.ok(Exit.isFailure(exit));
  assert.deepEqual(seen, [true]);
  assert.deepEqual(auditedIds(workspace), [job.id], "audited once");
  assert.equal(readAudit({ workspace })[0]?.["outcome"], "failed");
  assert.equal(findJob(workspace, job.id)?.errorMessage, "boom");
});

test("a listener that throws or rejects never fails the job, and the others still run", async (t) => {
  const { workspace, job } = setup(t);
  const calls: string[] = [];
  t.after(onJobFinished(() => {
    calls.push("throws");
    throw new Error("listener broke");
  }));
  t.after(onJobFinished(() => {
    calls.push("rejects");
    return Promise.reject(new Error("listener rejected"));
  }));
  t.after(onJobFinished(() => void calls.push("fine")));

  const result = await Effect.runPromise(trackedJob(workspace, job.id, () => Effect.succeed({ summary: "ok" })).pipe(Effect.provide(watchedAudit(workspace).layer)));

  assert.deepEqual(result, { summary: "ok" });
  assert.deepEqual(calls, ["throws", "rejects", "fine"]);
  assert.equal(findJob(workspace, job.id)?.status, "completed");
});

test("an interrupted run marks the job failed, audits it once and calls the listeners once", async (t) => {
  const { workspace, job } = setup(t);
  const calls: string[] = [];
  t.after(onJobFinished((finished) => void calls.push(finished.id)));
  const layer = watchedAudit(workspace).layer;

  const exit = await Effect.runPromise(Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(trackedJob(workspace, job.id, () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(layer)));

  assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
  assert.equal(findJob(workspace, job.id)?.status, "failed");
  assert.equal(findJob(workspace, job.id)?.errorMessage, "The task run was interrupted.");
  assert.deepEqual(auditedIds(workspace), [job.id]);
  assert.deepEqual(calls, [job.id]);
});

test("a cancel that comes first wins: the run neither completes nor audits the job", async (t) => {
  const { workspace, job } = setup(t);
  const calls: string[] = [];
  t.after(onJobFinished((finished) => void calls.push(finished.id)));

  const exit = await Effect.runPromiseExit(trackedJob(workspace, job.id, () =>
    Effect.sync(() => upsertJob(workspace, { id: job.id, status: "cancelled" })).pipe(Effect.as({ summary: "late" }))).pipe(Effect.provide(watchedAudit(workspace).layer)));

  assert.ok(Exit.isFailure(exit));
  assert.equal(findJob(workspace, job.id)?.status, "cancelled");
  assert.deepEqual(auditedIds(workspace), [], "the cancel audits it");
  assert.deepEqual(calls, [job.id], "listeners still see the ending");
});

test("a job that was cancelled before it started is not started", async (t) => {
  const { workspace, job } = setup(t);
  upsertJob(workspace, { id: job.id, status: "cancelled" });
  const exit = await Effect.runPromiseExit(trackedJob(workspace, job.id, () => Effect.succeed({})).pipe(Effect.provide(watchedAudit(workspace).layer)));
  assert.ok(Exit.isFailure(exit));
  assert.deepEqual(auditedIds(workspace), []);
});
