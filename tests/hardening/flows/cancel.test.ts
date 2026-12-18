import "./server-env.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Layer } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { cancel, layer as cancelLayer } from "../../../plugins/opencode/src/core/commands/cancel.ts";
import { setCommandName } from "../../../plugins/opencode/src/lib/command-name.ts";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { child, parentWith, useRepo } from "./helpers.ts";
import { failureOf } from "./run.ts";

const run = (...argv: string[]) => {
  setCommandName("cancel");
  return Effect.runPromise(Effect.gen(function* () {
    const exit = yield* Effect.exit(cancel(argv));
    return { exit, stdout: (yield* TestConsole.logLines).map(String) };
  }).pipe(Effect.provide(Layer.mergeAll(cancelLayer, TestConsole.layer, TestClock.layer()))));
};

describe("cancel without a job reference", () => {
  it("says so when no job is active", async (t) => {
    const repo = await useRepo(t);
    createJobRecord(repo, "task", { status: "completed" });
    const { exit, stdout } = await run("--cwd", repo);
    assert.equal(exit._tag, "Success");
    assert.deepEqual(stdout, ["No active job to cancel."]);
  });

  it("asks for the job ID when more than one job is active", async (t) => {
    const repo = await useRepo(t);
    createJobRecord(repo, "task", { status: "running" });
    createJobRecord(repo, "task", { status: "running" });
    const { exit } = await run("--cwd", repo);
    assert.match(failureOf(exit)?.message ?? "", /More than one job is running\. Pass the job ID to cancel\./);
  });

  it("cancels the only active job", async (t) => {
    const repo = await useRepo(t);
    const job = createJobRecord(repo, "task", { status: "running" });
    createJobRecord(repo, "task", { status: "completed" });
    const { exit, stdout } = await run("--cwd", repo);
    assert.ok(exit._tag === "Success" && exit.value === EXIT.OK);
    assert.deepEqual(stdout, [`Cancelled job: ${job.id}`]);
    assert.equal(findJob(repo, job.id)?.status, "cancelled");
  });
});

describe("cancel of a parent that already finished", () => {
  it("cancels the leftover children of a fanout and says how to remove their worktrees", async (t) => {
    const repo = await useRepo(t);
    const running = child(t, repo, 1, {}, "running");
    const done = child(t, repo, 2);
    const parent = parentWith(repo, "fanout", [running, done], { status: "completed" });
    adopt(repo, [running.jobId, done.jobId], parent.id);
    const { exit, stdout } = await run(parent.id, "--cwd", repo);
    assert.ok(exit._tag === "Success" && exit.value === EXIT.OK);
    assert.equal(stdout[0], `Job ${parent.id} is already completed. Cancelled its child jobs: ${running.jobId}`);
    assert.equal(stdout[1], `The worktrees of 2 child job(s) are kept. Remove them with: fanout discard ${parent.id}`);
    assert.equal(findJob(repo, running.jobId)?.status, "cancelled");
    assert.equal(findJob(repo, done.jobId)?.status, "completed");
  });

  it("cancels the leftover items of a queue without a worktree hint", async (t) => {
    const repo = await useRepo(t);
    const queue = createJobRecord(repo, "queue", { status: "failed" });
    const item = createJobRecord(repo, "task", { status: "pending", parentJobId: queue.id });
    const { stdout } = await run(queue.id, "--cwd", repo);
    assert.deepEqual(stdout, [`Job ${queue.id} is already failed. Cancelled its child jobs: ${item.id}`]);
    assert.equal(findJob(repo, item.id)?.status, "cancelled");
  });

  it("has nothing to cancel when no child is active", async (t) => {
    const repo = await useRepo(t);
    const parent = createJobRecord(repo, "best-of", { status: "completed" });
    const { stdout } = await run(parent.id, "--cwd", repo);
    assert.deepEqual(stdout, [`Job ${parent.id} is already completed; nothing to cancel.`]);
  });
});

function adopt(workspace: string, ids: ReadonlyArray<string>, parentJobId: string): void {
  for (const id of ids) upsertJob(workspace, { id, parentJobId });
}
