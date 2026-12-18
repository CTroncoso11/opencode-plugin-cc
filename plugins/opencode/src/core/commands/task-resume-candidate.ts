import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { isActiveJob, latestTaskSession, workspaceJobs } from "../../lib/job-control.ts";
import { commandInput } from "../cli.ts";
import { TaskResumeCandidateOptions } from "../domain/flags.ts";
import { loadPacks } from "../legacy.ts";
import { CompanionConfig, CompanionConfigLive } from "../services/CompanionConfig.ts";
import { JobHealer, JobHealerLive } from "../services/JobHealer.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

/** The newest task session the current Claude session may resume. */
export const taskResumeCandidate = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, workspace } = yield* commandInput(argv, TaskResumeCandidateOptions);
    yield* (yield* JobHealer).heal(workspace);
    const { claudeSessionId } = yield* CompanionConfig;
    const lastTask = latestTaskSession(workspaceJobs(workspace), claudeSessionId, (job) => job.status === "completed" || isActiveJob(job));
    const result = {
      available: lastTask !== null,
      jobId: lastTask?.id ?? null,
      opencodeSessionId: lastTask?.opencodeSessionId ?? null,
    };
    yield* Console.log(options.json
      ? JSON.stringify(result)
      : result.available ? `Resumable session: ${result.opencodeSessionId}` : "No resumable session.");
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(CompanionConfigLive, JobHealerLive, WorkspaceOnGit);
