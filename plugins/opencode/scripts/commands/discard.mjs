import { EXIT } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { discardIsolatedJob, requireFinishedJob } from "../lib/isolation.mjs";
import { printChangeResult } from "../lib/change-output.mjs";

export const schema = {
  booleanOptions: ["json"],
};

export async function run(argv) {
  const { options, positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const { job, workspace } = await requireFinishedJob(positional[0], cwdWorkspace);
  const { files } = await discardIsolatedJob(workspace, job);
  printChangeResult(options, { job: job.id, workspace, action: "discard", applied: true, files, conflicts: [] }, {
    done: (count) => `Discarded job ${job.id}'s worktree and branch ${job.worktree.branch} (${count} dropped).`,
    empty: `Discarded job ${job.id}'s worktree and branch ${job.worktree.branch}; it had no changes.`,
  });
  return EXIT.OK;
}
