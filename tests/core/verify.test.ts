import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Fiber } from "effect";
import { verifyLoop, type VerifySteps } from "../../plugins/opencode/src/core/verify.ts";
import type { VerifyRun } from "../../plugins/opencode/src/core/domain/verify.ts";

const PASS: VerifyRun = { passed: true, exitCode: 0, timedOut: false, output: "ok" };
const FAIL: VerifyRun = { passed: false, exitCode: 2, timedOut: false, output: "broken" };

interface Script {
  readonly retries: number;
  readonly runs: ReadonlyArray<VerifyRun>;
  readonly fix?: () => Promise<void>;
}

/** A verify loop over scripted runs; `events` records what the loop did, in order. */
function scripted({ retries, runs, fix = () => Promise.resolve() }: Script) {
  const events: string[] = [];
  let next = 0;
  const steps: VerifySteps = {
    cmd: "npm test",
    retries,
    run: () => Promise.resolve(runs[Math.min(next++, runs.length - 1)] ?? FAIL),
    starting: (attempt) => void events.push(`start ${attempt}`),
    finished: (attempt, run) => void events.push(`${run.passed ? "pass" : "fail"} ${attempt}`),
    fix: (run, attempt) => {
      events.push(`fix ${attempt}: ${run.output}`);
      return fix();
    },
  };
  return { steps, events };
}

test("a passing first run needs no fix-up turn", async () => {
  const { steps, events } = scripted({ retries: 2, runs: [PASS] });
  assert.deepEqual(await Effect.runPromise(verifyLoop(steps)), { failure: null, interrupted: false, retried: false });
  assert.deepEqual(events, ["start 1", "pass 1"]);
});

test("a failed run is sent back before the next run, until it passes", async () => {
  const { steps, events } = scripted({ retries: 3, runs: [FAIL, FAIL, PASS] });
  assert.deepEqual(await Effect.runPromise(verifyLoop(steps)), { failure: null, interrupted: false, retried: true });
  assert.deepEqual(events, ["start 1", "fail 1", "fix 1: broken", "start 2", "fail 2", "fix 2: broken", "start 3", "pass 3"]);
});

test("the job fails once the retries are spent, and the last failure is not sent back", async () => {
  const { steps, events } = scripted({ retries: 1, runs: [FAIL] });
  const outcome = await Effect.runPromise(verifyLoop(steps));
  assert.equal(outcome.failure?.message, "Verify failed after 2 attempt(s): `npm test` exited with code 2.");
  assert.deepEqual([outcome.retried, outcome.interrupted], [true, false]);
  assert.deepEqual(events, ["start 1", "fail 1", "fix 1: broken", "start 2", "fail 2"]);
});

test("without retries a failed run fails at once", async () => {
  const { steps, events } = scripted({ retries: 0, runs: [{ ...FAIL, exitCode: null, timedOut: true }] });
  const outcome = await Effect.runPromise(verifyLoop(steps));
  assert.equal(outcome.failure?.message, "Verify failed after 1 attempt(s): `npm test` timed out.");
  assert.deepEqual(events, ["start 1", "fail 1"]);
});

test("a fix-up turn that fails stops the loop with its own error", async () => {
  const error = new Error("permission needed");
  const { steps, events } = scripted({ retries: 3, runs: [FAIL], fix: () => Promise.reject(error) });
  const outcome = await Effect.runPromise(verifyLoop(steps));
  assert.equal(outcome.failure, error);
  assert.deepEqual([outcome.retried, outcome.interrupted], [true, true]);
  assert.deepEqual(events, ["start 1", "fail 1", "fix 1: broken"]);
});

test("interrupting the loop aborts the running command and waits for it", async () => {
  let aborted = false;
  const started = Promise.withResolvers<void>();
  const steps: VerifySteps = {
    cmd: "sleep 100",
    retries: 0,
    run: (signal) => new Promise<VerifyRun>((_resolve, reject) => {
      const kill = () => {
        aborted = true;
        reject(new Error("killed"));
      };
      if (signal.aborted) kill();
      else signal.addEventListener("abort", kill, { once: true });
    }),
    starting: () => void started.resolve(),
    finished: () => assert.fail("an interrupted run has no result"),
    fix: () => Promise.resolve(),
  };
  await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(verifyLoop(steps));
    yield* Effect.promise(() => started.promise);
    yield* Fiber.interrupt(fiber);
  }));
  assert.equal(aborted, true);
});

test("a callback that throws ends the loop like a failed step, after the fix-up turn", async () => {
  const error = new Error("state is locked");
  const { steps, events } = scripted({ retries: 1, runs: [FAIL, PASS] });
  const outcome = await Effect.runPromise(verifyLoop({
    ...steps,
    finished: (attempt, run) => {
      steps.finished(attempt, run);
      if (attempt === 2) throw error;
    },
  }));
  assert.equal(outcome.failure, error);
  assert.deepEqual([outcome.retried, outcome.interrupted], [true, true]);
  assert.deepEqual(events, ["start 1", "fail 1", "fix 1: broken", "start 2", "pass 2"]);
});

test("aborting the job signal stops the fix-up prompt and ends with the abort reason", async () => {
  const job = new AbortController();
  const reason = new Error("budget exceeded");
  let promptAborted = false;
  const { steps, events } = scripted({ retries: 2, runs: [FAIL] });
  const outcome = await Effect.runPromise(verifyLoop({
    ...steps,
    signal: job.signal,
    fix: (run, attempt, signal) => {
      steps.fix(run, attempt, signal).catch(() => undefined);
      return new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          promptAborted = true;
          reject(new Error("prompt aborted"));
        }, { once: true });
        job.abort(reason);
      });
    },
  }));
  assert.equal(outcome.failure, reason);
  assert.deepEqual([outcome.retried, outcome.interrupted, promptAborted], [true, true, true]);
  assert.deepEqual(events, ["start 1", "fail 1", "fix 1: broken"]);
});
