// Job logs grow while a worker runs; past a size cap the log rotates. The
// current file is renamed to `<log>.1` (the one rotation kept) and the next
// append starts a new file, so no line written meanwhile is lost: a writer
// that still holds the old file open (an inherited descriptor; on Windows Node
// opens files with delete sharing) finishes its line in `<log>.1`. Promise-free
// and Effect-free: the hooks and the worker append through it.

import fs from "node:fs";
import { releaseLock, tryAcquireLock } from "./file-lock.ts";
import { appendLine } from "./fs.ts";

export const LOG_MAX_BYTES = 8 * 1024 * 1024;
const LOG_MAX_ENV = "OPENCODE_COMPANION_LOG_MAX_BYTES";

/** The cap of one job log in bytes: `OPENCODE_COMPANION_LOG_MAX_BYTES` when it is a positive number. */
export function logMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env[LOG_MAX_ENV]);
  return Number.isInteger(value) && value > 0 ? value : LOG_MAX_BYTES;
}

export const rotatedLogPath = (file: string): string => `${file}.1`;

const isFull = (file: string, maxBytes: number): boolean => fs.statSync(file).size >= maxBytes;

const removeQuietly = (file: string): void => {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // A holder keeps it until it closes; the next rotation removes it.
  }
};

/**
 * Rename the log to `.1`. Windows does not replace a file a process holds
 * open, so the old `.1` is moved aside first and removed once it is free.
 */
function moveToRotated(file: string): void {
  const rotated = rotatedLogPath(file);
  try {
    fs.renameSync(file, rotated);
  } catch {
    const aside = `${rotated}.stale`;
    removeQuietly(aside);
    fs.renameSync(rotated, aside);
    try {
      fs.renameSync(file, rotated);
    } catch (error) {
      fs.renameSync(aside, rotated);
      throw error;
    }
    removeQuietly(aside);
  }
}

/**
 * Rotate `file` when it holds `maxBytes` or more; whether it rotated. One
 * process rotates at a time (a lock beside the log): another that finds the
 * lock held skips, so `.1` is never replaced by a near-empty log. When the
 * rename cannot replace `.1` (a process holds it open without delete sharing)
 * the log is left as it is. Never throws.
 */
export function rotateLog(file: string, maxBytes = logMaxBytes()): boolean {
  const lock = `${file}.rotate.lock`;
  try {
    if (!isFull(file, maxBytes) || tryAcquireLock(lock).kind !== "acquired") return false;
  } catch {
    return false;
  }
  try {
    if (!isFull(file, maxBytes)) return false;
    moveToRotated(file);
    return true;
  } catch {
    return false;
  } finally {
    releaseLock(lock);
  }
}

/** Append one line to a job log, rotating it first when it is full. */
export function appendLogLine(file: string, line: string, maxBytes = logMaxBytes()): void {
  rotateLog(file, maxBytes);
  appendLine(file, line);
}
