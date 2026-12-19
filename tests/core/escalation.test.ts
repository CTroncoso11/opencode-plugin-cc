import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Deferred, Effect, Exit, Fiber, Layer, Cause } from "effect";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { useDataDir } from "../support.ts";
import { serveV2 } from "../v2-fixture.mjs";
import { makeWorld, type World } from "./fakes.ts";
import { escalationAttempts } from "../../plugins/opencode/src/lib/attempts.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../plugins/opencode/src/lib/config.ts";
import { findJob } from "../../plugins/opencode/src/lib/job-control.ts";
import { recordField } from "../../plugins/opencode/src/lib/json.ts";
import { upsertJob } from "../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../plugins/opencode/src/lib/tracked-jobs.ts";
import { OpenCodeError } from "../../plugins/opencode/src/core/errors.ts";
import { escalateJob, runRoutedTask } from "../../plugins/opencode/src/core/model-routing.ts";
import { SettingsLive } from "../../plugins/opencode/src/core/services/Settings.ts";
import { StateStore, StateStoreWithLock } from "../../plugins/opencode/src/core/services/StateStore.ts";

const REQUEST = { taskText: "Fix it", agentName: "build", isWrite: true, resumeSessionId: null, model: "vendor/cheap", profile: "cheap", flags: { escalate: true } };
const answered = () => Effect.succeed({ id: "m" } as never);

async function setup(t: TestContext, world: World = {}) {
  useDataDir(t, createTmpDir("opencode-escalation"));
  const workspace = createTmpDir("opencode-escalation-ws");
  t.after(() => cleanupTmpDir(workspace));
  setConfigValue(GLOBAL_SCOPE, "profiles.cheap", "vendor/cheap");
  setConfigValue(GLOBAL_SCOPE, "profiles.smart", "vendor/smart");
  setConfigValue(GLOBAL_SCOPE, "escalate", ["cheap", "smart"]);
  const server = await serveV2(t);
  const job = createJobRecord(workspace, "task", { request: REQUEST, model: "vendor/cheap" });
  upsertJob(workspace, { id: job.id, routing: { profile: "cheap", source: "--model", root: job.id } });
  const { layer, recorder } = makeWorld({ client: { ...server.client, serverInfo: { url: server.baseUrl } }, ...world });
  return { workspace, job, recorder, layer: Layer.mergeAll(layer, StateStoreWithLock, SettingsLive) };
}

test("a failed run is retried with the next profile and the chain is recorded on the last attempt", async (t) => {
  let prompts = 0;
  const { workspace, job, layer } = await setup(t, {
    prompt: () => (++prompts === 1 ? Effect.fail(new OpenCodeError({ message: "model overloaded" })) : answered()),
  });

  const result = await Effect.runPromise(runRoutedTask(workspace, job.id, REQUEST).pipe(Effect.provide(layer)));

  const attempts = escalationAttempts(workspace, findJob(workspace, job.id));
  assert.equal(attempts.length, 2);
  assert.deepEqual([result.ok, result.jobId], [true, attempts[1]?.id]);
  assert.equal(recordField(recordField(attempts[1], "routing"), "chain")?.["attempts"], 2);
  assert.equal(recordField(recordField(attempts[0], "routing"), "escalation")?.["to"], attempts[1]?.id);
});

test("an interrupted run is not retried, and its chain is still recorded", async (t) => {
  const started = Deferred.makeUnsafe<void>();
  const { workspace, job, layer } = await setup(t, {
    prompt: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
  });

  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runRoutedTask(workspace, job.id, REQUEST));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(layer)));

  assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
  assert.equal(escalationAttempts(workspace, findJob(workspace, job.id)).length, 1);
  assert.deepEqual(recordField(recordField(findJob(workspace, job.id), "routing"), "chain")?.["attempts"], 1);
  assert.equal(recordField(recordField(findJob(workspace, job.id), "routing"), "escalation"), undefined);
});

test("a cancel while an attempt runs starts no new attempt", async (t) => {
  const cancel: { run: () => void } = { run: () => undefined };
  const { workspace, job, layer } = await setup(t, {
    prompt: () => Effect.sync(() => cancel.run()).pipe(Effect.andThen(Effect.fail(new OpenCodeError({ message: "stopped" })))),
  });
  cancel.run = () => upsertJob(workspace, { id: job.id, status: "cancelled" });

  const result = await Effect.runPromise(runRoutedTask(workspace, job.id, REQUEST).pipe(Effect.provide(layer)));

  assert.equal(result.ok, false);
  assert.equal(result.jobId, job.id);
  assert.equal(escalationAttempts(workspace, findJob(workspace, job.id)).length, 1);
});

test("the retry and the failed job's pointer to it are one state write", async (t) => {
  const { workspace, job, layer } = await setup(t);
  upsertJob(workspace, { id: job.id, status: "failed", opencodeSessionId: "ses_1" });
  const writes: number[] = [];
  const counted = Layer.effect(StateStore, Effect.gen(function* () {
    const store = yield* StateStore;
    return { ...store, modify: <A>(...args: Parameters<typeof store.modify<A>>) => Effect.sync(() => void writes.push(1)).pipe(Effect.andThen(store.modify(...args))) };
  })).pipe(Layer.provide(layer));

  const next = await Effect.runPromise(escalateJob(workspace, job.id, REQUEST, []).pipe(Effect.provide(Layer.mergeAll(counted, SettingsLive))));

  assert.ok(next);
  assert.equal(writes.length, 1);
  assert.equal(findJob(workspace, next.jobId)?.parentJobId, job.id);
  assert.equal(recordField(recordField(findJob(workspace, job.id), "routing"), "escalation")?.["to"], next.jobId);
});
