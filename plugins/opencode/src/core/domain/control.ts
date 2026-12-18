// The control pack's pure core: stall detection, checkpoints, the step
// timeline, the time breakdown of a run, and the ETA of a running job from
// the history of similar jobs. The job hook (src/lib/job-hooks/control.ts)
// feeds it step events; the history command and the status line read what it
// saves under `job.control`.

import { Option, Schema } from "effect";
import type { StepEvent } from "./step-events.ts";

const Count = Schema.Number;

export const TimelineStep = Schema.Struct({
  step: Count,
  at: Count,
  durationMs: Count,
  model: Schema.NullOr(Schema.String),
  tools: Schema.Array(Schema.String),
  files: Schema.Array(Schema.String),
  /** The working tree after the step, as a git tree id; null outside git or for a read-only run. */
  snapshot: Schema.NullOr(Schema.String),
  tokens: Count,
  costUSD: Count,
});
export type TimelineStep = typeof TimelineStep.Type;

/** Where a run's time went. Tool time spent waiting for an answer counts as waiting. */
export const TimeBreakdown = Schema.Struct({
  totalMs: Count,
  waitingMs: Count,
  modelMs: Count,
  toolsMs: Count,
  /** Verification and wrap-up after the model finished. */
  verifyMs: Count,
});
export type TimeBreakdown = typeof TimeBreakdown.Type;

export const STALL_REASONS = ["idle", "repeat", "no-changes"] as const;
export const StallReason = Schema.Literals(STALL_REASONS);
export type StallReason = typeof StallReason.Type;

export const StallInfo = Schema.Struct({
  reason: StallReason,
  step: Count,
  at: Count,
  message: Schema.String,
  handoff: Schema.String,
});
export type StallInfo = typeof StallInfo.Type;

export const PauseReason = Schema.Literals(["checkpoint", "stall"]);
export type PauseReason = typeof PauseReason.Type;

export const PauseInfo = Schema.Struct({
  reason: PauseReason,
  step: Count,
  at: Count,
  state: Schema.Literals(["waiting", "continued", "rejected"]),
});
export type PauseInfo = typeof PauseInfo.Type;

/** What the control pack saves on a job record, under `control`. */
export const ControlRecord = Schema.Struct({
  timeline: Schema.optional(Schema.Array(TimelineStep)),
  time: Schema.optional(TimeBreakdown),
  stall: Schema.optional(Schema.NullOr(StallInfo)),
  pause: Schema.optional(Schema.NullOr(PauseInfo)),
  checkpoints: Schema.optional(Count),
  rolledBackTo: Schema.optional(Count),
  runEndedAt: Schema.optional(Count),
});
export type ControlRecord = typeof ControlRecord.Type;

const decodeRecord = Schema.decodeUnknownOption(ControlRecord);

/** The control fields of a job record; empty when it has none or they do not decode. */
export const controlOf = (job: { readonly [key: string]: unknown }): ControlRecord =>
  Option.getOrElse(decodeRecord(job["control"]), (): ControlRecord => ({}));

/** The limits a run is watched with; 0 turns a check off. */
export interface ControlLimits {
  readonly idleMs: number;
  readonly repeatLimit: number;
  readonly stallSteps: number;
  readonly checkpointEvery: number;
}

export interface ControlState {
  readonly step: number;
  readonly lastEventAt: number;
  readonly stepModel: string | null;
  readonly stepTools: ReadonlyArray<string>;
  readonly stepsMs: number;
  readonly toolsMs: number;
  readonly unchangedSteps: number;
  readonly lastCall: string | null;
  readonly repeats: number;
}

export const initialControlState = (at: number): ControlState => ({
  step: 0, lastEventAt: at, stepModel: null, stepTools: [], stepsMs: 0, toolsMs: 0, unchangedSteps: 0, lastCall: null, repeats: 0,
});

export interface Stall {
  readonly reason: StallReason;
  readonly message: string;
}

/** What one step event means for the run. */
export interface Observation {
  readonly state: ControlState;
  readonly stall: Stall | null;
  /** A step that just ended, without its snapshot and files yet. */
  readonly ended: TimelineStep | null;
  /** Files the last step changed. */
  readonly files: ReadonlyArray<string> | null;
  /** The step after which a checkpoint is due. */
  readonly checkpoint: number | null;
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

const callKey = (tool: string | null, input: unknown): string => `${tool ?? "?"} ${JSON.stringify(input) ?? ""}`;

const totalTokens = (event: Extract<StepEvent, { _tag: "StepEnded" }>): number =>
  event.tokens.input + event.tokens.output + event.tokens.reasoning + event.tokens.cacheRead + event.tokens.cacheWrite;

const none = (state: ControlState): Observation => ({ state, stall: null, ended: null, files: null, checkpoint: null });

/** Fold one step event into the run's state; `writes` is false for a read-only run, which never stalls for lack of changes. */
export function observeStep(state: ControlState, event: StepEvent, limits: ControlLimits, writes: boolean): Observation {
  const seen = { ...state, lastEventAt: Math.max(state.lastEventAt, event.at) };
  switch (event._tag) {
    case "StepStarted": {
      const next = { ...seen, step: event.step, stepModel: event.model, stepTools: [] };
      const stalled = writes && limits.stallSteps > 0 && state.unchangedSteps >= limits.stallSteps;
      return {
        ...none(next),
        stall: stalled ? { reason: "no-changes", message: `${plural(state.unchangedSteps, "step")} in a row changed no file` } : null,
      };
    }
    case "ToolCalled": {
      const key = callKey(event.tool, event.input);
      const repeats = key === state.lastCall ? state.repeats + 1 : 1;
      const next = { ...seen, lastCall: key, repeats };
      const stalled = limits.repeatLimit > 0 && repeats === limits.repeatLimit;
      return {
        ...none(next),
        stall: stalled ? { reason: "repeat", message: `the same ${event.tool ?? "tool"} call ran ${plural(repeats, "time")} in a row` } : null,
      };
    }
    case "ToolEnded":
      return none({ ...seen, toolsMs: state.toolsMs + event.durationMs, stepTools: [...state.stepTools, event.tool ?? "?"] });
    case "StepEnded": {
      const ended: TimelineStep = {
        step: event.step, at: event.at, durationMs: event.durationMs, model: state.stepModel, tools: state.stepTools, files: [],
        snapshot: null, tokens: totalTokens(event), costUSD: event.costUSD,
      };
      const due = limits.checkpointEvery > 0 && event.step > 0 && event.step % limits.checkpointEvery === 0 && event.finish !== "stop";
      return {
        ...none({ ...seen, stepsMs: state.stepsMs + event.durationMs, unchangedSteps: state.unchangedSteps + 1 }),
        ended,
        checkpoint: due ? event.step : null,
      };
    }
    case "FilesChanged":
      return { ...none({ ...seen, unchangedSteps: 0 }), files: event.files };
    case "RunStarted":
    case "RunEnded":
      return none(seen);
  }
}

/** The stall of a run that sent no step event for `idleMs`, or null. */
export function idleStall(state: ControlState, limits: ControlLimits, now: number): Stall | null {
  if (limits.idleMs <= 0) return null;
  const idle = now - state.lastEventAt;
  return idle >= limits.idleMs ? { reason: "idle", message: `no progress for ${Math.round(idle / 1000)}s` } : null;
}

/** Forget the stall counters, after a stall was answered. */
export const resetStall = (state: ControlState, at: number): ControlState => ({ ...state, lastEventAt: at, unchangedSteps: 0, lastCall: null, repeats: 0 });

/** Where the run's time went; `waitingMs` is time the job waited for an answer. */
export function timeBreakdown(state: ControlState, totalMs: number, waitingMs: number): TimeBreakdown {
  const toolsMs = Math.max(0, state.toolsMs - waitingMs);
  const modelMs = Math.max(0, state.stepsMs - state.toolsMs);
  return { totalMs, waitingMs, modelMs, toolsMs, verifyMs: 0 };
}

/** The hint a stalled job gives: answer it, steer it, or hand it to Claude. */
export const handoffHint = (jobId: string): string =>
  `Hand the job to a Claude subagent: read it with /opencode:result ${jobId} and let Claude finish the task, `
  + `or steer OpenCode with /opencode:followup ${jobId} "<hint>".`;

/** The working tree before step `step` ran: the run's first snapshot for step 1. */
export function snapshotBefore(timeline: ReadonlyArray<TimelineStep>, step: number, first: string | null): string | null {
  if (step <= 1) return first;
  return timeline.findLast((entry) => entry.step < step && entry.snapshot !== null)?.snapshot ?? first;
}

/** The working tree after step `step`; step 0 is the state before the run. */
export function snapshotAfter(timeline: ReadonlyArray<TimelineStep>, step: number, first: string | null): string | null {
  return step === 0 ? first : timeline.find((entry) => entry.step === step)?.snapshot ?? null;
}

/** The files the steps after one of `a` and `b` and up to the other changed. */
export function filesBetween(timeline: ReadonlyArray<TimelineStep>, a: number, b: number): string[] {
  const [low, high] = a < b ? [a, b] : [b, a];
  return [...new Set(timeline.filter((entry) => entry.step > low && entry.step <= high).flatMap((entry) => entry.files))];
}

export interface EtaJob {
  readonly id: string;
  readonly type?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly status?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
}

const timeOf = (iso: string | null | undefined): number | null => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};

const durationOf = (job: EtaJob): number | null => {
  const start = timeOf(job.createdAt);
  const end = timeOf(job.completedAt);
  return start !== null && end !== null && end >= start ? end - start : null;
};

const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] ?? 0 : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

/** Jobs the ETA needs before it trusts the history. */
export const ETA_MIN_SAMPLES = 2;

/** How long completed jobs like `job` took: the same type and model, else the same type. */
export function similarDurations(history: ReadonlyArray<EtaJob>, job: EtaJob): number[] {
  const done = history.filter((other) => other.id !== job.id && other.status === "completed" && other.type === job.type);
  const durations = (jobs: ReadonlyArray<EtaJob>) => jobs.map(durationOf).filter((ms): ms is number => ms !== null);
  const sameModel = durations(done.filter((other) => other.model === job.model));
  return sameModel.length >= ETA_MIN_SAMPLES ? sameModel : durations(done);
}

/** The time a running job has left, from the median of similar jobs; null without enough history. */
export function etaMs(history: ReadonlyArray<EtaJob>, job: EtaJob, now: number): number | null {
  const start = timeOf(job.createdAt);
  const durations = similarDurations(history, job);
  if (start === null || durations.length < ETA_MIN_SAMPLES) return null;
  return Math.max(0, Math.round(median(durations) - (now - start)));
}

/** The longest ETA of the running jobs, or null when none has one. */
export function longestEta(history: ReadonlyArray<EtaJob>, running: ReadonlyArray<EtaJob>, now: number): number | null {
  const etas = running.map((job) => etaMs(history, job, now)).filter((ms): ms is number => ms !== null);
  return etas.length > 0 ? Math.max(...etas) : null;
}
