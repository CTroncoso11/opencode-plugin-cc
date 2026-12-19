import { Context, Effect, Layer } from "effect";
import type { HealAction } from "../../lib/auto-heal.ts";
import { healableJobs, workspaceJobs, type StoredJob } from "../../lib/job-control.ts";
import { commandFailed, type CommandFailedError } from "../errors.ts";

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

/** The healing programs load on first use, so the commands that never heal stay light. */
const healing = Effect.tryPromise({ try: () => import("../auto-heal.ts"), catch: commandFailed });

export const JobHealerLive = Layer.succeed(JobHealer, {
  heal: (workspace, jobIds) =>
    Effect.gen(function* () {
      const stuck = healableJobs(jobsOf(workspace, jobIds));
      if (stuck.length === 0) return;
      const { autoHealJobs, layer } = yield* healing;
      yield* autoHealJobs(workspace, stuck).pipe(Effect.provide(layer));
    }),
  healable: (workspace, include) => Effect.sync(() => healableJobs(workspaceJobs(workspace).filter(include))),
  healEach: (workspace, jobs, { dryRun }) =>
    Effect.gen(function* () {
      if (jobs.length > 0) yield* Effect.tryPromise({ try: async () => (await import("../../lib/extensions.ts")).loadExtensions(), catch: commandFailed });
      const { autoHealJobs, layer } = yield* healing;
      return (yield* autoHealJobs(workspace, jobs, { dryRun }).pipe(Effect.provide(layer))).actions;
    }),
});
