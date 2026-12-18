import { Context, Effect, Layer } from "effect";
import { healJobs } from "../../lib/auto-heal.ts";
import { workspaceJobs } from "../../lib/job-control.ts";
import { CommandFailedError, messageOf } from "../errors.ts";

/** Reconciles jobs whose worker may have exited after OpenCode finished them. */
export class JobHealer extends Context.Service<JobHealer, {
  /** Heal the given jobs of a workspace, or all of them. */
  readonly heal: (workspace: string, jobIds?: ReadonlyArray<string>) => Effect.Effect<void, CommandFailedError>;
}>()("opencode/JobHealer") {}

export const JobHealerLive = Layer.succeed(JobHealer, {
  heal: (workspace, jobIds) =>
    Effect.tryPromise({
      try: () => healJobs(workspace, workspaceJobs(workspace).filter((job) => jobIds === undefined || jobIds.includes(job.id))),
      catch: (cause) => new CommandFailedError({ message: messageOf(cause), cause }),
    }),
});
