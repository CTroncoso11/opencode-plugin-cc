import { Effect, Layer } from "effect";
import { runRoutedTask } from "../../../scripts/lib/model-routing.mjs";
import { workspaceOption } from "../../lib/args.ts";
import { EXIT } from "../../lib/errors.ts";
import { findJob } from "../../lib/job-control.ts";
import { isRecord } from "../../lib/json.ts";
import { commandInput } from "../cli.ts";
import { TaskWorkerOptions } from "../domain/flags.ts";
import { NotFoundError, UsageError } from "../errors.ts";
import { legacyPromise, loadPacks } from "../legacy.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

/** The detached worker of a task job: runs the request saved on the job record. */
export const taskWorker = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, workspace } = yield* commandInput(argv, TaskWorkerOptions);
    const jobId = options["job-id"];
    if (!jobId || !workspaceOption(options)) return yield* new UsageError({ message: "task-worker needs --job-id and --cwd." });
    const request = findJob(workspace, jobId)?.["request"];
    if (!isRecord(request) || !request["taskText"]) {
      return yield* new NotFoundError({ message: `No queued task ${jobId} in ${workspace}.` });
    }
    const last: unknown = yield* legacyPromise((): Promise<unknown> => runRoutedTask(workspace, jobId, request));
    return isRecord(last) && last["ok"] ? EXIT.OK : EXIT.FAILED;
  });

export const layer = Layer.mergeAll(WorkspaceOnGit);
