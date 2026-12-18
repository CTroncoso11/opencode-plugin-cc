import { Clock, Effect, Layer } from "effect";
import { escalationChain, routeModel } from "../../lib/model-routing.ts";
import { isolateLateWriter, isolationMode, taskIsolation } from "../../lib/isolation.ts";
import { readPrompt } from "../../lib/args.ts";
import { connectChecked, requireJob } from "../../lib/cli.ts";
import { getConfig } from "../../lib/config.ts";
import type { ExitCode } from "../../lib/errors.ts";
import { isActiveJob, latestTaskSession, workspaceJobs } from "../../lib/job-control.ts";
import { isRecord, stringField } from "../../lib/json.ts";
import { blockingWait, launchTask } from "../../lib/task-launch.ts";
import { TASK_SCHEMA } from "../../lib/task-options.ts";
import { createJobRecord } from "../../lib/tracked-jobs.ts";
import { layer as approvalLayer, startApproval } from "../approval.ts";
import { TaskOptions, type TaskFlags } from "../domain/flags.ts";
import { UsageError, type CompanionFailure } from "../errors.ts";
import { extendedCommandInput, legacy, legacyPromise, loadPacks } from "../legacy.ts";
import { CompanionConfig, CompanionConfigLive } from "../services/CompanionConfig.ts";
import type { Settings } from "../services/Settings.ts";
import type { StateStore } from "../services/StateStore.ts";

/**
 * The OpenCode session of an earlier task, for --resume-job. Unlike
 * --resume-last it names one job, so parallel callers never pick up each
 * other's sessions.
 */
const resumableSession = (ref: string, workspace: string) =>
  Effect.gen(function* () {
    const { job, workspace: owner } = yield* legacy(() => requireJob(ref, workspace));
    if (owner !== workspace) {
      return yield* new UsageError({ message: `Job ${job.id} ran in ${owner}; pass --cwd ${owner} to resume it.` });
    }
    if (job.type !== "task" || !job.opencodeSessionId) {
      return yield* new UsageError({ message: `Job ${job.id} has no OpenCode task session to resume.` });
    }
    if (isActiveJob(job)) {
      return yield* new UsageError({ message: `Job ${job.id} is still ${job.status}; wait for it before resuming its session.` });
    }
    return job.opencodeSessionId;
  });

const resumeSessionOf = (options: TaskFlags, workspace: string) =>
  Effect.gen(function* () {
    if (options["resume-job"]) return yield* resumableSession(options["resume-job"], workspace);
    if (!options["resume-last"]) return null;
    const { claudeSessionId } = yield* CompanionConfig;
    return latestTaskSession(workspaceJobs(workspace), claudeSessionId)?.opencodeSessionId ?? null;
  });

export const task = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, CompanionConfig | StateStore | Settings> =>
  Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    yield* loadPacks;
    const { options, raw, positional, workspace } = yield* extendedCommandInput(argv, TaskOptions, TASK_SCHEMA, "task", { startsJob: (parsed) => !parsed["approve"] });
    const wait = yield* legacy(() => blockingWait(raw, startedAt));
    if (options.approve) {
      return yield* startApproval({ workspace, ref: String(raw["resume-job"]), options: raw, noteWords: positional, wait });
    }

    const taskText = yield* legacy(() => readPrompt(raw, positional));
    if (!taskText) {
      return yield* new UsageError({ message: "No task text. Pass the prompt as text, with --prompt-file <path>, or with --prompt-file - to read stdin." });
    }
    if ([options["resume-last"], options["resume-job"], options.fresh].filter(Boolean).length > 1) {
      return yield* new UsageError({ message: "Use only one of --resume-last, --resume-job and --fresh." });
    }

    const isWrite = options.agent !== "plan";
    const agentName = options.agent ?? "build";
    const routed: unknown = yield* legacy((): unknown => routeModel(options.model, workspace, "task"));
    const model = stringField(routed, "model");
    const routing = isRecord(routed) && isRecord(routed["routing"]) ? routed["routing"] : {};
    if (options.escalate) {
      const flag = options.escalate;
      yield* legacy(() => {
        const { escalate, profiles } = getConfig(workspace);
        return escalationChain(flag, { escalate: [...escalate], profiles: { ...profiles } });
      });
    }
    const resumeSessionId = yield* resumeSessionOf(options, workspace);
    yield* legacyPromise(() => connectChecked(workspace, model, { agent: options.agent }));

    const request = { taskText, agentName, isWrite, resumeSessionId, model: model ?? null, profile: routing["profile"] ?? null, flags: raw };
    const isolationRequest = { mode: isolationMode(raw), isWrite, resumeSessionId };
    const isolation: unknown = yield* legacyPromise((): Promise<unknown> => taskIsolation(workspace, isolationRequest));
    const created = yield* legacy(() => createJobRecord(workspace, "task", {
      agent: agentName, model: request.model, resumeSessionId, request, routing, ...(isRecord(isolation) ? isolation : {}),
    }));
    const job = yield* legacyPromise(() => isolateLateWriter(workspace, created, isolationRequest));
    return yield* legacyPromise(() => launchTask(workspace, job, { background: options.background === true, wait }));
  });

export const layer = Layer.mergeAll(CompanionConfigLive, approvalLayer);
