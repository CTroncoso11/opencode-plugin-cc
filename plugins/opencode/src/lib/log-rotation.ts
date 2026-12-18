// Job logs grow while a worker runs; past a size cap the log rotates. The
// current file is copied to `<log>.1` (the one rotation kept) and emptied in
// place, so a worker that writes to it through an inherited descriptor in
// append mode keeps writing to the live file. Promise-free and Effect-free:
// the hooks and the worker append through it.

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

/**
 * Rotate `file` when it holds `maxBytes` or more; whether it rotated. One
 * process rotates at a time (a lock beside the log): another that finds the
 * lock held skips, so `.1` is never overwritten by a near-empty copy. Lines
 * a descriptor holder writes between the copy and the truncate can still be
 * lost. Never throws.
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
    fs.copyFileSync(file, rotatedLogPath(file));
    fs.truncateSync(file, 0);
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
