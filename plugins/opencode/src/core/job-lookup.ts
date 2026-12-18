// Find a job by reference across the workspaces with state, on StateStore.

import { Effect } from "effect";
import { findJobReference, jobReferenceMiss } from "../lib/jobs.ts";
import { matchJobReference, type JobMatch, type JobRecord } from "./domain/job.ts";
import { NotFoundError } from "./errors.ts";
import { StateStore } from "./services/StateStore.ts";

export interface JobLookup extends JobMatch<JobRecord> {
  readonly workspace: string;
}

/** Find a job by reference (src/lib/jobs.ts findJobReference) in `workspace`, then in every other workspace with state. */
export const locateJob = (ref: string, workspace: string) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const local = matchJobReference((yield* store.load(workspace)).jobs, ref);
    if (local.job || local.ambiguous) return { ...local, workspace } satisfies JobLookup;
    const others = (yield* store.listWorkspaces)
      .filter((entry) => entry.workspace !== workspace)
      .flatMap((entry) => entry.jobs.map((job) => ({ job, owner: entry.workspace })));
    const found = findJobReference(others, ref, (entry) => entry.job);
    return { job: found.job?.job ?? null, ambiguous: found.ambiguous, workspace: found.job?.owner ?? workspace } satisfies JobLookup;
  });

/** The job a reference names and the workspace that owns it; NotFoundError when none or several match. */
export const requireJob = (ref: string, workspace: string) =>
  Effect.gen(function* () {
    const located = yield* locateJob(ref, workspace);
    if (located.ambiguous || !located.job) return yield* new NotFoundError({ message: jobReferenceMiss(ref, located.ambiguous) });
    return { job: located.job, workspace: located.workspace };
  });
