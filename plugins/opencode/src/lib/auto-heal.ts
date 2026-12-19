// Session-level auto-heal for tracked jobs: the types and the promise exports.
// The programs (src/core/auto-heal.ts) load on first use, so the modules that
// import this one stay light. Every function is a no-op when the service is
// unreachable, so callers can heal at the top of status-reading paths.

import type { StoredJob } from "./job-control.ts";

/** Where to reach the service: a given endpoint (tests), else the running service. */
export interface HealOptions {
  readonly baseUrl?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly cwd?: string | undefined;
  /** Do not write state; report what would change. */
  readonly dryRun?: boolean | undefined;
}

export type HealAction = "skip" | "would-fail" | "would-complete" | "healed-failed" | "healed-completed";

export interface HealResult {
  readonly job: StoredJob;
  readonly action: HealAction;
  readonly reason?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface HealAll {
  readonly jobs: ReadonlyArray<StoredJob>;
  readonly actions: ReadonlyArray<{ readonly id: string; readonly action: HealAction; readonly details: HealResult["details"] }>;
}

const core = () => import("../core/auto-heal.ts");

/**
 * The session's last activity, for `status`: `{ kind: "tool", tool, command,
 * ageSec }`, `{ kind: "text", text, ageSec }` or `{ kind: "none", ageSec }`;
 * null when the service is unreachable or the session has no assistant message.
 */
export const getSessionLastActivity = async (sessionId: string | null | undefined, opts: { readonly cwd?: string } = {}): Promise<unknown> =>
  (await core()).sessionLastActivityPromise(sessionId, opts);

/**
 * Heal one job from its session's outcome. Writes the state on a transition
 * (unless `dryRun`) and returns the up-to-date job.
 */
export const autoHealJob = async (workspace: string, job: StoredJob, opts: HealOptions = {}): Promise<HealResult> =>
  (await core()).autoHealJobPromise(workspace, job, opts);

/** Heal a list of jobs: the jobs in the same order (healed or not), and what changed. */
export const autoHealJobs = async (workspace: string, jobs: ReadonlyArray<StoredJob> | null | undefined, opts: HealOptions = {}): Promise<HealAll> =>
  (await core()).autoHealJobsPromise(workspace, jobs, opts);
