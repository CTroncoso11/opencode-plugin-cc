import { workspaceOption } from "../lib/args.mjs";
import { EXIT, CompanionError, usageError } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { findJob } from "../lib/job-control.mjs";
import { runTask } from "../lib/task-runner.mjs";

export const schema = { valueOptions: ["job-id"] };

export async function run(argv) {
  const { options, workspace } = await commandContext(argv, schema);
  const jobId = options["job-id"];
  if (!jobId || !workspaceOption(options)) throw usageError("task-worker needs --job-id and --cwd.");
  const request = findJob(workspace, jobId)?.request;
  if (!request?.taskText) throw new CompanionError(`No queued task ${jobId} in ${workspace}.`, EXIT.NOT_FOUND);
  try {
    await runTask(workspace, jobId, request);
  } catch {
    return EXIT.FAILED;
  }
  return EXIT.OK;
}
