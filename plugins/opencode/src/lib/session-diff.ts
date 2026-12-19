// What a job changed: git snapshots in a repository; outside git, OpenCode's
// session diff, or else the files and lines the session's write tools touched.
// The programs are in src/core/job-changes.ts; these are the promise versions
// of them, and the pure parts are in session-changes.ts.

import { Effect } from "effect";
import * as changes from "../core/job-changes.ts";
import { toPromise } from "../core/promise.ts";
import { GitLive } from "../core/services/Git.ts";
import type { JobChanges, MessageClient, SessionDiffClient } from "./session-changes.ts";

export * from "./session-changes.ts";
export type { ChangesWhere, SessionDiffOptions } from "../core/job-changes.ts";

export const sessionDiffChanges = (
  client: SessionDiffClient | MessageClient,
  sessionId: string,
  options?: changes.SessionDiffOptions,
): Promise<JobChanges | null> => toPromise(changes.sessionDiffChanges(client, sessionId, options));

export const jobChanges = (where: changes.ChangesWhere): Promise<JobChanges | null> =>
  toPromise(changes.jobChanges(where).pipe(Effect.provide(GitLive)));
