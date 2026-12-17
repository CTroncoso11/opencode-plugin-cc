import { EXIT, usageError } from "../lib/errors.mjs";
import { commandContext, requireJob } from "../lib/cli.mjs";
import { loadState } from "../lib/state.mjs";
import { isActiveJob, resolveCancelableJob } from "../lib/job-control.mjs";
import { cancelJob } from "../lib/job-cancel.mjs";

export const schema = {};

export async function run(argv) {
  const { positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const ref = positional[0];

  let job;
  let workspace = cwdWorkspace;
  if (ref) {
    ({ job, workspace } = requireJob(ref, cwdWorkspace));
    if (!isActiveJob(job)) {
      console.log(`Job ${job.id} is already ${job.status}; nothing to cancel.`);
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
  return EXIT.OK;
}
