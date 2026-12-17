import { setTimeout as delay } from "node:timers/promises";

import { EXIT, usageError } from "../lib/errors.mjs";
import { commandContext, printJobReport, requireJob } from "../lib/cli.mjs";
import { jobLogPath } from "../lib/state.mjs";
import { isActiveJob } from "../lib/job-control.mjs";
import { jobPoller, WAIT_POLL_MS } from "../lib/job-wait.mjs";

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
  // A worker that died before saving its result leaves the job running;
  // the poller asks the server whether the session finished.
  const poll = jobPoller(workspace);

  while (true) {
    if (!isActiveJob(await poll(job.id))) return printJobReport(workspace, job.id);
    if (Date.now() >= deadline) break;
    await delay(WAIT_POLL_MS);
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
