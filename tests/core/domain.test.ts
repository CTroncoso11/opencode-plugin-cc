import assert from "node:assert/strict";
import { test } from "node:test";
import { Cause, Exit } from "effect";
import {
  breadcrumbOf, decodeWorkspaceState, formatDuration, inferPhase, matchJobReference,
} from "../../plugins/opencode/src/core/domain/job.ts";
import {
  CommandFailedError, exitCodeOf, fromLegacy, JobRunningError, JobWaitingError, legacyErrorOf, LockTimeoutError, NotFoundError, OpenCodeError,
  outcomeOf, StateError, UsageError,
} from "../../plugins/opencode/src/core/errors.ts";
import { usageOrNull } from "../../plugins/opencode/src/core/domain/usage.ts";
import { addUsage } from "../../plugins/opencode/src/lib/review.ts";
import { CompanionError, EXIT } from "../../plugins/opencode/src/lib/errors.ts";
import { job } from "./fakes.ts";

test("every tagged error maps to its CLI exit code", () => {
  assert.equal(exitCodeOf(new UsageError({ message: "" })), EXIT.USAGE);
  assert.equal(exitCodeOf(new NotFoundError({ message: "" })), EXIT.NOT_FOUND);
  assert.equal(exitCodeOf(new JobRunningError({ message: "" })), EXIT.RUNNING);
  assert.equal(exitCodeOf(new CommandFailedError({ message: "" })), EXIT.FAILED);
  assert.equal(exitCodeOf(new OpenCodeError({ message: "" })), EXIT.FAILED);
  assert.equal(exitCodeOf(new StateError({ message: "" })), EXIT.FAILED);
  assert.equal(exitCodeOf(new JobWaitingError({ message: "" })), EXIT.WAITING);
  assert.equal(exitCodeOf(new LockTimeoutError({ message: "", path: "x" })), EXIT.FAILED);
});

test("errors thrown by JavaScript modules keep their exit code", () => {
  assert.equal(fromLegacy(new CompanionError("bad", EXIT.USAGE))._tag, "UsageError");
  assert.equal(fromLegacy(new CompanionError("gone", EXIT.NOT_FOUND))._tag, "NotFoundError");
  assert.equal(fromLegacy(new CompanionError("busy", EXIT.RUNNING))._tag, "JobRunningError");
  assert.equal(fromLegacy(new CompanionError("asks", EXIT.WAITING))._tag, "JobWaitingError");
  assert.equal(fromLegacy(new Error("plain"))._tag, "CommandFailedError");
});

test("a failed program rejects with the error JavaScript expects", () => {
  const thrown = new Error("thrown");
  assert.equal(legacyErrorOf(Cause.fail(new CommandFailedError({ message: "x", cause: thrown }))), thrown);
  const usage = legacyErrorOf(Cause.fail(new UsageError({ message: "bad" })));
  assert.ok(usage instanceof CompanionError);
  assert.equal(usage.message, "bad");
  assert.equal(usage.exitCode, EXIT.USAGE);
  assert.equal(legacyErrorOf(Cause.interrupt()).message, "interrupted");
  assert.equal(legacyErrorOf(Cause.interrupt(), "The run stopped.").message, "The run stopped.");
  assert.equal(legacyErrorOf(Cause.die("boom")).message, "boom");
});

test("a program's exit becomes a process exit code and one stderr line", () => {
  assert.deepEqual(outcomeOf(Exit.succeed(EXIT.NOT_FOUND)), { exitCode: 4 });
  assert.deepEqual(outcomeOf(Exit.fail(new UsageError({ message: "Unknown option\n--x." }))), { exitCode: 3, message: "Unknown option --x." });
  assert.deepEqual(outcomeOf(Exit.failCause(Cause.interrupt())), { exitCode: 1, message: "interrupted" });
  assert.deepEqual(outcomeOf(Exit.die(new TypeError("bug"))), { exitCode: 1, message: "bug" });
});

test("formatDuration", () => {
  assert.equal(formatDuration(999), "999ms");
  assert.equal(formatDuration(59_999), "59s");
  assert.equal(formatDuration(65_000), "1m 5s");
  assert.equal(formatDuration(3_723_000), "1h 2m");
});

test("inferPhase takes the first phase whose words appear in the log", () => {
  assert.equal(inferPhase(["Analyzing the repo", "Writing tests"]), "editing");
  assert.equal(inferPhase(["npm ERROR"]), "failed");
  assert.equal(inferPhase(["nothing yet"]), "running");
});

test("matchJobReference prefers an exact ID and reports ambiguous prefixes", () => {
  const jobs = [job({ id: "task-a" }), job({ id: "task-ab" }), job({ id: "review-c" })];
  assert.equal(matchJobReference(jobs, "task-a").job?.id, "task-a");
  assert.deepEqual(matchJobReference(jobs, "task-"), { job: null, ambiguous: true });
  assert.equal(matchJobReference(jobs, "rev").job?.id, "review-c");
  assert.deepEqual(matchJobReference(jobs, ""), { job: null, ambiguous: false });
});

test("state decoding drops invalid fields, keeps every job with an ID and tolerates a missing file", () => {
  assert.deepEqual(decodeWorkspaceState(null), { config: {}, jobs: [] });
  const state = decodeWorkspaceState({
    config: { reviewGate: true, extra: 1 },
    jobs: [
      { id: "task-1", status: "running", pid: 42 },
      { status: "orphan" },
      { id: 7, status: "completed" },
      { id: "task-2", status: 5, agent: "build", filesChanged: { files: 3 } },
    ],
  });
  assert.deepEqual(state, {
    config: { reviewGate: true },
    jobs: [{ id: "task-1", status: "running", pid: 42 }, { id: "task-2", agent: "build" }],
  });
});

test("state decoding keeps keys it does not know, and v3 fields it can read", () => {
  const usage = { tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0.01, steps: 1, cacheHitRatio: null };
  const { jobs } = decodeWorkspaceState({
    jobs: [{ id: "task-1", title: "T", usage, inbox: "bad", worktree: { path: "/w", branch: "opencode/task-1", base: "abc" }, newKey: { a: 1 } }],
  });
  assert.deepEqual(jobs, [{ id: "task-1", title: "T", usage, worktree: { path: "/w", branch: "opencode/task-1", base: "abc" }, newKey: { a: 1 } }]);
});

test("state decoding keeps the extra keys of filesChanged and accepts it without stat", () => {
  const filesChanged = { files: ["a.ts"], lines: { "a.ts": { added: 1, removed: 0 } }, source: "worktree" };
  const { jobs } = decodeWorkspaceState({ jobs: [{ id: "task-1", filesChanged }] });
  assert.deepEqual(jobs, [{ id: "task-1", filesChanged }]);
});

test("state decoding keeps the routing of a job when its escalation or chain does not decode", () => {
  const { jobs } = decodeWorkspaceState({
    jobs: [
      { id: "task-1", routing: { profile: "fast", from: "task-0", root: "task-0", escalation: { to: 5 }, chain: { attempts: "two" } } },
      { id: "task-2", routing: { profile: "fast", escalation: "bad", chain: { attempts: 2 } } },
      { id: "task-3", routing: { escalation: { reason: "No stronger profile.", extra: true } } },
    ],
  });
  assert.deepEqual(jobs, [
    { id: "task-1", routing: { profile: "fast", from: "task-0", root: "task-0" } },
    { id: "task-2", routing: { profile: "fast", chain: { attempts: 2 } } },
    { id: "task-3", routing: { escalation: { reason: "No stronger profile.", extra: true } } },
  ]);
});

test("a stored usage total is read leniently, so a partial one still adds up", () => {
  const stored = usageOrNull({ tokens: { input: 10, cacheRead: 30 }, costUSD: 0.5, cacheSavingsUSD: 0.2 });
  assert.deepEqual(stored, {
    tokens: { input: 10, output: 0, reasoning: 0, cacheRead: 30, cacheWrite: 0 }, costUSD: 0.5, steps: 0, cacheHitRatio: null, cacheSavingsUSD: 0.2,
  });
  const session = usageOrNull({ tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0.25, steps: 1, cacheHitRatio: 0 });
  const total = addUsage(stored, session);
  assert.equal(total?.costUSD, 0.75);
  assert.equal(total?.tokens.input, 20);
  assert.equal(total?.cacheHitRatio, 0.6);
  assert.equal(usageOrNull("not usage"), null);
  assert.equal(usageOrNull(null), null);
});

test("the breadcrumb of a running job shows its tool or text with the age, and nothing without activity", () => {
  assert.equal(breadcrumbOf({ kind: "tool", tool: "bash", command: "npm test", ageSec: 4 }), "running \u2014 bash: npm test (4s ago)");
  assert.equal(breadcrumbOf({ kind: "tool", tool: "read", command: "", ageSec: null }), "running \u2014 read");
  assert.equal(breadcrumbOf({ kind: "text", text: "thinking", ageSec: 12 }), 'running \u2014 "thinking" (12s ago)');
  assert.equal(breadcrumbOf({ kind: "text", text: "thinking", ageSec: null }), 'running \u2014 "thinking"');
  assert.equal(breadcrumbOf({ kind: "none", ageSec: 3 }), undefined);
  assert.equal(breadcrumbOf({ kind: "none", ageSec: null }), undefined);
});
