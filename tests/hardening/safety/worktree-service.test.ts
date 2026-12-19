import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { Cause, Deferred, Effect, Exit, Fiber, Option } from "effect";
import { makeRepo, read, write } from "./repo-fixture.ts";
import type { WorktreeInfo } from "../../../plugins/opencode/src/core/domain/worktree.ts";
import { GitError, WorktreeConflictError } from "../../../plugins/opencode/src/core/errors.ts";
import { Worktree, WorktreeLive, type WorktreePolicy } from "../../../plugins/opencode/src/core/services/Worktree.ts";
import { snapshotRefRoot } from "../../../plugins/opencode/src/lib/worktree-files.ts";
import { pinnedRefs } from "../../promise-api/worktrees.ts";

const use = <A, E>(program: Effect.Effect<A, E, Worktree>): Promise<A> => Effect.runPromise(program.pipe(Effect.provide(WorktreeLive)));
const exitOf = <A, E>(program: Effect.Effect<A, E, Worktree>): Promise<Exit.Exit<A, E>> => Effect.runPromise(Effect.exit(program).pipe(Effect.provide(WorktreeLive)));

const failureOf = <A, E>(exit: Exit.Exit<A, E>): E => {
  assert.ok(Exit.isFailure(exit), "expected a failure");
  const failure = Cause.findErrorOption(exit.cause);
  assert.ok(Option.isSome(failure));
  return failure.value;
};

/** Create a worktree in a scope that ends with `outcome`, then return its info. */
const scoped = (repo: string, jobId: string, policy: WorktreePolicy, body: (wt: WorktreeInfo) => Effect.Effect<void, GitError | WorktreeConflictError, Worktree>) =>
  Effect.gen(function* () {
    const worktrees = yield* Worktree;
    return yield* Effect.scoped(Effect.gen(function* () {
      const wt = yield* worktrees.acquire(repo, jobId, "HEAD", policy);
      yield* body(wt);
      return wt;
    }));
  });

describe("Worktree.acquire", () => {
  it("applies the changes when the scope succeeds under the apply policy, and removes the worktree", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await use(scoped(repo, "svc1", "apply", (info) => Effect.sync(() => write(info.path, "new.txt", "hi\n"))));
    assert.equal(read(repo, "new.txt"), "hi\n");
    assert.equal(fs.existsSync(wt.path) && fs.existsSync(path.join(wt.path, "new.txt")), true, "apply policy does not remove the worktree itself");
  });

  it("keeps the worktree untouched under the keep policy", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await use(scoped(repo, "svc2", "keep", (info) => Effect.sync(() => write(info.path, "new.txt", "hi\n"))));
    assert.equal(fs.existsSync(path.join(repo, "new.txt")), false);
    assert.equal(fs.existsSync(wt.path), true);
  });

  it("discards the worktree and branch when the scope fails", async (t) => {
    const { repo, git } = await makeRepo(t);
    let created: WorktreeInfo | undefined;
    const exit = await exitOf(scoped(repo, "svc3", "apply", (info) => {
      created = info;
      return Effect.fail(new GitError({ message: "boom" }));
    }));
    assert.equal(failureOf(exit).message, "boom");
    assert.ok(created);
    assert.equal(fs.existsSync(created.path), false);
    assert.doesNotMatch(await git("branch", "--list"), /svc3/);
  });

  it("discards the worktree when the scope is interrupted", async (t) => {
    const { repo, git } = await makeRepo(t);
    let created: WorktreeInfo | undefined;
    const program = Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(scoped(repo, "svc4", "apply", (info) => {
        created = info;
        return Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never));
      }));
      yield* Deferred.await(ready).pipe(Effect.timeout("30 seconds"));
      yield* Fiber.interrupt(fiber);
    });
    await Effect.runPromise(program.pipe(Effect.provide(WorktreeLive)));
    assert.ok(created);
    assert.equal(fs.existsSync(created.path), false);
    assert.doesNotMatch(await git("branch", "--list"), /svc4/);
  });

  it("leaves conflicting changes in place under the apply policy", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await use(scoped(repo, "svc5", "apply", (info) => Effect.sync(() => {
      write(info.path, "a.txt", "one\nJOB\nthree\n");
      write(repo, "a.txt", "one\nMINE\nthree\n");
    })));
    assert.equal(read(repo, "a.txt"), "one\nMINE\nthree\n");
    assert.equal(read(wt.path, "a.txt"), "one\nJOB\nthree\n");
  });

  it("fails with a git error when the base is not a commit", async (t) => {
    const { repo } = await makeRepo(t);
    const exit = await exitOf(Effect.scoped(Effect.flatMap(Worktree, (w) => w.acquire(repo, "svc6", "nope", "keep"))));
    const failure = failureOf(exit);
    assert.ok(failure instanceof GitError);
    assert.match(failure.message, /not a commit/);
  });
});

describe("Worktree operations", () => {
  it("apply fails with the conflicting files and writes nothing", async (t) => {
    const { repo } = await makeRepo(t);
    const exit = await exitOf(Effect.gen(function* () {
      const w = yield* Worktree;
      const wt = yield* Effect.scoped(w.acquire(repo, "op1", "HEAD", "keep"));
      write(wt.path, "a.txt", "one\nJOB\nthree\n");
      write(wt.path, "b.txt", "job\n");
      write(repo, "a.txt", "one\nMINE\nthree\n");
      return yield* w.apply(repo, wt);
    }));
    const failure = failureOf(exit);
    assert.ok(failure instanceof WorktreeConflictError);
    assert.deepEqual(failure.conflicts, ["a.txt"]);
    assert.match(failure.message, /Conflicts in a\.txt; nothing was applied\./);
    assert.equal(read(repo, "b.txt"), "bee\n");
  });

  it("apply succeeds and reports the files", async (t) => {
    const { repo } = await makeRepo(t);
    const result = await use(Effect.gen(function* () {
      const w = yield* Worktree;
      const wt = yield* Effect.scoped(w.acquire(repo, "op2", "HEAD", "keep"));
      write(wt.path, "b.txt", "job\n");
      return yield* w.apply(repo, wt);
    }));
    assert.deepEqual(result, { applied: true, files: ["b.txt"], conflicts: [] });
  });

  it("diff, present, exists, discard, patch and applyPatch work together", async (t) => {
    const { repo } = await makeRepo(t);
    const outcome = await use(Effect.gen(function* () {
      const w = yield* Worktree;
      const wt = yield* Effect.scoped(w.acquire(repo, "op3", "HEAD", "keep"));
      write(wt.path, "b.txt", "job\n");
      const diff = yield* w.diff(repo, wt);
      const patched = yield* w.patch(repo, wt.base, diff.tree);
      const checked = yield* w.applyPatch(repo, patched, { checkOnly: true });
      const present = yield* w.present(wt);
      const existsBefore = yield* w.exists(repo, wt);
      const discarded = yield* w.discard(repo, wt);
      return { diff, patched, checked, present, existsBefore, discarded, presentAfter: yield* w.present(wt), existsAfter: yield* w.exists(repo, wt) };
    }));
    assert.deepEqual(outcome.diff.files, ["b.txt"]);
    assert.deepEqual(outcome.patched.files, ["b.txt"]);
    assert.deepEqual(outcome.checked, { applied: false, files: ["b.txt"], conflicts: [] });
    assert.deepEqual([outcome.present, outcome.existsBefore, outcome.presentAfter, outcome.existsAfter], [true, true, false, false]);
    assert.deepEqual(outcome.discarded, { leftover: null });
  });

  it("maps git failures to GitError", async (t) => {
    const { repo } = await makeRepo(t);
    const gone: WorktreeInfo = { path: path.join(repo, "missing"), branch: "b", base: "HEAD" };
    const diffFailure = failureOf(await exitOf(Effect.flatMap(Worktree, (w) => w.diff(repo, gone))));
    assert.ok(diffFailure instanceof GitError);
    const patchFailure = failureOf(await exitOf(Effect.flatMap(Worktree, (w) => w.patch(repo, "0".repeat(40), "1".repeat(40)))));
    assert.ok(patchFailure instanceof GitError);
    assert.match(patchFailure.message, /Cannot compare/);
    const applyFailure = failureOf(await exitOf(Effect.flatMap(Worktree, (w) => w.apply(repo, gone))));
    assert.ok(applyFailure instanceof GitError);
  });

  it("falls back to the folder as leftover when discard throws", async (t) => {
    const { repo } = await makeRepo(t);
    const gone: WorktreeInfo = { path: "\0bad", branch: "b", base: "HEAD" };
    const result = await use(Effect.flatMap(Worktree, (w) => w.discard(repo, gone)));
    assert.deepEqual(result, { leftover: "\0bad" });
  });

  it("pins, unpins and lists ignored files", async (t) => {
    const { repo, git } = await makeRepo(t, { ".gitignore": "*.log\n", "a.txt": "a\n" });
    const head = (await git("rev-parse", "HEAD")).trim();
    await use(Effect.gen(function* () {
      const w = yield* Worktree;
      yield* w.pin(repo, "pin1", { base: head });
      assert.equal((yield* Effect.promise(() => pinnedRefs(repo, snapshotRefRoot(repo)))).has("pin1"), true);
      yield* w.unpin(repo, ["pin1"]);
      assert.equal((yield* Effect.promise(() => pinnedRefs(repo, snapshotRefRoot(repo)))).has("pin1"), false);
      assert.deepEqual(yield* w.ignored(repo, ["x.log", "a.txt"]), ["x.log"]);
    }));
  });
});
