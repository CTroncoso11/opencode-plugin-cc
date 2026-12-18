import { EXIT, CompanionError } from "../lib/errors.mjs";
import { commandContext, printJobReport, requireJob } from "../lib/cli.mjs";
import { loadState } from "../lib/state.mjs";
import { findJob, isActiveJob, isFinishedJob, sortJobsNewestFirst } from "../lib/job-control.mjs";
import { WAITING_STATUS } from "../lib/inbox.mjs";
import { healJobs } from "../lib/auto-heal.mjs";
import { refreshBackgroundJobs } from "../lib/progress.mjs";
import { escalationAttempts, escalationPending } from "../lib/model-routing.mjs";

export const schema = {};

export async function run(argv) {
  const { positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const ref = positional[0];

  if (!ref) {
    await healJobs(cwdWorkspace, loadState(cwdWorkspace).jobs);
    const shown = (loadState(cwdWorkspace).jobs ?? []).filter((j) => isFinishedJob(j) || j.status === WAITING_STATUS);
    const [job] = sortJobsNewestFirst(shown);
    if (!job) throw new CompanionError(`No finished or waiting job in ${cwdWorkspace}.`, EXIT.NOT_FOUND);
    return printLatestAttempt(cwdWorkspace, job);
  }

  const { job, workspace } = requireJob(ref, cwdWorkspace);
  return printLatestAttempt(workspace, job);
}

/**
 * Print the report of the last attempt of `job`: with --escalate a failed
 * job hands over to the retry that replaced it. A job waiting for input
 * prints its report with the pending questions.
 * @param {string} workspace
 * @param {object} job
 * @returns {Promise<number>}
 */
async function printLatestAttempt(workspace, job) {
  await healJobs(workspace, escalationAttempts(workspace, job));
  const attempts = escalationAttempts(workspace, findJob(workspace, job.id) ?? job);
  const last = attempts.at(-1);
  if (last.status !== WAITING_STATUS && (isActiveJob(last) || escalationPending(last))) {
    const state = isActiveJob(last) ? `still ${last.status}` : "failed and is starting a retry";
    const via = last.id === job.id ? "" : ` (retry of ${job.id})`;
    throw new CompanionError(`Job ${last.id}${via} is ${state}. Use wait-and-result ${job.id}.`, EXIT.RUNNING);
  }
  await refreshBackgroundJobs(workspace, [last], { persist: true });
  return printJobReport(workspace, last.id);
}
