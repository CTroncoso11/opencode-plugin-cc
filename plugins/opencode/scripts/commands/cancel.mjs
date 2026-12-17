import process from "node:process";

import { EXIT, usageError } from "../lib/errors.mjs";
import { commandContext, requireJob } from "../lib/cli.mjs";
import { isProcessAlive } from "../lib/process.mjs";
import { connect } from "../lib/opencode-server.mjs";
import { loadState, upsertJob } from "../lib/state.mjs";
import { isActiveJob, resolveCancelableJob } from "../lib/job-control.mjs";
import { recordAudit } from "../lib/audit.mjs";
import { recordJobOutcome } from "../lib/tracked-jobs.mjs";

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

  if (job.pid && job.pid !== process.pid && isProcessAlive(job.pid)) {
    try {
      process.kill(job.pid, "SIGTERM");
    } catch {
      // Process may already be gone
    }
  }

  if (job.opencodeSessionId) {
    try {
      const client = await connect({ start: false, cwd: workspace });
      await client.abortSession(job.opencodeSessionId);
      await recordJobOutcome(workspace, job, client);
    } catch {
      // Server may not be running
    }
  }

  upsertJob(workspace, {
    id: job.id,
    status: "cancelled",
    phase: "cancelled",
    completedAt: new Date().toISOString(),
    errorMessage: "Cancelled by user",
  });
  recordAudit(workspace, job.id);

  console.log(`Cancelled job: ${job.id}`);
  return EXIT.OK;
}
