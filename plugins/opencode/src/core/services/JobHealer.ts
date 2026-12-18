import { Context, Effect, Layer } from "effect";
import { autoHealJobs, healableJobs, healJobs, type HealAction } from "../../lib/auto-heal.ts";
import { workspaceJobs, type StoredJob } from "../../lib/job-control.ts";
import { CommandFailedError, messageOf } from "../errors.ts";

export type { HealAction };

/** What healing did, or would do, to one job. */
export interface HealEntry {
  readonly id: string;
  readonly action: HealAction;
  readonly details: Readonly<Record<string, unknown>> | undefined;
}

/** Reconciles jobs whose worker may have exited after OpenCode finished them. */
export class JobHealer extends Context.Service<JobHealer, {
  /** Heal the given jobs of a workspace, or all of them. */
  readonly heal: (workspace: string, jobIds?: ReadonlyArray<string>) => Effect.Effect<void, CommandFailedError>;
  /** The given jobs that may have finished on the server unnoticed: active, with a session, and no live worker. */
  readonly healable: (workspace: string, jobIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
  /** Heal the given jobs one at a time and report each change; `dryRun` writes nothing. */
  readonly healEach: (workspace: string, jobIds: ReadonlyArray<string>, options: { readonly dryRun: boolean }) => Effect.Effect<ReadonlyArray<HealEntry>, CommandFailedError>;
}>()("opencode/JobHealer") {}

const jobsOf = (workspace: string, jobIds: ReadonlyArray<string> | undefined): StoredJob[] =>
  workspaceJobs(workspace).filter((job) => jobIds === undefined || jobIds.includes(job.id));

const failed = (cause: unknown) => new CommandFailedError({ message: messageOf(cause), cause });

export const JobHealerLive = Layer.succeed(JobHealer, {
  heal: (workspace, jobIds) => Effect.tryPromise({ try: () => healJobs(workspace, jobsOf(workspace, jobIds)), catch: failed }),
  healable: (workspace, jobIds) => Effect.sync(() => healableJobs(jobsOf(workspace, jobIds)).map((job) => job.id)),
  healEach: (workspace, jobIds, { dryRun }) =>
    Effect.tryPromise({ try: () => autoHealJobs(workspace, jobsOf(workspace, jobIds), { dryRun }), catch: failed }).pipe(
      Effect.map(({ actions }) => actions),
    ),
});
