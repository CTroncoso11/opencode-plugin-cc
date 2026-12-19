// The lock files of the worktree pool, held for the life of a Scope.

import { type Duration, Effect, Option, type Scope } from "effect";
import { keepLockFresh, releaseOwnLock, tryAcquireLock } from "../lib/file-lock.ts";
import { gitError, type GitError } from "./errors.ts";
import { lockFile } from "./services/FileLock.ts";

/** A fill or a claim outlasts the age at which a lock counts as stale, so its mtime is renewed while it runs. */
const keepFresh = (lockPath: string) =>
  Effect.acquireRelease(Effect.sync(() => keepLockFresh(lockPath)), (stop) => Effect.sync(stop));

const ownedBy = (lockPath: string) =>
  Effect.acquireRelease(
    Effect.try({ try: () => tryAcquireLock(lockPath).kind === "acquired", catch: gitError }),
    (acquired) => (acquired ? Effect.sync(() => releaseOwnLock(lockPath)) : Effect.void),
  );

/**
 * Take the lock for the life of the scope. With `wait` null one try is made
 * and the answer is at once; otherwise the lock is waited for up to `wait`.
 * False when it is not free. A stale lock of a dead holder is broken.
 */
export const poolLock = (lockPath: string, wait: Duration.Input | null): Effect.Effect<boolean, GitError, Scope.Scope> =>
  Effect.gen(function* () {
    const acquired = wait === null
      ? yield* ownedBy(lockPath)
      : yield* lockFile(lockPath).pipe(
        Effect.timeoutOption(wait),
        Effect.map(Option.isSome),
        Effect.catchTag("LockTimeoutError", () => Effect.succeed(false)),
      );
    if (acquired) yield* keepFresh(lockPath);
    return acquired;
  });
