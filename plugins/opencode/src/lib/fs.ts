// Filesystem utilities for the OpenCode companion.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errorCode } from "./errors.ts";

// Windows reports these while another process briefly holds the file
// (a reader, an antivirus scan, a concurrent rename). They clear in moments.
const TRANSIENT_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);
export const RETRY_ATTEMPTS = 40;
export const RETRY_DELAY_MS = 25;

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/**
 * Block the current thread. Every state operation is synchronous, so the
 * waits that serialize them are synchronous too.
 */
export function sleepSync(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

/** Whether an error is one a Windows file operation reports while another process briefly holds the file. */
export function isTransientFileError(err: unknown): boolean {
  return TRANSIENT_CODES.has(errorCode(err) ?? "");
}

/** Run `operation`, retrying while it fails with a transient Windows error. */
function retryTransient<T>(operation: () => T): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return operation();
    } catch (err) {
      if (!isTransientFileError(err) || attempt >= RETRY_ATTEMPTS) throw err;
      sleepSync(RETRY_DELAY_MS);
    }
  }
}

export function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

/** Read a JSON file, returning null on failure. */
export function readJson(filePath: string): unknown {
  try {
    return JSON.parse(retryTransient(() => fs.readFileSync(filePath, "utf8")));
  } catch {
    return null;
  }
}

export type JsonRead =
  | { readonly exists: false }
  | { readonly exists: true; readonly data: unknown }
  | { readonly exists: true; readonly invalid: true };

/**
 * Read a JSON file and tell a missing file apart from one that cannot be
 * read or parsed. Transient read errors are retried; a lasting one throws.
 */
export function readJsonDetailed(filePath: string): JsonRead {
  let text: string;
  try {
    text = retryTransient(() => fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    if (errorCode(err) === "ENOENT") return { exists: false };
    throw err;
  }
  try {
    return { exists: true, data: JSON.parse(text) };
  } catch {
    return { exists: true, invalid: true };
  }
}

/** The text writeJson stores for `data`. */
export const jsonText = (data: unknown): string => JSON.stringify(data, null, 2) + "\n";

/** A temporary file name next to `filePath`, unique to this process and call. */
export const temporaryPath = (filePath: string): string => `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;

/**
 * Write a file atomically: write a uniquely named temporary file, then rename
 * it over the target. Readers see the old or the new file, never a partial one.
 */
export function writeTextAtomic(filePath: string, text: string): void {
  ensureDir(path.dirname(filePath));
  const tmp = temporaryPath(filePath);
  try {
    fs.writeFileSync(tmp, text, "utf8");
    retryTransient(() => fs.renameSync(tmp, filePath));
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Write a JSON file atomically (see writeTextAtomic). */
export function writeJson(filePath: string, data: unknown): void {
  writeTextAtomic(filePath, jsonText(data));
}

export function appendLine(filePath: string, line: string): void {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, line + "\n", "utf8");
}

/** The last `n` non-empty lines of a file; none when it cannot be read. */
export function tailLines(filePath: string, n = 10): string[] {
  try {
    return fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean).slice(-n);
  } catch {
    return [];
  }
}

/** Whether `target` is `root` or lies inside it. */
export function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** `file` relative to `root`, with forward slashes, for messages and reports. */
export function relativeDisplayPath(root: string, file: string): string {
  return (path.relative(root, file) || ".").split(path.sep).join("/");
}

/** The real path of `file`, or its resolved path when it does not exist. */
export function realPathOrResolved(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}
