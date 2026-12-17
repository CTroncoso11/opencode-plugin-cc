import { EXIT, usageError } from "../lib/errors.mjs";
import { commandContext, requireJob } from "../lib/cli.mjs";
import { loadState } from "../lib/state.mjs";
import { findJob, isActiveJob, resolveCancelableJob } from "../lib/job-control.mjs";
import { cancelChildJobs, cancelJob } from "../lib/job-cancel.mjs";

export const schema = {};

const WORKTREE_PARENTS = new Set(["fanout", "best-of"]);

export async function run(argv) {
  const { positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const ref = positional[0];

  let job;
  let workspace = cwdWorkspace;
  if (ref) {
    ({ job, workspace } = requireJob(ref, cwdWorkspace));
    if (!isActiveJob(job)) {
      const children = await cancelChildJobs(workspace, job.id);
      if (children.length === 0) {
        console.log(`Job ${job.id} is already ${job.status}; nothing to cancel.`);
        return EXIT.OK;
      }
      console.log(`Job ${job.id} is already ${job.status}. Cancelled its child jobs: ${children.join(", ")}`);
      printWorktreeHint(workspace, job.id);
      return EXIT.OK;
    }
  } else {
    const resolved = resolveCancelableJob(loadState(workspace).jobs ?? []);
    if (resolved.ambiguous) throw usageError("More than one job is running. Pass the job ID to cancel.");
    job = resolved.job;
    if (!job) {
      console.log("No active job to cancel.");
      return EXIT.OK;
    }
  }

  const [, ...children] = await cancelJob(workspace, job);
  console.log(`Cancelled job: ${job.id}`);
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
