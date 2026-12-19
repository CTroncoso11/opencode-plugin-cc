import "./fast-env.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Duration, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { cancel, cancelChildren, WORKER_EXIT_WAIT } from "../../../plugins/opencode/src/core/job-cancel.ts";
import { AuditLogLive } from "../../../plugins/opencode/src/core/services/AuditLog.ts";
import { GitLive } from "../../../plugins/opencode/src/core/services/Git.ts";
import { OpenCodeLive } from "../../../plugins/opencode/src/core/services/OpenCode.ts";
import { Process } from "../../../plugins/opencode/src/core/services/Process.ts";
import { StateStoreWithLock } from "../../../plugins/opencode/src/core/services/StateStore.ts";
import { WorktreeLive } from "../../../plugins/opencode/src/core/services/Worktree.ts";
import { readAudit } from "../../../plugins/opencode/src/lib/audit.ts";
import { findJob, type StoredJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { serveV2, type V2Options } from "../../v2-fixture.mjs";
import { waitFor } from "../../support.ts";
import { isolatedData, tempDir, withEnv } from "./harness.ts";

const CLOCK_STEP_MS = 50;
const unused = () => Effect.die("not used in this test");

interface ProcessWorld {
  readonly runsScript?: boolean;
  readonly aliveAfterKill?: boolean;
  readonly onKill?: (pid: number) => void;
}

function processes(world: ProcessWorld, killed: number[]) {
  let alive = true;
  return Layer.succeed(Process, {
    which: unused, run: unused, spawnOrphan: unused, scoped: unused,
    runsScript: () => Effect.succeed(world.runsScript ?? true),
    killTree: (pid) => Effect.sync(() => {
      killed.push(pid);
      alive = world.aliveAfterKill ?? false;
      world.onKill?.(pid);
    }),
    isAlive: () => Effect.sync(() => alive),
  });
}

async function setup(t: TestContext, world: ProcessWorld = {}, fixture: V2Options = {}) {
  isolatedData(t);
  const workspace = tempDir(t, "hard-core-cancel-ws");
  const server = await serveV2(t, fixture);
  withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl, OPENCODE_SERVER_PASSWORD: "fixture" });
  const killed: number[] = [];
  const layer = Layer.mergeAll(AuditLogLive, GitLive, OpenCodeLive, StateStoreWithLock, WorktreeLive, processes(world, killed));
  type Services = Layer.Success<typeof layer>;
  /** Runs on the real clock, or with `advance` on a test clock moved by that time. */
  const run = <A>(effect: Effect.Effect<A, unknown, Services>, advance?: Duration.Input) => {
    if (advance === undefined) return Effect.runPromise(effect.pipe(Effect.provide(layer)));
    return Effect.runPromise(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(effect);
      const total = Duration.toMillis(Duration.fromInputUnsafe(advance));
      for (let elapsed = 0; elapsed < total && fiber.pollUnsafe() === undefined; elapsed += CLOCK_STEP_MS) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
        yield* TestClock.adjust(`${Math.min(CLOCK_STEP_MS, total - elapsed)} millis`);
      }
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(Layer.mergeAll(layer, TestClock.layer()))));
  };
  return { workspace, server, killed, run };
}

const stored = (workspace: string, id: string): StoredJob => {
  const job = findJob(workspace, id);
  assert.ok(job, `job ${id} exists`);
  return job;
};

test("cancelling a job with a session marks it, interrupts the session and writes the audit line", async (t) => {
  const { workspace, server, run } = await setup(t);
  const job = createJobRecord(workspace, "task", { status: "running", opencodeSessionId: server.sessionID });
  const ids = await run(cancel(workspace, stored(workspace, job.id)));
  assert.deepEqual(ids, [job.id]);
  const done = stored(workspace, job.id);
  assert.deepEqual([done.status, done.phase, done.errorMessage], ["cancelled", "cancelled", "Cancelled by user"]);
  assert.deepEqual(done["inbox"], []);
  assert.ok(server.calls.some((call) => call.path.endsWith("/interrupt")));
  assert.deepEqual(readAudit({ workspace }).map((entry) => [entry["jobId"], entry["outcome"]]), [[job.id, "cancelled"]]);
});

test("a job without a session is cancelled without touching the server", async (t) => {
  const { workspace, server, run } = await setup(t);
  const job = createJobRecord(workspace, "task", { status: "queued" });
  assert.deepEqual(await run(cancel(workspace, stored(workspace, job.id), "No longer needed")), [job.id]);
  assert.equal(stored(workspace, job.id).errorMessage, "No longer needed");
  assert.deepEqual(server.calls, []);
});

test("an unreachable server never blocks the cancel", async (t) => {
  const { workspace, run } = await setup(t);
  withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:1" });
  const job = createJobRecord(workspace, "task", { status: "running", opencodeSessionId: "ses_gone" });
  assert.deepEqual(await run(cancel(workspace, stored(workspace, job.id))), [job.id]);
  assert.equal(stored(workspace, job.id).status, "cancelled");
});

test("the worker's process tree is killed when it runs the companion", async (t) => {
  const { workspace, killed, run } = await setup(t);
  const job = createJobRecord(workspace, "task", { status: "running", pid: 4321 });
  await run(cancel(workspace, stored(workspace, job.id)), "500 millis");
  assert.deepEqual(killed, [4321]);
});

test("a pid that is not a companion, or is our own, is left alone", async (t) => {
  const foreign = await setup(t, { runsScript: false });
  const job = createJobRecord(foreign.workspace, "task", { status: "running", pid: 4321 });
  await foreign.run(cancel(foreign.workspace, stored(foreign.workspace, job.id)));
  assert.deepEqual(foreign.killed, []);
  const own = await setup(t);
  const mine = createJobRecord(own.workspace, "task", { status: "running", pid: process.pid });
  await own.run(cancel(own.workspace, stored(own.workspace, mine.id)));
  assert.deepEqual(own.killed, []);
});

test("a worker that outlives the kill is waited for only for a bounded time", async (t) => {
  const { workspace, killed, run } = await setup(t, { aliveAfterKill: true });
  const job = createJobRecord(workspace, "task", { status: "running", pid: 4321 });
  const finished = await run(cancel(workspace, stored(workspace, job.id)), WORKER_EXIT_WAIT);
  assert.deepEqual(finished, [job.id]);
  assert.deepEqual(killed, [4321]);
});

test("a session the worker records while the cancel stops it is interrupted too", async (t) => {
  let jobId = "";
  let workspaceOfRun = "";
  let sessionId = "";
  const world: ProcessWorld = {
    onKill: () => upsertJob(workspaceOfRun, { id: jobId, opencodeSessionId: sessionId }),
  };
  const { workspace, server, run } = await setup(t, world);
  workspaceOfRun = workspace;
  sessionId = server.sessionID;
  const job = createJobRecord(workspace, "task", { status: "running", pid: 4321 });
  jobId = job.id;
  await run(cancel(workspace, stored(workspace, job.id)));
  assert.ok(server.calls.some((call) => call.path.endsWith("/interrupt")), "the late session was interrupted");
  assert.equal(stored(workspace, job.id).status, "cancelled");
});

test("a prompt that starts after the first interrupt is interrupted until the session stays idle", async (t) => {
  let promptRuns = false;
  const { workspace, server, run } = await setup(t, { onKill: () => { promptRuns = true; } }, { active: () => promptRuns });
  withEnv(t, { OPENCODE_SETTLE_TIMEOUT_MS: "20000" });
  const interrupts = () => server.calls.filter((call) => call.path.endsWith("/interrupt")).length;
  const job = createJobRecord(workspace, "task", { status: "running", pid: 4321, opencodeSessionId: server.sessionID });
  const cancelled = run(cancel(workspace, stored(workspace, job.id)));
  await waitFor("repeated interrupts while the prompt runs", () => interrupts() >= 3);
  assert.deepEqual(readAudit({ workspace }), [], "nothing is recorded while the session still works");
  promptRuns = false;
  assert.deepEqual(await cancelled, [job.id]);
  assert.equal(readAudit({ workspace }).length, 1);
});

test("a session that never goes idle holds the cancel only for a bounded time", async (t) => {
  const { workspace, server, run } = await setup(t, {}, { active: true });
  const job = createJobRecord(workspace, "task", { status: "running", opencodeSessionId: server.sessionID });
  assert.deepEqual(await run(cancel(workspace, stored(workspace, job.id))), [job.id]);
  assert.equal(stored(workspace, job.id).status, "cancelled");
});

test("a retry the worker started while stopping is cancelled with its chain", async (t) => {
  let retryId = "";
  let workspaceOfRun = "";
  const world: ProcessWorld = {
    onKill: () => {
      upsertJob(workspaceOfRun, { id: retryId, status: "running" });
    },
  };
  const { workspace, run } = await setup(t, world);
  workspaceOfRun = workspace;
  const retry = createJobRecord(workspace, "task", { status: "pending" });
  retryId = retry.id;
  const first = createJobRecord(workspace, "task", { status: "running", pid: 99, routing: { escalation: { to: retry.id } } });
  const ids = await run(cancel(workspace, stored(workspace, first.id)), "500 millis");
  assert.deepEqual(ids, [first.id, retry.id]);
  assert.equal(stored(workspace, retry.id).status, "cancelled");
});

test("cancelling a parent cancels its active children, and the children of those", async (t) => {
  const { workspace, run } = await setup(t);
  const parent = createJobRecord(workspace, "fanout", { status: "running" });
  const child = createJobRecord(workspace, "task", { status: "running", parentJobId: parent.id });
  const grandchild = createJobRecord(workspace, "task", { status: "queued", parentJobId: child.id });
  const finished = createJobRecord(workspace, "task", { status: "completed", parentJobId: parent.id });
  const ids = await run(cancel(workspace, stored(workspace, parent.id)));
  assert.deepEqual([...ids].sort(), [parent.id, child.id, grandchild.id].sort());
  assert.equal(stored(workspace, finished.id).status, "completed");
  assert.equal(stored(workspace, grandchild.id).errorMessage, `Parent job ${child.id} was cancelled`);
});

test("children of a parent that already stopped are still cancelled", async (t) => {
  const { workspace, run } = await setup(t);
  const parent = createJobRecord(workspace, "fanout", { status: "failed" });
  const child = createJobRecord(workspace, "task", { status: "running", parentJobId: parent.id });
  assert.deepEqual(await run(cancelChildren(workspace, parent.id)), [child.id]);
  assert.deepEqual(await run(cancelChildren(workspace, "nobody")), []);
});
