// Control pack: stall detection, checkpoints (--checkpoint-every), the step
// timeline that `history` shows and rolls back, the hand-off hint of a
// stalled job, and the time breakdown of a run (the registration is in
// src/lib/job-hooks/control.ts; the pure core is in core/domain/control.ts).

import { Clock, Effect, Layer, Option } from "effect";
import { getConfig } from "../../lib/config.ts";
import { WAITING_STATUS } from "../../lib/inbox.ts";
import { findJob } from "../../lib/job-control.ts";
import type { PermissionRule } from "../../lib/opencode-server.ts";
import type { StepEvent } from "../../lib/step-hooks.ts";
import {
  controlOf, handoffHint, idleStall, initialControlState, observeStep, resetStall, timeBreakdown,
  type ControlLimits, type ControlRecord, type ControlState, type PauseReason, type Stall, type TimelineStep,
} from "../domain/control.ts";
import type { JobContext } from "../domain/hooks.ts";
import { messageOf } from "../errors.ts";
import { Git, GitLive } from "../services/Git.ts";
import { ProcessLive } from "../services/Process.ts";
import { pinSnapshots } from "../snapshot-refs.ts";
import { sessionOf, setPermissions } from "./client.ts";

/** Asks before every tool call: the next call waits in the job's inbox. */
const PAUSE_RULE: PermissionRule = { action: "*", resource: "*", effect: "ask" };

interface Gate {
  readonly reason: PauseReason;
  readonly step: number;
  readonly previous: PermissionRule[];
  readonly calls: Set<string>;
}

interface Run {
  state: ControlState;
  readonly limits: ControlLimits;
  readonly writes: boolean;
  readonly timeline: TimelineStep[];
  stalled: boolean;
  checkpoints: number;
  waitingSince: number | null;
  waitingMs: number;
  gate: Gate | null;
}

const runs = new Map<string, Run>();

const flagCount = (ctx: JobContext, flag: string): number | undefined => {
  const value = ctx.options.flags?.[flag];
  return value === undefined ? undefined : Number(value);
};

export function controlLimits(ctx: JobContext): ControlLimits {
  const { stall, checkpoints } = getConfig(ctx.workspace);
  return {
    idleMs: stall.idleMs ?? 0,
    repeatLimit: stall.repeatLimit ?? 0,
    stallSteps: flagCount(ctx, "stall-steps") ?? 0,
    checkpointEvery: flagCount(ctx, "checkpoint-every") ?? checkpoints.intervalSteps ?? 0,
  };
}

/** A new run starts at RunStarted; events of a run that ended (late stream events) are ignored. */
function startRun(ctx: JobContext, at: number): void {
  runs.set(ctx.job.id, {
    state: initialControlState(at), limits: controlLimits(ctx), writes: ctx.options.isWrite === true, timeline: [],
    stalled: false, checkpoints: 0, waitingSince: null, waitingMs: 0, gate: null,
  });
}

const save = (ctx: JobContext, fields: ControlRecord): void => {
  ctx.update({ control: { ...controlOf(findJob(ctx.workspace, ctx.job.id) ?? ctx.job), ...fields } });
};

const relays = (ctx: JobContext): boolean => ctx.promptOptions.relayInput === true;

/** Hold the session at its next tool call: the call waits as a permission request until `answer`. */
const pause = (ctx: JobContext, run: Run, reason: PauseReason, at: number) =>
  Effect.gen(function* () {
    if (run.gate) return;
    const session = yield* sessionOf(ctx);
    const previous = [...(session.permissions ?? [])];
    yield* setPermissions(ctx, [...previous, PAUSE_RULE]);
    run.gate = { reason, step: run.state.step, previous, calls: new Set() };
    save(ctx, { pause: { reason, step: run.state.step, at, state: "waiting" } });
    ctx.log(`[${reason}] Paused after step ${run.state.step}: the next tool call waits in the inbox. Continue: /opencode:answer ${ctx.job.id} once; stop: /opencode:answer ${ctx.job.id} --reject`);
  });

const lift = (ctx: JobContext, run: Run, at: number, ok: boolean) =>
  Effect.gen(function* () {
    const gate = run.gate;
    if (!gate) return;
    run.gate = null;
    yield* setPermissions(ctx, gate.previous);
    save(ctx, { pause: { reason: gate.reason, step: gate.step, at, state: ok ? "continued" : "rejected" } });
    if (gate.reason === "stall") {
      run.stalled = false;
      run.state = resetStall(run.state, at);
    }
  });

const onStall = (ctx: JobContext, run: Run, stall: Stall, at: number) =>
  Effect.gen(function* () {
    if (run.stalled) return;
    run.stalled = true;
    const handoff = handoffHint(ctx.job.id);
    const message = `Stalled: ${stall.message}`;
    save(ctx, { stall: { reason: stall.reason, step: run.state.step, at, message, handoff } });
    ctx.log(`[stall] ${message}. ${handoff}`);
    if (getConfig(ctx.workspace).stall.action === "abort") ctx.abort(`${message}. ${handoff}`);
    else if (relays(ctx)) yield* pause(ctx, run, "stall", at);
  });

const onCheckpoint = (ctx: JobContext, run: Run, step: number, at: number) =>
  Effect.gen(function* () {
    run.checkpoints += 1;
    save(ctx, { checkpoints: run.checkpoints });
    if (relays(ctx)) return yield* pause(ctx, run, "checkpoint", at);
    ctx.abort(`Checkpoint after step ${step}: the job stopped so its work can be checked. Continue it with /opencode:followup ${ctx.job.id} "continue"`);
  });

/** Keep a step in the timeline; a run that writes also keeps a snapshot of the tree after it, pinned against pruning. */
const recordStep = (ctx: JobContext, run: Run, ended: TimelineStep) =>
  Effect.gen(function* () {
    const snapshot = run.writes
      ? yield* (yield* Git).snapshot(ctx.directory).pipe(
        Effect.map(Option.getOrNull),
        Effect.catchDefect((defect) => Effect.sync(() => {
          ctx.log(`[history] No snapshot of step ${ended.step}: ${messageOf(defect)}`);
          return null;
        })),
      )
      : null;
    if (snapshot) {
      yield* pinSnapshots(ctx.workspace, ctx.job.id, { [`step-${ended.step}`]: snapshot }).pipe(
        Effect.catchDefect((defect) => Effect.sync(() => ctx.log(`[history] Snapshot of step ${ended.step} is not pinned and may be pruned: ${messageOf(defect)}`))),
      );
    }
    run.timeline.push({ ...ended, snapshot });
    save(ctx, { timeline: run.timeline });
  });

function recordFiles(ctx: JobContext, run: Run, files: ReadonlyArray<string>): void {
  const last = run.timeline.at(-1);
  if (!last) return;
  run.timeline[run.timeline.length - 1] = { ...last, files: [...files] };
  save(ctx, { timeline: run.timeline });
}

const gateEvent = (ctx: JobContext, run: Run, event: StepEvent) =>
  Effect.gen(function* () {
    const gate = run.gate;
    if (!gate) return;
    if (event._tag === "ToolCalled") gate.calls.add(event.callId);
    else if (event._tag === "ToolEnded" && gate.calls.has(event.callId)) yield* lift(ctx, run, event.at, event.ok);
  });

function endRun(ctx: JobContext, run: Run, totalMs: number, at: number): void {
  if (run.waitingSince !== null) run.waitingMs += Math.max(0, at - run.waitingSince);
  run.waitingSince = null;
  save(ctx, { time: timeBreakdown(run.state, totalMs, run.waitingMs), runEndedAt: at });
}

/** What a failed pause, stall or checkpoint step does: it is logged and the run goes on. */
const logged = (ctx: JobContext, label: string) => Effect.catch((failure: { readonly message: string }) => Effect.sync(() => ctx.log(`[${label}] ${failure.message}`)));

/** Follow one step event of the run: the timeline, the stall and checkpoint checks, and the pause that waits for an answer. */
export const followStep = (event: StepEvent, ctx: JobContext) =>
  Effect.gen(function* () {
    if (event._tag === "RunStarted") {
      startRun(ctx, event.at);
      return;
    }
    const run = runs.get(ctx.job.id);
    if (!run) return;
    yield* gateEvent(ctx, run, event).pipe(logged(ctx, "pause"));
    if (event._tag === "RunEnded") {
      yield* lift(ctx, run, event.at, event.ok).pipe(logged(ctx, "pause"));
      endRun(ctx, run, event.durationMs, event.at);
      runs.delete(ctx.job.id);
      return;
    }
    const seen = observeStep(run.state, event, run.limits, run.writes);
    run.state = seen.state;
    if (seen.ended) yield* recordStep(ctx, run, seen.ended);
    if (seen.files) recordFiles(ctx, run, seen.files);
    if (seen.stall) yield* onStall(ctx, run, seen.stall, event.at).pipe(logged(ctx, "stall"));
    if (seen.checkpoint !== null) yield* onCheckpoint(ctx, run, seen.checkpoint, event.at).pipe(logged(ctx, "checkpoint"));
  }).pipe(Effect.provide(Layer.mergeAll(GitLive, ProcessLive)));

/** On each progress poll: count the time the job waits for an answer, and look for an idle stall. */
export const watchIdle = (ctx: JobContext) =>
  Effect.gen(function* () {
    const run = runs.get(ctx.job.id);
    if (!run) return;
    const now = yield* Clock.currentTimeMillis;
    const waiting = findJob(ctx.workspace, ctx.job.id)?.status === WAITING_STATUS;
    if (waiting && run.waitingSince === null) run.waitingSince = now;
    if (!waiting && run.waitingSince !== null) {
      run.waitingMs += now - run.waitingSince;
      run.waitingSince = null;
    }
    if (waiting || run.gate) return;
    const stall = idleStall(run.state, run.limits, now);
    if (stall) yield* onStall(ctx, run, stall, now).pipe(logged(ctx, "stall"));
  });
