import { Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { UndoOptions } from "../domain/flags.ts";
import { finishedJob, printChange, undoJob } from "../isolation.ts";
import { loadPacks } from "../legacy.ts";
import { OpenCodeLive } from "../services/OpenCode.ts";
import { StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import { WorktreeLive } from "../services/Worktree.ts";

export const undo = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, positional, workspace: cwdWorkspace } = yield* commandInput(argv, UndoOptions);
    const { job, workspace } = yield* finishedJob(positional[0], cwdWorkspace);
    const dryRun = options["dry-run"] === true;
    const result = yield* undoJob(workspace, job, dryRun);
    const discards = result.action === "discard";
    const verb = discards ? "discard" : "revert";
    yield* printChange(options, { job: job.id, workspace, dryRun, ...result }, {
      done: (files) => dryRun
        ? `Undo would ${verb} ${files} from job ${job.id}${discards ? " (its isolated worktree)" : ""}.`
        : `Undid job ${job.id}: ${discards ? "discarded its isolated worktree" : `reverted ${files} in ${workspace}`}.`,
      empty: `Job ${job.id} changed no files${discards && !dryRun ? "; its worktree was removed" : ""}.`,
      conflict: "Nothing was reverted: these files changed after the job, so its changes cannot be reversed cleanly.",
    });
    return result.conflicts.length > 0 ? EXIT.FAILED : EXIT.OK;
  });

export const layer = Layer.mergeAll(OpenCodeLive, StateStoreWithLock, WorkspaceOnGit, WorktreeLive);
