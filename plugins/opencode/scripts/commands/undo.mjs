import { EXIT } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { requireFinishedJob, undoJob } from "../lib/isolation.mjs";
import { printChangeResult } from "../lib/change-output.mjs";

export const schema = {
  booleanOptions: ["dry-run", "json"],
};

export async function run(argv) {
  const { options, positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const { job, workspace } = await requireFinishedJob(positional[0], cwdWorkspace);
  const dryRun = options["dry-run"] === true;
  const result = await undoJob(workspace, job, { dryRun });
  const verb = result.action === "discard" ? "discard" : "revert";
  printChangeResult(options, { job: job.id, workspace, dryRun, ...result }, {
    done: (files) => dryRun
      ? `Undo would ${verb} ${files} from job ${job.id}${result.action === "discard" ? " (its isolated worktree)" : ""}.`
      : `Undid job ${job.id}: ${result.action === "discard" ? "discarded its isolated worktree" : `reverted ${files} in ${workspace}`}.`,
    empty: `Job ${job.id} changed no files${result.action === "discard" && !dryRun ? "; its worktree was removed" : ""}.`,
    conflict: "Nothing was reverted: these files changed after the job, so its changes cannot be reversed cleanly.",
  });
  return result.conflicts.length > 0 ? EXIT.FAILED : EXIT.OK;
}
