// Shared helpers for the core hardening tests.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

/** A temporary directory that is removed when the test ends. */
export function tempDir(t: TestContext, prefix = "hard-core"): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`)));
  t.after(() => removeDir(dir));
  return dir;
}

/** Remove a folder, retrying while a process that just exited still holds it; a leftover is not a test failure. */
export function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    // The operating system removes the temporary folder later.
  }
}

/** Set environment variables for one test; the previous values come back afterwards. */
export function withEnv(t: TestContext, vars: Readonly<Record<string, string | undefined>>): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of [...previous].reverse()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** Use a fresh companion data directory for one test. */
export function isolatedData(t: TestContext): string {
  const dir = tempDir(t, "hard-core-data");
  withEnv(t, { OPENCODE_COMPANION_DATA: dir });
  return dir;
}

/** Capture what a function prints with console.log and console.error. */
export async function captureConsole<T>(fn: () => T | Promise<T>): Promise<{ readonly value: T; readonly out: string[]; readonly err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...parts: unknown[]) => void out.push(parts.map(String).join(" "));
  console.error = (...parts: unknown[]) => void err.push(parts.map(String).join(" "));
  try {
    return { value: await fn(), out, err };
  } finally {
    console.log = log;
    console.error = error;
  }
}
