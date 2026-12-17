import { usageError } from "../lib/errors.mjs";
import { commandContext, requireJob } from "../lib/cli.mjs";
import { awaitJobReport, parseMaxWait } from "../lib/job-wait.mjs";

export const schema = {
  valueOptions: ["max-wait"],
  booleanOptions: ["json"],
};

export async function run(argv) {
  const { options, positional, workspace: cwdWorkspace } = await commandContext(argv, schema);

  const ref = positional[0];
  if (!ref) throw usageError("wait-and-result needs a job ID.");

  const maxWait = parseMaxWait(options["max-wait"], 480);
  const { job, workspace } = requireJob(ref, cwdWorkspace);
  const startedAt = Date.now();
  return awaitJobReport(workspace, job.id, { startedAt, deadline: startedAt + maxWait * 1000 });
}
