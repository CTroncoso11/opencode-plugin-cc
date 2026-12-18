import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Cause, Effect, Exit, Layer } from "effect";
import {
  attempt, attemptPromise, BudgetExceededError, CommandFailedError, commandFailed, defectsAsFailures, exitCodeOf, fromLegacy, GitError,
  JobRunningError, JobWaitingError, legacyErrorOf, legacyErrorOfFailure, LockTimeoutError, NotFoundError, OpenCodeError, outcomeOf,
  CapabilityMissingError, PermissionNeededError, SizeExceededError, StateError, TimeoutExceededError, UsageError, VerifyFailedError, WorktreeConflictError,
  gitError, stateError, type CompanionFailure,
} from "../../../plugins/opencode/src/core/errors.ts";
import { runCommand } from "../../../plugins/opencode/src/core/runtime.ts";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { captureConsole, withEnv } from "./harness.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/signalled-command.ts", import.meta.url));
const NODE_FLAGS = process.versions.bun ? [] : ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];

const failures: ReadonlyArray<readonly [CompanionFailure, number]> = [
  [new UsageError({ message: "u" }), EXIT.USAGE],
  [new NotFoundError({ message: "n" }), EXIT.NOT_FOUND],
  [new JobRunningError({ message: "r" }), EXIT.RUNNING],
  [new JobWaitingError({ message: "w" }), EXIT.WAITING],
  [new CommandFailedError({ message: "c" }), EXIT.FAILED],
  [new OpenCodeError({ message: "o" }), EXIT.FAILED],
  [new StateError({ message: "s" }), EXIT.FAILED],
  [new GitError({ message: "g" }), EXIT.FAILED],
  [new LockTimeoutError({ message: "l", path: "/p" }), EXIT.FAILED],
  [new BudgetExceededError({ message: "b" }), EXIT.BUDGET],
  [new SizeExceededError({ message: "z" }), EXIT.FAILED],
  [new TimeoutExceededError({ message: "t" }), EXIT.FAILED],
  [new WorktreeConflictError({ message: "x", conflicts: ["a"] }), EXIT.FAILED],
  [new VerifyFailedError({ message: "v", output: "" }), EXIT.FAILED],
  [new PermissionNeededError({ message: "p" }), EXIT.FAILED],
  [new CapabilityMissingError({ message: "c", capability: "x", minVersion: "2.0.0" }), EXIT.FAILED],
];

test("every failure maps to its exit code", () => {
  for (const [failure, code] of failures) assert.equal(exitCodeOf(failure), code, failure._tag);
});

test("errors of the promise-based modules map to failures by exit code", () => {
  assert.ok(fromLegacy(new CompanionError("u", EXIT.USAGE)) instanceof UsageError);
  assert.ok(fromLegacy(new CompanionError("n", EXIT.NOT_FOUND)) instanceof NotFoundError);
  assert.ok(fromLegacy(new CompanionError("r", EXIT.RUNNING)) instanceof JobRunningError);
  assert.ok(fromLegacy(new CompanionError("w", EXIT.WAITING)) instanceof JobWaitingError);
  assert.ok(fromLegacy(new CompanionError("b", EXIT.BUDGET)) instanceof BudgetExceededError);
  const failed = fromLegacy(new CompanionError("f", EXIT.FAILED));
  assert.ok(failed instanceof CommandFailedError && failed.message === "f");
  const plain = fromLegacy("not an error");
  assert.ok(plain instanceof CommandFailedError && plain.message === "not an error" && plain.cause === "not an error");
  assert.ok(fromLegacy(new Error("plain")) instanceof CommandFailedError);
});

test("failures built from a cause keep its message and the cause", () => {
  const cause = new Error("disk");
  assert.equal(commandFailed(cause).cause, cause);
  assert.equal(stateError(cause).message, "disk");
  assert.ok(stateError(cause) instanceof StateError);
  assert.ok(gitError("text") instanceof GitError);
});

test("a failure turns back into the error a promise caller expects", () => {
  const original = new RangeError("kept");
  assert.equal(legacyErrorOfFailure(commandFailed(original)), original);
  const mapped = legacyErrorOfFailure(new NotFoundError({ message: "gone" }));
  assert.ok(mapped instanceof CompanionError && mapped.exitCode === EXIT.NOT_FOUND && mapped.message === "gone");
  const noError = legacyErrorOfFailure(commandFailed("text"));
  assert.ok(noError instanceof CompanionError && noError.exitCode === EXIT.FAILED);
});

test("a cause turns into an error: typed failure, interruption or defect", async () => {
  const causeOf = async (effect: Effect.Effect<never, CompanionFailure>): Promise<Cause.Cause<CompanionFailure>> => {
    const exit = await Effect.runPromiseExit(effect);
    assert.ok(Exit.isFailure(exit));
    return exit.cause;
  };
  const typed = legacyErrorOf(await causeOf(Effect.fail(new UsageError({ message: "bad" }))));
  assert.ok(typed instanceof CompanionError && typed.exitCode === EXIT.USAGE);
  const interrupted = legacyErrorOf(await causeOf(Effect.interrupt));
  assert.ok(interrupted instanceof CompanionError && interrupted.message === "interrupted");
  assert.equal(legacyErrorOf(await causeOf(Effect.interrupt), "custom").message, "custom");
  const defectError = new TypeError("defect");
  assert.equal(legacyErrorOf(await causeOf(Effect.die(defectError))), defectError);
  assert.equal(legacyErrorOf(await causeOf(Effect.die("text defect"))).message, "text defect");
});

test("the outcome of a program is its exit code or one line for stderr", async () => {
  const outcome = async (effect: Effect.Effect<0 | 1 | 2 | 3 | 4 | 5, CompanionFailure>) => outcomeOf(await Effect.runPromiseExit(effect));
  assert.deepEqual(await outcome(Effect.succeed(EXIT.WAITING)), { exitCode: EXIT.WAITING });
  assert.deepEqual(await outcome(Effect.fail(new NotFoundError({ message: "line1\nline2" }))), { exitCode: EXIT.NOT_FOUND, message: "line1 line2" });
  assert.deepEqual(await outcome(Effect.interrupt), { exitCode: EXIT.FAILED, message: "interrupted" });
  assert.deepEqual(await outcome(Effect.die(new Error("boom\n  here"))), { exitCode: EXIT.FAILED, message: "boom here" });
});

test("attempt helpers turn throws and rejections into failures, and defects into failures", async () => {
  const sync = await Effect.runPromiseExit(attempt(() => {
    throw new Error("sync");
  }));
  assert.ok(Exit.isFailure(sync) && /sync/.test(String(sync.cause)));
  assert.equal(await Effect.runPromise(attempt(() => 7)), 7);
  const rejected = await Effect.runPromiseExit(attemptPromise(() => Promise.reject(new Error("async"))));
  assert.ok(Exit.isFailure(rejected));
  assert.equal(await Effect.runPromise(attemptPromise(() => Promise.resolve("ok"))), "ok");
  const defect = await Effect.runPromiseExit(defectsAsFailures(Effect.die(new Error("died"))));
  assert.ok(Exit.isFailure(defect) && Cause.findErrorOption(defect.cause)._tag === "Some");
  assert.equal(await Effect.runPromise(defectsAsFailures(Effect.succeed(1))), 1);
});

test("runCommand settles with the program's exit code and prints a failure on stderr", async (t) => {
  withEnv(t, { OPENCODE_COMPANION_LOG_LEVEL: "bogus" });
  assert.equal(await runCommand("demo", Effect.succeed(EXIT.OK), Layer.empty), EXIT.OK);
  const failed = await captureConsole(() => runCommand("demo", Effect.fail(new UsageError({ message: "bad flag" })), Layer.empty));
  assert.equal(failed.value, EXIT.USAGE);
  assert.deepEqual(failed.err, ["opencode-companion demo: bad flag"]);
  const defect = await captureConsole(() => runCommand("demo", Effect.die(new Error("crash")), Layer.empty));
  assert.equal(defect.value, EXIT.FAILED);
  assert.deepEqual(defect.err, ["opencode-companion demo: crash"]);
  const listeners = process.listenerCount("SIGINT");
  await runCommand("demo", Effect.succeed(EXIT.OK), Layer.empty);
  assert.equal(process.listenerCount("SIGINT"), listeners, "signal listeners are removed when the program ends");
});

test("the log level can be set through the environment", async (t) => {
  withEnv(t, { OPENCODE_COMPANION_LOG_LEVEL: "DEBUG" });
  const out = await captureConsole(() => runCommand("demo", Effect.succeed(EXIT.OK), Layer.empty));
  assert.equal(out.value, EXIT.OK);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} interrupts the program, runs finalizers and ends the process by the signal`, () => {
    const child = spawnSync(process.execPath, [...NODE_FLAGS, FIXTURE, signal], { encoding: "utf8", timeout: 30_000 });
    assert.equal(child.error, undefined);
    assert.equal(child.stdout, `released after ${signal}\n`);
    assert.doesNotMatch(child.stderr, /interrupted/);
    if (process.platform === "win32") assert.notEqual(child.status, 0);
    else assert.equal(child.signal, signal);
  });
}
