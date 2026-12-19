// The change a job made, as a patch.

import { Effect } from "effect";
import { isolationState, isolationTree, jobWorktree } from "../lib/isolation-state.ts";
import { readJob } from "../lib/job-control.ts";
import { stringField } from "../lib/json.ts";
import type { JobRecord } from "./domain/job.ts";
import type { SnapshotPatch } from "./domain/worktree.ts";
import { GitError, UsageError } from "./errors.ts";
import { Worktree } from "./services/Worktree.ts";

const usage = (message: string) => new UsageError({ message });

const snapshotsGone = (error: GitError) =>
  new GitError({ message: `The job's snapshots are no longer in the repository: ${error.message}`, cause: error });

/**
 * The patch of a finished job: an isolated job's worktree (while it exists)
 * or its recorded tree; for a job that ran in the workspace, the files it
 * recorded between its before and after snapshots.
 */
export const jobPatch = (workspace: string, job: JobRecord): Effect.Effect<SnapshotPatch, UsageError | GitError, Worktree> =>
  Effect.gen(function* () {
    const worktrees = yield* Worktree;
    const stored = { ...job };
    const worktree = jobWorktree(stored);
    if (worktree) {
      if (isolationState(stored) === "pending" && (yield* worktrees.present(worktree))) return yield* worktrees.diff(workspace, worktree);
      const tree = isolationTree(stored);
      if (!tree) return yield* usage(`Job ${job.id}'s worktree is gone and its changes were not recorded.`);
      return yield* worktrees.patch(workspace, worktree.base, tree).pipe(Effect.mapError(snapshotsGone));
    }
    const before = readJob(stored).worktreeBefore;
    const after = stringField(stored, "worktreeAfter");
    if (!before || !after) return yield* usage(`Job ${job.id} has no snapshots to compare (it ran outside git, is still running, or ran with an older plugin).`);
    const files = job.filesChanged?.files ?? [];
    return yield* worktrees.patch(workspace, before, after, files.length > 0 ? files : undefined).pipe(Effect.mapError(snapshotsGone));
  });
