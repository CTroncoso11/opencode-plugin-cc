// A small cross-process lock for read-modify-write updates of the companion's
// JSON files. Several companions (parallel workers, status calls, hooks) may
// update the same state.json at once; without the lock, one update would
// overwrite another.

import fs from "node:fs";
import path from "node:path";
import { errorCode } from "./errors.ts";
import { ensureDir, sleepSync } from "./fs.ts";
import { isProcessAlive } from "./process.ts";

export const LOCK_ACQUIRE_TIMEOUT_MS = 30_000;
// A holder only reads and writes one small JSON file, so a lock this old
// belongs to a process that died or hung inside the critical section.
const STALE_DEAD_HOLDER_MS = 2_000;
const STALE_ANY_HOLDER_MS = 20_000;
const STALE_BREAKER_MS = 5_000;
const LOCK_HELD_CODES: ReadonlySet<string> = new Set(["EEXIST", "EPERM", "EACCES"]);

export interface LockHolder {
  readonly pid: number | null;
  readonly ageMs: number;
}

/** null when the lock is gone. */
function inspectLock(lockPath: string): LockHolder | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return null;
  }
  let pid: number | null = null;
  try {
    pid = Number.parseInt(fs.readFileSync(lockPath, "utf8"), 10) || null;
  } catch {
    // A holder that has not written its pid yet looks like an unknown holder.
  }
  return { pid, ageMs: Date.now() - stat.mtimeMs };
}

function isStale(holder: LockHolder): boolean {
  if (holder.ageMs > STALE_ANY_HOLDER_MS) return true;
  return holder.ageMs > STALE_DEAD_HOLDER_MS && holder.pid !== null && !isProcessAlive(holder.pid);
}

/** Whether the lock file exists and its holder is dead or hung; nothing is changed. */
export function isStaleLock(lockPath: string): boolean {
  const holder = inspectLock(lockPath);
  return holder !== null && isStale(holder);
}

/**
 * Remove a stale lock. Breakers take a second lock first and check the lock
 * again inside it, so a waiter that judged the old lock stale never removes
 * the fresh lock another waiter took after breaking it.
 */
function breakStaleLock(lockPath: string): boolean {
  const breaker = `${lockPath}.break`;
  let fd: number;
  try {
    fd = fs.openSync(breaker, "wx");
  } catch {
    const holder = inspectLock(breaker);
    if (holder && holder.ageMs > STALE_BREAKER_MS) fs.rmSync(breaker, { force: true });
    return false;
  }
  fs.closeSync(fd);
  try {
    const holder = inspectLock(lockPath);
    if (!holder || !isStale(holder)) return false;
    fs.rmSync(lockPath, { force: true });
    return true;
  } finally {
    fs.rmSync(breaker, { force: true });
  }
}

/** One try to take the lock: `acquired`, `retry` at once (a stale lock was removed), or `held` by `holder`. */
export type LockAttempt =
  | { readonly kind: "acquired" }
  | { readonly kind: "retry" }
  | { readonly kind: "held"; readonly holder: LockHolder | null };

/** Try once to take the lock with an exclusive create; a stale lock is removed. */
export function tryAcquireLock(lockPath: string): LockAttempt {
  ensureDir(path.dirname(lockPath));
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx");
  } catch (err) {
    if (!LOCK_HELD_CODES.has(errorCode(err) ?? "")) throw err;
    const holder = inspectLock(lockPath);
    if (holder && isStale(holder) && breakStaleLock(lockPath)) return { kind: "retry" };
    return { kind: "held", holder };
  }
  try {
    fs.writeSync(fd, String(process.pid));
  } finally {
    fs.closeSync(fd);
  }
  return { kind: "acquired" };
}

export function releaseLock(lockPath: string): void {
  fs.rmSync(lockPath, { force: true });
}

/** Release the lock only while this process still holds it, so a holder that was judged stale never removes its successor's lock. */
export function releaseOwnLock(lockPath: string): void {
  if (inspectLock(lockPath)?.pid === process.pid) releaseLock(lockPath);
}

export const LOCK_HEARTBEAT_MS = 5_000;

/**
 * Keep a lock held for longer than STALE_ANY_HOLDER_MS fresh: its mtime is
 * renewed every `everyMs`, so waiters and the stale-lock sweep leave it alone
 * while the holder works. Returns the function that stops the renewal.
 */
export function keepLockFresh(lockPath: string, everyMs = LOCK_HEARTBEAT_MS): () => void {
  const timer = setInterval(() => {
    if (inspectLock(lockPath)?.pid !== process.pid) return;
    const now = new Date();
    try {
      fs.utimesSync(lockPath, now, now);
    } catch {
      // The lock is gone; nothing to keep fresh.
    }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function lockTimeoutMessage(lockPath: string, holder: LockHolder | null): string {
  return `Timed out waiting for the lock ${lockPath} (held by pid ${holder?.pid ?? "unknown"}).`;
}

/** A short random wait between two tries, so waiters do not move in step. */
export const lockRetryDelayMs = (): number => 5 + Math.floor(Math.random() * 20);

/**
 * Run `fn` while holding an exclusive lock file. The lock is taken with an
 * exclusive create, so exactly one process holds it; a lock left by a
 * process that died is removed after a short delay.
 */
export function withFileLock<T>(lockPath: string, fn: () => T): T {
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  for (;;) {
    const attempt = tryAcquireLock(lockPath);
    if (attempt.kind === "acquired") break;
    if (attempt.kind === "retry") continue;
    if (Date.now() > deadline) throw new Error(lockTimeoutMessage(lockPath, attempt.holder));
    sleepSync(lockRetryDelayMs());
  }
  try {
    return fn();
  } finally {
    releaseLock(lockPath);
  }
}
