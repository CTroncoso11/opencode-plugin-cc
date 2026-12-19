// Live progress of a running task and the OpenCode background jobs of its session.

import { Effect, Ref } from "effect";
import { describeActivity, isOpen, progressFromUsage, summarizeBackgroundJob, type MeasuredProgress, type ProgressOptions } from "../../lib/progress.ts";
import { MAX_BACKGROUND_JOBS } from "../../lib/progress-text.ts";
import { createdAt, toolChangedFiles } from "../../lib/session-changes.ts";
import { isRecord, numberOrNull, recordOf } from "../../lib/json.ts";
import { sumUsage, type UsageMessage } from "../../lib/usage.ts";
import type { BackgroundJob } from "../domain/progress.ts";
import type { MessageSource } from "./usage.ts";
import { sessionMessages } from "./usage.ts";

/** The call that lists the background jobs of a session. */
export interface JobSource<E> {
  readonly listJobs: (sessionID: string) => Effect.Effect<unknown, E>;
}

const isList = (value: unknown): value is ReadonlyArray<unknown> => Array.isArray(value);

const startedOf = (job: unknown): number => numberOrNull(recordOf(recordOf(job)["time"])["started"]) ?? 0;

/** The background jobs (shells, subagents, media) of a session and its children; null when the server cannot list them. */
export const fetchBackgroundJobs = <E>(source: JobSource<E>, sessionId: string): Effect.Effect<BackgroundJob[] | null> =>
  source.listJobs(sessionId).pipe(
    Effect.map((listed) => (isList(listed) ? [...listed] : [])
      .sort((a, b) => startedOf(b) - startedOf(a))
      .slice(0, MAX_BACKGROUND_JOBS)
      .map(summarizeBackgroundJob)),
    Effect.catch(() => Effect.succeed(null)),
  );

/**
 * A reader of a running session's messages created at or after `sinceMs`.
 * Finished messages are kept between reads, so each read fetches only the
 * messages from the oldest unfinished one on.
 */
export const messageReader = <E>(source: MessageSource<UsageMessage, E>, sessionId: string, sinceMs = 0): Effect.Effect<Effect.Effect<unknown[], E>> =>
  Effect.gen(function* () {
    const known = new Map<unknown, unknown>();
    const from = yield* Ref.make(sinceMs);
    return Effect.gen(function* () {
      for (const message of yield* sessionMessages(source, sessionId, yield* Ref.get(from))) known.set(recordOf(message)["id"], message);
      const all = [...known.values()];
      const open = all.filter(isOpen);
      yield* Ref.set(from, Math.max(sinceMs, ...(open.length ? [Math.min(...open.map(createdAt))] : all.map(createdAt))));
      return all;
    });
  });

/** Where a task's progress is read from. */
export interface ProgressSource<E> extends JobSource<E> {
  readonly messages: MessageSource<UsageMessage, E>;
}

/**
 * Measure a running task: steps, tokens and cost so far, the current tool,
 * the files its write tools touched and the session's background jobs.
 */
export const collectProgress = <E, R = never>(
  source: ProgressSource<E>,
  sessionId: string,
  { sinceMs = 0, message, directory }: Omit<ProgressOptions, "readMessages">,
  readMessages: Effect.Effect<ReadonlyArray<unknown>, unknown, R> = sessionMessages(source.messages, sessionId, sinceMs),
): Effect.Effect<MeasuredProgress, never, R> =>
  Effect.gen(function* () {
    const [messages, backgroundJobs] = yield* Effect.all([
      readMessages.pipe(Effect.catch(() => Effect.succeed(null))),
      fetchBackgroundJobs(source, sessionId),
    ], { concurrency: "unbounded" });
    const activity = message ? describeActivity(message) : null;
    const tool = activity?.kind === "tool" ? `${activity.tool}${activity.command ? `: ${activity.command}` : ""}` : null;
    const usage = messages ? sumUsage([...messages].filter(isRecord)) : null;
    return {
      progress: progressFromUsage(usage, messages ? toolChangedFiles(messages, directory) : null, tool),
      backgroundJobs,
    };
  });
