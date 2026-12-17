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
  const { files, leftover, state } = await discardIsolatedJob(workspace, job);
  const kept = {
    applied: "its changes stay applied in the workspace",
    undone: "its applied changes were already undone",
    discarded: "its changes were already discarded",
  };
  printChangeResult(options, { job: job.id, workspace, action: "discard", applied: true, files, conflicts: [], leftover, state }, {
    done: (count) => `Discarded job ${job.id}'s worktree and branch ${job.worktree.branch} (${count} dropped).`,
    empty: state === "pending"
      ? `Discarded job ${job.id}'s worktree and branch ${job.worktree.branch}; it had no changes.`
      : `Removed job ${job.id}'s leftover worktree and branch ${job.worktree.branch}; ${kept[state] ?? `its state stays ${state}`}.`,
  });
  return EXIT.OK;
}
