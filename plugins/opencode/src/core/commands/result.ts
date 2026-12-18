import { Effect } from "effect";
import { refreshBackgroundJobs } from "../../../scripts/lib/progress.mjs";
import { printJobReport, requireJob } from "../../lib/cli.ts";
import type { ExitCode } from "../../lib/errors.ts";
import { findJob, isActiveJob, isFinishedJob, sortNewestFirst, workspaceJobs, type StoredJob } from "../../lib/job-control.ts";
import { ResultOptions } from "../domain/flags.ts";
import { WAITING_STATUS } from "../domain/inbox.ts";
import { JobRunningError, NotFoundError, type CompanionFailure } from "../errors.ts";
import { attemptIds, isSettled, lastAttemptOf } from "../escalation.ts";
import { extendedCommandInput, legacy, legacyPromise, loadPacks } from "../legacy.ts";
import { JobHealer, JobHealerLive } from "../services/JobHealer.ts";

const RESULT_SCHEMA = {};

/**
 * Print the report of the last attempt of `job`: with --escalate a failed
 * job hands over to the retry that replaced it. A job waiting for input
 * prints its report with the pending questions.
 */
const printLatestAttempt = (workspace: string, job: StoredJob): Effect.Effect<ExitCode, CompanionFailure, JobHealer> =>
  Effect.gen(function* () {
    yield* (yield* JobHealer).heal(workspace, attemptIds(workspace, job));
    const last = lastAttemptOf(workspace, findJob(workspace, job.id) ?? job);
    if (last.status !== WAITING_STATUS && !isSettled(last)) {
      const state = isActiveJob(last) ? `still ${last.status}` : "failed and is starting a retry";
      const via = last.id === job.id ? "" : ` (retry of ${job.id})`;
      return yield* new JobRunningError({ message: `Job ${last.id}${via} is ${state}. Use wait-and-result ${job.id}.` });
    }
    yield* legacyPromise(() => refreshBackgroundJobs(workspace, [last], { persist: true }));
    return yield* legacy(() => printJobReport(workspace, last.id));
  });

/** The newest finished or waiting job of the workspace, after healing its jobs. */
const latestShown = (workspace: string) =>
  Effect.gen(function* () {
    yield* (yield* JobHealer).heal(workspace);
    const shown = workspaceJobs(workspace).filter((job) => isFinishedJob(job) || job.status === WAITING_STATUS);
    const [job] = sortNewestFirst(shown);
    if (!job) return yield* new NotFoundError({ message: `No finished or waiting job in ${workspace}.` });
    return job;
  });

export const result = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, JobHealer> =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { positional, workspace: cwdWorkspace } = yield* extendedCommandInput(argv, ResultOptions, RESULT_SCHEMA, "result");
    const ref = positional[0];
    if (!ref) return yield* printLatestAttempt(cwdWorkspace, yield* latestShown(cwdWorkspace));
    const { job, workspace } = yield* legacy(() => requireJob(ref, cwdWorkspace));
    return yield* printLatestAttempt(workspace, job);
  });

export const layer = JobHealerLive;
