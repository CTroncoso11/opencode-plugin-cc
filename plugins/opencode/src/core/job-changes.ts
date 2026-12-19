// What a job changed: git snapshots in a repository; outside git, OpenCode's
// session diff, or else the files and lines the session's write tools touched.

import { Effect, Option } from "effect";
import {
  diffEntries, formatDiffStat, toolChanges, turnRange, type JobChanges, type MessageClient, type SessionDiffClient,
} from "../lib/session-changes.ts";
import { promiseMessages, sessionMessages } from "./opencode/usage.ts";
import { Git } from "./services/Git.ts";
import { request } from "./services/OpenCode.ts";

export interface SessionDiffOptions {
  readonly directory?: string | undefined;
  readonly sinceMs?: number | undefined;
  /** The window's messages; saves a second read. */
  readonly messages?: ReadonlyArray<unknown> | undefined;
}

/**
 * The files a session changed since `sinceMs`: session.diff over the user
 * turns in that window when it lists any, else the files its write tools
 * touched (OpenCode keeps no diff outside git). Without a range session.diff
 * covers only the last turn, so the range is always given. Null when the
 * server cannot tell.
 */
export const sessionDiffChanges = (
  client: SessionDiffClient | MessageClient,
  sessionId: string,
  { directory, sinceMs = 0, messages }: SessionDiffOptions = {},
): Effect.Effect<JobChanges | null> =>
  Effect.gen(function* () {
    const window = messages ?? Option.getOrNull(yield* sessionMessages(promiseMessages(client), sessionId, sinceMs).pipe(Effect.option));
    if (!window) return null;
    const range = turnRange(window);
    if (range && "getSessionDiff" in client) {
      const entries = yield* request(() => client.getSessionDiff(sessionId, range)).pipe(Effect.map(diffEntries), Effect.orElseSucceed(() => []));
      if (entries.length) {
        return {
          files: entries.map((entry) => entry.file),
          stat: formatDiffStat(entries),
          lines: entries.reduce((sum, entry) => sum + (entry.additions ?? 0) + (entry.deletions ?? 0), 0),
          source: "session",
        } satisfies JobChanges;
      }
    }
    return { ...toolChanges(window, directory), source: "tools" } satisfies JobChanges;
  });

export interface ChangesWhere extends SessionDiffOptions {
  readonly directory: string;
  readonly before?: string | null | undefined;
  readonly client?: SessionDiffClient | MessageClient | undefined;
  readonly sessionId?: string | undefined;
}

/**
 * Files and lines a job changed. With a snapshot from `Git.snapshot` the
 * answer comes from git; outside git from sessionDiffChanges. Null when it
 * cannot be known.
 */
export const jobChanges = ({ directory, before, client, sessionId, sinceMs = 0, messages }: ChangesWhere) =>
  Effect.gen(function* () {
    if (before) {
      const changes = yield* (yield* Git).changes(directory, before);
      return Option.isSome(changes) ? { ...changes.value, source: "git" } satisfies JobChanges : null;
    }
    if (!client || !sessionId) return null;
    return yield* sessionDiffChanges(client, sessionId, { directory, sinceMs, messages });
  });
