import { Context, Effect, Layer } from "effect";
import { tailLines } from "../../../scripts/lib/fs.mjs";
import { jobLogPath, listWorkspaceStates, loadState, updateState } from "../../../scripts/lib/state.mjs";
import { decodeJobs, decodeWorkspaceState, type WorkspaceJobs, type WorkspaceState } from "../domain/job.ts";
import { messageOf, StateError } from "../errors.ts";

/** The companion's per-workspace state: job records, settings and job logs. */
export class StateStore extends Context.Service<StateStore, {
  readonly load: (workspace: string) => Effect.Effect<WorkspaceState>;
  /** Every workspace that has state, for job lookups across folders. */
  readonly listWorkspaces: Effect.Effect<ReadonlyArray<WorkspaceJobs>>;
  readonly setReviewGate: (workspace: string, enabled: boolean) => Effect.Effect<void, StateError>;
  readonly jobLogPath: (workspace: string, jobId: string) => Effect.Effect<string>;
  /** The last `lines` non-empty lines of a job log; none when it does not exist. */
  readonly readLogTail: (workspace: string, jobId: string, lines: number) => Effect.Effect<ReadonlyArray<string>>;
}>()("opencode/StateStore") {}

export const StateStoreLive = Layer.succeed(StateStore, {
  load: (workspace) => Effect.sync(() => decodeWorkspaceState(loadState(workspace))),
  listWorkspaces: Effect.sync(() =>
    listWorkspaceStates().map((entry) => ({ workspace: entry.workspace, jobs: decodeJobs(entry.jobs) }))),
  setReviewGate: (workspace, enabled) =>
    Effect.try({
      try: () => {
        updateState(workspace, (state) => {
          const config = "config" in state && typeof state.config === "object" ? state.config : {};
          Object.assign(state, { config: { ...config, reviewGate: enabled } });
        });
      },
      catch: (cause) => new StateError({ message: messageOf(cause), cause }),
    }),
  jobLogPath: (workspace, jobId) => Effect.sync(() => jobLogPath(workspace, jobId)),
  readLogTail: (workspace, jobId, lines) => Effect.sync(() => tailLines(jobLogPath(workspace, jobId), lines)),
});
