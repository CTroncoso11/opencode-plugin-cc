// Start a recorded task job: in the foreground with its report, or in a
// detached worker, optionally waiting for it. Shared by the subcommands that
// start task jobs. The pure parts (the blocking wait window) stay in
// src/lib/task-launch.ts, which loads this module on first use.

import fs from "node:fs";
import path from "node:path";
import { Console, Effect, Layer } from "effect";
import { printJobReport } from "../lib/cli.ts";
import { EXIT, type ExitCode } from "../lib/errors.ts";
import { isRecord, stringField, type JsonRecord } from "../lib/json.ts";
import { entryArgs } from "../lib/plugin-paths.ts";
import { runSignal } from "../lib/run-signal.ts";
import type { LaunchOptions } from "../lib/task-launch.ts";
import { attempt, CommandFailedError, type CompanionFailure } from "./errors.ts";
import { awaitJobReport, layer as waitLayer, type JobWaitServices } from "./job-wait.ts";
import { legacy } from "./legacy.ts";
import { layer as routingLayer, runRoutedTask, type RoutingServices } from "./model-routing.ts";
import { toPromise } from "./promise.ts";
import { Process, ProcessLive } from "./services/Process.ts";
import { StateStore } from "./services/StateStore.ts";
import { nowIso } from "./time.ts";

export type LaunchServices = JobWaitServices | Process | RoutingServices;

/**
 * Run `<subcommand> --job-id <jobId> --cwd <workspace>` in a detached process
 * that logs to the job's log. It is not a child of this process, so it keeps
 * running when a blocking call is killed. The job is queued before the process
 * starts and gets its pid right after, so cancel can stop it: an interruption
 * waits until the pid is stored. Gives the pid.
 */
export const spawnJobProcess = (workspace: string, jobId: string, subcommand: string): Effect.Effect<number, CompanionFailure, Process | StateStore> =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const logFile = yield* store.jobLogPath(workspace, jobId);
    yield* attempt(() => fs.mkdirSync(path.dirname(logFile), { recursive: true }));
    yield* store.upsertJob(workspace, { id: jobId, status: "queued", phase: "queued", logFile });
    const args = entryArgs("opencode-companion.mjs", [subcommand, "--job-id", jobId, "--cwd", workspace]);
    const pid = yield* (yield* Process).spawnOrphan(process.execPath, args, { cwd: workspace, logFile }).pipe(
      Effect.mapError((failure) => new CommandFailedError({ message: `Worker did not start: ${failure.message}` })),
      Effect.tapError((failure) =>
        nowIso.pipe(Effect.flatMap((completedAt) =>
          store.upsertJob(workspace, { id: jobId, status: "failed", phase: "failed", completedAt, errorMessage: failure.message }))),
      ),
    );
    yield* store.upsertJob(workspace, { id: jobId, pid });
    return pid;
  }).pipe(Effect.uninterruptible);

/**
 * Start the background worker of a task job. The worker reads the prompt from
 * the job record, so the prompt never passes through a command line.
 */
export const startTaskWorker = (workspace: string, jobId: string) => spawnJobProcess(workspace, jobId, "task-worker");

/** Start a task job recorded by createJobRecord with its request; gives the exit code. */
export const launchTask = (
  workspace: string,
  job: { readonly id: string; readonly request?: unknown },
  { background = false, wait = null }: LaunchOptions = {},
): Effect.Effect<ExitCode, CompanionFailure, LaunchServices> =>
  Effect.gen(function* () {
    if (background || wait) {
      yield* startTaskWorker(workspace, job.id);
      if (wait) {
        yield* Console.error(`OpenCode task started: ${job.id}`);
        return yield* awaitJobReport(workspace, job.id, wait);
      }
      yield* Console.log(`OpenCode task started in background: ${job.id}`);
      yield* Console.log(`Workspace: ${workspace}`);
      return EXIT.OK;
    }
    const request: JsonRecord = isRecord(job.request) ? job.request : {};
    const last: unknown = yield* runRoutedTask(workspace, job.id, request);
    return yield* legacy(() => printJobReport(workspace, stringField(last, "jobId") ?? job.id));
  });

/** The services of the programs above. */
export const layer = Layer.mergeAll(waitLayer, routingLayer, ProcessLive);

export const spawnJobProcessPromise = (workspace: string, jobId: string, subcommand: string): Promise<number> =>
  toPromise(spawnJobProcess(workspace, jobId, subcommand).pipe(Effect.provide(layer)));

export const launchTaskPromise = (workspace: string, job: { readonly id: string; readonly request?: unknown }, options?: LaunchOptions): Promise<ExitCode> =>
  toPromise(launchTask(workspace, job, options).pipe(Effect.provide(layer)), runSignal());
