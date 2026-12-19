import assert from "node:assert/strict";
import { test } from "node:test";
import { Cause, Deferred, Effect, Exit, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { makeWorld, run, WORKSPACE } from "../../core/fakes.ts";
import type { JobWorktreeDiff, WorktreeInfo } from "../../../plugins/opencode/src/core/domain/worktree.ts";
import { applyIsolatedJob, discardIsolatedJob, isolatedWorktree, undoJob } from "../../../plugins/opencode/src/core/isolation.ts";
import type { StoredJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import type { JobData } from "../../../plugins/opencode/src/lib/state.ts";

const WT: WorktreeInfo = { path: "/data/worktrees/t1", branch: "opencode/t1", base: "base0" };
const DIFF: JobWorktreeDiff = { files: ["f.txt"], stat: "", lines: 1, patch: "+x\n", tree: "tree1" };
const job = (fields: Partial<StoredJob> = {}): StoredJob => ({ id: "t1", status: "completed", worktree: WT, ...fields });
const world = (jobs: ReadonlyArray<JobData>, extra: Parameters<typeof makeWorld>[0] = {}) =>
  makeWorld({ states: { [WORKSPACE]: { jobs } }, worktree: { folders: [WT.path], diff: DIFF }, ...extra });
const lastJobs = (states: ReadonlyArray<{ readonly state: { readonly jobs?: ReadonlyArray<JobData> } }>) => states.at(-1)?.state.jobs ?? [];

test("a job that ran in the workspace has no worktree to apply or discard", async () => {
  const { layer } = world([]);
  const { value } = await run(Effect.exit(isolatedWorktree({ id: "plain", status: "completed" })), layer);
  assert.ok(Exit.isFailure(value));
  assert.equal(Option.getOrUndefined(Cause.findErrorOption(value.cause))?._tag, "UsageError");
  assert.deepEqual((await run(isolatedWorktree(job()), layer)).value, WT);
});

test("apply reports the folder that could not be removed and still records the job as applied", async () => {
  const { layer, recorder } = world([job()], { worktree: { folders: [WT.path], diff: DIFF, leftover: WT.path } });
  const { value } = await run(applyIsolatedJob(WORKSPACE, job(), WT, false), layer);
  assert.deepEqual(value, { applied: true, files: ["f.txt"], conflicts: [], kept: false, leftover: WT.path });
  assert.equal((lastJobs(recorder.states)[0]?.["isolation"] as { state: string }).state, "applied");
});

test("apply fails with a git error and writes nothing when the worktree cannot be read", async () => {
  const { layer, recorder } = makeWorld({ states: { [WORKSPACE]: { jobs: [job()] } }, worktree: { folders: [WT.path] } });
  const { value } = await run(Effect.exit(applyIsolatedJob(WORKSPACE, job(), WT, false)), layer);
  assert.ok(Exit.isFailure(value));
  assert.equal(Option.getOrUndefined(Cause.findErrorOption(value.cause))?._tag, "GitError");
  assert.deepEqual(recorder.patches, []);
  assert.deepEqual(recorder.states, []);
});

test("discard of a pending worktree falls back to the recorded files when the diff cannot be read", async () => {
  const pending = job({ isolation: { state: "pending", files: ["recorded.txt"] } });
  const { layer, recorder } = makeWorld({ states: { [WORKSPACE]: { jobs: [pending] } }, worktree: { folders: [WT.path] } });
  const { value } = await run(discardIsolatedJob(WORKSPACE, pending, WT), layer);
  assert.deepEqual(value, { files: ["recorded.txt"], leftover: null, state: "pending" });
  assert.deepEqual(recorder.discarded, [WT.path]);
  assert.equal((lastJobs(recorder.states)[0]?.["isolation"] as { state: string }).state, "discarded");
});

test("discard of a pending worktree without recorded files and without a diff lists none", async () => {
  const { layer } = makeWorld({ states: { [WORKSPACE]: { jobs: [job()] } }, worktree: { folders: [WT.path] } });
  assert.deepEqual((await run(discardIsolatedJob(WORKSPACE, job(), WT), layer)).value.files, []);
});

test("undo of an applied job reports a conflict without recording, and a dry run only checks", async () => {
  const applied = job({ isolation: { state: "applied", files: ["f.txt"], tree: "tree1" } });
  const patch = { files: ["f.txt"], stat: "", lines: 1, patch: "+x\n" };
  const conflicted = world([applied], {
    worktree: { folders: [WT.path], patch: () => patch, applyPatch: (change) => Effect.succeed({ applied: false, files: change.files, conflicts: ["f.txt"] }) },
  });
  const { value } = await run(undoJob(WORKSPACE, applied, false), conflicted.layer);
  assert.deepEqual(value, { action: "revert", applied: false, files: ["f.txt"], conflicts: ["f.txt"] });
  assert.deepEqual(conflicted.recorder.states, []);
  assert.deepEqual(conflicted.recorder.discarded, []);

  const dry = world([applied], { worktree: { folders: [WT.path], patch: () => patch } });
  const dryRun = await run(undoJob(WORKSPACE, applied, true), dry.layer);
  assert.deepEqual(dryRun.value, { action: "revert", applied: false, files: ["f.txt"], conflicts: [] });
  assert.equal(dry.recorder.patches[0]?.options.checkOnly, true);
  assert.deepEqual(dry.recorder.states, []);
  assert.deepEqual(dry.recorder.unpinned, []);
});

test("undo of an applied job whose kept worktree is already gone only reverses the patch and unpins", async () => {
  const applied = job({ isolation: { state: "applied", files: ["f.txt"], tree: "tree1" } });
  const patch = { files: ["f.txt"], stat: "", lines: 1, patch: "+x\n" };
  const { layer, recorder } = makeWorld({ states: { [WORKSPACE]: { jobs: [applied] } }, worktree: { patch: () => patch } });
  const { value } = await run(undoJob(WORKSPACE, applied, false), layer);
  assert.deepEqual(value, { action: "revert", applied: true, files: ["f.txt"], conflicts: [], leftover: null });
  assert.deepEqual(recorder.discarded, []);
  assert.deepEqual(recorder.unpinned, [["t1"]]);
});

test("undo of an applied job with no recorded tree cannot be reversed", async () => {
  const { layer } = world([]);
  const { value } = await run(Effect.exit(undoJob(WORKSPACE, job({ isolation: { state: "applied" } }), false)), layer);
  assert.ok(Exit.isFailure(value));
  assert.match(Option.getOrUndefined(Cause.findErrorOption(value.cause))?.message ?? "", /nothing to undo/);
});

test("undo of an in-place job leaves ignored-file checks out when the server names no extra files", async () => {
  const inPlace: StoredJob = { id: "p1", status: "completed", worktreeBefore: "b", worktreeAfter: "a", editedFiles: ["a.txt"] };
  const { layer, recorder } = makeWorld({ worktree: { patch: () => ({ files: ["a.txt"], stat: "", lines: 1, patch: "p" }) } });
  const { value } = await run(undoJob(WORKSPACE, inPlace, false), layer);
  assert.deepEqual(value, { action: "revert", applied: true, files: ["a.txt"], conflicts: [], skipped: [], ignored: [], unverified: false });
  assert.deepEqual(recorder.ignoreChecks, [[]]);
});

test("a changed-files list in the record that is not a list is ignored and the server is not asked without a session", async () => {
  const inPlace: StoredJob = { id: "p2", status: "completed", worktreeBefore: "b", worktreeAfter: "a", editedFiles: "bad" };
  const { layer } = makeWorld({ worktree: { patch: () => ({ files: ["a.txt"], stat: "", lines: 1, patch: "p" }) } });
  const { value } = await run(undoJob(WORKSPACE, inPlace, false), layer);
  assert.equal("unverified" in value ? value.unverified : undefined, true);
});

test("an apply that is interrupted mid-write completes the write and the records before stopping", async () => {
  const release = Deferred.makeUnsafe<void>();
  const { layer, recorder } = world([job()], {
    worktree: {
      folders: [WT.path], diff: DIFF,
      applyPatch: (change, options) => options.checkOnly
        ? Effect.succeed({ applied: false, files: change.files, conflicts: [] })
        : Deferred.await(release).pipe(Effect.as({ applied: true, files: change.files, conflicts: [] })),
    },
  });
  const program = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(applyIsolatedJob(WORKSPACE, job(), WT, false));
    yield* TestClock.adjust("1 second");
    yield* Effect.yieldNow;
    const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
    yield* Effect.yieldNow;
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(interrupting);
    return yield* Fiber.await(fiber);
  });
  await run(program, layer);
  assert.equal((lastJobs(recorder.states)[0]?.["isolation"] as { state: string }).state, "applied");
  assert.deepEqual(recorder.discarded, [WT.path]);
});

test("two jobs sharing one worktree are both recorded when it is discarded", async () => {
  const retry: JobData = { id: "t2", status: "failed", worktree: WT };
  const { layer, recorder } = world([job(), retry]);
  await run(discardIsolatedJob(WORKSPACE, job(), WT), layer);
  const jobs = lastJobs(recorder.states);
  for (const id of ["t1", "t2"]) assert.equal((jobs.find((j) => j.id === id)?.["isolation"] as { state: string }).state, "discarded", id);
  assert.deepEqual(recorder.unpinned, [["t1", "t2"]]);
});

const failureMessage = (exit: Exit.Exit<unknown, { readonly message: string }>): string =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))?.message ?? "" : "";

for (const state of ["applied", "undone", "discarded"] as const) {
  test(`discard of a ${state} job refuses when its worktree folder is already gone`, async () => {
    const done = job({ isolation: { state } });
    const { layer, recorder } = makeWorld({ states: { [WORKSPACE]: { jobs: [done] } } });
    const { value } = await run(Effect.exit(discardIsolatedJob(WORKSPACE, done, WT)), layer);
    assert.match(failureMessage(value), new RegExp(`already ${state}`));
    assert.deepEqual(recorder.discarded, []);
    assert.deepEqual(recorder.states, []);
  });

  test(`discard of a ${state} job removes only the leftover folder and keeps the record`, async () => {
    const done = job({ isolation: { state } });
    const { layer, recorder } = world([done]);
    const { value } = await run(discardIsolatedJob(WORKSPACE, done, WT), layer);
    assert.deepEqual(value, { files: [], leftover: null, state });
    assert.deepEqual(recorder.discarded, [WT.path]);
    assert.deepEqual(recorder.states, []);
  });
}

test("undo of a pending isolated job only lists the files on a dry run", async () => {
  const { layer, recorder } = world([job()]);
  const { value } = await run(undoJob(WORKSPACE, job(), true), layer);
  assert.deepEqual(value, { action: "discard", applied: false, files: ["f.txt"], conflicts: [] });
  assert.deepEqual(recorder.discarded, []);
  assert.deepEqual(recorder.states, []);
});

test("undo of a pending isolated job discards the worktree and records it", async () => {
  const { layer, recorder } = world([job()]);
  const { value } = await run(undoJob(WORKSPACE, job(), false), layer);
  assert.deepEqual(value, { action: "discard", applied: true, files: ["f.txt"], conflicts: [], leftover: null });
  assert.deepEqual(recorder.discarded, [WT.path]);
  assert.equal((lastJobs(recorder.states)[0]?.["isolation"] as { state: string }).state, "discarded");
});

test("undo of a job that was already undone is refused", async () => {
  const { layer } = world([]);
  const { value } = await run(Effect.exit(undoJob(WORKSPACE, job({ undone: true }), false)), layer);
  assert.match(failureMessage(value), /already undone/);
});

test("undo of an isolated job that was discarded is refused", async () => {
  const { layer } = world([]);
  const { value } = await run(Effect.exit(undoJob(WORKSPACE, job({ isolation: { state: "discarded" } }), false)), layer);
  assert.match(failureMessage(value), /already discarded; nothing to undo/);
});

test("undo of an in-place job without a snapshot from before it ran is refused and writes nothing", async () => {
  const inPlace: StoredJob = { id: "p3", status: "completed", worktreeAfter: "a" };
  const { layer, recorder } = makeWorld({});
  const { value } = await run(Effect.exit(undoJob(WORKSPACE, inPlace, false)), layer);
  assert.match(failureMessage(value), /no snapshot from before it ran/);
  assert.deepEqual(recorder.patches, []);
  assert.deepEqual(recorder.states, []);
});

test("undo of an in-place job without a snapshot from when it ended is refused and writes nothing", async () => {
  const inPlace: StoredJob = { id: "p4", status: "completed", worktreeBefore: "b" };
  const { layer, recorder } = makeWorld({});
  const { value } = await run(Effect.exit(undoJob(WORKSPACE, inPlace, false)), layer);
  assert.match(failureMessage(value), /no snapshot from when it ended/);
  assert.deepEqual(recorder.patches, []);
  assert.deepEqual(recorder.states, []);
});

test("undo of an in-place job whose snapshots are gone fails with a git error", async () => {
  const inPlace: StoredJob = { id: "p5", status: "completed", worktreeBefore: "b", worktreeAfter: "a", editedFiles: ["a.txt"] };
  const { layer, recorder } = makeWorld({ worktree: { patch: () => undefined } });
  const { value } = await run(Effect.exit(undoJob(WORKSPACE, inPlace, false)), layer);
  assert.ok(Exit.isFailure(value));
  assert.match(failureMessage(value), /no longer in the repository/);
  assert.deepEqual(recorder.patches, []);
});
