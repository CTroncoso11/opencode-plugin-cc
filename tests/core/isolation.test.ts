import assert from "node:assert/strict";
import { test } from "node:test";
import { Cause, Effect, Exit, Fiber, Layer, Option } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { makeWorld, run, WORKSPACE, type TestServices, type World } from "./fakes.ts";
import type { JobWorktreeDiff, WorktreeInfo } from "../../plugins/opencode/src/core/domain/worktree.ts";
import type { CompanionFailure } from "../../plugins/opencode/src/core/errors.ts";
import {
  applyIsolatedJob, discardIsolatedJob, isolatedWorktree, printChange, undoJob,
} from "../../plugins/opencode/src/core/isolation.ts";
import type { StoredJob } from "../../plugins/opencode/src/lib/job-control.ts";
import { changeResultLines } from "../../plugins/opencode/src/lib/change-output.ts";
import type { JobData } from "../../plugins/opencode/src/lib/state.ts";

const WORKTREE: WorktreeInfo = { path: "/data/worktrees/task-a", branch: "opencode/task-a", base: "base0" };
const DIFF: JobWorktreeDiff = { files: ["feature.txt"], stat: " 1 file changed", lines: 1, patch: "+new\n", tree: "tree1" };
const HOUR_LATER = "1970-01-01T01:00:00.000Z";

const isolated = (fields: Partial<StoredJob> = {}): StoredJob => ({ id: "task-a", status: "completed", worktree: WORKTREE, ...fields });

/** A world whose workspace holds `jobs`, with the job worktree folder present. */
function worldWith(jobs: ReadonlyArray<JobData>, world: World = {}) {
  return makeWorld({ states: { [WORKSPACE]: { jobs: jobs.map((job) => ({ ...job, id: job.id })) } }, worktree: { folders: [WORKTREE.path], diff: DIFF }, ...world });
}

/** The failure of a program that must fail, as tag and message. */
async function failureOf<A>(
  program: Effect.Effect<A, CompanionFailure, TestServices>,
  layer: Layer.Layer<TestServices>,
): Promise<{ readonly tag: string; readonly message: string }> {
  const { value } = await run(Effect.exit(program), layer);
  assert.ok(Exit.isFailure(value));
  const failure = Cause.findErrorOption(value.cause);
  assert.ok(Option.isSome(failure));
  return { tag: failure.value._tag, message: failure.value.message };
}

const lastJobs = (states: ReadonlyArray<{ readonly state: { readonly jobs?: ReadonlyArray<JobData> } }>) => states.at(-1)?.state.jobs ?? [];

test("apply writes the worktree's patch, marks every job of the worktree applied at the current time, pins its snapshots and removes it", async () => {
  const retry = { id: "task-b", status: "failed", worktree: WORKTREE };
  const other = { id: "task-c", status: "completed" };
  const { layer, recorder } = worldWith([isolated(), retry, other]);
  const program = TestClock.adjust("1 hour").pipe(Effect.andThen(applyIsolatedJob(WORKSPACE, isolated(), WORKTREE, false)));
  const { value } = await run(program, layer);

  assert.deepEqual(value, { applied: true, files: ["feature.txt"], conflicts: [], kept: false, leftover: null });
  assert.equal(recorder.patches[0]?.options.eolSource, WORKTREE.path);
  const jobs = lastJobs(recorder.states);
  for (const id of ["task-a", "task-b"]) {
    assert.deepEqual(jobs.find((job) => job.id === id)?.["isolation"], { state: "applied", files: ["feature.txt"], tree: "tree1", at: HOUR_LATER }, id);
  }
  assert.equal(jobs.find((job) => job.id === "task-c")?.["isolation"], undefined);
  assert.deepEqual(recorder.pinned, [{ jobId: "task-a", objects: { base: "base0", tree: "tree1" } }]);
  assert.deepEqual(recorder.discarded, [WORKTREE.path]);
});

test("apply --keep keeps the worktree; a conflict writes and records nothing", async () => {
  const kept = worldWith([isolated()]);
  assert.equal((await run(applyIsolatedJob(WORKSPACE, isolated(), WORKTREE, true), kept.layer)).value.kept, true);
  assert.deepEqual(kept.recorder.discarded, []);

  const conflicted = worldWith([isolated()], {
    worktree: { folders: [WORKTREE.path], diff: DIFF, applyPatch: (change) => Effect.succeed({ applied: false, files: change.files, conflicts: ["feature.txt"] }) },
  });
  const { value } = await run(applyIsolatedJob(WORKSPACE, isolated(), WORKTREE, false), conflicted.layer);
  assert.deepEqual(value, { applied: false, files: ["feature.txt"], conflicts: ["feature.txt"], kept: true, leftover: null });
  assert.deepEqual(conflicted.recorder.states, []);
  assert.deepEqual(conflicted.recorder.pinned, []);
  assert.deepEqual(conflicted.recorder.discarded, []);
});

test("apply refuses a worktree that was already applied or is gone, and a job that did not run isolated", async () => {
  const { layer } = worldWith([]);
  assert.deepEqual(
    await failureOf(applyIsolatedJob(WORKSPACE, isolated({ isolation: { state: "applied" } }), WORKTREE, false), layer),
    { tag: "UsageError", message: "Job task-a's worktree was already applied." },
  );
  const gone = makeWorld({ worktree: { diff: DIFF } });
  assert.deepEqual(
    await failureOf(applyIsolatedJob(WORKSPACE, isolated(), WORKTREE, false), gone.layer),
    { tag: "UsageError", message: `Job task-a's worktree is gone: ${WORKTREE.path}.` },
  );
  assert.deepEqual(
    await failureOf(isolatedWorktree({ id: "task-z" }), layer),
    { tag: "UsageError", message: "Job task-z did not run isolated; use undo to revert its changes." },
  );
});

test("once the patch is written, an interruption waits until the job records say so", async () => {
  const { layer, recorder } = worldWith([isolated()], {
    worktree: {
      folders: [WORKTREE.path],
      diff: DIFF,
      applyPatch: (change, options) => options.checkOnly
        ? Effect.succeed({ applied: false, files: change.files, conflicts: [] })
        : Effect.sleep("1 second").pipe(Effect.as({ applied: true, files: change.files, conflicts: [] })),
    },
  });
  await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(applyIsolatedJob(WORKSPACE, isolated(), WORKTREE, false));
    yield* Effect.yieldNow;
    const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
    yield* Effect.yieldNow;
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(interrupting);
  }).pipe(Effect.provide(Layer.mergeAll(layer, TestConsole.layer, TestClock.layer()))));
  assert.equal(recorder.states.length, 1, "the apply was recorded");
  assert.deepEqual(recorder.discarded, [WORKTREE.path]);
});

test("an interruption during the checks before the write changes and records nothing", async () => {
  const { layer, recorder } = worldWith([isolated()], {
    worktree: {
      folders: [WORKTREE.path],
      diff: DIFF,
      applyPatch: (change, options) => options.checkOnly
        ? Effect.sleep("1 second").pipe(Effect.as({ applied: false, files: change.files, conflicts: [] }))
        : Effect.sleep("1 second").pipe(Effect.as({ applied: true, files: change.files, conflicts: [] })),
    },
  });
  await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(applyIsolatedJob(WORKSPACE, isolated(), WORKTREE, false));
    yield* Effect.yieldNow;
    yield* Fiber.interrupt(fiber);
  }).pipe(Effect.provide(Layer.mergeAll(layer, TestConsole.layer, TestClock.layer()))));
  assert.deepEqual(recorder.patches.map((entry) => entry.options.checkOnly), [true], "only the check started");
  assert.deepEqual(recorder.states, []);
  assert.deepEqual(recorder.pinned, []);
  assert.deepEqual(recorder.discarded, []);
});

test("discard drops a pending worktree's changes and its pins; after apply it removes only the leftover worktree", async () => {
  const pending = worldWith([isolated()]);
  const { value } = await run(discardIsolatedJob(WORKSPACE, isolated(), WORKTREE), pending.layer);
  assert.deepEqual(value, { files: ["feature.txt"], leftover: null, state: "pending" });
  assert.deepEqual(lastJobs(pending.recorder.states)[0]?.["isolation"], { state: "discarded", files: ["feature.txt"], at: "1970-01-01T00:00:00.000Z" });
  assert.deepEqual(pending.recorder.unpinned, [["task-a"]]);

  const applied = isolated({ isolation: { state: "applied", files: ["feature.txt"] } });
  const kept = worldWith([applied], { worktree: { branches: [WORKTREE.branch] } });
  assert.deepEqual((await run(discardIsolatedJob(WORKSPACE, applied, WORKTREE), kept.layer)).value, { files: [], leftover: null, state: "applied" });
  assert.deepEqual(kept.recorder.states, [], "the state stays applied");

  const removed = makeWorld({});
  assert.deepEqual(
    await failureOf(discardIsolatedJob(WORKSPACE, applied, WORKTREE), removed.layer),
    { tag: "UsageError", message: "Job task-a's worktree was already applied." },
  );
});

test("a state this plugin does not know is kept: apply and undo refuse it, discard removes only the leftover worktree", async () => {
  const unknown = isolated({ isolation: { state: "frozen", files: ["feature.txt"] } });
  const { layer, recorder } = worldWith([unknown]);
  assert.deepEqual(
    await failureOf(applyIsolatedJob(WORKSPACE, unknown, WORKTREE, false), layer),
    { tag: "UsageError", message: "Job task-a's worktree was already frozen." },
  );
  assert.deepEqual(
    await failureOf(undoJob(WORKSPACE, unknown, false), layer),
    { tag: "UsageError", message: "Job task-a's worktree was already frozen; nothing to undo." },
  );
  assert.deepEqual((await run(discardIsolatedJob(WORKSPACE, unknown, WORKTREE), layer)).value, { files: [], leftover: null, state: "frozen" });
  assert.deepEqual(recorder.states, []);
  assert.deepEqual(recorder.unpinned, []);
});

test("discard of a worktree that is gone lists the files recorded for it", async () => {
  const job = isolated({ isolation: { state: "pending", files: ["recorded.txt"] } });
  const { layer } = makeWorld({ worktree: {} });
  assert.deepEqual((await run(discardIsolatedJob(WORKSPACE, job, WORKTREE), layer)).value.files, ["recorded.txt"]);
});

test("undo of a pending isolated job discards it, or with --dry-run only names the files", async () => {
  const dry = worldWith([isolated()]);
  assert.deepEqual((await run(undoJob(WORKSPACE, isolated(), true), dry.layer)).value, { action: "discard", applied: false, files: ["feature.txt"], conflicts: [] });
  assert.deepEqual(dry.recorder.discarded, []);

  const real = worldWith([isolated()]);
  assert.deepEqual((await run(undoJob(WORKSPACE, isolated(), false), real.layer)).value, { action: "discard", applied: true, files: ["feature.txt"], conflicts: [], leftover: null });
  assert.deepEqual(real.recorder.discarded, [WORKTREE.path]);
});

test("undo of an applied isolated job reverses the saved patch, marks it undone and removes the kept worktree", async () => {
  const applied = isolated({ isolation: { state: "applied", files: ["feature.txt"], tree: "tree1" } });
  const patch = { files: ["feature.txt"], stat: "", lines: 1, patch: "+new\n" };
  const { layer, recorder } = worldWith([applied], { worktree: { folders: [WORKTREE.path], patch: () => patch } });
  const { value } = await run(TestClock.adjust("1 hour").pipe(Effect.andThen(undoJob(WORKSPACE, applied, false))), layer);
  assert.deepEqual(value, { action: "revert", applied: true, files: ["feature.txt"], conflicts: [], leftover: null });
  assert.deepEqual(recorder.patchRequests, [{ from: "base0", to: "tree1", paths: undefined }]);
  assert.equal(recorder.patches[0]?.options.reverse, true);
  assert.deepEqual(lastJobs(recorder.states)[0]?.["isolation"], { state: "undone", files: ["feature.txt"], tree: "tree1", at: HOUR_LATER });
  assert.deepEqual(recorder.discarded, [WORKTREE.path]);
  assert.deepEqual(recorder.unpinned, [["task-a"]]);
});

test("undo of an in-place job reverts only OpenCode's files, leaves the others and records when", async () => {
  const job: StoredJob = { id: "task-p", status: "completed", worktreeBefore: "before0", worktreeAfter: "after0", editedFiles: ["c.txt", "ignored.log"] };
  const patchOf = (_from: string, _to: string, paths?: ReadonlyArray<string>) =>
    ({ files: paths ? [...paths] : ["README.md", "c.txt"], stat: "", lines: 2, patch: "diff\n" });
  const { layer, recorder } = makeWorld({ states: { [WORKSPACE]: { jobs: [job] } }, worktree: { patch: patchOf, ignored: ["ignored.log"] } });
  const { value } = await run(TestClock.adjust("1 hour").pipe(Effect.andThen(undoJob(WORKSPACE, job, false))), layer);

  assert.deepEqual(value, { action: "revert", applied: true, files: ["c.txt"], conflicts: [], skipped: ["README.md"], ignored: ["ignored.log"], unverified: false });
  assert.deepEqual(recorder.patchRequests.map((request) => request.paths), [undefined, ["c.txt"]]);
  assert.deepEqual(recorder.ignoreChecks, [["ignored.log"]]);
  assert.deepEqual(lastJobs(recorder.states)[0]?.["undone"], { at: HOUR_LATER, files: ["c.txt"], skipped: ["README.md"] });
  assert.deepEqual(recorder.unpinned, [["task-p"]]);
});

test("undo without the job's changed files covers every change and says it is unverified; a dry run records nothing", async () => {
  const job: StoredJob = { id: "task-p", status: "completed", worktreeBefore: "before0", worktreeAfter: "after0" };
  const { layer, recorder } = makeWorld({ worktree: { patch: () => ({ files: ["a", "b"], stat: "", lines: 2, patch: "diff\n" }) } });
  const { value } = await run(undoJob(WORKSPACE, job, true), layer);
  assert.deepEqual(value, { action: "revert", applied: false, files: ["a", "b"], conflicts: [], skipped: [], ignored: [], unverified: true });
  assert.deepEqual(recorder.states, []);
  assert.deepEqual(recorder.unpinned, []);
});

test("undo refuses a job that was undone, has no snapshots, or whose snapshots are gone", async () => {
  const { layer } = makeWorld({ worktree: {} });
  const cases: ReadonlyArray<readonly [StoredJob, string, RegExp]> = [
    [{ id: "j1", undone: { at: "x" } }, "UsageError", /already undone/],
    [{ id: "j2" }, "UsageError", /no snapshot from before it ran/],
    [{ id: "j3", worktreeBefore: "b" }, "UsageError", /no snapshot from when it ended/],
    [{ id: "j4", worktreeBefore: "b", worktreeAfter: "a" }, "GitError", /^The job's snapshots are no longer in the repository: Cannot compare b with a\.$/],
    [isolated({ isolation: { state: "discarded" } }), "UsageError", /already discarded; nothing to undo/],
  ];
  for (const [job, tag, message] of cases) {
    const failure = await failureOf(undoJob(WORKSPACE, job, false), layer);
    assert.equal(failure.tag, tag, job.id);
    assert.match(failure.message, message);
  }
});

test("printChange writes the outcome to stdout as text or JSON", async () => {
  const { layer } = makeWorld();
  const messages = { done: (files: string) => `Reverted ${files}.`, empty: "Nothing.", conflict: "Conflicts:" };
  const result = { job: "task-a", files: ["a.txt", "b.txt"], conflicts: [], skipped: ["c.txt"], ignored: [], unverified: true, leftover: "/tmp/wt" };
  const { stdout } = await run(printChange({}, result, messages), layer);
  assert.deepEqual(stdout, [[
    "Reverted 2 files.", "- a.txt", "- b.txt",
    "Left alone: these files changed while the job ran, but not by OpenCode.", "- c.txt",
    "Warning: the OpenCode server did not report which files the job changed, so this covers every change made in the workspace while the job ran.",
    "The folder /tmp/wt is still in use and was not deleted; remove it later.",
  ].join("\n")]);
  assert.deepEqual(changeResultLines({ json: true }, result, messages), [JSON.stringify(result, null, 2)]);
  assert.deepEqual(changeResultLines({}, { files: ["a"], conflicts: ["a"] }, messages), ["Conflicts:", "- a"]);
  assert.deepEqual(changeResultLines({}, { files: [], conflicts: [] }, messages), ["Nothing."]);
});
