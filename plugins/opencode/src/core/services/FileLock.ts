import { Context, Effect, Layer, Schedule, type Scope } from "effect";
import { LOCK_ACQUIRE_TIMEOUT_MS, lockTimeoutMessage, releaseLock, tryAcquireLock, type LockHolder } from "../../lib/file-lock.ts";
import { LockTimeoutError } from "../errors.ts";

/** A cross-process lock file, held for the life of a Scope. */
export class FileLock extends Context.Service<FileLock, {
  readonly lock: (path: string) => Effect.Effect<void, LockTimeoutError, Scope.Scope>;
}>()("opencode/FileLock") {}

/** One try; fails with the holder (null when unknown or just removed as stale). */
const attempt = (path: string): Effect.Effect<void, LockHolder | null> =>
  Effect.suspend(() => {
    const result = tryAcquireLock(path);
    if (result.kind === "acquired") return Effect.void;
    return Effect.fail(result.kind === "held" ? result.holder : null);
  });

const LOCK_RETRY = Schedule.spaced("5 millis").pipe(Schedule.jittered, Schedule.upTo({ duration: `${LOCK_ACQUIRE_TIMEOUT_MS} millis` }));

/** Retry until the lock is taken; the wait is interruptible, and a lock taken just before an interrupt is released again. */
const waitForLock = (path: string): Effect.Effect<void, LockHolder | null> =>
  Effect.suspend(() => {
    let taken = false;
    return Effect.interruptible(attempt(path).pipe(
      Effect.tap(() => Effect.sync(() => {
        taken = true;
      })),
      Effect.retry(LOCK_RETRY),
    )).pipe(Effect.onInterrupt(() => Effect.sync(() => {
      if (taken) releaseLock(path);
    })));
  });

/** Take the lock (an exclusive create), retried for up to 30 s; closing the scope removes it. */
export const lockFile = (path: string): Effect.Effect<void, LockTimeoutError, Scope.Scope> =>
  Effect.acquireRelease(
    waitForLock(path).pipe(
      Effect.mapError((holder) => new LockTimeoutError({ message: lockTimeoutMessage(path, holder), path })),
    ),
    () => Effect.sync(() => releaseLock(path)),
  );

export const FileLockLive = Layer.succeed(FileLock, { lock: lockFile });
