import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { Cause, Exit } from "effect";
import {
  BudgetExceededError, CommandFailedError, exitCodeOf, fromLegacy, JobRunningError, JobWaitingError, legacyErrorOf,
  legacyErrorOfFailure, NotFoundError, outcomeOf, SizeExceededError, TimeoutExceededError, UsageError,
} from "../../../plugins/opencode/src/core/errors.ts";
import { abortFailure } from "../../../plugins/opencode/src/core/task-runner.ts";
import { appendAudit, auditLogPath, recordAudit } from "../../../plugins/opencode/src/lib/audit.ts";
import { asExitCode, CompanionError, errorCode, EXIT, messageOf, oneLine } from "../../../plugins/opencode/src/lib/errors.ts";
import { parseHookInput } from "../../../plugins/opencode/src/lib/hook-input.ts";
import { JobAbortError } from "../../../plugins/opencode/src/lib/job-hooks.ts";
import { gateLastOf, parseStopReviewOutput } from "../../../plugins/opencode/src/lib/review-gate.ts";
import { buildStopReviewPrompt } from "../../../plugins/opencode/src/core/stop-gate.ts";
import { dataDir, tmpWorkspace } from "./fixtures/env.ts";

describe("hook input parsing", () => {
  it("treats empty text and non-object JSON as an empty payload", () => {
    assert.deepEqual(parseHookInput("  \n"), {});
    assert.deepEqual(parseHookInput("[1]"), {});
    assert.deepEqual(parseHookInput("7"), {});
    assert.deepEqual(parseHookInput("null"), {});
  });

  it("keeps well-typed fields and passes other keys through", () => {
    const input = parseHookInput(JSON.stringify({ session_id: "s", cwd: "/w", tool_input: { a: 1 }, stop_hook_active: true, extra: 3 }));
    assert.deepEqual(input, { session_id: "s", cwd: "/w", tool_input: { a: 1 }, stop_hook_active: true, extra: 3 });
  });

  it("leaves out a known field of the wrong type", () => {
    const input = parseHookInput(JSON.stringify({ session_id: 4, cwd: null, tool_name: {}, tool_input: "x", stop_hook_active: "yes", agent_id: "a" }));
    assert.deepEqual(input, { agent_id: "a" });
  });

  it("throws on invalid JSON", () => {
    assert.throws(() => parseHookInput("{oops"));
  });
});

describe("failure mapping", () => {
  it("maps an unknown stop reason to a command failure and known ones to their tags", () => {
    assert.ok(abortFailure(new JobAbortError("something else")) instanceof CommandFailedError);
    assert.ok(abortFailure(new JobAbortError("budget: x")) instanceof BudgetExceededError);
    assert.ok(abortFailure(new JobAbortError("size: x")) instanceof SizeExceededError);
    assert.ok(abortFailure(new JobAbortError("timeout: x")) instanceof TimeoutExceededError);
  });

  it("maps a legacy error by its exit code", () => {
    assert.ok(fromLegacy(new CompanionError("u", EXIT.USAGE)) instanceof UsageError);
    assert.ok(fromLegacy(new CompanionError("n", EXIT.NOT_FOUND)) instanceof NotFoundError);
    assert.ok(fromLegacy(new CompanionError("r", EXIT.RUNNING)) instanceof JobRunningError);
    assert.ok(fromLegacy(new CompanionError("w", EXIT.WAITING)) instanceof JobWaitingError);
    assert.ok(fromLegacy(new CompanionError("f", EXIT.FAILED)) instanceof CommandFailedError);
    const plain = fromLegacy("text");
    assert.ok(plain instanceof CommandFailedError);
    assert.equal(plain.message, "text");
  });

  it("gives a promise caller the original error, else a CompanionError with the exit code", () => {
    const original = new Error("boom");
    assert.equal(legacyErrorOfFailure(new CommandFailedError({ message: "m", cause: original })), original);
    const made = legacyErrorOfFailure(new UsageError({ message: "bad" }));
    assert.ok(made instanceof CompanionError);
    assert.equal(made.exitCode, EXIT.USAGE);
  });

  it("maps a cause to an error for a promise caller", () => {
    assert.equal(legacyErrorOf(Cause.fail(new UsageError({ message: "bad" }))).message, "bad");
    assert.equal(legacyErrorOf(Cause.interrupt(1)).message, "interrupted");
    assert.equal(legacyErrorOf(Cause.interrupt(1), "stopped").message, "stopped");
    const defect = new Error("defect");
    assert.equal(legacyErrorOf(Cause.die(defect)), defect);
    assert.equal(legacyErrorOf(Cause.die("plain")).message, "plain");
  });

  it("maps a finished program to a process outcome", () => {
    assert.deepEqual(outcomeOf(Exit.succeed(EXIT.OK)), { exitCode: EXIT.OK });
    assert.deepEqual(outcomeOf(Exit.fail(new NotFoundError({ message: "a\nb" }))), { exitCode: EXIT.NOT_FOUND, message: "a b" });
    assert.deepEqual(outcomeOf(Exit.interrupt(1)), { exitCode: EXIT.FAILED, message: "interrupted" });
    assert.deepEqual(outcomeOf(Exit.die(new Error("x\ny"))), { exitCode: EXIT.FAILED, message: "x y" });
    assert.equal(exitCodeOf(new JobWaitingError({ message: "w" })), EXIT.WAITING);
  });

  it("reads exit codes, messages and system error codes defensively", () => {
    assert.equal(asExitCode(3), EXIT.USAGE);
    assert.equal(asExitCode(99), EXIT.FAILED);
    assert.equal(oneLine(undefined), "");
    assert.equal(oneLine(" a \r\n b "), "a b");
    assert.equal(messageOf(new Error("e")), "e");
    assert.equal(errorCode(Object.assign(new Error("x"), { code: "ENOENT" })), "ENOENT");
    assert.equal(errorCode({ code: 5 }), undefined);
    assert.equal(errorCode(null), undefined);
    assert.equal(errorCode("x"), undefined);
  });
});

describe("audit never throws", () => {
  it("returns false when the log cannot be written or the job is unknown", (t) => {
    dataDir(t);
    assert.equal(recordAudit("/no/such/workspace", "missing"), false);
    const workspace = tmpWorkspace(t);
    fs.mkdirSync(auditLogPath(workspace), { recursive: true });
    assert.equal(appendAudit(workspace, { type: "x" }), false);
  });
});

describe("stop gate inputs", () => {
  it("reads the reviewer's answer", () => {
    assert.equal(parseStopReviewOutput(undefined).ok, false);
    assert.equal(parseStopReviewOutput("ALLOW: fine").ok, true);
    assert.match(parseStopReviewOutput("BLOCK: broken").reason ?? "", /still need fixes before ending the session: broken$/);
    assert.match(parseStopReviewOutput("BLOCK:").reason ?? "", /BLOCK:$/);
    assert.match(parseStopReviewOutput("maybe").reason ?? "", /unexpected answer/);
  });

  it("reads a gate record only in the shape the gate writes", () => {
    assert.equal(gateLastOf({}), null);
    assert.equal(gateLastOf({ gateLast: { tree: 1 } }), null);
    assert.deepEqual(gateLastOf({ gateLast: { tree: "t", head: null, reviewed: false } }), { tree: "t", head: null, reviewed: false });
    assert.deepEqual(gateLastOf({ gateLast: { tree: "t", head: 5, reviewed: "no" } }), { tree: "t" });
  });

  it("builds the review prompt with and without the previous response", () => {
    assert.ok(buildStopReviewPrompt("  done  ").includes("Previous Claude response:\ndone"));
    assert.ok(!buildStopReviewPrompt(undefined).includes("Previous Claude response"));
  });
});
