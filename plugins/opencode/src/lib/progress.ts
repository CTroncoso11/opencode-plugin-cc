// Live progress of a running task and the OpenCode background jobs of its session.

import type { Activity } from "../core/domain/job.ts";
import type { BackgroundJob, JobProgress } from "../core/domain/progress.ts";
import type { Usage } from "../core/domain/usage.ts";
import { isRecord, numberOrNull, recordOf, stringOrNull, type JsonRecord } from "./json.ts";
import type { MessageClient } from "./session-diff.ts";
import type { JobData } from "./state.ts";

export { describeBackgroundJobs, describeProgress, hasRunningBackgroundJobs, mergeBackgroundJobs } from "./progress-text.ts";
export type { Activity, BackgroundJob, JobProgress };

/** A client that lists the background jobs of a session. */
export interface JobLister {
  readonly listJobs: (sessionID: string) => Promise<unknown>;
}

/** What collectProgress reads: messages and background jobs. */
export type ProgressClient = MessageClient & JobLister;

type Usagelike = Pick<Usage, "steps" | "tokens" | "costUSD">;


function toolTarget(tool: string, input: JsonRecord): string {
  if (tool === "shell") return String(input["command"] || input["cmd"] || "");
  if (["edit", "write", "read"].includes(tool)) return String(input["filePath"] || input["file_path"] || input["path"] || "");
  return JSON.stringify(input).slice(0, 120);
}

/** The last tool call or text of an assistant message. */
export function describeActivity(message: unknown, now = Date.now()): Activity {
  const time = recordOf(recordOf(message)["time"]);
  const updatedMs = Math.max(numberOrNull(time["completed"]) ?? 0, numberOrNull(time["created"]) ?? 0);
  const ageSec = updatedMs ? Math.max(0, Math.floor((now - updatedMs) / 1000)) : null;
  const content = recordOf(message)["content"];
  const parts: unknown[] = Array.isArray(content) ? content : [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = recordOf(parts[i]);
    if (part["type"] === "tool") {
      const tool = String(part["name"] || part["tool"] || "tool");
      const input = recordOf(recordOf(part["state"])["input"] || part["input"]);
      return { kind: "tool", tool, command: toolTarget(tool, input).slice(0, 80), ageSec };
    }
    const text = part["text"];
    if (part["type"] === "text" && typeof text === "string" && text.trim()) {
      return { kind: "text", text: text.trim().slice(0, 80), ageSec };
    }
  }
  return { kind: "none", ageSec };
}

/** The companion's summary of an OpenCode JobInfo. */
export function summarizeBackgroundJob(raw: unknown): BackgroundJob {
  const job = recordOf(raw);
  const time = recordOf(job["time"]);
  return {
    id: String(job["id"]),
    kind: String(job["kind"]),
    status: String(job["status"]),
    title: stringOrNull(job["title"] ?? job["command"] ?? job["description"] ?? job["path"] ?? null),
    startedAt: numberOrNull(time["started"]),
    completedAt: numberOrNull(time["completed"]),
    message: stringOrNull(recordOf(job["progress"])["message"]),
  };
}

const facades = () => import("../core/opencode/facades.ts");

/** The background jobs (shells, subagents, media) of a session and its children; null when the server cannot list them. */
export async function fetchBackgroundJobs(client: JobLister, sessionId: string): Promise<BackgroundJob[] | null> {
  return (await facades()).fetchBackgroundJobs(client, sessionId);
}

const OPEN_TYPES: ReadonlySet<unknown> = new Set(["assistant", "shell", "compaction"]);

export const isOpen = (message: unknown): boolean => {
  const value = recordOf(message);
  return OPEN_TYPES.has(value["type"]) && !recordOf(value["time"])["completed"];
};

/**
 * A reader of a running session's messages created at or after `sinceMs`.
 * Finished messages are kept between reads, so each read fetches only the
 * messages from the oldest unfinished one on.
 */
export function messageReader(client: MessageClient, sessionId: string, sinceMs = 0): () => Promise<unknown[]> {
  let reader: Promise<() => Promise<unknown[]>> | undefined;
  return async () => (await (reader ??= facades().then((core) => core.messageReader(client, sessionId, sinceMs))))();
}

export function progressFromUsage(usage: Usagelike | null | undefined, files: ReadonlyArray<string> | null, tool: string | null = null): JobProgress {
  return {
    updatedAt: new Date().toISOString(),
    steps: usage?.steps ?? null,
    tool,
    files,
    tokens: usage?.tokens ?? null,
    costUSD: usage?.costUSD ?? null,
  };
}

export interface ProgressOptions {
  readonly sinceMs?: number;
  /** The last assistant message. */
  readonly message?: unknown;
  readonly directory?: string;
  readonly readMessages?: () => Promise<ReadonlyArray<unknown>>;
}

export interface MeasuredProgress {
  readonly progress: JobProgress;
  readonly backgroundJobs: BackgroundJob[] | null;
}

/**
 * Measure a running task: steps, tokens and cost so far, the current tool,
 * the files its write tools touched and the session's background jobs.
 */
export async function collectProgress(client: ProgressClient, sessionId: string, options: ProgressOptions = {}): Promise<MeasuredProgress> {
  return (await facades()).collectProgress(client, sessionId, options);
}

/** A job that may have an OpenCode session and saved background jobs. */
export interface SessionJob extends JobData {
  opencodeSessionId?: unknown;
  backgroundJobs?: unknown;
}

export const isBackgroundJob = (value: unknown): value is BackgroundJob =>
  isRecord(value) && typeof value["id"] === "string" && typeof value["kind"] === "string" && typeof value["status"] === "string";

/**
 * Refresh the background jobs of jobs that have an OpenCode session. The jobs
 * are updated in place; `persist` also saves the list on the job record.
 * Unreachable servers leave the jobs as they are.
 */
export async function refreshBackgroundJobs(workspace: string, jobs: SessionJob[], options: { readonly persist?: boolean } = {}): Promise<void> {
  return (await import("../core/opencode/services-facades.ts")).refreshBackgroundJobs(workspace, jobs, options);
}
