// @ts-check
// Filesystem utilities for the OpenCode companion.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errorCode } from "./errors.mjs";

// Windows reports these while another process briefly holds the file
// (a reader, an antivirus scan, a concurrent rename). They clear in moments.
const TRANSIENT_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RETRY_ATTEMPTS = 40;
const RETRY_DELAY_MS = 25;

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/**
 * Block the current thread. Every state operation is synchronous, so the
 * waits that serialize them are synchronous too.
 * @param {number} ms
 */
export function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, ms);
}

/**
 * Run `operation`, retrying while it fails with a transient Windows error.
 * @template T
 * @param {() => T} operation
 * @returns {T}
 */
function retryTransient(operation) {
  for (let attempt = 1; ; attempt++) {
    try {
      return operation();
    } catch (err) {
      if (!TRANSIENT_CODES.has(errorCode(err) ?? "") || attempt >= RETRY_ATTEMPTS) throw err;
      sleepSync(RETRY_DELAY_MS);
    }
  }
}

/**
 * Ensure a directory exists (recursive mkdir).
 * @param {string} dirPath
 */
export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * Read a JSON file, returning null on failure.
 * @param {string} filePath
 * @returns {unknown}
 */
export function readJson(filePath) {
  try {
    return JSON.parse(retryTransient(() => fs.readFileSync(filePath, "utf8")));
  } catch {
    return null;
  }
}

/**
 * Read a JSON file and tell a missing file apart from one that cannot be
 * read or parsed. Transient read errors are retried; a lasting one throws.
 * @param {string} filePath
 * @returns {{ exists: false } | { exists: true, data: unknown } | { exists: true, invalid: true }}
 */
export function readJsonDetailed(filePath) {
  let text;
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

/**
 * Write a JSON file atomically: write a uniquely named temporary file, then
 * rename it over the target. Readers see the old or the new file, never a
 * partial one.
 * @param {string} filePath
 * @param {unknown} data
 */
export function writeJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    retryTransient(() => fs.renameSync(tmp, filePath));
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Append a line to a file.
 * @param {string} filePath
 * @param {string} line
 */
export function appendLine(filePath, line) {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, line + "\n", "utf8");
}

/**
 * Read the last N lines of a file.
 * @param {string} filePath
 * @param {number} n
 * @returns {string[]}
 */
export function tailLines(filePath, n = 10) {
  try {
    const content = fs.readFileSync(filePath, "utf8");
    const lines = content.split("\n").filter(Boolean);
    return lines.slice(-n);
  } catch {
    return [];
  }
}

/**
 * Whether `target` is `root` or lies inside it.
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
export function isPathInside(root, target) {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * `file` relative to `root`, with forward slashes, for messages and reports.
 * @param {string} root
 * @param {string} file
 * @returns {string}
 */
export function relativeDisplayPath(root, file) {
  return (path.relative(root, file) || ".").split(path.sep).join("/");
}

/**
 * The real path of `file`, or its resolved path when it does not exist.
 * @param {string} file
 * @returns {string}
 */
export function realPathOrResolved(file) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}
