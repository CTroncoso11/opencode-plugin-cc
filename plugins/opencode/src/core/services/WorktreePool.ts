// A pool of ready job worktrees (`worktreePool.size`), so --isolate, fanout
// and best-of start without a full checkout. A slot is a detached worktree in
// <state>/pool/ready/<id> with the repository's node_modules linked in. A job
// takes a slot by moving it and checks out its branch there, which only
// rewrites the files that differ; then the pool refills in the background.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Context, type Duration, Effect, Exit, Layer, Option } from "effect";
import { entryArgs } from "../../lib/plugin-paths.ts";
import {
  linkModules, poolPaths, poolSize, poolSlots, poolStatus, renameWorktree, SHARED_MODULES, unlinkSharedModules, type PoolPaths, type PoolStatus,
} from "../../lib/worktree-pool-files.ts";
import { GitError } from "../errors.ts";
import { gitSucceeds } from "../git-command.ts";
import { poolLock } from "../pool-lock.ts";
import { removeFolder } from "../remove-folder.ts";
import { Process, ProcessLive } from "./Process.ts";

export type { PoolStatus };

/** Ready job worktrees of a repository (`worktreePool.size`). */
export class WorktreePool extends Context.Service<WorktreePool, {
  readonly status: (repo: string) => Effect.Effect<PoolStatus>;
  /** Create slots until the pool is full; the number created (0 when another filler runs). */
  readonly fill: (repo: string) => Effect.Effect<number, GitError>;
  /** Remove every slot; the number removed. */
  readonly clear: (repo: string) => Effect.Effect<number, GitError>;
  /**
   * Turn a pooled slot into the job worktree at `target` on a new branch at
   * `commit`. False when the pool is off or empty, or the slot cannot be used:
   * the caller then makes the worktree the usual way. A slot taken and not
   * turned into the worktree (a failure, an interruption) is removed.
   */
  readonly claim: (repo: string, target: string, branch: string, commit: string) => Effect.Effect<boolean, GitError>;
}>()("opencode/WorktreePool") {}

const REFILL_ENV = "OPENCODE_COMPANION_POOL_REFILL";
/** A claim moves one slot, so a lock held longer means the claim goes the usual way. */
const CLAIM_WAIT = "600 millis";
const CLEAR_WAIT = "30 seconds";
const SLOT_REMOVAL = { retries: 3, every: "100 millis" } as const;

/** Run `body` while holding `lockPath`; none when the lock is not free within `wait`. */
const underLock = <A, E, R>(lockPath: string, wait: Duration.Input | null, body: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.gen(function* () {
    if (!(yield* poolLock(lockPath, wait))) return Option.none<A>();
    return Option.some(yield* body);
  }));

/** Link the repository's node_modules into a worktree; kept only when git ignores it there, so it never shows up as a change. */
export const linkSharedModules = (repo: string, worktree: string) =>
  Effect.gen(function* () {
    if (!linkModules(repo, worktree)) return false;
    if (yield* gitSucceeds(worktree, ["check-ignore", "-q", SHARED_MODULES])) return true;
    unlinkSharedModules(worktree);
    return false;
  }).pipe(Effect.onInterrupt(() => Effect.sync(() => unlinkSharedModules(worktree))));

/** Remove a slot: its links first, then the worktree and the folder. */
export const removeSlot = (repo: string, slot: string) =>
  Effect.gen(function* () {
    unlinkSharedModules(slot);
    yield* gitSucceeds(repo, ["worktree", "remove", "--force", slot]);
    yield* removeFolder(slot, SLOT_REMOVAL);
  });

/** Move a worktree folder and its admin entry; a failure is retried with `git worktree move`. */
export const moveWorktree = (repo: string, from: string, to: string) =>
  Effect.gen(function* () {
    if (renameWorktree(from, to)) return true;
    return fs.existsSync(from) && (yield* gitSucceeds(repo, ["worktree", "move", from, to]));
  });

/** `git worktree prune` under the claim lock: a claim's move briefly leaves an admin entry whose gitdir points nowhere. */
const pruneWorktrees = (repo: string) => underLock(poolPaths(repo).lock, CLAIM_WAIT, gitSucceeds(repo, ["worktree", "prune"]));

/** Make one ready slot; false when git cannot. A slot left half made by a failure or an interruption is removed. */
const makeSlot = (repo: string, paths: PoolPaths, slot: string) =>
  Effect.gen(function* () {
    fs.mkdirSync(paths.filling, { recursive: true });
    if (!(yield* gitSucceeds(repo, ["worktree", "add", "--quiet", "--detach", slot, "HEAD"]))) return false;
    yield* linkSharedModules(repo, slot);
    fs.mkdirSync(paths.ready, { recursive: true });
    if (yield* moveWorktree(repo, slot, path.join(paths.ready, path.basename(slot)))) return true;
    yield* removeSlot(repo, slot);
    return false;
  }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? Effect.ignore(removeSlot(repo, slot)) : Effect.void)));

const fillSlots = (repo: string, paths: PoolPaths, size: number) =>
  Effect.gen(function* () {
    let created = 0;
    for (const slot of poolSlots(paths.filling)) yield* removeSlot(repo, slot);
    yield* pruneWorktrees(repo);
    while (poolSlots(paths.ready).length < size) {
      if (!(yield* makeSlot(repo, paths, path.join(paths.filling, crypto.randomUUID().slice(0, 8))))) break;
      created += 1;
    }
    return created;
  });

/**
 * Create ready slots at HEAD until the pool holds `size`. One filler at a
 * time; a second call returns at once. Slots a killed filler left half made
 * are removed first. The number of slots created.
 */
export const fillPool = (repo: string, size = poolSize(repo)) =>
  Effect.gen(function* () {
    const paths = poolPaths(repo);
    fs.mkdirSync(paths.root, { recursive: true });
    return Option.getOrElse(yield* underLock(paths.fillLock, null, fillSlots(repo, paths, size)), () => 0);
  });

/** Remove every slot, after a running fill and claim finish; how many were removed. */
export const clearPool = (repo: string) =>
  Effect.gen(function* () {
    const paths = poolPaths(repo);
    const removed = yield* underLock(paths.fillLock, CLEAR_WAIT, underLock(paths.lock, CLEAR_WAIT, Effect.gen(function* () {
      const all = [...poolSlots(paths.ready), ...poolSlots(paths.filling)];
      for (const slot of all) yield* removeSlot(repo, slot);
      yield* gitSucceeds(repo, ["worktree", "prune"]);
      return all.length;
    })));
    const done = Option.flatten(removed);
    if (Option.isNone(done)) return yield* new GitError({ message: `The worktree pool of ${repo} is busy (a fill or a claim holds its lock); try again.` });
    return done.value;
  });

/** Start `pool fill` in the background, unless OPENCODE_COMPANION_POOL_REFILL=0. */
export const refillInBackground = (repo: string) =>
  Effect.gen(function* () {
    if (process.env[REFILL_ENV] === "0") return;
    yield* (yield* Process).spawnOrphan(process.execPath, entryArgs("opencode-companion.mjs", ["pool", "fill", "--cwd", repo]), { cwd: repo }).pipe(Effect.ignore);
  });

/** Move a ready slot to `target`, under the claim lock; false when there is none. */
const takeSlot = (repo: string, target: string) =>
  Effect.gen(function* () {
    const paths = poolPaths(repo);
    if (poolSlots(paths.ready).length === 0) return false;
    const taken = yield* underLock(paths.lock, CLAIM_WAIT, Effect.gen(function* () {
      for (const slot of poolSlots(paths.ready)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        if (yield* moveWorktree(repo, slot, target)) return true;
        yield* removeSlot(repo, slot);
      }
      return false;
    }));
    return Option.getOrElse(taken, () => false);
  });

/**
 * The slot is taken in one uninterruptible step, so it is either still in
 * the pool or at `target`; from there the checkout can be interrupted, and
 * the release removes the slot unless the checkout finished.
 */
export const claimPooledWorktree = (repo: string, target: string, branch: string, commit: string) =>
  Effect.gen(function* () {
    if (poolSize(repo) <= 0 || fs.existsSync(target)) return false;
    return yield* Effect.acquireUseRelease(
      takeSlot(repo, target),
      (claimed) => (claimed ? gitSucceeds(target, ["checkout", "--quiet", "--force", "-B", branch, commit]) : Effect.succeed(false)),
      (claimed, exit) => Effect.gen(function* () {
        yield* refillInBackground(repo);
        if (claimed && !(Exit.isSuccess(exit) && exit.value)) yield* Effect.ignore(removeSlot(repo, target));
      }),
    );
  });

export const WorktreePoolLive = Layer.succeed(WorktreePool, {
  status: (repo) => Effect.sync(() => poolStatus(repo)),
  fill: (repo) => fillPool(repo).pipe(Effect.provide(ProcessLive)),
  clear: (repo) => clearPool(repo).pipe(Effect.provide(ProcessLive)),
  claim: (repo, target, branch, commit) => claimPooledWorktree(repo, target, branch, commit).pipe(Effect.provide(ProcessLive)),
});
