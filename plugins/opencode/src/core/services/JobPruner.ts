import { Clock, Context, Effect, Layer } from "effect";
import { pruneWorkspace, type PruneReport, type Retention } from "../../lib/prune.ts";
import { messageOf, StateError } from "../errors.ts";

export type { PruneReport };

export interface PruneRequest extends Retention {
  readonly dryRun: boolean;
}

/** Removes old jobs and their files from the state folder. */
export class JobPruner extends Context.Service<JobPruner, {
  /** Drop the jobs beyond the retention limits and delete their files and old orphan files; a dry run only reports. */
  readonly prune: (workspace: string, request: PruneRequest) => Effect.Effect<PruneReport, StateError>;
  /** Remove the snapshot refs of jobs the workspace no longer has; failures are ignored. */
  readonly sweepSnapshots: (workspace: string) => Effect.Effect<void>;
}>()("opencode/JobPruner") {}

export const JobPrunerLive = Layer.succeed(JobPruner, {
  prune: (workspace, request) =>
    Clock.currentTimeMillis.pipe(Effect.flatMap((now) => Effect.try({
      try: () => pruneWorkspace(workspace, { ...request, now }),
      catch: (cause) => new StateError({ message: messageOf(cause), cause }),
    }))),
  sweepSnapshots: (workspace) =>
    Effect.tryPromise(async () => {
      const { sweepSnapshots } = await import("../../../scripts/lib/isolation.mjs");
      await sweepSnapshots(workspace);
    }).pipe(Effect.ignore),
});
