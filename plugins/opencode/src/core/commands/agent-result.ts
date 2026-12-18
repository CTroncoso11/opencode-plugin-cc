import { Console, Effect } from "effect";
import { readJobReport, reportExitCode } from "../../lib/cli.ts";
import { renderResult } from "../../lib/render.ts";
import { outputExcerpt, writeFullReport } from "../../lib/report-summary.ts";
import { commandInput } from "../cli.ts";
import { agentResultOf } from "../domain/agent-result.ts";
import { AgentResultOptions } from "../domain/integrations.ts";
import { WAITING_STATUS } from "../domain/inbox.ts";
import { UsageError } from "../errors.ts";
import { legacy, loadPacks } from "../legacy.ts";
import { requireJob } from "../job-lookup.ts";
import { currentJob, jobView, layer as statusLayer } from "./status.ts";
import { latestShown, settledAttempt } from "./result.ts";

/**
 * The typed result of the settled last attempt of a job (or of the newest
 * finished job without a reference). It also writes the full report file the
 * result points to. Failures are those of the lookups, the heal and the report read.
 */
export const agentResult = (ref: string | undefined, cwdWorkspace: string) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const target = ref === undefined
      ? { workspace: cwdWorkspace, job: yield* latestShown(cwdWorkspace) }
      : yield* requireJob(ref, cwdWorkspace);
    const last = yield* settledAttempt(target.workspace, target.job);
    const located = yield* currentJob(last.id, target.workspace);
    if (!located.found) return yield* new UsageError({ message: `Job ${last.id} is no longer in ${target.workspace}.` });
    const view = yield* jobView(located.workspace, located.job);
    const { job, data } = yield* legacy(() => readJobReport(located.workspace, last.id));
    const reportJob = located.job;
    const waiting = job["status"] === WAITING_STATUS;
    const shown = outputExcerpt(reportJob, data);
    const reportFile = waiting ? null : yield* legacy(() => writeFullReport(located.workspace, last.id, renderResult(reportJob, data)));
    const exitCode = reportExitCode(job);
    return { exitCode, result: agentResultOf({ view, summary: shown?.text ?? null, exitCode, reportFile }) };
  });

export const agentResultCommand = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { positional, workspace } = yield* commandInput(argv, AgentResultOptions);
    const { result, exitCode } = yield* agentResult(positional[0], workspace);
    yield* Console.log(JSON.stringify(result, null, 2));
    return exitCode;
  });

export const layer = statusLayer;
