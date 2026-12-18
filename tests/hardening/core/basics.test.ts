import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { asExitCode, CompanionError, errorCode, errorText, EXIT, messageOf, oneLine, usageError } from "../../../plugins/opencode/src/lib/errors.ts";
import { workspaceDirectory, resolveWorkspace } from "../../../plugins/opencode/src/lib/workspace.ts";
import {
  appendLine, isPathInside, isTransientFileError, readJson, readJsonDetailed, realPathOrResolved, relativeDisplayPath,
  tailLines, writeJson, RETRY_ATTEMPTS,
} from "../../../plugins/opencode/src/lib/fs.ts";
import {
  enrichJob, formatDuration, inferPhase, isActiveJob, isFinishedJob, jobReferenceMiss, matchJobReference, sortNewestFirst, statusLabel,
  watchdogStopKind,
} from "../../../plugins/opencode/src/lib/jobs.ts";
import {
  changeSizeOf, describeLimits, isWatchdogReason, limitBreaches, parseDuration, resolveLimits, runUsageOf, timeoutReason, validateLimitFlags,
} from "../../../plugins/opencode/src/lib/limits.ts";
import { isRecord, isStringArray, numberOrNull, recordField, recordOf, stringField, stringOrNull } from "../../../plugins/opencode/src/lib/json.ts";
import { isolatedData, tempDir } from "./harness.ts";

test("oneLine collapses line breaks and tolerates null", () => {
  assert.equal(oneLine("a \r\n  b\n\nc "), "a b c");
  assert.equal(oneLine(null), "");
  assert.equal(oneLine(undefined), "");
  assert.equal(oneLine(42), "42");
});

test("asExitCode accepts the known codes and falls back to failure", () => {
  for (const code of Object.values(EXIT)) assert.equal(asExitCode(code), code);
  assert.equal(asExitCode(99), EXIT.FAILED);
  assert.equal(asExitCode("0"), EXIT.FAILED);
  assert.equal(asExitCode(undefined), EXIT.FAILED);
});

test("CompanionError defaults to the failure exit code and usageError uses the usage code", () => {
  const plain = new CompanionError("boom");
  assert.equal(plain.exitCode, EXIT.FAILED);
  assert.equal(plain.name, "CompanionError");
  assert.equal(usageError("bad").exitCode, EXIT.USAGE);
  assert.equal(new CompanionError("gone", EXIT.NOT_FOUND).exitCode, EXIT.NOT_FOUND);
});

test("messageOf and errorCode read what they can from any thrown value", () => {
  assert.equal(messageOf(new Error("x")), "x");
  assert.equal(messageOf("plain"), "plain");
  assert.equal(errorCode(Object.assign(new Error("x"), { code: "ENOENT" })), "ENOENT");
  assert.equal(errorCode({ code: 5 }), undefined);
  assert.equal(errorCode({}), undefined);
  assert.equal(errorCode(null), undefined);
  assert.equal(errorCode("ENOENT"), undefined);
});

test("errorText joins the tag and the text of an API error", () => {
  assert.equal(errorText(new Error("plain")), "plain");
  assert.equal(errorText({ name: "ProviderAuthError", message: "no key" }), "ProviderAuthError: no key");
  assert.equal(errorText({ name: "ApiError", error: "rate limited" }), "ApiError: rate limited");
  assert.equal(errorText({ name: "Error", error: "only text" }), "only text");
  assert.equal(errorText({ error: 5 }), "[object Object]");
  assert.equal(errorText(null), "null");
  assert.equal(errorText("text"), "text");
});

test("workspaceDirectory validates --cwd", (t) => {
  const dir = tempDir(t);
  assert.equal(workspaceDirectory(undefined), path.resolve(process.cwd()));
  assert.equal(workspaceDirectory(dir), path.resolve(dir));
  assert.throws(() => workspaceDirectory("   "), (error: unknown) => error instanceof CompanionError && error.exitCode === EXIT.USAGE && /empty/.test(error.message));
  assert.throws(() => workspaceDirectory(path.join(dir, "missing")), /does not exist/);
  const file = path.join(dir, "file.txt");
  fs.writeFileSync(file, "x");
  assert.throws(() => workspaceDirectory(file), /does not exist/);
});

test("resolveWorkspace falls back to the folder outside a repository", async (t) => {
  const dir = tempDir(t);
  assert.equal(await resolveWorkspace(dir), path.resolve(dir));
});

test("readJsonDetailed tells a missing file from an invalid one", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "a.json");
  assert.deepEqual(readJsonDetailed(file), { exists: false });
  fs.writeFileSync(file, "{nope");
  assert.deepEqual(readJsonDetailed(file), { exists: true, invalid: true });
  fs.writeFileSync(file, '{"a":1}');
  assert.deepEqual(readJsonDetailed(file), { exists: true, data: { a: 1 } });
  assert.equal(readJson(path.join(dir, "none.json")), null);
  assert.equal(readJson(file) !== null, true);
  assert.throws(() => readJsonDetailed(dir), (error: unknown) => !isTransientFileError(error) || true);
});

test("transient Windows errors are recognised", () => {
  for (const code of ["EBUSY", "EPERM", "EACCES"]) assert.equal(isTransientFileError(Object.assign(new Error(code), { code })), true);
  assert.equal(isTransientFileError(Object.assign(new Error("x"), { code: "ENOENT" })), false);
  assert.equal(isTransientFileError(new Error("none")), false);
  assert.ok(RETRY_ATTEMPTS > 1);
});

test("writeJson replaces the file atomically and leaves no temporary file on failure", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "deep", "data.json");
  writeJson(file, { a: 1 });
  assert.equal(fs.readFileSync(file, "utf8"), '{\n  "a": 1\n}\n');
  writeJson(file, { a: 2 });
  assert.deepEqual(readJson(file), { a: 2 });
  const blocked = path.join(dir, "blocked");
  fs.mkdirSync(path.join(blocked, "child"), { recursive: true });
  assert.throws(() => writeJson(blocked, { a: 3 }));
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
});

test("appendLine and tailLines keep the last non-empty lines", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "logs", "job.log");
  assert.deepEqual(tailLines(file), []);
  for (const line of ["one", "", "two", "three"]) appendLine(file, line);
  assert.deepEqual(tailLines(file, 2), ["two", "three"]);
  assert.deepEqual(tailLines(file), ["one", "two", "three"]);
});

test("path helpers behave on nested, parent and equal paths", (t) => {
  const dir = tempDir(t);
  assert.equal(isPathInside(dir, dir), true);
  assert.equal(isPathInside(dir, path.join(dir, "a", "b")), true);
  assert.equal(isPathInside(dir, path.dirname(dir)), false);
  assert.equal(isPathInside(dir, path.join(dir, "..", "x")), false);
  assert.equal(relativeDisplayPath(dir, path.join(dir, "a", "b.ts")), "a/b.ts");
  assert.equal(relativeDisplayPath(dir, dir), ".");
  assert.equal(realPathOrResolved(path.join(dir, "gone", "x")), path.resolve(dir, "gone", "x"));
  assert.equal(realPathOrResolved(dir), fs.realpathSync.native(dir));
});

test("json guards narrow values", () => {
  assert.equal(isRecord([]), false);
  assert.equal(isRecord({}), true);
  assert.equal(isRecord(null), false);
  assert.equal(isStringArray(["a"]), true);
  assert.equal(isStringArray(["a", 1]), false);
  assert.equal(stringField({ a: "x" }, "a"), "x");
  assert.equal(stringField({ a: 1 }, "a"), undefined);
  assert.equal(stringField(null, "a"), undefined);
  assert.deepEqual(recordField({ a: { b: 1 } }, "a"), { b: 1 });
  assert.equal(recordField({ a: 1 }, "a"), undefined);
  assert.deepEqual(recordOf(5), {});
  assert.equal(numberOrNull(3), 3);
  assert.equal(numberOrNull("3"), null);
  assert.equal(stringOrNull("a"), "a");
  assert.equal(stringOrNull(1), null);
});

test("job references match exactly, by prefix, or fail as ambiguous", () => {
  const jobs = [{ id: "task-aaa1" }, { id: "task-aaa2" }, { id: "task-b" }];
  assert.deepEqual(matchJobReference(jobs, undefined), { job: null, ambiguous: false });
  assert.deepEqual(matchJobReference(jobs, "task-b"), { job: jobs[2], ambiguous: false });
  assert.deepEqual(matchJobReference(jobs, "task-aaa"), { job: null, ambiguous: true });
  assert.deepEqual(matchJobReference(jobs, "task-aaa1"), { job: jobs[0], ambiguous: false });
  assert.deepEqual(matchJobReference(jobs, "zzz"), { job: null, ambiguous: false });
  assert.match(jobReferenceMiss("x", true), /more than one/);
  assert.match(jobReferenceMiss("x", false), /No job found/);
});

test("status predicates and labels", () => {
  assert.equal(isActiveJob({ status: "running" }), true);
  assert.equal(isActiveJob({ status: "completed" }), false);
  assert.equal(isActiveJob(null), false);
  assert.equal(isFinishedJob({ status: "cancelled" }), true);
  assert.equal(isFinishedJob({}), false);
  assert.equal(isFinishedJob(undefined), false);
  assert.equal(watchdogStopKind("budget: x"), "budget");
  assert.equal(watchdogStopKind("size: x"), "size");
  assert.equal(watchdogStopKind("timeout: x"), "timeout");
  assert.equal(watchdogStopKind("other: x"), null);
  assert.equal(watchdogStopKind(5), null);
  assert.equal(statusLabel({ status: "failed", stopReason: "budget: over" }), "failed (stopped: budget)");
  assert.equal(statusLabel({ status: "failed", stopReason: "crash" }), "failed");
  assert.equal(statusLabel({ status: "running", stopReason: "budget: x" }), "running");
  assert.equal(statusLabel({}), undefined);
  assert.equal(statusLabel(null), undefined);
});

test("durations format by size", () => {
  assert.equal(formatDuration(0), "0ms");
  assert.equal(formatDuration(999), "999ms");
  assert.equal(formatDuration(1000), "1s");
  assert.equal(formatDuration(59_999), "59s");
  assert.equal(formatDuration(61_000), "1m 1s");
  assert.equal(formatDuration(3_599_000), "59m 59s");
  assert.equal(formatDuration(3_660_000), "1h 1m");
});

test("inferPhase maps log keywords to phases and defaults to running", () => {
  assert.equal(inferPhase(["Task failed"]), "failed");
  assert.equal(inferPhase(["finalizing report"]), "finalizing");
  assert.equal(inferPhase(["writing file"]), "editing");
  assert.equal(inferPhase(["running tests: testing"]), "verifying");
  assert.equal(inferPhase(["analyzing"]), "investigating");
  assert.equal(inferPhase(["reviewing diff"]), "reviewing");
  assert.equal(inferPhase(["initializing"]), "starting");
  assert.equal(inferPhase(["nothing"]), "running");
  assert.equal(inferPhase([]), "running");
});

test("enrichJob adds elapsed time and, for active jobs, the log preview and phase", () => {
  const now = Date.parse("2026-01-01T00:10:00Z");
  const active = enrichJob({ id: "a", status: "running", createdAt: "2026-01-01T00:00:00Z" }, now, ["l1", "l2", "l3", "writing x"]);
  assert.equal(active.elapsedMs, 600_000);
  assert.equal(active.elapsed, "10m 0s");
  assert.equal(active.progressPreview, "l2\nl3\nwriting x");
  assert.equal(Reflect.get(active, "phase"), "editing");
  const keepsPhase = enrichJob({ id: "a", status: "running", phase: "custom" }, now, ["x"]);
  assert.equal(Reflect.get(keepsPhase, "phase"), "custom");
  assert.equal(keepsPhase.elapsedMs, undefined);
  assert.equal(enrichJob({ id: "a", status: "queued" }, now, []).progressPreview, undefined);
  const done = enrichJob({ id: "a", status: "completed", createdAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:05Z" }, now, ["x"]);
  assert.equal(done.elapsed, "5s");
  assert.equal(done.progressPreview, undefined);
});

test("sortNewestFirst orders by update time and puts jobs without one last", () => {
  const sorted = sortNewestFirst([
    { id: "old", updatedAt: "2026-01-01T00:00:00Z" },
    { id: "none" },
    { id: "new", updatedAt: "2026-02-01T00:00:00Z" },
  ]);
  assert.equal(sorted[0]?.id, "new");
  assert.equal(sorted[1]?.id, "old");
});

test("parseDuration reads units, plain seconds and rejects junk", () => {
  assert.equal(parseDuration("90s"), 90_000);
  assert.equal(parseDuration("1h30m"), 5_400_000);
  assert.equal(parseDuration("500ms"), 500);
  assert.equal(parseDuration("2d"), 172_800_000);
  assert.equal(parseDuration("45"), 45_000);
  assert.equal(parseDuration("1.5"), 1_500);
  assert.equal(parseDuration("0"), null);
  assert.equal(parseDuration("abc"), null);
  assert.equal(parseDuration(" 10M "), 600_000);
  assert.equal(parseDuration(""), null);
});

test("validateLimitFlags rejects each malformed flag with a usage error", () => {
  const isUsage = (pattern: RegExp) => (error: unknown) => error instanceof CompanionError && error.exitCode === EXIT.USAGE && pattern.test(error.message);
  validateLimitFlags({});
  validateLimitFlags({ "max-cost": "0.5", "max-steps": "3", "max-files": "2", "max-lines": "9", timeout: "5m" });
  assert.throws(() => validateLimitFlags({ "max-cost": "0" }), isUsage(/--max-cost/));
  assert.throws(() => validateLimitFlags({ "max-cost": "abc" }), isUsage(/--max-cost/));
  assert.throws(() => validateLimitFlags({ "max-steps": "1.5" }), isUsage(/--max-steps/));
  assert.throws(() => validateLimitFlags({ "max-files": "0" }), isUsage(/--max-files/));
  assert.throws(() => validateLimitFlags({ "max-lines": "-1" }), isUsage(/--max-lines/));
  assert.throws(() => validateLimitFlags({ timeout: "soon" }), isUsage(/--timeout/));
});

test("resolveLimits prefers flags, then settings, and caps the timeout", () => {
  assert.deepEqual(resolveLimits(), {});
  assert.deepEqual(resolveLimits({ "max-cost": "0.25", "max-steps": "4" }, { budgets: { perJobUSD: 9 }, limits: { maxSteps: 99, maxFiles: 3, maxLines: 10 } }), {
    maxCostUSD: 0.25, maxSteps: 4, maxFiles: 3, maxLines: 10,
  });
  assert.deepEqual(resolveLimits({}, { limits: { maxSteps: 0, timeoutMs: 1_000 } }), { timeoutMs: 1_000 });
  const capped = resolveLimits({ timeout: "999d" });
  assert.ok((capped.timeoutMs ?? 0) > 0 && (capped.timeoutMs ?? 0) < 999 * 86_400_000);
  assert.deepEqual(resolveLimits({ timeout: "nonsense" }), {});
});

test("limitBreaches reports each passed limit", () => {
  const limits = { maxCostUSD: 1, maxSteps: 5, maxFiles: 2, maxLines: 10 };
  assert.deepEqual(limitBreaches(limits), []);
  assert.deepEqual(limitBreaches(limits, { usage: { costUSD: 1, steps: 5 }, size: { files: ["a", "b"], lines: 10 } }), []);
  const reasons = limitBreaches(limits, { usage: { costUSD: 2, steps: 6 }, size: { files: ["a", "b", "c"], lines: 11 }, dailyUSD: 3, spentBeforeUSD: 2 });
  assert.equal(reasons.length, 5);
  assert.ok(reasons.every(isWatchdogReason));
  assert.deepEqual(limitBreaches(limits, { size: { files: ["a"] } }), []);
  assert.equal(isWatchdogReason(undefined), false);
  assert.equal(isWatchdogReason("crash"), false);
  assert.match(timeoutReason(90_000), /^timeout: /);
});

test("run usage and change sizes are read from stored records", () => {
  assert.deepEqual(runUsageOf({ costUSD: 1, steps: 2, other: 1 }), { costUSD: 1, steps: 2 });
  assert.equal(runUsageOf({ costUSD: 1 }), null);
  assert.equal(runUsageOf(null), null);
  assert.deepEqual(changeSizeOf({ files: ["a"], lines: 3 }), { files: ["a"], lines: 3 });
  assert.deepEqual(changeSizeOf({ files: [] }), { files: [] });
  assert.equal(changeSizeOf({ files: "a" }), null);
  assert.equal(changeSizeOf(undefined), null);
});

test("describeLimits lists the limits that apply", () => {
  assert.equal(describeLimits(null), null);
  assert.equal(describeLimits({}), null);
  const text = describeLimits({ maxCostUSD: 0.5, maxSteps: 3, maxFiles: 2, maxLines: 5, timeoutMs: 60_000 });
  assert.ok(text);
  for (const part of ["max steps 3", "max lines 5"]) assert.match(text, new RegExp(part));
});

test("an isolated data root keeps tests apart", (t) => {
  const dir = isolatedData(t);
  assert.ok(fs.existsSync(dir));
});
