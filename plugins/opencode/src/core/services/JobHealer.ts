import { Context, Effect, Layer } from "effect";
import { autoHealJobs, healableJobs } from "../../../scripts/lib/auto-heal.mjs";
import { loadState } from "../../../scripts/lib/state.mjs";
import { CommandFailedError, messageOf } from "../errors.ts";

/** Reconciles jobs whose worker may have exited after OpenCode finished them. */
export class JobHealer extends Context.Service<JobHealer, {
  /** Heal the given jobs of a workspace, or all of them. */
  readonly heal: (workspace: string, jobIds?: ReadonlyArray<string>) => Effect.Effect<void, CommandFailedError>;
}>()("opencode/JobHealer") {}

export const JobHealerLive = Layer.succeed(JobHealer, {
  heal: (workspace, jobIds) =>
    Effect.tryPromise({
      try: async () => {
        const jobs = loadState(workspace).jobs
          .filter((job) => jobIds === undefined || ("id" in job && typeof job.id === "string" && jobIds.includes(job.id)));
        const stuck = healableJobs(jobs);
        if (stuck.length > 0) await autoHealJobs(workspace, stuck);
      },
      catch: (cause) => new CommandFailedError({ message: messageOf(cause), cause }),
    }),
});
