// Typed helpers for the TypeScript tests.

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { cleanupTmpDir } from "./helpers.mjs";
import { CompanionError, EXIT } from "../plugins/opencode/src/lib/errors.ts";
import { isRecord, type JsonRecord } from "../plugins/opencode/src/lib/json.ts";
import { loadState, type JobData } from "../plugins/opencode/src/lib/state.ts";
import type { RecordedCall } from "./v2-fixture.mjs";

/** An assert.throws check: a CompanionError with the usage exit code, and a message that matches. */
export const usageError = (pattern?: RegExp) => (error: unknown): boolean =>
  error instanceof CompanionError && error.exitCode === EXIT.USAGE && (!pattern || pattern.test(error.message));

/** The jobs stored for a workspace. */
export const storedJobs = (workspace: string): JobData[] => loadState(workspace).jobs ?? [];

/** The value at a key path of parsed JSON; undefined when a step is not an object. */
export const field = (value: unknown, ...keys: ReadonlyArray<string>): unknown =>
  keys.reduce<unknown>((current, key) => (isRecord(current) ? current[key] : undefined), value);

/** The JSON a command printed, one console line per array entry. */
export const parseStdout = (stdout: ReadonlyArray<string>): unknown => JSON.parse(stdout.join("\n"));

/** The keys of a parsed JSON object, in order; none when it is not an object. */
export const keysOf = (value: unknown): string[] => (isRecord(value) ? Object.keys(value) : []);

/** The objects of a parsed JSON array. */
export const records = (value: unknown): JsonRecord[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/** The first recorded call that matches; fails the test when there is none. */
export function callWhere(calls: ReadonlyArray<RecordedCall>, predicate: (call: RecordedCall) => boolean): RecordedCall {
  const call = calls.find(predicate);
  assert.ok(call, "no matching request");
  return call;
}

/** Use `dir` as the companion data directory for one test; it is removed afterwards. */
export function useDataDir(t: TestContext, dir: string): void {
  const previous = process.env["OPENCODE_COMPANION_DATA"];
  process.env["OPENCODE_COMPANION_DATA"] = dir;
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCODE_COMPANION_DATA"];
    else process.env["OPENCODE_COMPANION_DATA"] = previous;
    cleanupTmpDir(dir);
  });
}

/** Parse JSON output, then read a key path of it (see field). */
export function jsonField(text: string, ...keys: ReadonlyArray<string>): unknown {
  const parsed: unknown = JSON.parse(text);
  return field(parsed, ...keys);
}

/** Poll until `done` holds (default: up to 20 s); fails the test with `what` otherwise. */
export async function waitFor(what: string, done: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  for (const start = Date.now(); !(await done()); await sleep(25)) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A review answer that ends with a verdict block; needs-attention carries one finding at line 3 of `file`. */
export const verdictText = (verdict: "approve" | "needs-attention", file = "app.js", notes = "Review notes."): string =>
  `${notes}\n\`\`\`verdict\n${JSON.stringify({ verdict, findings: verdict === "approve" ? [] : [{ file, line: 3, severity: "high", summary: "bug" }] })}\n\`\`\`\n`;
