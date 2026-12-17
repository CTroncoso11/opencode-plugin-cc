import { EXIT, CompanionError } from "../lib/errors.mjs";
import { commandContext, printJobReport, requireJob } from "../lib/cli.mjs";
import { loadState } from "../lib/state.mjs";
import { findJob, isActiveJob, resolveResultJob } from "../lib/job-control.mjs";
import { healJobs } from "../lib/auto-heal.mjs";
import { refreshBackgroundJobs } from "../lib/progress.mjs";

export const schema = {};

export async function run(argv) {
  const { positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const ref = positional[0];

  if (!ref) {
    await healJobs(cwdWorkspace, loadState(cwdWorkspace).jobs);
    const { job } = resolveResultJob(loadState(cwdWorkspace).jobs ?? []);
    if (!job) throw new CompanionError(`No finished job in ${cwdWorkspace}.`, EXIT.NOT_FOUND);
    await refreshBackgroundJobs(cwdWorkspace, [job], { persist: true });
    return printJobReport(cwdWorkspace, job.id);
  }

  const { job, workspace } = requireJob(ref, cwdWorkspace);
  await healJobs(workspace, [job]);
  const current = findJob(workspace, job.id);
  if (isActiveJob(current)) {
    throw new CompanionError(`Job ${job.id} is still ${current.status}. Use wait-and-result ${job.id}.`, EXIT.RUNNING);
  }
  await refreshBackgroundJobs(workspace, [current], { persist: true });
  return printJobReport(workspace, job.id);
}
