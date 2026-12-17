import { Clock, Console, Effect, Option } from "effect";
import { renderStatus } from "../../../scripts/lib/render.mjs";
import { EXIT } from "../../lib/errors.ts";
import { commandInput, defineOptions, Flag } from "../cli.ts";
import {
  breadcrumbOf, buildSnapshot, enrichJob, isActiveJob, matchJobReference, PHASE_LOG_LINES, sortNewestFirst, toJobView,
  type EnrichedJob, type JobMatch, type StoredJob,
} from "../domain/job.ts";
import { CompanionConfig } from "../services/CompanionConfig.ts";
import { JobHealer } from "../services/JobHealer.ts";
import { OpenCode } from "../services/OpenCode.ts";
import { StateStore } from "../services/StateStore.ts";

const OPTIONS = defineOptions({ json: Flag, all: Flag });

export const STATUS_SCHEMA_VERSION = 1;
/** Breadcrumb lookups for running jobs share the service; a slow one is left out. */
export const BREADCRUMB_TIMEOUT = "5 seconds";
const BREADCRUMB_CONCURRENCY = 4;

interface LocatedJob extends JobMatch<StoredJob> {
  readonly workspace: string;
}

/** Find a job by ID or prefix in `workspace`, then in every other workspace with state. */
const locateJob = (ref: string, workspace: string) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const local = matchJobReference((yield* store.load(workspace)).jobs, ref);
    if (local.job || local.ambiguous) return { ...local, workspace } satisfies LocatedJob;
    const others = (yield* store.listWorkspaces)
      .filter((entry) => entry.workspace !== workspace)
      .flatMap((entry) => entry.jobs.map((job) => ({ ...job, owner: entry.workspace })));
    const found = matchJobReference(others, ref);
    return { ...found, workspace: found.job?.owner ?? workspace } satisfies LocatedJob;
  });

const enrich = (workspace: string) => (job: StoredJob) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const logTail = isActiveJob(job) ? yield* (yield* StateStore).readLogTail(workspace, job.id, PHASE_LOG_LINES) : [];
    return enrichJob(job, now, logTail);
  });

const view = (workspace: string) => (job: EnrichedJob) =>
  Effect.gen(function* () {
    const logFile = yield* (yield* StateStore).jobLogPath(workspace, job.id);
    return toJobView(job, workspace, logFile);
  });

/** Add what each running job is doing now, as reported by its OpenCode session. */
const withBreadcrumbs = <J extends EnrichedJob>(jobs: ReadonlyArray<J>, workspace: string) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode;
    return yield* Effect.forEach(jobs, (job) => {
      if (!job.opencodeSessionId) return Effect.succeed(job);
      return opencode.lastActivity(job.opencodeSessionId, workspace).pipe(
        Effect.timeoutOption(BREADCRUMB_TIMEOUT),
        Effect.map((activity) => {
          const latest = Option.getOrUndefined(Option.flatten(activity));
          const breadcrumb = latest && breadcrumbOf(latest);
          return breadcrumb === undefined ? job : { ...job, breadcrumb };
        }),
      );
    }, { concurrency: BREADCRUMB_CONCURRENCY });
  });

const singleJob = (ref: string, cwdWorkspace: string, json: boolean) =>
  Effect.gen(function* () {
    const located = yield* locateJob(ref, cwdWorkspace);
    if (!located.job) {
      if (json) {
        const error = located.ambiguous ? "ambiguous" : "not_found";
        yield* Console.log(JSON.stringify({ schemaVersion: STATUS_SCHEMA_VERSION, workspaceRoot: cwdWorkspace, job: null, error }));
      } else {
        const reason = located.ambiguous ? `"${ref}" matches more than one job` : `no job found for "${ref}"`;
        yield* Console.error(`opencode-companion status: ${reason}.`);
      }
      return EXIT.NOT_FOUND;
    }
    const { workspace, job: found } = located;
    yield* (yield* JobHealer).heal(workspace, [found.id]);
    const current = (yield* (yield* StateStore).load(workspace)).jobs.find((job) => job.id === found.id) ?? found;
    const enriched = yield* enrich(workspace)(current);
    const [job = enriched] = isActiveJob(enriched) ? yield* withBreadcrumbs([enriched], workspace) : [enriched];
    const jobView = yield* view(workspace)(job);
    if (json) {
      yield* Console.log(JSON.stringify({ schemaVersion: STATUS_SCHEMA_VERSION, workspaceRoot: workspace, job: jobView }));
    } else {
      const active = isActiveJob(jobView);
      yield* Console.log(renderStatus({ running: active ? [jobView] : [], latestFinished: active ? null : jobView, recent: [] }));
    }
    return EXIT.OK;
  });

const workspaceJobs = (workspace: string, all: boolean, json: boolean) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    yield* (yield* JobHealer).heal(workspace);
    const sessionId = all ? undefined : (yield* CompanionConfig).claudeSessionId;
    const jobs = (yield* store.load(workspace)).jobs.filter((job) => !sessionId || job.sessionId === sessionId);
    const snapshot = buildSnapshot(yield* Effect.forEach(sortNewestFirst(jobs), enrich(workspace)));
    const running = yield* withBreadcrumbs(snapshot.running, workspace);

    if (!json) {
      yield* Console.log(renderStatus({ running: [...running], latestFinished: snapshot.latestFinished, recent: [...snapshot.recent] }));
      return EXIT.OK;
    }
    const toView = view(workspace);
    yield* Console.log(JSON.stringify({
      schemaVersion: STATUS_SCHEMA_VERSION,
      workspaceRoot: workspace,
      running: yield* Effect.forEach(running, toView),
      latestFinished: snapshot.latestFinished ? yield* toView(snapshot.latestFinished) : null,
      recent: yield* Effect.forEach(snapshot.recent, toView),
    }));
    return EXIT.OK;
  });

export const status = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, OPTIONS);
    const json = options.json === true;
    const [ref] = positional;
    return ref
      ? yield* singleJob(ref, workspace, json)
      : yield* workspaceJobs(workspace, options.all === true, json);
  });
