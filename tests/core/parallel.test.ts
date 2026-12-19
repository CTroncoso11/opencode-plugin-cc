import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { field, useDataDir } from "../support.ts";
import { layer as waitLayer, runJobs, type JobWaitServices } from "../../plugins/opencode/src/core/job-wait.ts";
import { applyEntries, createChildren, resolveBase } from "../../plugins/opencode/src/core/parallel.ts";
import { GitError, WorktreeConflictError, type CompanionFailure } from "../../plugins/opencode/src/core/errors.ts";
import type { WorktreeInfo } from "../../plugins/opencode/src/core/domain/worktree.ts";
import type { ChildSpec, ParallelEntry } from "../../plugins/opencode/src/core/domain/parallel.ts";
import { Process, type CommandResult } from "../../plugins/opencode/src/core/services/Process.ts";
import { StateStoreWithLock } from "../../plugins/opencode/src/core/services/StateStore.ts";
import { Worktree } from "../../plugins/opencode/src/core/services/Worktree.ts";
import { findJob } from "../../plugins/opencode/src/lib/job-control.ts";
import { upsertJob } from "../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../plugins/opencode/src/lib/tracked-jobs.ts";

const POLL = "250 millis";

/** A workspace with its own data folder. */
function useWorkspace(t: TestContext): string {
  useDataDir(t, createTmpDir("opencode-core-parallel"));
  const workspace = createTmpDir("opencode-core-parallel-ws");
  t.after(() => cleanupTmpDir(workspace));
  return workspace;
}

/** Real time for the job reads of the poller. */
const settle = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));

const pendingJobs = (workspace: string, count: number): string[] =>
  Array.from({ length: count }, () => createJobRecord(workspace, "task", { status: "pending" }).id);

const finish = (workspace: string, id: string) => Effect.sync(() => upsertJob(workspace, { id, status: "completed" }));

const runTimed = <A, E>(program: Effect.Effect<A, E, JobWaitServices>): Promise<A> =>
  Effect.runPromise(program.pipe(Effect.provide(Layer.mergeAll(waitLayer, TestClock.layer()))));

test("runJobs starts at most `concurrency` jobs and settles each one", async (t) => {
  const workspace = useWorkspace(t);
  const ids = pendingJobs(workspace, 3);
  const [a = "", b = "", c = ""] = ids;
  const started: string[] = [];
  const settled: string[] = [];

  await runTimed(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runJobs(workspace, ids, {
      start: (id) => Effect.sync(() => {
        started.push(id);
        upsertJob(workspace, { id, status: "running" });
      }),
      concurrency: 2,
      shouldStop: Effect.succeed(false),
      onSettled: (job, id) => Effect.sync(() => void settled.push(`${id}:${job?.status ?? "none"}`)),
    }));
    yield* settle;
    assert.deepEqual(started, [a, b]);
    yield* finish(workspace, a);
    yield* TestClock.adjust(POLL);
    yield* settle;
    assert.deepEqual(started, [a, b, c], "a finished job frees its slot");
    assert.deepEqual(settled, [`${a}:completed`]);
    yield* finish(workspace, b);
    yield* finish(workspace, c);
    yield* TestClock.adjust(POLL);
    yield* settle;
    yield* TestClock.adjust(POLL);
    yield* Fiber.join(fiber);
  }));
  assert.deepEqual([...settled].sort(), [`${a}:completed`, `${b}:completed`, `${c}:completed`].sort());
});

test("runJobs frees a slot before onSettled ends, and returns after every onSettled", async (t) => {
  const workspace = useWorkspace(t);
  const [a = "", b = ""] = pendingJobs(workspace, 2);
  const started: string[] = [];

  await runTimed(Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(runJobs(workspace, [a, b], {
      start: (id) => Effect.sync(() => {
        started.push(id);
        upsertJob(workspace, { id, status: "running" });
      }),
      concurrency: 1,
      shouldStop: Effect.succeed(false),
      onSettled: (_job, id) => (id === a ? Deferred.await(release) : Effect.void),
    }));
    yield* settle;
    yield* finish(workspace, a);
    yield* TestClock.adjust(POLL);
    yield* settle;
    assert.deepEqual(started, [a, b], "the next job starts while onSettled of the first still runs");
    yield* finish(workspace, b);
    yield* TestClock.adjust(POLL);
    yield* settle;
    assert.equal(fiber.pollUnsafe(), undefined, "runJobs waits for the pending onSettled");
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(fiber);
  }));
});

test("runJobs skips jobs that are no longer pending and stops waiting when told to", async (t) => {
  const workspace = useWorkspace(t);
  const [running = "", cancelled = ""] = pendingJobs(workspace, 2);
  upsertJob(workspace, { id: cancelled, status: "cancelled" });
  const started: string[] = [];
  const settled: string[] = [];
  let stop = false;

  await runTimed(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runJobs(workspace, [running, cancelled], {
      start: (id) => Effect.sync(() => {
        started.push(id);
        upsertJob(workspace, { id, status: "running" });
      }),
      concurrency: 2,
      shouldStop: Effect.sync(() => stop),
      onSettled: (_job, id) => Effect.sync(() => void settled.push(id)),
    }));
    yield* settle;
    stop = true;
    yield* TestClock.adjust(POLL);
    yield* Fiber.join(fiber);
  }));
  assert.deepEqual(started, [running]);
  assert.deepEqual(settled, [], "a job still running is not settled");
  assert.equal(findJob(workspace, running)?.status, "running");
});

interface WorktreeCalls {
  readonly applied: string[];
  readonly discarded: string[];
}

const unused = () => Effect.die("not used");

/** The Worktree methods these tests do not reach. */
const UNUSED_WORKTREE = {
  acquire: unused, diff: unused, apply: unused, discard: unused, present: unused, exists: unused,
  patch: unused, applyPatch: unused, pin: unused, unpin: unused, ignored: unused,
};

/** A Worktree whose apply conflicts for the worktree paths in `conflicting`. */
function fakeWorktrees(conflicting: ReadonlyArray<string>) {
  const calls: WorktreeCalls = { applied: [], discarded: [] };
  const layer = Layer.succeed(Worktree, {
    ...UNUSED_WORKTREE,
    apply: (_repo, worktree) => conflicting.includes(worktree.path)
      ? Effect.fail(new WorktreeConflictError({ message: "conflict", conflicts: ["same.txt"] }))
      : Effect.sync(() => {
        calls.applied.push(worktree.path);
        return { applied: true, files: ["same.txt"], conflicts: [] };
      }),
    discard: (_repo, worktree) => Effect.sync(() => {
      calls.discarded.push(worktree.path);
      return { leftover: null };
    }),
  });
  return { calls, layer: Layer.mergeAll(layer, StateStoreWithLock) };
}

const completedChild = (workspace: string, n: number, verifyPassed: boolean): ParallelEntry => {
  const job = createJobRecord(workspace, "task", { status: "completed" });
  const worktree = { path: `/wt/${job.id}`, branch: `opencode/${job.id}`, base: "abc" };
  upsertJob(workspace, { id: job.id, worktree });
  return {
    n, jobId: job.id, label: `t${n}`, title: `t${n}`, model: null, status: "completed", files: ["same.txt"], insertions: 1, deletions: 0,
    costUSD: null, tokens: null, durationMs: null, verify: { passed: verifyPassed }, overlaps: [], applied: null, conflicts: [],
    discarded: false, error: null, worktree: { path: worktree.path, branch: worktree.branch },
  };
};

test("applyEntries applies in order, keeps a conflicting child and skips a failed verify", async (t) => {
  const workspace = useWorkspace(t);
  const entries = [completedChild(workspace, 1, true), completedChild(workspace, 2, true), completedChild(workspace, 3, false)];
  const [first, second, third] = entries;
  assert.ok(first && second && third);
  const { calls, layer } = fakeWorktrees([`/wt/${second.jobId}`]);

  const { entries: next, outcome } = await Effect.runPromise(applyEntries(workspace, entries).pipe(Effect.provide(layer)));

  assert.deepEqual(outcome.applied.map((e) => e.n), [1]);
  assert.deepEqual(outcome.conflicted.map((e) => [e.n, e.conflicts]), [[2, ["same.txt"]]]);
  assert.deepEqual(outcome.skipped.map((e) => e.n), [3]);
  assert.deepEqual(calls.applied, [`/wt/${first.jobId}`]);
  assert.deepEqual(calls.discarded, [`/wt/${first.jobId}`], "only the applied child's worktree is removed");
  assert.equal(next[0]?.applied, true);
  assert.equal(next[0]?.worktree, null);
  assert.equal(next[1]?.applied, false);
  assert.ok(next[1]?.worktree, "a conflicting child keeps its worktree");
  const applied = findJob(workspace, first.jobId);
  assert.equal(applied?.worktree, null);
  assert.equal(field(applied, "isolation", "state"), "applied");
  assert.ok(findJob(workspace, second.jobId)?.worktree);
});

test("createChildren gives each child a worktree and fails a child whose worktree cannot be made", async (t) => {
  const workspace = useWorkspace(t);
  const parent = createJobRecord(workspace, "fanout", { parallel: { kind: "fanout", base: "abc", children: [] } });
  const request = { taskText: "x", agentName: "build", isWrite: true, resumeSessionId: null, model: "a/b", profile: null, routing: { profile: null, source: "config" }, flags: {} } as const;
  const specs: ChildSpec[] = [{ label: "one", title: "one", request }, { label: "two", title: "two", request }];
  let calls = 0;
  const worktrees = Layer.succeed(Worktree, {
    ...UNUSED_WORKTREE,
    acquire: (_repo, jobId, base) => {
      calls += 1;
      return calls === 2
        ? Effect.fail(new GitError({ message: `cannot add ${jobId}` }))
        : Effect.succeed<WorktreeInfo>({ path: `/wt/${jobId}`, branch: `opencode/${jobId}`, base });
    },
  });

  const entries = await Effect.runPromise(createChildren(workspace, parent.id, specs, "abc").pipe(
    Effect.provide(Layer.mergeAll(worktrees, StateStoreWithLock)),
  ));

  assert.deepEqual(entries.map((e) => [e.n, e.status, e.model]), [[1, "pending", "a/b"], [2, "failed", "a/b"]]);
  assert.equal(entries[0]?.worktree?.branch, `opencode/${entries[0]?.jobId ?? ""}`);
  assert.match(entries[1]?.error ?? "", /cannot add/);
  const failed = findJob(workspace, entries[1]?.jobId ?? "");
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.parentJobId, parent.id);
  assert.deepEqual(field(findJob(workspace, parent.id), "parallel", "children"), entries);
  assert.equal(findJob(workspace, parent.id)?.model, "a/b");
});

const result = (stdout: string, exitCode = 0): CommandResult => ({ stdout, stderr: "", exitCode });

/** A Process whose git answers by the first two arguments. */
const fakeGit = (answers: Readonly<Record<string, CommandResult>>) =>
  Layer.succeed(Process, {
    which: () => Effect.succeed(Option.none()),
    run: (_command, args) => Effect.succeed(answers[args.slice(0, 2).join(" ")] ?? answers[args.join(" ")] ?? result("", 1)),
    isAlive: () => Effect.succeed(false),
    runsScript: () => Effect.succeed(false),
    killTree: () => Effect.void,
    spawnOrphan: () => Effect.die("not used"),
    scoped: () => Effect.die("not used"),
  });

const failureOf = <A>(exit: Exit.Exit<A, CompanionFailure>): string | null => {
  const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
  return Option.isSome(failure) ? `${failure.value._tag}: ${failure.value.message}` : null;
};

test("resolveBase explains a folder that is not a repository, has no commits or lacks the ref", async () => {
  const base = (answers: Readonly<Record<string, CommandResult>>, ref = "HEAD") =>
    Effect.runPromise(Effect.exit(resolveBase("/repo", ref, "fanout")).pipe(Effect.provide(fakeGit(answers))));
  const inside = { "rev-parse --is-inside-work-tree": result("true\n") };

  assert.match(failureOf(await base({})) ?? "", /^UsageError: fanout runs each task in a git worktree; \/repo is not a git repository\.$/);
  assert.match(failureOf(await base(inside)) ?? "", /has no commits yet/);
  assert.match(failureOf(await base({ ...inside, "rev-parse --verify --quiet HEAD": result("abc\n") }, "main")) ?? "", /"main" is not a commit/);

  const found = await base({ ...inside, "rev-parse --verify": result("abc123\n"), "status --porcelain": result(" M a.txt\n") });
  assert.ok(Exit.isSuccess(found));
  assert.deepEqual(found.value, { base: "abc123", dirty: true });
});
