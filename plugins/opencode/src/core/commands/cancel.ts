import { Console, Effect, Layer } from "effect";
import { requireJob } from "../../lib/cli.ts";
import { EXIT } from "../../lib/errors.ts";
import { findJob, resolveCancelableJob, workspaceJobs } from "../../lib/job-control.ts";
import { isRecord } from "../../lib/json.ts";
import { commandInput } from "../cli.ts";
import { CancelOptions } from "../domain/flags.ts";
import { UsageError } from "../errors.ts";
import { lastAttemptOf } from "../escalation.ts";
import { cancel as cancelJob, cancelChildren, isCancelable, layer as cancelLayer } from "../job-cancel.ts";
import { legacy, loadPacks } from "../legacy.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

const WORKTREE_PARENTS: ReadonlySet<string> = new Set(["fanout", "best-of"]);
const PARENT_TYPES: ReadonlySet<string> = new Set([...WORKTREE_PARENTS, "queue"]);

const childEntries = (parallel: unknown): ReadonlyArray<Record<string, unknown>> => {
  const children = isRecord(parallel) ? parallel["children"] : undefined;
  return Array.isArray(children) ? children.filter(isRecord) : [];
};

/** Tell how to remove the worktrees a cancelled fanout or best-of leaves. */
const printWorktreeHint = (workspace: string, jobId: string) =>
  Effect.gen(function* () {
    const job = findJob(workspace, jobId);
    if (!job?.type || !WORKTREE_PARENTS.has(job.type)) return;
    const kept = childEntries(job["parallel"]).filter((entry) => {
      const childId = entry["jobId"];
      return !entry["applied"] && !entry["discarded"] && typeof childId === "string" && findJob(workspace, childId)?.worktree;
    });
    if (kept.length > 0) {
      yield* Console.log(`The worktrees of ${kept.length} child job(s) are kept. Remove them with: ${job.type} discard ${job.id}`);
    }
  });

/** The job a reference names, or a note that there is nothing to cancel. */
const named = (ref: string, cwdWorkspace: string) =>
  Effect.gen(function* () {
    const { job, workspace } = yield* legacy(() => requireJob(ref, cwdWorkspace));
    // With --escalate the first task ID stands for the whole chain of retries.
    const attempt = lastAttemptOf(workspace, job);
    if (isCancelable(attempt)) return { job: attempt, workspace };
    const children = job.type && PARENT_TYPES.has(job.type) ? yield* cancelChildren(workspace, job.id) : [];
    if (children.length > 0) {
      yield* Console.log(`Job ${job.id} is already ${job.status}. Cancelled its child jobs: ${children.join(", ")}`);
      yield* printWorktreeHint(workspace, job.id);
      return null;
    }
    const via = attempt.id === job.id ? "" : ` (the last attempt of ${job.id})`;
    yield* Console.log(`Job ${attempt.id}${via} is already ${attempt.status}; nothing to cancel.`);
    return null;
  });

/** The only active job of the workspace. */
const onlyActive = (workspace: string) =>
  Effect.gen(function* () {
    const resolved = resolveCancelableJob(workspaceJobs(workspace));
    if (resolved.ambiguous) return yield* new UsageError({ message: "More than one job is running. Pass the job ID to cancel." });
    if (!resolved.job) {
      yield* Console.log("No active job to cancel.");
      return null;
    }
    return { job: resolved.job, workspace };
  });

export const cancel = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { positional, workspace: cwdWorkspace } = yield* commandInput(argv, CancelOptions);
    const ref = positional[0];
    const target = ref ? yield* named(ref, cwdWorkspace) : yield* onlyActive(cwdWorkspace);
    if (!target) return EXIT.OK;
    const { job, workspace } = target;

    const cancelled = yield* cancelJob(workspace, job);
    const isChild = (id: string) => {
      const record = findJob(workspace, id);
      const routing = record?.["routing"];
      return record?.parentJobId === job.id && !(isRecord(routing) && routing["from"]);
    };
    const children = cancelled.filter(isChild);
    const chain = cancelled.filter((id) => !children.includes(id));
    yield* Console.log(`Cancelled job: ${chain.join(", ")}`);
    if (children.length > 0) yield* Console.log(`Also cancelled: ${children.join(", ")}`);
    yield* printWorktreeHint(workspace, job.id);
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(cancelLayer, WorkspaceOnGit);
