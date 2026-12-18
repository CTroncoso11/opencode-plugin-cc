import { Clock, Console, Effect, Layer, Option } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { filterJobs, parseLimit, parseStatusFilter, type JobFilters } from "../../lib/job-filters.ts";
import { hasRunningBackgroundJobs, mergeBackgroundJobs } from "../../lib/progress-text.ts";
import { renderStatus } from "../../lib/render.ts";
import { commandInput } from "../cli.ts";
import { StatusOptions } from "../domain/flags.ts";
import {
  breadcrumbOf, buildSnapshot, enrichJob, isActiveJob, PHASE_LOG_LINES, sortNewestFirst,
  type EnrichedJob, type JobRecord, type StatusSnapshot,
} from "../domain/job.ts";
import { queueStateOf, STATUS_SCHEMA_VERSION, toJobView, type JobView } from "../domain/job-view.ts";
import type { QueueFile } from "../domain/parallel.ts";
import type { BackgroundJob } from "../domain/progress.ts";
import { fromLegacy } from "../errors.ts";
import { locateJob } from "../job-lookup.ts";
import { CompanionConfig, CompanionConfigLive } from "../services/CompanionConfig.ts";
import { JobHealer, JobHealerLive } from "../services/JobHealer.ts";
import { OpenCode, OpenCodeLive } from "../services/OpenCode.ts";
import { StateStore, StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

export { STATUS_SCHEMA_VERSION };

/** Breadcrumb lookups for running jobs share the service; a slow one is left out. */
export const BREADCRUMB_TIMEOUT = "5 seconds";
const BREADCRUMB_CONCURRENCY = 4;
const EMPTY_QUEUE: QueueFile = { runner: null, items: [] };

const ownerOf = (job: EnrichedJob, fallback: string): string => job.workspace ?? fallback;

const enrich = (fallback: string) => (job: JobRecord) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const owner = job.workspace ?? fallback;
    const logTail = isActiveJob(job) ? yield* (yield* StateStore).readLogTail(owner, job.id, PHASE_LOG_LINES) : [];
    return enrichJob(job, now, logTail);
  });

type QueuesByOwner = ReadonlyMap<string, QueueFile>;

/** Each owner workspace's queue, read once. */
const readQueues = (owners: Iterable<string>) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const unique = [...new Set(owners)];
    const queues = yield* Effect.forEach(unique, (owner) => store.readQueue(owner));
    return new Map(unique.map((owner, index) => [owner, queues[index] ?? EMPTY_QUEUE] as const));
  });

const view = (fallback: string, queues: QueuesByOwner) => (job: EnrichedJob) =>
  Effect.gen(function* () {
    const owner = ownerOf(job, fallback);
    const queue = queues.get(owner);
    const logFile = yield* (yield* StateStore).jobLogPath(owner, job.id);
    return toJobView(job, owner, logFile, queue ? queueStateOf(job, queue) : null);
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

/** The background jobs each job's session runs now, merged into what was saved (not stored). */
const withBackgroundJobs = <J extends EnrichedJob>(jobs: ReadonlyArray<J>, workspace: string) =>
  Effect.gen(function* () {
    const sessionIds = jobs.flatMap((job) => (job.opencodeSessionId ? [job.opencodeSessionId] : []));
    const fetched = yield* (yield* OpenCode).backgroundJobs(workspace, sessionIds);
    return jobs.map((job) => {
      const current: ReadonlyArray<BackgroundJob> | undefined = job.opencodeSessionId ? fetched.get(job.opencodeSessionId) : undefined;
      return current ? { ...job, backgroundJobs: mergeBackgroundJobs(job.backgroundJobs, current) } : job;
    });
  });

/** Breadcrumbs for the running jobs, then background jobs for the given ones, per owning workspace. */
const refreshLive = <J extends EnrichedJob>(running: ReadonlyArray<J>, withJobs: ReadonlyArray<J>, owner: string) =>
  Effect.all([withBreadcrumbs(running, owner), withBackgroundJobs(withJobs, owner)], { concurrency: 2 });

export type LocatedView =
  | { readonly found: true; readonly workspace: string; readonly job: EnrichedJob }
  | { readonly found: false; readonly ambiguous: boolean };

/** A job by reference, healed and enriched with what its session does now. */
export const currentJob = (ref: string, cwdWorkspace: string) =>
  Effect.gen(function* () {
    const located = yield* locateJob(ref, cwdWorkspace);
    if (!located.job) return { found: false, ambiguous: located.ambiguous } satisfies LocatedView;
    const { workspace, job: found } = located;
    yield* (yield* JobHealer).heal(workspace, [found.id]);
    const current = (yield* (yield* StateStore).load(workspace)).jobs.find((job) => job.id === found.id) ?? found;
    const enriched = yield* enrich(workspace)({ ...current, workspace: current.workspace ?? workspace });
    const [crumbs, withJobs] = yield* refreshLive(isActiveJob(enriched) ? [enriched] : [], [enriched], workspace);
    const breadcrumb = crumbs[0]?.breadcrumb;
    const refreshed = withJobs[0] ?? enriched;
    const job = breadcrumb === undefined ? refreshed : { ...refreshed, breadcrumb };
    return { found: true, workspace, job } satisfies LocatedView;
  });

/** The `status --json` view of an enriched job. */
export const jobView = (workspace: string, job: EnrichedJob) =>
  Effect.gen(function* () {
    return yield* view(workspace, yield* readQueues([ownerOf(job, workspace)]))(job);
  });

const singleJob = (ref: string, cwdWorkspace: string, json: boolean) =>
  Effect.gen(function* () {
    const located = yield* currentJob(ref, cwdWorkspace);
    if (!located.found) {
      if (json) {
        const error = located.ambiguous ? "ambiguous" : "not_found";
        yield* Console.log(JSON.stringify({ schemaVersion: STATUS_SCHEMA_VERSION, workspaceRoot: cwdWorkspace, job: null, error }));
      } else {
        const reason = located.ambiguous ? `"${ref}" matches more than one job` : `no job found for "${ref}"`;
        yield* Console.error(`opencode-companion status: ${reason}.`);
      }
      return EXIT.NOT_FOUND;
    }
    const { workspace, job } = located;
    if (json) {
      yield* Console.log(JSON.stringify({ schemaVersion: STATUS_SCHEMA_VERSION, workspaceRoot: workspace, job: yield* jobView(workspace, job) }));
    } else {
      const active = isActiveJob(job);
      yield* Console.log(renderStatus({ running: active ? [job] : [], latestFinished: active ? null : job, recent: [] }));
    }
    return EXIT.OK;
  });

export interface ListRequest {
  readonly workspace: string;
  readonly all: boolean;
  readonly filters: JobFilters;
  readonly limit: number | null;
}

/** Breadcrumbs and background jobs for a snapshot, each workspace with its own jobs. */
const refreshSnapshot = (snapshot: StatusSnapshot<EnrichedJob>, owners: ReadonlyArray<string>, workspace: string) =>
  Effect.gen(function* () {
    const latest = snapshot.latestFinished;
    const stillWorking = latest && hasRunningBackgroundJobs(latest.backgroundJobs) ? [latest] : [];
    const refreshed = yield* Effect.forEach(owners, (owner) => {
      const own = (job: EnrichedJob) => ownerOf(job, workspace) === owner;
      return refreshLive(snapshot.running.filter(own), [...snapshot.running, ...stillWorking].filter(own), owner);
    }, { concurrency: "unbounded" });
    const crumbs = new Map(refreshed.flatMap(([running]) => running.map((job) => [job.id, job.breadcrumb] as const)));
    const background = new Map(refreshed.flatMap(([, jobs]) => jobs.map((job) => [job.id, job.backgroundJobs] as const)));
    const update = (job: EnrichedJob): EnrichedJob => {
      const breadcrumb = crumbs.get(job.id);
      const backgroundJobs = background.get(job.id);
      return {
        ...job,
        ...(breadcrumb === undefined ? {} : { breadcrumb }),
        ...(backgroundJobs === undefined ? {} : { backgroundJobs }),
      };
    };
    return {
      running: snapshot.running.map(update),
      latestFinished: latest ? update(latest) : null,
      recent: snapshot.recent.map(update),
    } satisfies StatusSnapshot<EnrichedJob>;
  });

export interface ListedJobs {
  readonly owners: ReadonlyArray<string>;
  readonly snapshot: StatusSnapshot<EnrichedJob>;
}

/** The jobs `status` lists: with `all`, every Claude session's jobs in every workspace; otherwise this session's jobs in this workspace. */
export const listJobs = ({ workspace, all, filters, limit }: ListRequest) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const healer = yield* JobHealer;
    const owners = all ? (yield* store.workspacesWith(workspace)).map((entry) => entry.workspace) : [workspace];
    yield* Effect.forEach(owners, (owner) => healer.heal(owner), { discard: true });
    const jobs = (yield* Effect.forEach(owners, (owner) =>
      Effect.map(store.load(owner), (state) => state.jobs.map((job) => ({ ...job, workspace: owner }))))).flat();
    const sessionId = all ? undefined : (yield* CompanionConfig).claudeSessionId;
    const selected = filterJobs(jobs, filters).filter((job) => !sessionId || job.sessionId === sessionId);
    const listed = sortNewestFirst(selected).slice(0, limit ?? undefined);
    const snapshot = yield* refreshSnapshot(buildSnapshot(yield* Effect.forEach(listed, enrich(workspace)), limit ?? undefined), owners, workspace);
    return { owners, snapshot } satisfies ListedJobs;
  });

/** The views of a listed snapshot, as `status --json` prints them. */
export const snapshotViews = (workspace: string, snapshot: StatusSnapshot<EnrichedJob>) =>
  Effect.gen(function* () {
    const shown = [...snapshot.running, ...(snapshot.latestFinished ? [snapshot.latestFinished] : []), ...snapshot.recent];
    const toView = view(workspace, yield* readQueues(shown.map((job) => ownerOf(job, workspace))));
    return {
      running: yield* Effect.forEach(snapshot.running, toView),
      latestFinished: snapshot.latestFinished ? yield* toView(snapshot.latestFinished) : null,
      recent: yield* Effect.forEach(snapshot.recent, toView),
    } satisfies StatusSnapshot<JobView>;
  });

const workspaceJobs = (request: ListRequest, json: boolean) =>
  Effect.gen(function* () {
    const { workspace, all, filters } = request;
    const { owners, snapshot } = yield* listJobs(request);
    if (!json) {
      const filtering = filters.status || filters.title;
      yield* Console.log(renderStatus(snapshot, {
        showWorkspace: owners.length > 1,
        emptyMessage: filtering ? "No OpenCode jobs match the filters." : all ? "No OpenCode jobs found." : undefined,
      }));
      return EXIT.OK;
    }
    yield* Console.log(JSON.stringify({ schemaVersion: STATUS_SCHEMA_VERSION, workspaceRoot: workspace, ...yield* snapshotViews(workspace, snapshot) }));
    return EXIT.OK;
  });

export const status = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, StatusOptions);
    const json = options.json === true;
    const [ref] = positional;
    if (ref) return yield* singleJob(ref, workspace, json);
    const { filters, limit } = yield* Effect.try({
      try: () => ({ filters: { status: parseStatusFilter(options.status), title: options.title }, limit: parseLimit(options.limit) }),
      catch: fromLegacy,
    });
    return yield* workspaceJobs({ workspace, all: options.all === true, filters, limit }, json);
  });

export const layer = Layer.mergeAll(CompanionConfigLive, JobHealerLive, OpenCodeLive, StateStoreWithLock, WorkspaceOnGit);
