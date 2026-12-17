import { commandContext } from "../lib/cli.mjs";
import { loadState } from "../lib/state.mjs";
import { isActiveJob, latestTaskSession } from "../lib/job-control.mjs";
import { getClaudeSessionId } from "../lib/tracked-jobs.mjs";
import { healJobs } from "../lib/auto-heal.mjs";

export const schema = { booleanOptions: ["json"] };

export async function run(argv) {
  const { options, workspace } = await commandContext(argv, schema);
  await healJobs(workspace, loadState(workspace).jobs);

  const lastTask = latestTaskSession(loadState(workspace).jobs, getClaudeSessionId(),
    (j) => j.status === "completed" || isActiveJob(j));
  const result = {
    available: !!lastTask,
    jobId: lastTask?.id ?? null,
    opencodeSessionId: lastTask?.opencodeSessionId ?? null,
  };

  if (options.json) {
    console.log(JSON.stringify(result));
  } else {
    console.log(result.available ? `Resumable session: ${result.opencodeSessionId}` : "No resumable session.");
  }
}
