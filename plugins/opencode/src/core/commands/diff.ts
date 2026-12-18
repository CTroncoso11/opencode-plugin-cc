import path from "node:path";
import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { DiffOptions } from "../domain/ux-flags.ts";
import { UsageError } from "../errors.ts";
import { jobPatch } from "../job-patch.ts";
import { requireJob } from "../job-lookup.ts";
import { runShowing } from "../open-target.ts";
import { ProcessLive } from "../services/Process.ts";
import { StateStore, StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import { WorktreeLive } from "../services/Worktree.ts";
import { writeTextFile } from "../text-file.ts";

const EDITOR = "code";

export const diff = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional, workspace: cwdWorkspace } = yield* commandInput(argv, DiffOptions);
    const ref = positional[0];
    if (!ref) return yield* new UsageError({ message: "Name the job: pass its ID, a unique prefix, last or @<name>." });
    if (options.out !== undefined && options.open !== true) return yield* new UsageError({ message: "--out goes with --open." });
    const { job, workspace } = yield* requireJob(ref, cwdWorkspace);
    const change = yield* jobPatch(workspace, job);
    const empty = change.patch.trim() === "";
    let file: string | null = null;
    if (options.open === true && !empty) {
      const root = yield* (yield* StateStore).stateRoot(workspace);
      file = yield* writeTextFile(options.out === undefined ? path.join(root, "jobs", `${job.id}.diff`) : path.resolve(workspace, options.out), change.patch);
      yield* runShowing(EDITOR, [file], "Could not open VS Code (is the `code` command in PATH?)");
    }
    if (options.json) {
      yield* Console.log(JSON.stringify({ job: job.id, files: change.files, stat: change.stat, lines: change.lines, patch: change.patch, file, opened: file !== null }));
    } else if (empty) {
      yield* Console.log(`Job ${job.id} changed no files.`);
    } else if (file) {
      yield* Console.log(`Opened the diff of job ${job.id} in VS Code: ${file}\n${change.stat}`);
    } else {
      yield* Console.log(change.patch);
    }
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(StateStoreWithLock, WorkspaceOnGit, WorktreeLive, ProcessLive);
