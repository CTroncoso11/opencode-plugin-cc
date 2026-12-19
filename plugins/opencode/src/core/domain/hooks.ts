// The job hook contract (src/lib/job-hooks.ts): packs add watchdogs,
// verification, notification and audit to every task run.

import type { Mutable } from "effect/Types";
import type { CompanionClient, PromptOptions, SessionMessage, SessionResult } from "../../lib/opencode-server.ts";
import type { JobRecord, JobRequest } from "./job.ts";

export const JOB_HOOK_EVENTS = ["onBeforePrompt", "onProgress", "onAfterRun"] as const;
export type JobHookEvent = (typeof JOB_HOOK_EVENTS)[number];

/** The prompt options onBeforePrompt may set. */
export type HookPromptOptions = Pick<PromptOptions, "allowQuestion" | "relayInput">;

/** What a hook sees of one task run. */
export interface JobContext {
  /** The job record when the run started; `update` keeps it current. */
  readonly job: JobRecord;
  /** The workspace that owns the job state. */
  readonly workspace: string;
  /** Where OpenCode works: the job's worktree, or the workspace. */
  readonly directory: string;
  readonly client: CompanionClient;
  readonly sessionId: string;
  /** The task request: taskText, agentName, isWrite, model, flags, ...; onBeforePrompt may change it. */
  readonly options: Mutable<JobRequest>;
  /** The text that will be sent; onBeforePrompt may change it. */
  prompt: string;
  /** Absolute paths attached to the prompt; onBeforePrompt may add to it. */
  files: string[];
  promptOptions: HookPromptOptions;
  /** Aborted by abort(). */
  readonly signal: AbortSignal;
  stopReason: string | null;
  /** Unset; onBeforePrompt may set it to replace the completion timeout. */
  timeoutMs?: number;
  /** Send a later prompt of the run (a verify fix-up) under the run's budget watch; `turn` gets the signal that stops it. */
  readonly watchTurn: <A>(turn: (signal: AbortSignal) => Promise<A>, signal: AbortSignal) => Promise<A>;
  /** Stop the run; the job fails with this reason. The first reason wins. */
  readonly abort: (reason: string) => void;
  /** Save fields on the job record. */
  readonly update: (fields: Partial<JobRecord>) => void;
  /** Append to the job log. */
  readonly log: (message: string) => void;
}

/** One check of a running session that is not final. */
export type ProgressSnapshot = SessionResult;

/** The outcome onAfterRun hooks see; a hook may set ok = false and error, or change text. */
export interface RunResult {
  ok: boolean;
  text?: string;
  response?: SessionMessage;
  error?: Error;
}

/**
 * A hook runs in registration order and is awaited; a hook that throws fails
 * the job. A callback may return a value, a promise or an Effect with no
 * requirements (core/job-hooks.ts runs it); an Effect is interrupted with the run.
 */
export interface JobHook {
  readonly id: string;
  /** Run after every other hook of the event, for hooks that read the final model and prompt (the cost estimate). */
  readonly late?: boolean;
  readonly onBeforePrompt?: (ctx: JobContext) => unknown;
  readonly onProgress?: (ctx: JobContext, snapshot: ProgressSnapshot) => unknown;
  readonly onAfterRun?: (ctx: JobContext, result: RunResult) => unknown;
}

/** `onJobFinished` listeners (src/lib/tracked-jobs.ts) see every ending of a job. */
export type JobFinishedListener = (job: JobRecord, workspace: string) => unknown;
