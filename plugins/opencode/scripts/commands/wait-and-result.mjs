import { usageError } from "../lib/errors.mjs";
import { commandContext, requireJob } from "../lib/cli.mjs";
import { maxWaitSeconds, waitAndReport } from "../lib/job-wait.mjs";

export const schema = {
  valueOptions: ["max-wait"],
  booleanOptions: ["json"],
};

export async function run(argv) {
  const { options, positional, workspace: cwdWorkspace } = await commandContext(argv, schema);

  const ref = positional[0];
  if (!ref) throw usageError("wait-and-result needs a job ID.");
  const seconds = maxWaitSeconds(options, 480);
  const { job, workspace } = requireJob(ref, cwdWorkspace);
  return waitAndReport(workspace, job.id, seconds);
}
