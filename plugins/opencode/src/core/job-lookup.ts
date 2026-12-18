// Find a job by reference across the workspaces with state, on StateStore.

import { Effect } from "effect";
import { matchJobReference, type JobMatch, type JobRecord } from "./domain/job.ts";
import { NotFoundError } from "./errors.ts";
import { StateStore } from "./services/StateStore.ts";

export interface LocatedJob extends JobMatch<JobRecord> {
  readonly workspace: string;
}

/** Find a job by ID or prefix in `workspace`, then in every other workspace with state. */
export const locateJob = (ref: string, workspace: string) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const local = matchJobReference((yield* store.load(workspace)).jobs, ref);
    if (local.job || local.ambiguous) return { ...local, workspace } satisfies LocatedJob;
    const others = (yield* store.listWorkspaces)
      .filter((entry) => entry.workspace !== workspace)
      .flatMap((entry) => entry.jobs.map((job) => ({ job, owner: entry.workspace })));
    const found = matchJobReference(others.map((entry) => ({ ...entry, id: entry.job.id })), ref);
    return { job: found.job?.job ?? null, ambiguous: found.ambiguous, workspace: found.job?.owner ?? workspace } satisfies LocatedJob;
  });

/** The job a reference names and the workspace that owns it; NotFoundError when none or several match. */
export const requireJob = (ref: string, workspace: string) =>
  Effect.gen(function* () {
    const located = yield* locateJob(ref, workspace);
    if (located.ambiguous) return yield* new NotFoundError({ message: `Job reference "${ref}" matches more than one job. Use a longer ID.` });
    if (!located.job) return yield* new NotFoundError({ message: `No job found for "${ref}".` });
    return { job: located.job, workspace: located.workspace };
  });
