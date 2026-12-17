import { EXIT } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { applyIsolatedJob, requireFinishedJob } from "../lib/isolation.mjs";
import { printChangeResult } from "../lib/change-output.mjs";

export const schema = {
  booleanOptions: ["keep", "json"],
};

export async function run(argv) {
  const { options, positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const { job, workspace } = await requireFinishedJob(positional[0], cwdWorkspace);
  const result = await applyIsolatedJob(workspace, job, { keep: options.keep === true });
  printChangeResult(options, { job: job.id, workspace, action: "apply", ...result }, {
    done: (files) => `Applied ${files} from job ${job.id} to ${workspace}${result.kept ? `; the worktree is kept at ${job.worktree.path}` : "; the worktree was removed"}.`,
    empty: `Job ${job.id} changed no files${result.kept ? "" : "; the worktree was removed"}.`,
    conflict: `Nothing was applied: these files conflict with the workspace. The worktree is kept at ${job.worktree.path}.`,
  });
  return result.applied ? EXIT.OK : EXIT.FAILED;
}
