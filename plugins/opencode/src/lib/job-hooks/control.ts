// Control pack: stall detection, checkpoints (--checkpoint-every), the step
// timeline that `history` shows and rolls back, the hand-off hint of a
// stalled job, and the time breakdown of a run. The step-hook and job-hook
// contracts are promise-based, so this file is too; the logic is the pure
// core in core/domain/control.ts.

import {
  controlOf, handoffHint, idleStall, initialControlState, observeStep, resetStall, timeBreakdown,
  type ControlLimits, type ControlRecord, type ControlState, type PauseReason, type Stall, type TimelineStep,
} from "../../core/domain/control.ts";
import { extendOptions } from "../args.ts";
import { getConfig } from "../config.ts";
import { messageOf, usageError } from "../errors.ts";
import { snapshotWorktree } from "../git.ts";
import { WAITING_STATUS } from "../inbox.ts";
import { findJob } from "../job-control.ts";
import { registerJobHook, type JobContext } from "../job-hooks.ts";
import { isWhole } from "../limits.ts";
import type { PermissionRule } from "../opencode-server.ts";
import { upsertJob } from "../state.ts";
import { registerStepHook, type StepEvent } from "../step-hooks.ts";
import { onJobFinished } from "../tracked-jobs.ts";
import { pinSnapshots } from "../worktree.ts";

const COUNT_FLAGS = ["checkpoint-every", "stall-steps"] as const;

extendOptions("task", {
  valueOptions: [...COUNT_FLAGS],
  validate: (options) => {
    for (const flag of COUNT_FLAGS) {
      if (options[flag] !== undefined && !isWhole(options[flag])) throw usageError(`--${flag} needs a whole number greater than 0.`);
    }
  },
});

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
function startRun(ctx: JobContext, at: number): Run {
  const run: Run = {
    state: initialControlState(at), limits: controlLimits(ctx), writes: ctx.options.isWrite === true, timeline: [],
    stalled: false, checkpoints: 0, waitingSince: null, waitingMs: 0, gate: null,
  };
  runs.set(ctx.job.id, run);
  return run;
}

const save = (ctx: JobContext, fields: ControlRecord): void => {
  ctx.update({ control: { ...controlOf(findJob(ctx.workspace, ctx.job.id) ?? ctx.job), ...fields } });
};

const relays = (ctx: JobContext): boolean => ctx.promptOptions.relayInput === true;

/** Hold the session at its next tool call: the call waits as a permission request until `answer`. */
async function pause(ctx: JobContext, run: Run, reason: PauseReason, at: number): Promise<void> {
  if (run.gate) return;
  const session = await ctx.client.getSession(ctx.sessionId);
  const previous = [...(session.permissions ?? [])];
  await ctx.client.setSessionPermissions(ctx.sessionId, [...previous, PAUSE_RULE]);
  run.gate = { reason, step: run.state.step, previous, calls: new Set() };
  save(ctx, { pause: { reason, step: run.state.step, at, state: "waiting" } });
  ctx.log(`[${reason}] Paused after step ${run.state.step}: the next tool call waits in the inbox. Continue: /opencode:answer ${ctx.job.id} once; stop: /opencode:answer ${ctx.job.id} --reject`);
}

async function lift(ctx: JobContext, run: Run, at: number, ok: boolean): Promise<void> {
  const gate = run.gate;
  if (!gate) return;
  run.gate = null;
  await ctx.client.setSessionPermissions(ctx.sessionId, gate.previous);
  save(ctx, { pause: { reason: gate.reason, step: gate.step, at, state: ok ? "continued" : "rejected" } });
  if (gate.reason === "stall") {
    run.stalled = false;
    run.state = resetStall(run.state, at);
  }
}

async function onStall(ctx: JobContext, run: Run, stall: Stall, at: number): Promise<void> {
  if (run.stalled) return;
  run.stalled = true;
  const handoff = handoffHint(ctx.job.id);
  const message = `Stalled: ${stall.message}`;
  save(ctx, { stall: { reason: stall.reason, step: run.state.step, at, message, handoff } });
  ctx.log(`[stall] ${message}. ${handoff}`);
  if (getConfig(ctx.workspace).stall.action === "abort") ctx.abort(`${message}. ${handoff}`);
  else if (relays(ctx)) await pause(ctx, run, "stall", at);
}

async function onCheckpoint(ctx: JobContext, run: Run, step: number, at: number): Promise<void> {
  run.checkpoints += 1;
  save(ctx, { checkpoints: run.checkpoints });
  if (relays(ctx)) return pause(ctx, run, "checkpoint", at);
  ctx.abort(`Checkpoint after step ${step}: the job stopped so its work can be checked. Continue it with /opencode:followup ${ctx.job.id} "continue"`);
}

async function recordStep(ctx: JobContext, run: Run, ended: TimelineStep): Promise<void> {
  const snapshot = run.writes
    ? await snapshotWorktree(ctx.directory).catch((error) => {
      ctx.log(`[history] No snapshot of step ${ended.step}: ${messageOf(error)}`);
      return null;
    })
    : null;
  if (snapshot) {
    await pinSnapshots(ctx.workspace, ctx.job.id, { [`step-${ended.step}`]: snapshot })
      .catch((error) => ctx.log(`[history] Snapshot of step ${ended.step} is not pinned and may be pruned: ${messageOf(error)}`));
  }
  run.timeline.push({ ...ended, snapshot });
  save(ctx, { timeline: run.timeline });
}

function recordFiles(ctx: JobContext, run: Run, files: ReadonlyArray<string>): void {
  const last = run.timeline.at(-1);
  if (!last) return;
  run.timeline[run.timeline.length - 1] = { ...last, files: [...files] };
  save(ctx, { timeline: run.timeline });
}

async function gateEvent(ctx: JobContext, run: Run, event: StepEvent): Promise<void> {
  const gate = run.gate;
  if (!gate) return;
  if (event._tag === "ToolCalled") gate.calls.add(event.callId);
  else if (event._tag === "ToolEnded" && gate.calls.has(event.callId)) await lift(ctx, run, event.at, event.ok);
}

function endRun(ctx: JobContext, run: Run, totalMs: number, at: number): void {
  if (run.waitingSince !== null) run.waitingMs += Math.max(0, at - run.waitingSince);
  run.waitingSince = null;
  save(ctx, { time: timeBreakdown(run.state, totalMs, run.waitingMs), runEndedAt: at });
}

registerStepHook({
  id: "control",
  async onStep(event, ctx) {
    if (event._tag === "RunStarted") {
      startRun(ctx, event.at);
      return;
    }
    const run = runs.get(ctx.job.id);
    if (!run) return;
    await gateEvent(ctx, run, event).catch((error) => ctx.log(`[pause] ${messageOf(error)}`));
    if (event._tag === "RunEnded") {
      await lift(ctx, run, event.at, event.ok).catch((error) => ctx.log(`[pause] ${messageOf(error)}`));
      endRun(ctx, run, event.durationMs, event.at);
      runs.delete(ctx.job.id);
      return;
    }
    const seen = observeStep(run.state, event, run.limits, run.writes);
    run.state = seen.state;
    if (seen.ended) await recordStep(ctx, run, seen.ended);
    if (seen.files) recordFiles(ctx, run, seen.files);
    if (seen.stall) await onStall(ctx, run, seen.stall, event.at).catch((error) => ctx.log(`[stall] ${messageOf(error)}`));
    if (seen.checkpoint !== null) await onCheckpoint(ctx, run, seen.checkpoint, event.at).catch((error) => ctx.log(`[checkpoint] ${messageOf(error)}`));
  },
});

registerJobHook({
  id: "control",
  async onProgress(ctx) {
    const run = runs.get(ctx.job.id);
    if (!run) return;
    const now = Date.now();
    const waiting = findJob(ctx.workspace, ctx.job.id)?.status === WAITING_STATUS;
    if (waiting && run.waitingSince === null) run.waitingSince = now;
    if (!waiting && run.waitingSince !== null) {
      run.waitingMs += now - run.waitingSince;
      run.waitingSince = null;
    }
    if (waiting || run.gate) return;
    const stall = idleStall(run.state, run.limits, now);
    if (stall) await onStall(ctx, run, stall, now).catch((error) => ctx.log(`[stall] ${messageOf(error)}`));
  },
});

onJobFinished((job, workspace) => {
  const control = controlOf(job);
  const ended = control.runEndedAt;
  const finished = Date.parse(job.completedAt ?? "");
  if (!control.time || ended === undefined || !Number.isFinite(finished)) return;
  upsertJob(workspace, { id: job.id, control: { ...control, time: { ...control.time, verifyMs: Math.max(0, finished - ended) } } });
});
