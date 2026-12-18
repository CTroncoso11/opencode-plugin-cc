// The step timeline of a task: each step's model, tools, time, cost and diff
// (from the snapshots the control pack took after every step), and a roll
// back of the working tree to the state after any step.

import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { formatDuration } from "../../lib/jobs.ts";
import { stringField } from "../../lib/json.ts";
import { commandInput } from "../cli.ts";
import { controlOf, filesBetween, snapshotBefore, type TimelineStep } from "../domain/control.ts";
import { HistoryOptions } from "../domain/flags.ts";
import type { JobRecord } from "../domain/job.ts";
import type { SnapshotPatch } from "../domain/worktree.ts";
import { UsageError } from "../errors.ts";
import { finishedJob, printChange } from "../isolation.ts";
import { requireJob } from "../job-lookup.ts";
import { StateStore, StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import { Worktree, WorktreeLive } from "../services/Worktree.ts";

export interface StepView extends TimelineStep {
  readonly diff: SnapshotPatch | null;
}

const usage = (message: string) => new UsageError({ message });

const timelineOf = (job: JobRecord): ReadonlyArray<TimelineStep> => controlOf(job).timeline ?? [];

const stepDiff = (workspace: string, job: JobRecord, entry: TimelineStep) =>
  Effect.gen(function* () {
    const before = snapshotBefore(timelineOf(job), entry.step, job.worktreeBefore ?? null);
    if (!before || !entry.snapshot) return null;
    return yield* (yield* Worktree).patch(workspace, before, entry.snapshot).pipe(Effect.orElseSucceed(() => null));
  });

const usd = (value: number): string => `$${value.toFixed(4)}`;

export function stepLines(step: StepView, withPatch: boolean): string[] {
  const tools = step.tools.length > 0 ? step.tools.join(", ") : "no tools";
  const head = `Step ${step.step} (${formatDuration(step.durationMs)}, ${step.model ?? "model unknown"}, ${step.tokens} tokens, ${usd(step.costUSD)}): ${tools}`;
  if (!step.diff) return [head, step.snapshot ? "  diff unavailable" : "  no snapshot (read-only run or outside git)"];
  if (step.diff.files.length === 0) return [head, "  no file changes"];
  const body = withPatch ? step.diff.patch.replace(/\s+$/, "") : step.diff.stat;
  return [head, ...body.split("\n").map((line) => `  ${line}`)];
}

const parseStep = (raw: string, last: number) =>
  /^\d+$/.test(raw) && Number(raw) <= last
    ? Effect.succeed(Number(raw))
    : Effect.fail(usage(`--rollback needs a step from 0 (before the run) to ${last}, not "${raw}".`));

/**
 * Restore the files the job changed between the current step (its end, or
 * the step of an earlier roll back) and `step` to their state after `step`;
 * other changes stay.
 */
const rollback = (ref: string, cwdWorkspace: string, raw: string, dryRun: boolean, json: boolean) =>
  Effect.gen(function* () {
    const { job, workspace } = yield* finishedJob(ref, cwdWorkspace);
    const timeline = timelineOf(job);
    const last = timeline.at(-1);
    if (!last) return yield* usage(`Job ${job.id} has no step timeline; only a task run with this plugin version records one.`);
    const step = yield* parseStep(raw, last.step);
    const control = controlOf(job);
    const snapshotAt = (at: number): string | null =>
      at === 0 ? job.worktreeBefore ?? null : timeline.find((entry) => entry.step === at)?.snapshot ?? null;
    const fromStep = control.rolledBackTo ?? last.step;
    const target = snapshotAt(step);
    const current = control.rolledBackTo === undefined
      ? stringField(job, "worktreeAfter") ?? timeline.findLast((entry) => entry.snapshot !== null)?.snapshot ?? null
      : snapshotAt(control.rolledBackTo);
    if (!target || !current) return yield* usage(`Job ${job.id} has no snapshot of step ${step}; it ran outside git or read-only.`);
    const worktrees = yield* Worktree;
    const worktree = job.worktree;
    const directory = worktree && (yield* worktrees.present(worktree)) ? worktree.path : workspace;
    const files = filesBetween(timeline, step, fromStep);
    if (step === fromStep) {
      yield* printChange({ json }, { job: job.id, workspace, step, dryRun, applied: false, files: [], conflicts: [] }, {
        done: () => "", empty: `Job ${job.id} is already at step ${step}.`,
      });
      return EXIT.OK;
    }
    const patch = yield* worktrees.patch(workspace, current, target, files.length > 0 ? files : undefined);
    const result = yield* Effect.uninterruptible(Effect.gen(function* () {
      const applied = yield* worktrees.applyPatch(directory, patch, { checkOnly: dryRun });
      if (applied.applied && !dryRun) {
        yield* (yield* StateStore).upsertJob(workspace, { id: job.id, control: { ...control, rolledBackTo: step } });
      }
      return applied;
    }));
    yield* printChange({ json }, { job: job.id, workspace, step, dryRun, ...result }, {
      done: (count) => dryRun ? `Rolling back job ${job.id} to step ${step} would restore ${count}.` : `Rolled back job ${job.id} to step ${step}: restored ${count} in ${directory}.`,
      empty: `Job ${job.id} changed no files between step ${step} and step ${fromStep}.`,
      conflict: "Nothing was rolled back: these files changed after the job, so its later steps cannot be reversed cleanly.",
    });
    return result.conflicts.length > 0 ? EXIT.FAILED : EXIT.OK;
  });

export const history = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional, workspace: cwdWorkspace } = yield* commandInput(argv, HistoryOptions);
    const ref = positional[0];
    if (!ref) return yield* usage("history needs a job ID.");
    if (options.rollback !== undefined) return yield* rollback(ref, cwdWorkspace, options.rollback, options["dry-run"] === true, options.json === true);
    const { job, workspace } = yield* requireJob(ref, cwdWorkspace);
    const timeline = timelineOf(job);
    const steps: StepView[] = yield* Effect.forEach(timeline, (entry) =>
      stepDiff(workspace, job, entry).pipe(Effect.map((diff): StepView => ({ ...entry, diff }))));
    if (options.json) {
      yield* Console.log(JSON.stringify({ job: job.id, workspace, steps, control: controlOf(job) }, null, 2));
      return EXIT.OK;
    }
    if (steps.length === 0) {
      yield* Console.log(`Job ${job.id} has no step timeline; only a task run with this plugin version records one.`);
      return EXIT.OK;
    }
    const lines = [`Steps of job ${job.id}:`, ...steps.flatMap((step) => stepLines(step, options.patch === true))];
    lines.push("", `Roll back to a step: history ${job.id} --rollback <step> (0 is before the run; --dry-run lists the files).`);
    yield* Console.log(lines.join("\n"));
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(StateStoreWithLock, WorkspaceOnGit, WorktreeLive);
