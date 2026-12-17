import { EXIT, CompanionError } from "../lib/errors.mjs";
import { commandContext, printJobReport, requireJob } from "../lib/cli.mjs";
import { loadState } from "../lib/state.mjs";
import { findJob, isActiveJob, isFinishedJob, sortJobsNewestFirst } from "../lib/job-control.mjs";
import { WAITING_STATUS } from "../lib/inbox.mjs";
import { healJobs } from "../lib/auto-heal.mjs";

export const schema = {};

export async function run(argv) {
  const { positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const ref = positional[0];

  if (!ref) {
    await healJobs(cwdWorkspace, loadState(cwdWorkspace).jobs);
    const shown = (loadState(cwdWorkspace).jobs ?? []).filter((j) => isFinishedJob(j) || j.status === WAITING_STATUS);
    const [job] = sortJobsNewestFirst(shown);
    if (!job) throw new CompanionError(`No finished or waiting job in ${cwdWorkspace}.`, EXIT.NOT_FOUND);
    return printJobReport(cwdWorkspace, job.id);
  }

  const { job, workspace } = requireJob(ref, cwdWorkspace);
  await healJobs(workspace, [job]);
  const current = findJob(workspace, job.id);
  if (current?.status === WAITING_STATUS) return printJobReport(workspace, job.id);
  if (isActiveJob(current)) {
    throw new CompanionError(`Job ${job.id} is still ${current.status}. Use wait-and-result ${job.id}.`, EXIT.RUNNING);
  }
  return printJobReport(workspace, job.id);
}
