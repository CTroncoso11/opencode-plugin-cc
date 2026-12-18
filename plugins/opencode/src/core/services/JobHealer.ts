import { Context, Effect, Layer } from "effect";
import { autoHealJobs, healableJobs, healJobs, type HealAction } from "../../lib/auto-heal.ts";
import { loadExtensions } from "../../lib/extensions.ts";
import { workspaceJobs, type StoredJob } from "../../lib/job-control.ts";
import { CommandFailedError, messageOf } from "../errors.ts";

export type { HealAction, StoredJob };

/** What healing did, or would do, to one job. */
export interface HealEntry {
  readonly id: string;
  readonly action: HealAction;
  readonly details: Readonly<Record<string, unknown>> | undefined;
}

/** Reconciles jobs whose worker may have exited after OpenCode finished them. */
export class JobHealer extends Context.Service<JobHealer, {
  /** Heal the given jobs of a workspace, or all of them. The caller loads the extension packs when it needs them. */
  readonly heal: (workspace: string, jobIds?: ReadonlyArray<string>) => Effect.Effect<void, CommandFailedError>;
  /** The jobs `include` selects that may have finished on the server unnoticed: active, with a session, and no live worker. */
  readonly healable: (workspace: string, include: (job: StoredJob) => boolean) => Effect.Effect<ReadonlyArray<StoredJob>>;
  /**
   * Heal the given jobs one at a time and report each change; `dryRun` writes
   * nothing. The extension packs are loaded first, so the jobs they retain are
   * kept when a healed record is written.
   */
  readonly healEach: (workspace: string, jobs: ReadonlyArray<StoredJob>, options: { readonly dryRun: boolean }) => Effect.Effect<ReadonlyArray<HealEntry>, CommandFailedError>;
}>()("opencode/JobHealer") {}

const jobsOf = (workspace: string, jobIds: ReadonlyArray<string> | undefined): StoredJob[] =>
  workspaceJobs(workspace).filter((job) => jobIds === undefined || jobIds.includes(job.id));

const failed = (cause: unknown) => new CommandFailedError({ message: messageOf(cause), cause });

export const JobHealerLive = Layer.succeed(JobHealer, {
  heal: (workspace, jobIds) => Effect.tryPromise({ try: () => healJobs(workspace, jobsOf(workspace, jobIds)), catch: failed }),
  healable: (workspace, include) => Effect.sync(() => healableJobs(workspaceJobs(workspace).filter(include))),
  healEach: (workspace, jobs, { dryRun }) =>
    Effect.tryPromise({
      try: async () => {
        if (jobs.length > 0) await loadExtensions();
        return (await autoHealJobs(workspace, jobs, { dryRun })).actions;
      },
      catch: failed,
    }),
});
