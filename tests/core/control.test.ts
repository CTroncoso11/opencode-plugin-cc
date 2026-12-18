import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { summarize } from "../../plugins/opencode/src/core/commands/statusline.ts";
import {
  controlOf, etaMs, filesBetween, idleStall, initialControlState, longestEta, observeStep, resetStall, similarDurations, snapshotBefore,
  timeBreakdown, type ControlLimits, type ControlState, type TimelineStep,
} from "../../plugins/opencode/src/core/domain/control.ts";
import { StepEvent } from "../../plugins/opencode/src/core/domain/step-events.ts";
import { formatStatusline } from "../../plugins/opencode/src/core/commands/statusline.ts";
import { job, makeWorld, run, WORKSPACE } from "./fakes.ts";

const RUN = { jobId: "task-1", sessionId: "s1" };
const LIMITS: ControlLimits = { idleMs: 1000, repeatLimit: 2, stallSteps: 2, checkpointEvery: 2 };
const TOKENS = { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 0 };

const fold = (events: ReadonlyArray<StepEvent>, writes = true, limits = LIMITS) => {
  let state: ControlState = initialControlState(0);
  const seen = events.map((event) => {
    const observed = observeStep(state, event, limits, writes);
    state = observed.state;
    return observed;
  });
  return { state, seen };
};

const ended = (step: number, finish = "tool-calls") =>
  StepEvent.StepEnded({ ...RUN, step, at: step * 100 + 50, durationMs: 50, finish, tokens: TOKENS, costUSD: 0.5 });

test("steps end with a timeline entry, a checkpoint every N steps but not after the final step", () => {
  const { seen, state } = fold([
    StepEvent.StepStarted({ ...RUN, step: 1, at: 100, model: "p/m" }),
    StepEvent.ToolEnded({ ...RUN, step: 1, at: 120, callId: "c", tool: "edit", ok: true, durationMs: 20 }),
    ended(1),
    StepEvent.FilesChanged({ ...RUN, step: 1, at: 150, files: ["a.ts"] }),
    StepEvent.StepStarted({ ...RUN, step: 2, at: 200, model: "p/m" }),
    ended(2),
    StepEvent.StepStarted({ ...RUN, step: 4, at: 400, model: "p/m" }),
    ended(4, "stop"),
  ]);
  assert.deepEqual(seen[2]?.ended, { step: 1, at: 150, durationMs: 50, model: "p/m", tools: ["edit"], files: [], snapshot: null, tokens: 6, costUSD: 0.5 });
  assert.deepEqual(seen[3]?.files, ["a.ts"]);
  assert.deepEqual(seen.map((entry) => entry.checkpoint), [null, null, null, null, null, 2, null, null]);
  assert.equal(state.stepsMs, 150);
  assert.equal(state.toolsMs, 20);
  assert.deepEqual(timeBreakdown(state, 1000, 5), { totalMs: 1000, waitingMs: 5, modelMs: 130, toolsMs: 15, verifyMs: 0 });
});

test("a write run stalls after N steps without file changes; a read-only run does not", () => {
  const events = [
    StepEvent.StepStarted({ ...RUN, step: 1, at: 100, model: null }), ended(1),
    StepEvent.StepStarted({ ...RUN, step: 2, at: 200, model: null }), ended(2),
    StepEvent.StepStarted({ ...RUN, step: 3, at: 300, model: null }),
  ];
  assert.deepEqual(fold(events).seen.at(-1)?.stall, { reason: "no-changes", message: "2 steps in a row changed no file" });
  assert.equal(fold(events, false).seen.at(-1)?.stall, null);
  const changed = [...events.slice(0, 2), StepEvent.FilesChanged({ ...RUN, step: 1, at: 160, files: ["x"] }), ...events.slice(2)];
  assert.equal(fold(changed).seen.at(-1)?.stall, null);
});

test("the same tool call repeated up to the limit stalls once; a different call starts over", () => {
  const call = (id: string, input: unknown) => StepEvent.ToolCalled({ ...RUN, step: 1, at: 10, callId: id, tool: "read", input });
  const { seen, state } = fold([call("a", { f: 1 }), call("b", { f: 1 }), call("c", { f: 1 }), call("d", { f: 2 })]);
  assert.deepEqual(seen.map((entry) => entry.stall?.reason ?? null), [null, "repeat", null, null]);
  assert.equal(resetStall(state, 99).repeats, 0);
});

test("idle stalls come from the time since the last event", () => {
  const state = initialControlState(1000);
  assert.equal(idleStall(state, LIMITS, 1999), null);
  assert.deepEqual(idleStall(state, LIMITS, 3500), { reason: "idle", message: "no progress for 3s" });
  assert.equal(idleStall(state, { ...LIMITS, idleMs: 0 }, 1e9), null);
});

test("snapshots and files between steps", () => {
  const entry = (step: number, snapshot: string | null, files: string[]): TimelineStep => ({
    step, at: step, durationMs: 0, model: null, tools: [], files, snapshot, tokens: 0, costUSD: 0,
  });
  const timeline = [entry(1, "t1", ["a"]), entry(2, null, ["b"]), entry(3, "t3", ["a", "c"])];
  assert.equal(snapshotBefore(timeline, 1, "t0"), "t0");
  assert.equal(snapshotBefore(timeline, 3, "t0"), "t1");
  assert.deepEqual(filesBetween(timeline, 1, 3), ["b", "a", "c"]);
  assert.deepEqual(filesBetween(timeline, 3, 0), ["a", "b", "c"]);
  assert.deepEqual(controlOf({ control: { timeline: "bad" } }), {});
});

const at = (minutes: number): string => new Date(Date.UTC(2026, 0, 1, 12, minutes)).toISOString();
const done = (id: string, minutes: number, model = "p/m") =>
  job({ id, type: "task", model, status: "completed", createdAt: at(0), completedAt: at(minutes) });

test("the ETA is the median time of similar finished jobs minus the time spent", () => {
  const running = job({ id: "task-now", type: "task", model: "p/m", status: "running", createdAt: at(0) });
  const history = [done("a", 4), done("b", 6), done("c", 20, "other/x"), job({ id: "r", type: "review", status: "completed", createdAt: at(0), completedAt: at(1) })];
  const now = Date.parse(at(2));
  assert.deepEqual(similarDurations(history, running), [240_000, 360_000]);
  assert.equal(etaMs(history, running, now), 180_000);
  assert.equal(etaMs(history, { ...running, model: "new/model" }, now), 240_000, "another model falls back to every task");
  assert.equal(etaMs([done("a", 4)], running, now), null, "one job is not enough history");
  assert.equal(etaMs(history, running, Date.parse(at(30))), 0);
  assert.equal(longestEta(history, [running, { ...running, id: "task-late", createdAt: at(1) }], now), 240_000);
  assert.equal(longestEta(history, [], now), null);
});

test("the status line shows the ETA of running jobs", async () => {
  const states = {
    [WORKSPACE]: { jobs: [done("a", 4), done("b", 6), job({ id: "task-now", type: "task", model: "p/m", status: "running", pid: 1, createdAt: at(0) })] },
  };
  const { layer } = makeWorld({ states, alivePids: [1] });
  const { value } = await run(Effect.andThen(TestClock.setTime(Date.parse(at(1))), summarize(WORKSPACE, false)), layer);
  assert.equal(value.etaMs, 240_000);
  assert.equal(formatStatusline(value), "OpenCode: 1 running, eta 4m 0s");
  assert.equal(formatStatusline({ ...value, running: 0 }), "OpenCode: idle");
});
