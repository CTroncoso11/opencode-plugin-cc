import { setTimeout as delay } from "node:timers/promises";

import { EXIT, usageError } from "../lib/errors.mjs";
import { commandContext, printJobReport, requireJob } from "../lib/cli.mjs";
import { isProcessAlive } from "../lib/process.mjs";
import { jobLogPath } from "../lib/state.mjs";
import { findJob, isActiveJob } from "../lib/job-control.mjs";
import { healJobs } from "../lib/auto-heal.mjs";
import { WAITING_STATUS } from "../lib/inbox.mjs";
import { refreshInbox } from "../lib/inbox-state.mjs";

export const schema = {
  valueOptions: ["max-wait"],
  booleanOptions: ["json"],
};

export async function run(argv) {
  const { options, positional, workspace: cwdWorkspace } = await commandContext(argv, schema);

  const ref = positional[0];
  if (!ref) throw usageError("wait-and-result needs a job ID.");

  const maxWait = Number(options["max-wait"] ?? "480");
  if (!Number.isInteger(maxWait) || maxWait < 1 || maxWait > 600) {
    throw usageError("--max-wait must be a whole number of seconds between 1 and 600.");
  }

  const { job, workspace } = requireJob(ref, cwdWorkspace);
  const startTime = Date.now();
  const deadline = startTime + maxWait * 1000;
  let nextHeal = 0;

  while (true) {
    let current = findJob(workspace, job.id);
    // A worker that died before saving its result leaves the job running;
    // ask the server whether the session finished.
    if (isActiveJob(current) && Date.now() >= nextHeal && !isProcessAlive(current.pid)) {
      await healJobs(workspace, [current]);
      current = findJob(workspace, job.id);
      nextHeal = Date.now() + 30_000;
    }
    // Without a worker nobody updates the inbox; ask the server whether the
    // answer came from elsewhere, such as the OpenCode app.
    if (current?.status === WAITING_STATUS && !isProcessAlive(current.pid)) {
      await refreshInbox(workspace, current);
      current = findJob(workspace, job.id);
    }
    if (!isActiveJob(current) || current.status === WAITING_STATUS) return printJobReport(workspace, job.id);
    if (Date.now() >= deadline) break;
    await delay(250);
  }

  console.log(JSON.stringify({
    status: "running",
    elapsed: Math.floor((Date.now() - startTime) / 1000),
    task_id: job.id,
    workspace,
    log_file: jobLogPath(workspace, job.id),
  }));
  return EXIT.RUNNING;
}
