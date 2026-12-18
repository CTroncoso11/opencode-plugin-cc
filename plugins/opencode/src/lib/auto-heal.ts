// Session-level auto-heal for tracked jobs.
//
// A task worker records a job's outcome when its prompt returns. The prompt
// can hang, or the worker can be killed, after the OpenCode session itself
// finished; the job then stays active forever. This module reconciles such a
// job from the session's outcome on the V2 service: it saves a completed
// result, surfaces a failed or interrupted outcome, and never takes a
// completed tool-call message or a dead worker for the end of the session.
//
// Every function is a no-op when the service is unreachable, so callers can
// heal at the top of status-reading paths without their own error handling.

import { recordAudit } from "./audit.ts";
import { describeActivity } from "./progress.ts";
import { messageOf } from "./errors.ts";
import { writeJson } from "./fs.ts";
import { findJob, isActiveJob, readJob, type StoredJob } from "./job-control.ts";
import { requestFlags } from "./jobs.ts";
import { isRecord } from "./json.ts";
import { connect, createClient, type CompanionClient, type SessionResult } from "./opencode-server.ts";
import { isProcessAlive } from "./process.ts";
import { jobDataPath, upsertJobWhen, type JobData } from "./state.ts";
import { recordJobOutcome } from "./tracked-jobs.ts";

/** Where to reach the service: a given endpoint (tests), else the running service. */
export interface HealOptions {
  readonly baseUrl?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly cwd?: string | undefined;
  /** Do not write state; report what would change. */
  readonly dryRun?: boolean | undefined;
}

type Probe =
  | (SessionResult & { readonly reachable: true; readonly client: CompanionClient })
  | { readonly terminal: false; readonly reachable: false; readonly error: string };

/** Query V2 session completion without starting an unavailable service. */
async function probeSessionTerminal(sessionId: string, startedAtMs: number, opts: HealOptions): Promise<Probe> {
  try {
    const client = opts.baseUrl
      ? createClient(opts.baseUrl, { directory: opts.cwd, headers: opts.headers })
      : await connect({ start: false, cwd: opts.cwd });
    const result = await client.readSessionResult(sessionId, startedAtMs);
    return { ...result, reachable: true, client };
  } catch (err) {
    return { terminal: false, reachable: false, error: messageOf(err) };
  }
}

/**
 * The session's last activity, for `status`: `{ kind: "tool", tool, command,
 * ageSec }`, `{ kind: "text", text, ageSec }` or `{ kind: "none", ageSec }`;
 * null when the service is unreachable or the session has no assistant message.
 */
export async function getSessionLastActivity(sessionId: string | null | undefined, opts: { readonly cwd?: string } = {}): Promise<unknown> {
  if (!sessionId) return null;
  try {
    const client = await connect({ start: false, cwd: opts.cwd });
    const [last] = await client.getMessages(sessionId, { limit: 1, type: "assistant" });
    return last ? describeActivity(last) : null;
  } catch {
    return null;
  }
}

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

/** Save the end snapshot the dead worker did not save, so undo and apply work. */
async function recordHealedEnd(workspace: string, jobId: string): Promise<void> {
  const { recordStoppedJob } = await import("./isolation.ts");
  await recordStoppedJob(workspace, jobId);
}

export type HealAction = "skip" | "would-fail" | "would-complete" | "healed-failed" | "healed-completed";

export interface HealResult {
  readonly job: StoredJob;
  readonly action: HealAction;
  readonly reason?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** Why a session's end fails the job, or null when it completed it. */
function failureOf(probe: Probe, job: StoredJob): string | null {
  if (!probe.terminal) return null;
  if (probe.outcome !== "succeeded") return probe.error || `OpenCode session ${probe.outcome || "failed"}`;
  return verifyUnfinished(job) ? UNVERIFIED_MESSAGE : null;
}

/** Write a heal only while the job is still active: a cancel or the worker's own ending that came first wins. */
const healIfActive = (workspace: string, fields: JobData): boolean => upsertJobWhen(workspace, fields, (current) => isActiveJob(current && readJob(current)));

const changedMeanwhile = (workspace: string, job: StoredJob): HealResult =>
  ({ job: findJob(workspace, job.id) ?? job, action: "skip", reason: "the job ended meanwhile" });

/**
 * Heal one job from its session's outcome. Writes the state on a transition
 * (unless `dryRun`) and returns the up-to-date job.
 */
export async function autoHealJob(workspace: string, job: StoredJob, opts: HealOptions = {}): Promise<HealResult> {
  if (!job?.opencodeSessionId) return { job, action: "skip", reason: "no opencodeSessionId" };
  if (!isActiveJob(job)) return { job, action: "skip", reason: `status=${job.status} not healable` };

  const startedAtMs = toEpochMs(job.startedAt) || toEpochMs(job.createdAt) || toEpochMs(job.updatedAt) || 0;
  const probe = await probeSessionTerminal(job.opencodeSessionId, startedAtMs, { ...opts, cwd: workspace });
  if (!probe.reachable) return { job, action: "skip", reason: `server unreachable: ${probe.error}` };
  if (!probe.terminal) return { job, action: "skip", reason: "session has not completed this job" };

  const failure = failureOf(probe, job);
  if (failure !== null) {
    const errorMessage = failure;
    if (opts.dryRun) return { job, action: "would-fail", details: { errorMessage } };
    await recordJobOutcome(workspace, job, probe.client);
    if (!healIfActive(workspace, { id: job.id, status: "failed", errorMessage, completedAt: new Date(probe.completed).toISOString(), healed: true })) {
      return changedMeanwhile(workspace, job);
    }
    await recordHealedEnd(workspace, job.id);
    recordAudit(workspace, job.id);
    return { job: { ...job, status: "failed", errorMessage, healed: true }, action: "healed-failed", details: { errorMessage } };
  }

  const completedAt = new Date(probe.completed).toISOString();
  const text = probe.text || "";
  const summary = text.slice(0, 500);
  if (opts.dryRun) {
    return { job, action: "would-complete", details: { finish: probe.finish, completedAt, textLen: text.length } };
  }
  try {
    writeJson(jobDataPath(workspace, job.id), { rendered: probe.text, summary, healed: true, finish: probe.finish });
  } catch (err) {
    process.stderr.write(`auto-heal: failed to write data file for ${job.id}: ${messageOf(err)}\n`);
  }
  await recordJobOutcome(workspace, job, probe.client, probe.message ?? null);
  const healed = healIfActive(workspace, {
    id: job.id,
    status: "completed",
    completedAt,
    phase: "completed",
    result: summary || job.result || null,
    healed: true,
    finish: probe.finish,
  });
  if (!healed) return changedMeanwhile(workspace, job);
  await recordHealedEnd(workspace, job.id);
  recordAudit(workspace, job.id);
  return {
    job: { ...job, status: "completed", completedAt, result: summary, healed: true, finish: probe.finish },
    action: "healed-completed",
    details: { finish: probe.finish, textLen: text.length },
  };
}

/**
 * Jobs that may have finished on the server without the companion noticing.
 * A job whose worker is alive is left to it: after the session goes idle the
 * worker may still run hooks (verify, retries) before it records the outcome.
 */
export function healableJobs<J extends StoredJob>(jobs: ReadonlyArray<J> | null | undefined): J[] {
  return (jobs ?? []).filter((job) => job.opencodeSessionId && isActiveJob(job) && !isProcessAlive(job.pid));
}

export interface HealAll {
  readonly jobs: StoredJob[];
  readonly actions: Array<{ readonly id: string; readonly action: HealAction; readonly details: HealResult["details"] }>;
}

/** Heal a list of jobs: the jobs in the same order (healed or not), and what changed. */
export async function autoHealJobs(workspace: string, jobs: ReadonlyArray<StoredJob> | null | undefined, opts: HealOptions = {}): Promise<HealAll> {
  const result: HealAll = { jobs: [], actions: [] };
  for (const job of jobs ?? []) {
    try {
      const healed = await autoHealJob(workspace, job, opts);
      result.jobs.push(healed.job);
      if (healed.action !== "skip") result.actions.push({ id: job.id, action: healed.action, details: healed.details });
    } catch (err) {
      process.stderr.write(`auto-heal: ${job.id} errored: ${messageOf(err)}\n`);
      result.jobs.push(job);
    }
  }
  return result;
}

/** Reconcile jobs whose worker may have exited after the server finished. */
export async function healJobs(workspace: string, jobs: ReadonlyArray<StoredJob> | null | undefined): Promise<void> {
  const stuck = healableJobs(jobs);
  if (stuck.length > 0) await autoHealJobs(workspace, stuck);
}
