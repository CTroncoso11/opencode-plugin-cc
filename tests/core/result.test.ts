import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Effect, Exit, Fiber, Layer, Option } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { jsonField, useDataDir } from "../support.ts";
import { result, layer as resultLayer } from "../../plugins/opencode/src/core/commands/result.ts";
import { waitAndResult, layer as waitLayer } from "../../plugins/opencode/src/core/commands/wait-and-result.ts";
import { exitCodeOf, type CompanionFailure } from "../../plugins/opencode/src/core/errors.ts";
import { EXIT } from "../../plugins/opencode/src/lib/errors.ts";
import { createJobRecord } from "../../plugins/opencode/src/lib/tracked-jobs.ts";

function workspaceFor(t: TestContext): string {
  useDataDir(t, createTmpDir("opencode-core-result"));
  const workspace = createTmpDir("opencode-core-result-ws");
  t.after(() => cleanupTmpDir(workspace));
  return workspace;
}

const failureOf = (exit: Exit.Exit<unknown, CompanionFailure>): CompanionFailure | undefined =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined;
const failureCode = (exit: Exit.Exit<unknown, CompanionFailure>): number | undefined => {
  const failure = failureOf(exit);
  return failure && exitCodeOf(failure);
};

const realTick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));

test("wait-and-result gives up at --max-wait on the TestClock and prints the job as running", async (t) => {
  const workspace = workspaceFor(t);
  const job = createJobRecord(workspace, "task", { status: "running" });
  const out = await Effect.runPromise(Effect.gen(function* () {
    let done = false;
    const fiber = yield* Effect.forkChild(waitAndResult([job.id, "--max-wait", "2", "--cwd", workspace]).pipe(Effect.ensuring(Effect.sync(() => {
      done = true;
    }))));
    for (let step = 0; !done && step < 4_000; step++) yield* Effect.andThen(realTick, TestClock.adjust("250 millis"));
    return { code: yield* Fiber.join(fiber), stdout: (yield* TestConsole.logLines).map(String) };
  }).pipe(Effect.provide(Layer.mergeAll(waitLayer, TestConsole.layer, TestClock.layer()))));
  assert.equal(out.code, EXIT.RUNNING);
  assert.equal(jsonField(out.stdout.at(-1) ?? "", "elapsed"), 2);
  assert.equal(jsonField(out.stdout.at(-1) ?? "", "task_id"), job.id);
});

test("wait-and-result without a job ID and with a bad --max-wait is a usage error", async (t) => {
  const workspace = workspaceFor(t);
  const runExit = (argv: ReadonlyArray<string>) => Effect.runPromise(Effect.exit(waitAndResult(argv)).pipe(Effect.provide(waitLayer)));
  assert.equal(failureCode(await runExit(["--cwd", workspace])), EXIT.USAGE);
  assert.equal(failureCode(await runExit(["task-x", "--max-wait", "601", "--cwd", workspace])), EXIT.USAGE);
});

test("result of a running job fails with the running exit code and names wait-and-result", async (t) => {
  const workspace = workspaceFor(t);
  const job = createJobRecord(workspace, "task", { status: "running" });
  const exit = await Effect.runPromise(Effect.exit(result([job.id, "--cwd", workspace])).pipe(Effect.provide(resultLayer)));
  assert.equal(failureCode(exit), EXIT.RUNNING);
  assert.match(failureOf(exit)?.message ?? "", new RegExp(`still running\\. Use wait-and-result ${job.id}`));
});

test("result without a reference and without finished jobs is not found", async (t) => {
  const workspace = workspaceFor(t);
  const exit = await Effect.runPromise(Effect.exit(result(["--cwd", workspace])).pipe(Effect.provide(resultLayer)));
  assert.equal(failureCode(exit), EXIT.NOT_FOUND);
});
