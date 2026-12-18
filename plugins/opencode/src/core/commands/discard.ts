import { Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import type { IsolationState } from "../domain/worktree.ts";
import { DiscardOptions } from "../domain/flags.ts";
import { discardIsolatedJob, finishedJob, isolatedWorktree, printChange } from "../isolation.ts";
import { loadPacks } from "../legacy.ts";
import { StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import { WorktreeLive } from "../services/Worktree.ts";

const KEPT: Readonly<Record<Exclude<IsolationState, "pending">, string>> = {
  applied: "its changes stay applied in the workspace",
  undone: "its applied changes were already undone",
  discarded: "its changes were already discarded",
};

export const discard = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, positional, workspace: cwdWorkspace } = yield* commandInput(argv, DiscardOptions);
    const { job, workspace } = yield* finishedJob(positional[0], cwdWorkspace);
    const worktree = yield* isolatedWorktree(job);
    const { files, leftover, state } = yield* discardIsolatedJob(workspace, job, worktree);
    yield* printChange(options, { job: job.id, workspace, action: "discard", applied: true, files, conflicts: [], leftover, state }, {
      done: (count) => `Discarded job ${job.id}'s worktree and branch ${worktree.branch} (${count} dropped).`,
      empty: state === "pending"
        ? `Discarded job ${job.id}'s worktree and branch ${worktree.branch}; it had no changes.`
        : `Removed job ${job.id}'s leftover worktree and branch ${worktree.branch}; ${KEPT[state]}.`,
    });
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(StateStoreWithLock, WorkspaceOnGit, WorktreeLive);
