import { Console, Effect, Layer } from "effect";
import { lastAttempt, stillRuns } from "../../lib/attempts.ts";
import { requireJob } from "../../lib/cli.ts";
import { EXIT } from "../../lib/errors.ts";
import { findJob, resolveCancelableJob, workspaceJobs } from "../../lib/job-control.ts";
import { isRecord } from "../../lib/json.ts";
import { commandInput } from "../cli.ts";
import { CancelOptions } from "../domain/flags.ts";
import { UsageError } from "../errors.ts";
import { cancel as cancelJob, cancelChildren, layer as cancelLayer } from "../job-cancel.ts";
import { legacy, loadPacks } from "../legacy.ts";
import { releaseStoppedRunner } from "../queue-file.ts";
import { FileLockLive } from "../services/FileLock.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

/** The parent jobs whose children run in worktrees. */
export const WORKTREE_PARENTS: ReadonlySet<string> = new Set(["fanout", "best-of"]);
const PARENT_TYPES: ReadonlySet<string> = new Set([...WORKTREE_PARENTS, "queue"]);

const childEntries = (parallel: unknown): ReadonlyArray<Record<string, unknown>> => {
  const children = isRecord(parallel) ? parallel["children"] : undefined;
  return Array.isArray(children) ? children.filter(isRecord) : [];
};

/** The kept worktrees of a cancelled fanout or best-of's children, and the command that removes them. */
export interface KeptWorktrees {
  readonly count: number;
  readonly type: string;
  readonly jobId: string;
}

const keptWorktrees = (workspace: string, jobId: string): KeptWorktrees | null => {
  const job = findJob(workspace, jobId);
  if (!job?.type || !WORKTREE_PARENTS.has(job.type)) return null;
  const kept = childEntries(job["parallel"]).filter((entry) => {
    const childId = entry["jobId"];
    return !entry["applied"] && !entry["discarded"] && typeof childId === "string" && findJob(workspace, childId)?.worktree;
  });
  return kept.length > 0 ? { count: kept.length, type: job.type, jobId: job.id } : null;
};

/** What a cancel did. `already` names a job that had stopped before; `cancelled` the jobs of its escalation chain this call stopped. */
export interface CancelOutcome {
  readonly workspace: string | null;
  readonly jobId: string | null;
  readonly cancelled: ReadonlyArray<string>;
  readonly children: ReadonlyArray<string>;
  readonly already: { readonly id: string; readonly status: string; readonly via: string | null } | null;
  readonly kept: KeptWorktrees | null;
}

const NOTHING: CancelOutcome = { workspace: null, jobId: null, cancelled: [], children: [], already: null, kept: null };

/** The job a reference names; a job that already stopped has its active children cancelled. */
const named = (ref: string, cwdWorkspace: string) =>
  Effect.gen(function* () {
    const { job, workspace } = yield* legacy(() => requireJob(ref, cwdWorkspace));
    // With --escalate the first task ID stands for the whole chain of retries.
    const attempt = lastAttempt(workspace, job);
    if (stillRuns(attempt)) return { job: attempt, workspace } as const;
    const children = job.type && PARENT_TYPES.has(job.type) ? yield* cancelChildren(workspace, job.id) : [];
    if (job.type === "queue") yield* releaseStoppedRunner(workspace, job.id);
    const outcome: CancelOutcome = {
      workspace, jobId: job.id, cancelled: [], children,
      already: { id: attempt.id, status: attempt.status ?? "unknown", via: attempt.id === job.id ? null : job.id },
      kept: children.length > 0 ? keptWorktrees(workspace, job.id) : null,
    };
    return outcome;
  });

/** The only active job of the workspace. */
const onlyActive = (workspace: string) =>
  Effect.gen(function* () {
    const resolved = resolveCancelableJob(workspaceJobs(workspace));
    if (resolved.ambiguous) return yield* new UsageError({ message: "More than one job is running. Pass the job ID to cancel." });
    return resolved.job ? { job: resolved.job, workspace } as const : NOTHING;
  });

/** Cancel the job `ref` names, or the only active job of the workspace. */
export const cancelJobRef = (ref: string | undefined, cwdWorkspace: string) =>
  Effect.gen(function* () {
    const target = ref ? yield* named(ref, cwdWorkspace) : yield* onlyActive(cwdWorkspace);
    if (!("job" in target)) return target;
    const { job, workspace } = target;
    const cancelled = yield* cancelJob(workspace, job);
    if (job.type === "queue") yield* releaseStoppedRunner(workspace, job.id);
    const isChild = (id: string) => {
      const record = findJob(workspace, id);
      const routing = record?.["routing"];
      return record?.parentJobId === job.id && !(isRecord(routing) && routing["from"]);
    };
    const children = cancelled.filter(isChild);
    const outcome: CancelOutcome = {
      workspace, jobId: job.id, cancelled: cancelled.filter((id) => !children.includes(id)), children, already: null, kept: keptWorktrees(workspace, job.id),
    };
    return outcome;
  });

const cancelLines = ({ jobId, cancelled, children, already, kept }: CancelOutcome): string[] => {
  const lines: string[] = [];
  if (already) {
    if (children.length > 0) lines.push(`Job ${already.via ?? already.id} is already ${already.status}. Cancelled its child jobs: ${children.join(", ")}`);
    else lines.push(`Job ${already.id}${already.via ? ` (the last attempt of ${already.via})` : ""} is already ${already.status}; nothing to cancel.`);
  } else if (jobId === null) {
    lines.push("No active job to cancel.");
  } else {
    lines.push(`Cancelled job: ${cancelled.join(", ")}`);
    if (children.length > 0) lines.push(`Also cancelled: ${children.join(", ")}`);
  }
  if (kept) lines.push(`The worktrees of ${kept.count} child job(s) are kept. Remove them with: ${kept.type} discard ${kept.jobId}`);
  return lines;
};

export const cancel = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { positional, workspace } = yield* commandInput(argv, CancelOptions);
    for (const line of cancelLines(yield* cancelJobRef(positional[0], workspace))) yield* Console.log(line);
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(cancelLayer, FileLockLive, WorkspaceOnGit);
