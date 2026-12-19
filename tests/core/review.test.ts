import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { createGitRepo, createTmpDir } from "../helpers.mjs";
import { field, storedJobs, useDataDir, verdictText } from "../support.ts";
import { serveV2 } from "../v2-fixture.mjs";
import { makeWorld, type World } from "./fakes.ts";
import { review } from "../../plugins/opencode/src/core/commands/review.ts";
import { OpenCodeError } from "../../plugins/opencode/src/core/errors.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../plugins/opencode/src/lib/config.ts";
import { EXIT } from "../../plugins/opencode/src/lib/errors.ts";
import { emptyUsage } from "../../plugins/opencode/src/lib/usage.ts";
import { ProcessLive } from "../../plugins/opencode/src/core/services/Process.ts";
import { StateStoreWithLock } from "../../plugins/opencode/src/core/services/StateStore.ts";

const SERVER_ENV = ["OPENCODE_SERVER_URL", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME", "OPENCODE_SETTLE_TIMEOUT_MS"] as const;

/** Point the companion at a fake server for one test. */
function useServer(t: TestContext, baseUrl: string): void {
  const saved = SERVER_ENV.map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, {
    OPENCODE_SERVER_URL: baseUrl, OPENCODE_SERVER_PASSWORD: "fixture", OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SETTLE_TIMEOUT_MS: "100",
  });
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** A git repository, a fake server for the client, and test Layers with the real state store. */
async function setup(t: TestContext, world: World = {}) {
  useDataDir(t, createTmpDir("opencode-core-review"));
  const repo = await createGitRepo(t, { branch: "main", files: { "app.js": "export const one = 1;\n" } });
  const server = await serveV2(t);
  useServer(t, server.baseUrl);
  const { layer, recorder } = makeWorld(world);
  return { repo, layer, recorder };
}

/** The fixture server's final answer, for fake OpenCode calls that succeed. */
async function finalAnswer(t: TestContext) {
  const server = await serveV2(t, { text: verdictText("approve") });
  const answer = (await server.client.readSessionResult(server.sessionID)).message;
  assert.ok(answer);
  return answer;
}

const runReview = (argv: ReadonlyArray<string>) => review(argv).pipe(Effect.provide(StateStoreWithLock), Effect.provide(ProcessLive));

test("review reports a clean tree without creating an OpenCode session", async (t) => {
  const { repo, layer, recorder } = await setup(t);
  const code = await Effect.runPromise(runReview(["--cwd", repo]).pipe(Effect.provide(layer)));
  assert.equal(code, 0);
  const [job] = storedJobs(repo);
  assert.equal(job?.["status"], "completed");
  assert.equal(field(job, "review", "empty"), true);
  assert.deepEqual(recorder.sessions, []);
  assert.deepEqual(recorder.audited, [job?.id]);
});

test("interrupting a review interrupts its OpenCode prompt, fails the job and audits it", async (t) => {
  const started = Deferred.makeUnsafe<void>();
  const state = { interrupted: false };
  const prompt = () => Deferred.succeed(started, undefined).pipe(
    Effect.andThen(Effect.never),
    Effect.onInterrupt(() => Effect.sync(() => {
      state.interrupted = true;
    })),
  );
  const { repo, layer, recorder } = await setup(t, { prompt });
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");

  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runReview(["--cwd", repo, "--no-cache"]));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(layer)));

  assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
  assert.equal(state.interrupted, true);
  assert.equal(recorder.prompts.length, 1);
  assert.match(recorder.prompts[0]?.text ?? "", /tagged `verdict`/);
  const [job] = storedJobs(repo);
  assert.equal(job?.["status"], "failed");
  assert.equal(job?.["opencodeSessionId"], "session-1");
  assert.deepEqual(field(job, "review", "cache"), { hit: false, bypassed: true });
  assert.deepEqual(recorder.audited, [job?.id]);
});

test("a defect in the adversarial review keeps the first review and stores the error", async (t) => {
  const answer = await finalAnswer(t);
  const { repo, layer } = await setup(t, {
    prompt: (sessionId) => (sessionId === "session-1" ? Effect.succeed(answer) : Effect.die(new Error("adversarial template missing"))),
  });
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");

  const code = await Effect.runPromise(runReview(["--cwd", repo, "--no-cache", "--adversarial"]).pipe(Effect.provide(layer)));

  assert.equal(code, 0);
  const [job] = storedJobs(repo);
  assert.equal(job?.["status"], "completed");
  assert.equal(field(job, "review", "adversarial", "error"), "adversarial template missing");
});

test("a defect in the review body fails the job and still prints its report", async (t) => {
  const { repo, layer } = await setup(t, { prompt: () => Effect.die(new Error("review exploded")) });
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");

  const code = await Effect.runPromise(runReview(["--cwd", repo, "--no-cache"]).pipe(Effect.provide(layer)));

  assert.equal(code, 1);
  const [job] = storedJobs(repo);
  assert.equal(job?.["status"], "failed");
  assert.equal(job?.["errorMessage"], "review exploded");
});

test("a review that crosses its per-job budget mid-run is aborted, exits 6 and keeps its spend", async (t) => {
  const started = Deferred.makeUnsafe<void>();
  const prompt = () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
  const spent = { ...emptyUsage(), costUSD: 0.9, steps: 2 };
  const { repo, layer, recorder } = await setup(t, {
    prompt, usages: [emptyUsage(), spent], partialOutput: "- a finding so far",
  });
  setConfigValue(GLOBAL_SCOPE, "budgets.perJobUSD", 0.5);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");

  const code = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runReview(["--cwd", repo, "--no-cache"]));
    yield* Deferred.await(started);
    for (let step = 0; step < 6 && fiber.pollUnsafe() === undefined; step++) yield* TestClock.adjust("10 seconds");
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide([layer, TestClock.layer()])));

  assert.equal(code, EXIT.BUDGET);
  const [job] = storedJobs(repo);
  assert.equal(job?.["status"], "failed");
  assert.match(String(job?.["stopReason"]), /^budget: job cost \$0\.90 passed the limit of \$0\.50/);
  assert.deepEqual(recorder.aborted, ["session-1"]);
  assert.deepEqual(recorder.audited, [job?.id]);
});

test("the adversarial pass is held to the budget the first review left", async (t) => {
  const answer = await finalAnswer(t);
  const used = (costUSD: number) => ({ ...emptyUsage(), costUSD, steps: 1 });
  const challenging = Deferred.makeUnsafe<void>();
  const { repo, layer, recorder } = await setup(t, {
    prompt: (sessionId) => (sessionId === "session-1" ? Effect.succeed(answer) : Deferred.succeed(challenging, undefined).pipe(Effect.andThen(Effect.never))),
    usages: [used(0.3), used(0.5)],
    partialOutput: "a challenge so far",
  });
  setConfigValue(GLOBAL_SCOPE, "budgets.perJobUSD", 0.5);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");

  const code = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runReview(["--cwd", repo, "--no-cache", "--adversarial"]));
    yield* Effect.raceFirst(Deferred.await(challenging), Fiber.await(fiber));
    for (let step = 0; step < 400 && fiber.pollUnsafe() === undefined; step++) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
      yield* TestClock.adjust("10 seconds");
    }
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide([layer, TestClock.layer()])));

  assert.equal(code, 0);
  const [job] = storedJobs(repo);
  assert.equal(job?.["status"], "completed");
  assert.match(String(field(job, "review", "adversarial", "error")), /^budget: job cost \$0\.50 passed the limit of \$0\.20/);
  assert.deepEqual(recorder.aborted, ["session-2"]);
});

const PLAIN = "One bug at app.js:3, no verdict block.";

test("a review keeps its text when the verdict follow-up fails, and asks nothing once its budget is used up", async (t) => {
  const server = await serveV2(t, { text: PLAIN });
  const answer = (await server.client.readSessionResult(server.sessionID)).message;
  assert.ok(answer);
  const { repo, layer, recorder } = await setup(t, {
    prompt: (_sessionId, text) => (text.includes("did not end with a valid verdict") ? Effect.fail(new OpenCodeError({ message: "gone" })) : Effect.succeed(answer)),
    usages: [{ ...emptyUsage(), costUSD: 0.9, steps: 2 }],
  });
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  assert.equal(await Effect.runPromise(runReview(["--cwd", repo, "--no-cache"]).pipe(Effect.provide(layer))), 0);
  assert.equal(recorder.prompts.length, 2);
  assert.match(String(field(storedJobs(repo)[0], "verdict", "warning")), /gave no valid verdict/);

  setConfigValue(GLOBAL_SCOPE, "budgets.perJobUSD", 0.5);
  await Effect.runPromise(runReview(["--cwd", repo, "--no-cache"]).pipe(Effect.provide(layer)));
  assert.equal(recorder.prompts.length, 3, "no follow-up over the budget");
  assert.equal(storedJobs(repo)[1]?.["status"], "completed");
});

test("a review skips a fallback model the server does not know", async (t) => {
  const answer = await finalAnswer(t);
  const { repo, layer, recorder } = await setup(t, {
    prompt: () => Effect.suspend(() => (recorder.prompts.length === 1 ? Effect.fail(new OpenCodeError({ message: "overloaded" })) : Effect.succeed(answer))),
  });
  setConfigValue(GLOBAL_SCOPE, "routing.fallback", ["vendor/gone", "vendor/requested"]);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  assert.equal(await Effect.runPromise(runReview(["--cwd", repo]).pipe(Effect.provide(layer))), 0);
  assert.deepEqual(recorder.prompts.map((prompt) => prompt.model), [undefined, "vendor/requested"]);
  assert.equal(field(storedJobs(repo)[0], "routing", "tier"), "fallback");
});
