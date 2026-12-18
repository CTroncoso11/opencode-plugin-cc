import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Duration, Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { assertApprovablePlan, reserveForBuilder, reservePlanApproval } from "../../plugins/opencode/src/core/approval.ts";
import { decodeWorkspaceState } from "../../plugins/opencode/src/core/domain/job.ts";
import type { CompanionFailure } from "../../plugins/opencode/src/core/errors.ts";
import { StateStore } from "../../plugins/opencode/src/core/services/StateStore.ts";
import type { JobData, StateData } from "../../plugins/opencode/src/lib/state.ts";
import { field } from "../support.ts";
import { WORKSPACE } from "./fakes.ts";

const T0 = Date.parse("2026-05-04T08:00:00.000Z");
const notInTests = (what: string) => Effect.die(`${what} is not available in this test`);

/** A StateStore over one workspace's jobs in memory; `modify` keeps what it writes. */
function memoryStore(initial: ReadonlyArray<JobData>) {
  let state: StateData = { jobs: initial.map((job) => ({ ...job })) };
  const layer = Layer.succeed(StateStore, {
    load: () => Effect.sync(() => decodeWorkspaceState(state)),
    findJob: () => notInTests("findJob"),
    read: () => Effect.sync(() => structuredClone(state)),
    readQueue: () => notInTests("readQueue"),
    listWorkspaces: notInTests("listWorkspaces"),
    workspacesWith: () => notInTests("workspacesWith"),
    setReviewGate: () => notInTests("setReviewGate"),
    jobLogPath: () => notInTests("jobLogPath"),
    stateRoot: () => notInTests("stateRoot"),
    readLogTail: () => notInTests("readLogTail"),
    modify: <A>(_workspace: string, f: (current: StateData) => readonly [A, StateData | null]) => Effect.sync(() => {
      const [result, next] = f(structuredClone(state));
      if (next) state = next;
      return result;
    }),
    upsertJob: () => notInTests("upsertJob"),
  });
  return { layer, jobs: () => state.jobs ?? [] };
}

const plan: JobData = {
  id: "task-plan1", type: "task", status: "completed", opencodeSessionId: "ses_plan", planApproval: { status: "pending", approvedBy: null },
};

const failureOf = async (effect: Effect.Effect<void, CompanionFailure, StateStore>, layer: Layer.Layer<StateStore>): Promise<string | null> => {
  const exit = await Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer))));
  return Exit.isFailure(exit) ? String(exit.cause) : null;
};

test("a pending plan with its session idle can be approved", async () => {
  const { layer } = memoryStore([plan]);
  assert.equal(await failureOf(assertApprovablePlan(plan, WORKSPACE), layer), null);
});

test("a job that is not a plan, a running plan and a busy session are refused", async () => {
  const { layer } = memoryStore([plan, { id: "task-busy", type: "task", status: "running", resumeSessionId: "ses_plan" }]);
  assert.match(await failureOf(assertApprovablePlan({ id: "task-x", type: "task", status: "completed" }, WORKSPACE), layer) ?? "", /not a --plan-first task/);
  assert.match(await failureOf(assertApprovablePlan({ ...plan, status: "running" }, WORKSPACE), layer) ?? "", /still running; wait for its plan/);
  assert.match(await failureOf(assertApprovablePlan(plan, WORKSPACE), layer) ?? "", /Job task-busy is running in the plan's OpenCode session/);
});

test("a reservation records the builder and the time on the clock, and a second one is refused", async () => {
  const { layer, jobs } = memoryStore([plan]);
  await Effect.runPromise(Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    yield* reservePlanApproval(WORKSPACE, plan.id, "task-build1");
  }).pipe(Effect.provide(Layer.mergeAll(layer, TestClock.layer()))));
  assert.deepEqual(jobs()[0]?.["planApproval"], { status: "approved", approvedBy: "task-build1", approvedAt: new Date(T0).toISOString() });
  assert.match(await failureOf(reservePlanApproval(WORKSPACE, plan.id, "task-build2"), layer) ?? "", /already approved; job task-build1 builds it/);
});

test("a plan whose build failed can be approved again", async () => {
  const approved = { ...plan, planApproval: { status: "approved", approvedBy: "task-build1" } };
  const { layer, jobs } = memoryStore([approved, { id: "task-build1", type: "task", status: "failed" }]);
  assert.equal(await failureOf(reservePlanApproval(WORKSPACE, plan.id, "task-build2"), layer), null);
  assert.equal(field(jobs()[0], "planApproval", "approvedBy"), "task-build2");
});

test("a reservation for a job that is gone is refused", async () => {
  const { layer } = memoryStore([]);
  assert.match(await failureOf(reservePlanApproval(WORKSPACE, "task-gone", "task-build1"), layer) ?? "", /Job task-gone is not a --plan-first task/);
});

test("an interruption after the reservation still writes the builder's record", async () => {
  const { layer, jobs } = memoryStore([plan]);
  const recorded: string[] = [];
  await Effect.runPromise(Effect.gen(function* () {
    const reserved = yield* Deferred.make<void>();
    const record = Deferred.succeed(reserved, undefined).pipe(
      Effect.andThen(Effect.sleep(Duration.millis(20))),
      Effect.andThen(Effect.sync(() => void recorded.push("task-build1"))),
    );
    const fiber = yield* Effect.forkChild(reserveForBuilder(WORKSPACE, plan.id, "task-build1", record));
    yield* Deferred.await(reserved);
    yield* Fiber.interrupt(fiber);
  }).pipe(Effect.provide(layer)));
  assert.equal(field(jobs()[0], "planApproval", "approvedBy"), "task-build1");
  assert.deepEqual(recorded, ["task-build1"]);
});
