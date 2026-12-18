import { Clock, Effect } from "effect";
import { requireJob } from "../../lib/cli.ts";
import type { ExitCode } from "../../lib/errors.ts";
import { parseMaxWait } from "../../lib/job-wait.ts";
import { progressEnabled } from "../../lib/progress-text.ts";
import { WaitAndResultOptions } from "../domain/flags.ts";
import { UsageError, type CompanionFailure } from "../errors.ts";
import { awaitJobReport, layer as waitLayer, type JobWaitServices } from "../job-wait.ts";
import { extendedCommandInput, legacy, loadPacks } from "../legacy.ts";

export const DEFAULT_MAX_WAIT_SECONDS = 480;

const WAIT_AND_RESULT_SCHEMA = { valueOptions: ["max-wait"], booleanOptions: ["json", "progress", "quiet"] };

export const waitAndResult = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, JobWaitServices> =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, positional, workspace: cwdWorkspace } = yield* extendedCommandInput(argv, WaitAndResultOptions, WAIT_AND_RESULT_SCHEMA, "wait-and-result");
    const ref = positional[0];
    if (!ref) return yield* new UsageError({ message: "wait-and-result needs a job ID." });
    const maxWait = yield* legacy(() => parseMaxWait(options["max-wait"], DEFAULT_MAX_WAIT_SECONDS));
    const { job, workspace } = yield* legacy(() => requireJob(ref, cwdWorkspace));
    const startedAt = yield* Clock.currentTimeMillis;
    const progress = progressEnabled(options, process.stderr.isTTY === true);
    return yield* awaitJobReport(workspace, job.id, { startedAt, deadline: startedAt + maxWait * 1000, ...(progress ? { progress } : {}) });
  });

export const layer = waitLayer;
