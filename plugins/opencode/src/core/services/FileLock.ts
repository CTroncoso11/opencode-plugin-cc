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

/**
 * Take the lock (an exclusive create), retried for up to 30 s; closing the scope removes it.
 * Each try is its own acquire, so the waits between tries can be interrupted.
 */
export const lockFile = (path: string): Effect.Effect<void, LockTimeoutError, Scope.Scope> =>
  Effect.acquireRelease(attempt(path), () => Effect.sync(() => releaseLock(path))).pipe(
    Effect.retry(LOCK_RETRY),
    Effect.mapError((holder) => new LockTimeoutError({ message: lockTimeoutMessage(path, holder), path })),
  );

export const FileLockLive = Layer.succeed(FileLock, { lock: lockFile });
