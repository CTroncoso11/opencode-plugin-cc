import assert from "node:assert/strict";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mock, test, type TestContext } from "node:test";
import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { makeRepo, type RepoFixture } from "../hardening/safety/repo-fixture.ts";

import { removeFolder } from "../../plugins/opencode/src/core/remove-folder.ts";
import { poolLock } from "../../plugins/opencode/src/core/pool-lock.ts";
import { GitLive } from "../../plugins/opencode/src/core/services/Git.ts";
import { OpenCodeLive } from "../../plugins/opencode/src/core/services/OpenCode.ts";
import { Process, ProcessLive, type CommandResult } from "../../plugins/opencode/src/core/services/Process.ts";
import {
  applyPatch, createJobWorktree, WorktreeEnv, type WorktreeServices,
} from "../../plugins/opencode/src/core/services/Worktree.ts";
import { claimPooledWorktree, fillPool, WorktreePoolLive } from "../../plugins/opencode/src/core/services/WorktreePool.ts";
import { setConfigValue } from "../../plugins/opencode/src/lib/config.ts";
import { releaseLock, tryAcquireLock } from "../../plugins/opencode/src/lib/file-lock.ts";
import type { RunOptions } from "../../plugins/opencode/src/lib/process.ts";
import { jobWorktreePath } from "../../plugins/opencode/src/lib/worktree-files.ts";
import { poolPaths, poolSlots } from "../../plugins/opencode/src/lib/worktree-pool-files.ts";

type RunFn = (command: string, args: ReadonlyArray<string>, options?: RunOptions) => Effect.Effect<CommandResult>;

const OK: CommandResult = { stdout: "", stderr: "", exitCode: 0 } as CommandResult;

/** The Process service with `run` replaced by `hook`, which may fall back to the real command. */
const processWith = (hook: (real: RunFn, command: string, args: ReadonlyArray<string>, options: RunOptions | undefined) => Effect.Effect<CommandResult>) =>
  Layer.effect(Process, Effect.gen(function* () {
    const real = yield* Process;
    return { ...real, run: (command: string, args: ReadonlyArray<string>, options?: RunOptions) => hook(real.run, command, args, options) };
  }).pipe(Effect.provide(ProcessLive)));

const withProcess = (layer: Layer.Layer<Process>) =>
  Layer.mergeAll(layer, GitLive, OpenCodeLive, WorktreePoolLive);

const gitRuns = (args: ReadonlyArray<string>, ...words: ReadonlyArray<string>) => words.every((word, index) => args[index] === word);

/** Run `program` until `ready` is signalled, interrupt it, and return how it ended. */
const interruptedAfter = <A, E>(program: Effect.Effect<A, E, WorktreeServices>, ready: Deferred.Deferred<void>, layer: Layer.Layer<WorktreeServices>) =>
  Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(program);
    yield* Deferred.await(ready).pipe(Effect.timeout("30 seconds"));
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(layer)));

const branches = async (repo: RepoFixture) => (await repo.git("branch", "--list", "--format=%(refname:short)")).trim().split(/\r?\n/).filter(Boolean);

test("an interrupted create removes the folder and the branch it made", async (t) => {
  const repo = await makeRepo(t);
  const ready = Deferred.makeUnsafe<void>();
  const hanging = processWith((real, command, args, options) => gitRuns(args, "worktree", "add")
    ? real(command, args, options).pipe(Effect.tap(() => Deferred.succeed(ready, undefined)), Effect.andThen(Effect.never))
    : real(command, args, options));
  const exit = await interruptedAfter(createJobWorktree(repo.repo, "half1"), ready, withProcess(hanging));
  assert.ok(Exit.isFailure(exit));
  assert.equal(fs.existsSync(jobWorktreePath(repo.repo, "half1")), false);
  assert.ok(!(await branches(repo)).includes("opencode/half1"));
  assert.doesNotMatch(await repo.git("worktree", "list"), /half1/);
});

test("a failed create keeps the branch and the folder that were there before", async (t) => {
  const repo = await makeRepo(t);
  await repo.git("branch", "opencode/old1");
  const folder = jobWorktreePath(repo.repo, "old2");
  repo.write(folder, "mine.txt", "keep\n");
  await repo.git("branch", "opencode/old2");

  for (const id of ["old1", "old2"]) {
    const exit = await Effect.runPromiseExit(createJobWorktree(repo.repo, id).pipe(Effect.provide(WorktreeEnv)));
    assert.ok(Exit.isFailure(exit), id);
  }
  assert.ok((await branches(repo)).includes("opencode/old1"));
  assert.ok((await branches(repo)).includes("opencode/old2"));
  assert.equal(fs.readFileSync(path.join(folder, "mine.txt"), "utf8"), "keep\n");

  const missing = await Effect.runPromiseExit(createJobWorktree(repo.repo, "old3", "no-such-ref").pipe(Effect.provide(WorktreeEnv)));
  assert.ok(Exit.isFailure(missing));
});

async function pooledRepo(t: TestContext): Promise<RepoFixture> {
  const repo = await makeRepo(t, { "a.txt": "one\n", ".gitignore": "node_modules/\n" });
  const previous = process.env["OPENCODE_COMPANION_POOL_REFILL"];
  process.env["OPENCODE_COMPANION_POOL_REFILL"] = "0";
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCODE_COMPANION_POOL_REFILL"];
    else process.env["OPENCODE_COMPANION_POOL_REFILL"] = previous;
  });
  setConfigValue(repo.repo, ["worktreePool", "size"], 1);
  assert.equal(await Effect.runPromise(fillPool(repo.repo).pipe(Effect.provide(ProcessLive))), 1);
  return repo;
}

test("a claim interrupted during the checkout removes the slot it took", async (t) => {
  const repo = await pooledRepo(t);
  const target = jobWorktreePath(repo.repo, "claim1");
  const ready = Deferred.makeUnsafe<void>();
  const hanging = processWith((real, command, args, options) => gitRuns(args, "checkout")
    ? Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))
    : real(command, args, options));
  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(claimPooledWorktree(repo.repo, target, "opencode/claim1", "HEAD"));
    yield* Deferred.await(ready).pipe(Effect.timeout("30 seconds"));
    assert.equal(fs.existsSync(target), true, "the slot was moved to the target");
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(hanging)));
  assert.ok(Exit.isFailure(exit));
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(poolSlots(poolPaths(repo.repo).ready), []);
  assert.doesNotMatch(await repo.git("worktree", "list"), /claim1/);
});

test("a claim does not take a slot onto a folder that already exists", async (t) => {
  const repo = await pooledRepo(t);
  const target = jobWorktreePath(repo.repo, "claim2");
  repo.write(target, "mine.txt", "keep\n");
  const claimed = await Effect.runPromise(claimPooledWorktree(repo.repo, target, "opencode/claim2", "HEAD").pipe(Effect.provide(ProcessLive)));
  assert.equal(claimed, false);
  assert.equal(poolSlots(poolPaths(repo.repo).ready).length, 1);
  assert.equal(fs.readFileSync(path.join(target, "mine.txt"), "utf8"), "keep\n");
});

/** A Process that records the apply calls and takes a second for each. */
function slowApply() {
  const calls: string[] = [];
  const layer = Layer.succeed(Process, {
    which: () => Effect.die("not used"),
    run: (_command, args) => Effect.gen(function* () {
      const step = args.includes("--check") ? "check" : "write";
      calls.push(`${step} started`);
      yield* Effect.sleep("1 second");
      calls.push(`${step} done`);
      return OK;
    }),
    isAlive: () => Effect.die("not used"),
    runsScript: () => Effect.die("not used"),
    killTree: () => Effect.die("not used"),
    spawnOrphan: () => Effect.die("not used"),
    scoped: () => Effect.die("not used"),
  });
  return { calls, layer: Layer.mergeAll(layer, TestClock.layer()) };
}

const change = { files: ["a.txt"], patch: "diff --git a/a.txt b/a.txt\n" };

test("an interruption during the checks of an apply never starts the write", async () => {
  const { calls, layer } = slowApply();
  await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(applyPatch(os.tmpdir(), change));
    yield* Effect.yieldNow;
    yield* Fiber.interrupt(fiber);
  }).pipe(Effect.provide(layer)));
  assert.deepEqual(calls, ["check started"]);
});

test("an interruption during the write of an apply waits until the write is done", async () => {
  const { calls, layer } = slowApply();
  const result = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(applyPatch(os.tmpdir(), change));
    yield* Effect.yieldNow;
    yield* TestClock.adjust("1 second");
    const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
    yield* Effect.yieldNow;
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(interrupting);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(layer)));
  assert.deepEqual(calls, ["check started", "check done", "write started", "write done"]);
  assert.ok(Exit.isFailure(result), "the interruption is delivered after the write");
});

const lockDir = (t: TestContext): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pool-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "claim.lock");
};

test("the pool lock waits for its time and then reports it is not free", async (t) => {
  const lock = lockDir(t);
  assert.equal(tryAcquireLock(lock).kind, "acquired");
  t.after(() => releaseLock(lock));
  const outcome = await Effect.runPromise(Effect.gen(function* () {
    const noWait = yield* Effect.scoped(poolLock(lock, null));
    const waiting = yield* Effect.forkChild(Effect.scoped(poolLock(lock, "600 millis")));
    yield* Effect.yieldNow;
    yield* TestClock.adjust("700 millis");
    return { noWait, waited: yield* Fiber.join(waiting) };
  }).pipe(Effect.provide(TestClock.layer())));
  assert.deepEqual(outcome, { noWait: false, waited: false });
});

test("the pool lock is taken when it is freed while waiting, and removed when its scope closes", async (t) => {
  const lock = lockDir(t);
  assert.equal(tryAcquireLock(lock).kind, "acquired");
  const heldInside = await Effect.runPromise(Effect.gen(function* () {
    const waiting = yield* Effect.forkChild(Effect.scoped(Effect.gen(function* () {
      const acquired = yield* poolLock(lock, "600 millis");
      return { acquired, fileInside: fs.existsSync(lock) };
    })));
    yield* Effect.yieldNow;
    yield* TestClock.adjust("100 millis");
    releaseLock(lock);
    yield* TestClock.adjust("100 millis");
    return yield* Fiber.join(waiting);
  }).pipe(Effect.provide(TestClock.layer())));
  assert.deepEqual(heldInside, { acquired: true, fileInside: true });
  assert.equal(fs.existsSync(lock), false);
});

test("a folder that is busy is removed again after a pause, any other failure ends at once", async (t) => {
  const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  let attempts = 0;
  const rm = mock.method(fsPromises, "rm", async () => {
    attempts += 1;
    if (attempts < 3) throw busy;
  });
  t.after(() => rm.mock.restore());

  const outcome = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(removeFolder("gone", { retries: 5, every: "200 millis" }));
    for (let pause = 0; pause < 2; pause += 1) {
      yield* Effect.promise(() => delay(20));
      yield* TestClock.adjust("200 millis");
    }
    yield* Fiber.join(fiber);
    const afterBusy = attempts;

    attempts = 0;
    rm.mock.mockImplementation(async () => {
      attempts += 1;
      throw denied;
    });
    const failure = yield* Effect.exit(removeFolder("gone", { retries: 5, every: "200 millis" }));
    return { afterBusy, deniedAttempts: attempts, failed: Exit.isFailure(failure) };
  }).pipe(Effect.provide(TestClock.layer())));
  assert.deepEqual(outcome, { afterBusy: 3, deniedAttempts: 1, failed: true });
});
