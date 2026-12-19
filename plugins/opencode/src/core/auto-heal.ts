// Session-level auto-heal for tracked jobs.
//
// A task worker records a job's outcome when its prompt returns. The prompt
// can hang, or the worker can be killed, after the OpenCode session itself
// finished; the job then stays active forever. These programs reconcile such
// a job from the session's outcome on the V2 service: they save a completed
// result, surface a failed or interrupted outcome, and never take a completed
// tool-call message or a dead worker for the end of the session.
//
// A service that cannot be reached is a skipped job, never a failure, so
// callers can heal at the top of status-reading paths.

import { Console, Effect, Layer, Option } from "effect";
import type { HealAction, HealAll, HealOptions, HealResult } from "../lib/auto-heal.ts";
import { messageOf } from "../lib/errors.ts";
import { findJob, isActiveJob, readJob, type StoredJob } from "../lib/job-control.ts";
import { requestFlags } from "../lib/jobs.ts";
import { isRecord } from "../lib/json.ts";
import { createClient, type CompanionClient, type SessionResult } from "../lib/opencode-server.ts";
import { describeActivity } from "../lib/progress.ts";
import { auditJobIn } from "../lib/audit.ts";
import { jobDataPath, updateState, upsertJobIn, type JobData, type StateData } from "../lib/state.ts";
import type { Activity } from "./domain/job.ts";
import { attempt, type CompanionFailure, type OpenCodeError } from "./errors.ts";
import { writeJsonAtomic } from "./fs.ts";
import { toPromise } from "./promise.ts";
import { OpenCode, OpenCodeLive, request } from "./services/OpenCode.ts";
import { Git, GitLive } from "./services/Git.ts";
import { StateStore, StateStoreWithLock } from "./services/StateStore.ts";
import { Worktree, WorktreeLive } from "./services/Worktree.ts";
import { recordStoppedJob } from "./task-isolation.ts";
import { recordJobOutcome } from "./tracked-jobs.ts";

export type { HealAction, HealAll, HealOptions, HealResult };

export type HealServices = Git | OpenCode | StateStore | Worktree;

type Probe =
  | (SessionResult & { readonly reachable: true; readonly client: CompanionClient })
  | { readonly terminal: false; readonly reachable: false; readonly error: string };

const unreachable = (failure: CompanionFailure): Probe => ({
  terminal: false, reachable: false, error: messageOf("cause" in failure && failure.cause !== undefined ? failure.cause : failure),
});

/** Query V2 session completion without starting an unavailable service. */
const probeSessionTerminal = (sessionId: string, startedAtMs: number, options: HealOptions) =>
  Effect.gen(function* () {
    const client = options.baseUrl
      ? yield* attempt(() => createClient(options.baseUrl ?? "", { directory: options.cwd, headers: options.headers }))
      : yield* (yield* OpenCode).client(options.cwd ?? process.cwd(), { start: false });
    const result = yield* request((signal) => client.readSessionResult(sessionId, startedAtMs, signal));
    return { ...result, reachable: true, client } satisfies Probe;
  }).pipe(Effect.catch((failure) => Effect.succeed(unreachable(failure))));

/** What the session of a client did last, from its newest assistant message; null when it has none. */
export const lastActivityOf = (client: CompanionClient, sessionId: string): Effect.Effect<Activity | null, OpenCodeError> =>
  request(() => client.getMessages(sessionId, { limit: 1, type: "assistant" })).pipe(
    Effect.map(([last]) => (last ? describeActivity(last) : null)),
  );

/**
 * The session's last activity, for `status`: a tool, a text or none; null
 * when the service is unreachable or the session has no assistant message.
 */
export const sessionLastActivity = (sessionId: string | null | undefined, options: { readonly cwd?: string } = {}): Effect.Effect<Activity | null, never, OpenCode> =>
  Effect.gen(function* () {
    if (!sessionId) return null;
    const client = yield* (yield* OpenCode).client(options.cwd ?? process.cwd(), { start: false });
    return yield* lastActivityOf(client, sessionId);
  }).pipe(Effect.orElseSucceed((): Activity | null => null));

/** An ISO time, or epoch seconds or ms, as epoch ms; 0 when unknown. */
function toEpochMs(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
  const time = new Date(String(value)).getTime();
  return Number.isFinite(time) ? time : 0;
}

const UNVERIFIED_MESSAGE = "The companion worker stopped before the --verify command passed; the OpenCode session ended, but its changes were not verified.";

/**
 * Whether a --verify task's check had not passed when its worker died: the
 * session may be idle while the worker still ran the command or a retry.
 */
function verifyUnfinished(job: StoredJob): boolean {
  const flags = requestFlags(job["request"]);
  const verify = job["verify"];
  return typeof flags["verify"] === "string" && !flags["plan-first"] && !(isRecord(verify) && verify["passed"] === true);
}

/** Why a session's end fails the job, or null when it completed it. */
function failureOf(probe: Probe, job: StoredJob): string | null {
  if (!probe.terminal) return null;
  if (probe.outcome !== "succeeded") return probe.error || `OpenCode session ${probe.outcome || "failed"}`;
  return verifyUnfinished(job) ? UNVERIFIED_MESSAGE : null;
}

/**
 * Write a heal only while the job is still active: a cancel or the worker's
 * own ending that came first wins. The audit line is written in the same
 * state update, so no one sees the job healed without it.
 */
const healIfActive = (workspace: string, fields: JobData) =>
  attempt(() => {
    let healed = false;
    updateState(workspace, (state) => {
      if (!isActiveJob(readJobOf(state, fields.id))) return;
      upsertJobIn(state, fields, new Date().toISOString());
      auditJobIn(workspace, state, fields.id);
      healed = true;
    });
    return healed;
  });

const readJobOf = (state: StateData, jobId: string) => {
  const current = state.jobs?.find((job) => job.id === jobId);
  return current && readJob(current);
};

const changedMeanwhile = (workspace: string, job: StoredJob): HealResult =>
  ({ job: findJob(workspace, job.id) ?? job, action: "skip", reason: "the job ended meanwhile" });

/**
 * Heal one job from its session's outcome. Writes the state on a transition
 * (unless `dryRun`) and returns the up-to-date job.
 */
export const autoHealJob = (workspace: string, job: StoredJob, options: HealOptions = {}): Effect.Effect<HealResult, CompanionFailure, HealServices> =>
  Effect.gen(function* () {
    if (!job?.opencodeSessionId) return { job, action: "skip", reason: "no opencodeSessionId" };
    if (!isActiveJob(job)) return { job, action: "skip", reason: `status=${job.status} not healable` };

    const startedAtMs = toEpochMs(job.startedAt) || toEpochMs(job.createdAt) || toEpochMs(job.updatedAt) || 0;
    const probe = yield* probeSessionTerminal(job.opencodeSessionId, startedAtMs, { ...options, cwd: workspace });
    if (!probe.reachable) return { job, action: "skip", reason: `server unreachable: ${probe.error}` };
    if (!probe.terminal) return { job, action: "skip", reason: "session has not completed this job" };

    const failure = failureOf(probe, job);
    if (failure !== null) {
      const errorMessage = failure;
      if (options.dryRun) return { job, action: "would-fail", details: { errorMessage } };
      yield* recordJobOutcome(workspace, job, probe.client);
      const failed = yield* healIfActive(workspace, { id: job.id, status: "failed", errorMessage, completedAt: new Date(probe.completed).toISOString(), healed: true });
      if (!failed) return changedMeanwhile(workspace, job);
      yield* recordStoppedJob(workspace, job.id);
      return { job: { ...job, status: "failed", errorMessage, healed: true }, action: "healed-failed", details: { errorMessage } };
    }

    const completedAt = new Date(probe.completed).toISOString();
    const text = probe.text || "";
    const summary = text.slice(0, 500);
    if (options.dryRun) {
      return { job, action: "would-complete", details: { finish: probe.finish, completedAt, textLen: text.length } };
    }
    yield* writeJsonAtomic(jobDataPath(workspace, job.id), { rendered: probe.text, summary, healed: true, finish: probe.finish }).pipe(
      Effect.catch((error) => Console.error(`auto-heal: failed to write data file for ${job.id}: ${error.message}`)),
    );
    yield* recordJobOutcome(workspace, job, probe.client, probe.message ?? null);
    const healed = yield* healIfActive(workspace, {
      id: job.id,
      status: "completed",
      completedAt,
      phase: "completed",
      result: summary || job.result || null,
      healed: true,
      finish: probe.finish,
    });
    if (!healed) return changedMeanwhile(workspace, job);
    yield* recordStoppedJob(workspace, job.id);
    return {
      job: { ...job, status: "completed", completedAt, result: summary, healed: true, finish: probe.finish },
      action: "healed-completed",
      details: { finish: probe.finish, textLen: text.length },
    };
  });

/** Heal a list of jobs one at a time: the jobs in the same order (healed or not), and what changed. A job that errors is left as it is. */
export const autoHealJobs = (
  workspace: string,
  jobs: ReadonlyArray<StoredJob> | null | undefined,
  options: HealOptions = {},
): Effect.Effect<HealAll, never, HealServices> =>
  Effect.gen(function* () {
    const results = yield* Effect.forEach(jobs ?? [], (job) =>
      autoHealJob(workspace, job, options).pipe(
        Effect.map((healed) => ({ job: healed.job, entry: healed.action === "skip" ? Option.none() : Option.some({ id: job.id, action: healed.action, details: healed.details }) })),
        Effect.catch((failure) =>
          Console.error(`auto-heal: ${job.id} errored: ${failure.message}`).pipe(Effect.as({ job, entry: Option.none<HealAll["actions"][number]>() })),
        ),
      ));
    return { jobs: results.map((result) => result.job), actions: results.flatMap((result) => Option.toArray(result.entry)) };
  });

/** The services of the programs above. */
export const layer = Layer.mergeAll(GitLive, OpenCodeLive, StateStoreWithLock, WorktreeLive);

export const autoHealJobPromise = (workspace: string, job: StoredJob, options?: HealOptions): Promise<HealResult> =>
  toPromise(autoHealJob(workspace, job, options).pipe(Effect.provide(layer)));

export const autoHealJobsPromise = (workspace: string, jobs: ReadonlyArray<StoredJob> | null | undefined, options?: HealOptions): Promise<HealAll> =>
  toPromise(autoHealJobs(workspace, jobs, options).pipe(Effect.provide(layer)));

export const sessionLastActivityPromise = (sessionId: string | null | undefined, options?: { readonly cwd?: string }): Promise<Activity | null> =>
  toPromise(sessionLastActivity(sessionId, options).pipe(Effect.provide(layer)));
