import { Clock, Context, Effect, Layer } from "effect";
import { loadExtensions } from "../../lib/extensions.ts";
import { hasState, planPrune, removeJobFiles, type PrunePlan, type PruneReport, type Retention } from "../../lib/prune.ts";
import { loadState } from "../../lib/state.ts";
import { pruneResources, resourceFields } from "../resources.ts";
import { commandFailed, stateError, type CommandFailedError, type LockTimeoutError, type StateError } from "../errors.ts";
import { Process, ProcessLive } from "./Process.ts";
import { StateStore, StateStoreWithLock } from "./StateStore.ts";
import { Worktree, WorktreeLive } from "./Worktree.ts";

export type { PruneReport };

export interface PruneRequest extends Retention {
  readonly dryRun: boolean;
}

/** Removes old jobs and their files from the state folder. */
export class JobPruner extends Context.Service<JobPruner, {
  /**
   * Drop the jobs beyond the retention limits and delete their files and old
   * orphan files; a dry run only reports. The extension packs are loaded
   * first, so the jobs they retain (pinned ones, for example) are kept.
   */
  readonly prune: (workspace: string, request: PruneRequest) => Effect.Effect<PruneReport, CommandFailedError | StateError | LockTimeoutError>;
  /** Remove the snapshot refs of jobs the workspace no longer has; failures are ignored. */
  readonly sweepSnapshots: (workspace: string) => Effect.Effect<void>;
}>()("opencode/JobPruner") {}


const JobPrunerOnStore = Layer.effect(JobPruner, Effect.gen(function* () {
  const store = yield* StateStore;
  const processes = yield* Process;
  const worktrees = yield* Worktree;

  const plan = (workspace: string, retention: Retention, dryRun: boolean, now: number): Effect.Effect<PrunePlan | null, StateError | LockTimeoutError> => {
    if (!hasState(workspace)) return Effect.succeed(null);
    if (dryRun) return Effect.try({ try: () => planPrune(loadState(workspace), { ...retention, now }), catch: stateError });
    return store.modify(workspace, (state) => {
      const next = planPrune(state, { ...retention, now });
      return [next, { ...state, jobs: next.kept }];
    });
  };

  return {
    prune: (workspace, { dryRun, ...retention }) =>
      Effect.gen(function* () {
        yield* Effect.tryPromise({ try: loadExtensions, catch: commandFailed });
        const now = yield* Clock.currentTimeMillis;
        const planned = yield* plan(workspace, retention, dryRun, now);
        const report = yield* Effect.try({ try: () => removeJobFiles(workspace, planned, { dryRun, now }), catch: stateError });
        return { ...report, ...resourceFields(yield* pruneResources(workspace, { days: retention.days ?? 0, dryRun, now }).pipe(Effect.provideService(Worktree, worktrees))) };
      }),
    sweepSnapshots: (workspace) =>
      Effect.tryPromise(() => import("../task-isolation.ts")).pipe(
        Effect.flatMap(({ sweepSnapshots }) => sweepSnapshots(workspace).pipe(Effect.provideService(Process, processes))),
        Effect.ignore,
      ),
  };
}));

export const JobPrunerLive = JobPrunerOnStore.pipe(Layer.provide(Layer.mergeAll(ProcessLive, StateStoreWithLock, WorktreeLive)));
