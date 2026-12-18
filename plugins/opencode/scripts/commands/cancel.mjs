import { EXIT, usageError } from "../lib/errors.mjs";
import { commandContext, requireJob } from "../lib/cli.mjs";
import { loadState } from "../lib/state.mjs";
import { findJob, resolveCancelableJob } from "../lib/job-control.mjs";
import { latestAttempt } from "../lib/model-routing.mjs";
import { cancelChildJobs, cancelJob, isCancelable } from "../lib/job-cancel.mjs";

export const schema = {};

const WORKTREE_PARENTS = new Set(["fanout", "best-of"]);
const PARENT_TYPES = new Set([...WORKTREE_PARENTS, "queue"]);

export async function run(argv) {
  const { positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const ref = positional[0];

  let job;
  let workspace = cwdWorkspace;
  if (ref) {
    ({ job, workspace } = requireJob(ref, cwdWorkspace));
    // With --escalate the first task ID stands for the whole chain of retries.
    const attempt = latestAttempt(workspace, job);
    if (!isCancelable(attempt)) {
      const children = PARENT_TYPES.has(job.type) ? await cancelChildJobs(workspace, job.id) : [];
      if (children.length > 0) {
        console.log(`Job ${job.id} is already ${job.status}. Cancelled its child jobs: ${children.join(", ")}`);
        printWorktreeHint(workspace, job.id);
        return EXIT.OK;
      }
      const via = attempt.id === job.id ? "" : ` (the last attempt of ${job.id})`;
      console.log(`Job ${attempt.id}${via} is already ${attempt.status}; nothing to cancel.`);
      return EXIT.OK;
    }
    job = attempt;
  } else {
    const resolved = resolveCancelableJob(loadState(workspace).jobs ?? []);
    if (resolved.ambiguous) throw usageError("More than one job is running. Pass the job ID to cancel.");
    job = resolved.job;
    if (!job) {
      console.log("No active job to cancel.");
      return EXIT.OK;
    }
  }

  const cancelled = await cancelJob(workspace, job);
  const children = cancelled.filter((id) => findJob(workspace, id)?.parentJobId === job.id && !findJob(workspace, id)?.routing?.from);
  const chain = cancelled.filter((id) => !children.includes(id));
  console.log(`Cancelled job: ${chain.join(", ")}`);
  if (children.length > 0) console.log(`Also cancelled: ${children.join(", ")}`);
  printWorktreeHint(workspace, job.id);
  return EXIT.OK;
}

/**
 * Tell how to remove the worktrees a cancelled fanout or best-of leaves.
 * @param {string} workspace
 * @param {string} jobId
 */
function printWorktreeHint(workspace, jobId) {
  const job = findJob(workspace, jobId);
  if (!WORKTREE_PARENTS.has(job?.type)) return;
  const kept = (job.parallel?.children ?? []).filter((e) => !e.applied && !e.discarded && findJob(workspace, e.jobId)?.worktree);
  if (kept.length > 0) {
    console.log(`The worktrees of ${kept.length} child job(s) are kept. Remove them with: ${job.type} discard ${job.id}`);
  }
}
