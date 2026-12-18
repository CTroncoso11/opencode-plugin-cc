import { Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { ApplyOptions } from "../domain/flags.ts";
import { applyIsolatedJob, finishedJob, isolatedWorktree, printChange } from "../isolation.ts";
import { loadPacks } from "../legacy.ts";
import { StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import { WorktreeLive } from "../services/Worktree.ts";

export const apply = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, positional, workspace: cwdWorkspace } = yield* commandInput(argv, ApplyOptions);
    const { job, workspace } = yield* finishedJob(positional[0], cwdWorkspace);
    const worktree = yield* isolatedWorktree(job);
    const result = yield* applyIsolatedJob(workspace, job, worktree, options.keep === true);
    yield* printChange(options, { job: job.id, workspace, action: "apply", ...result }, {
      done: (files) => `Applied ${files} from job ${job.id} to ${workspace}${result.kept ? `; the worktree is kept at ${worktree.path}` : "; the worktree was removed"}.`,
      empty: `Job ${job.id} changed no files${result.kept ? "" : "; the worktree was removed"}.`,
      conflict: `Nothing was applied: these files conflict with the workspace. The worktree is kept at ${worktree.path}.`,
    });
    return result.applied ? EXIT.OK : EXIT.FAILED;
  });

export const layer = Layer.mergeAll(StateStoreWithLock, WorkspaceOnGit, WorktreeLive);
