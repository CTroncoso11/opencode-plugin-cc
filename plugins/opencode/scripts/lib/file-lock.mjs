// @ts-check
// A small cross-process lock for read-modify-write updates of the companion's
// JSON files. Several companions (parallel workers, status calls, hooks) may
// update the same state.json at once; without the lock, one update would
// overwrite another.

import fs from "node:fs";
import path from "node:path";
import { ensureDir, sleepSync } from "./fs.mjs";
import { isProcessAlive } from "./process.mjs";
import { errorCode } from "./errors.mjs";

const ACQUIRE_TIMEOUT_MS = 30_000;
// A holder only reads and writes one small JSON file, so a lock this old
// belongs to a process that died or hung inside the critical section.
const STALE_DEAD_HOLDER_MS = 2_000;
const STALE_ANY_HOLDER_MS = 20_000;
const STALE_BREAKER_MS = 5_000;
const LOCK_HELD_CODES = new Set(["EEXIST", "EPERM", "EACCES"]);

/**
 * @param {string} lockPath
 * @returns {{ pid: number|null, ageMs: number } | null} null when the lock is gone
 */
function inspectLock(lockPath) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return null;
  }
  let pid = null;
  try {
    pid = Number.parseInt(fs.readFileSync(lockPath, "utf8"), 10) || null;
  } catch {
    // A holder that has not written its pid yet looks like an unknown holder.
  }
  return { pid, ageMs: Date.now() - stat.mtimeMs };
}

/**
 * @param {{ pid: number|null, ageMs: number }} holder
 * @returns {boolean}
 */
function isStale(holder) {
  if (holder.ageMs > STALE_ANY_HOLDER_MS) return true;
  return holder.ageMs > STALE_DEAD_HOLDER_MS && holder.pid !== null && !isProcessAlive(holder.pid);
}

/**
 * Remove a stale lock. Breakers take a second lock first and check the lock
 * again inside it, so a waiter that judged the old lock stale never removes
 * the fresh lock another waiter took after breaking it.
 * @param {string} lockPath
 * @returns {boolean} whether the stale lock was removed
 */
function breakStaleLock(lockPath) {
  const breaker = `${lockPath}.break`;
  let fd;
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

/**
 * Run `fn` while holding an exclusive lock file. The lock is taken with an
 * exclusive create, so exactly one process holds it; a lock left by a
 * process that died is removed after a short delay.
 * @template T
 * @param {string} lockPath
 * @param {() => T} fn
 * @returns {T}
 */
export function withFileLock(lockPath, fn) {
  ensureDir(path.dirname(lockPath));
  const deadline = Date.now() + ACQUIRE_TIMEOUT_MS;
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, "wx");
      break;
    } catch (err) {
      if (!LOCK_HELD_CODES.has(errorCode(err) ?? "")) throw err;
    }
    const holder = inspectLock(lockPath);
    if (holder && isStale(holder) && breakStaleLock(lockPath)) continue;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for the lock ${lockPath} (held by pid ${holder?.pid ?? "unknown"}).`);
    }
    sleepSync(5 + Math.floor(Math.random() * 20));
  }
  try {
    fs.writeSync(fd, String(process.pid));
  } finally {
    fs.closeSync(fd);
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
}
