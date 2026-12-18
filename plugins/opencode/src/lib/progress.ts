// Live progress of a running task and the OpenCode background jobs of its session.

import { sessionMessages, sumUsage } from "../../scripts/lib/usage.mjs";
import type { Activity } from "../core/domain/job.ts";
import type { BackgroundJob, JobProgress } from "../core/domain/progress.ts";
import type { Usage } from "../core/domain/usage.ts";
import { isRecord, type JsonRecord } from "./json.ts";
import { connect } from "./opencode-server.ts";
import { MAX_BACKGROUND_JOBS, mergeBackgroundJobs } from "./progress-text.ts";
import { createdAt, toolChangedFiles, type MessageClient } from "./session-diff.ts";
import { upsertJob, type JobData } from "./state.ts";

export { describeBackgroundJobs, describeProgress, hasRunningBackgroundJobs, mergeBackgroundJobs } from "./progress-text.ts";
export type { Activity, BackgroundJob, JobProgress };

/** A client that lists the background jobs of a session. */
export interface JobLister {
  readonly listJobs: (sessionID: string) => Promise<unknown>;
}

/** What collectProgress reads: messages and background jobs. */
export type ProgressClient = MessageClient & JobLister;

type Usagelike = Pick<Usage, "steps" | "tokens" | "costUSD">;

const record = (value: unknown): JsonRecord => (isRecord(value) ? value : {});
const numberOrNull = (value: unknown): number | null => (typeof value === "number" ? value : null);
const stringOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

function toolTarget(tool: string, input: JsonRecord): string {
  if (tool === "shell") return String(input["command"] || input["cmd"] || "");
  if (["edit", "write", "read"].includes(tool)) return String(input["filePath"] || input["file_path"] || input["path"] || "");
  return JSON.stringify(input).slice(0, 120);
}

/** The last tool call or text of an assistant message. */
export function describeActivity(message: unknown, now = Date.now()): Activity {
  const time = record(record(message)["time"]);
  const updatedMs = Math.max(numberOrNull(time["completed"]) ?? 0, numberOrNull(time["created"]) ?? 0);
  const ageSec = updatedMs ? Math.max(0, Math.floor((now - updatedMs) / 1000)) : null;
  const content = record(message)["content"];
  const parts: unknown[] = Array.isArray(content) ? content : [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = record(parts[i]);
    if (part["type"] === "tool") {
      const tool = String(part["name"] || part["tool"] || "tool");
      const input = record(record(part["state"])["input"] || part["input"]);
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
function summarizeBackgroundJob(raw: unknown): BackgroundJob {
  const job = record(raw);
  const time = record(job["time"]);
  return {
    id: String(job["id"]),
    kind: String(job["kind"]),
    status: String(job["status"]),
    title: stringOrNull(job["title"] ?? job["command"] ?? job["description"] ?? job["path"] ?? null),
    startedAt: numberOrNull(time["started"]),
    completedAt: numberOrNull(time["completed"]),
    message: stringOrNull(record(job["progress"])["message"]),
  };
}

const isList = (value: unknown): value is ReadonlyArray<unknown> => Array.isArray(value);

const startedOf =(job: unknown): number => numberOrNull(record(record(job)["time"])["started"]) ?? 0;

/** The background jobs (shells, subagents, media) of a session and its children; null when the server cannot list them. */
export async function fetchBackgroundJobs(client: JobLister, sessionId: string): Promise<BackgroundJob[] | null> {
  try {
    const listed = await client.listJobs(sessionId);
    const jobs = isList(listed) ? [...listed] : [];
    return jobs
      .sort((a, b) => startedOf(b) - startedOf(a))
      .slice(0, MAX_BACKGROUND_JOBS)
      .map(summarizeBackgroundJob);
  } catch {
    return null;
  }
}

const OPEN_TYPES: ReadonlySet<unknown> = new Set(["assistant", "shell", "compaction"]);

const isOpen = (message: unknown): boolean => {
  const value = record(message);
  return OPEN_TYPES.has(value["type"]) && !record(value["time"])["completed"];
};

/**
 * A reader of a running session's messages created at or after `sinceMs`.
 * Finished messages are kept between reads, so each read fetches only the
 * messages from the oldest unfinished one on.
 */
export function messageReader(client: MessageClient, sessionId: string, sinceMs = 0): () => Promise<unknown[]> {
  const known = new Map<unknown, unknown>();
  let from = sinceMs;
  return async () => {
    for (const message of await sessionMessages(client, sessionId, from)) known.set(record(message)["id"], message);
    const all = [...known.values()];
    const open = all.filter(isOpen);
    from = Math.max(sinceMs, ...(open.length ? [Math.min(...open.map(createdAt))] : all.map(createdAt)));
    return all;
  };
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
export async function collectProgress(
  client: ProgressClient,
  sessionId: string,
  { sinceMs = 0, message, directory, readMessages }: ProgressOptions = {},
): Promise<MeasuredProgress> {
  const read = readMessages ?? (() => sessionMessages(client, sessionId, sinceMs));
  const [messages, backgroundJobs] = await Promise.all([
    read().catch(() => null),
    fetchBackgroundJobs(client, sessionId),
  ]);
  const activity = message ? describeActivity(message) : null;
  const tool = activity?.kind === "tool" ? `${activity.tool}${activity.command ? `: ${activity.command}` : ""}` : null;
  const usage: Usagelike | null = messages ? sumUsage([...messages].filter(isRecord)) : null;
  return {
    progress: progressFromUsage(usage, messages ? toolChangedFiles(messages, directory) : null, tool),
    backgroundJobs,
  };
}

/** A job that may have an OpenCode session and saved background jobs. */
export interface SessionJob extends JobData {
  opencodeSessionId?: unknown;
  backgroundJobs?: unknown;
}

const isBackgroundJob = (value: unknown): value is BackgroundJob =>
  isRecord(value) && typeof value["id"] === "string" && typeof value["kind"] === "string" && typeof value["status"] === "string";

const savedBackgroundJobs = (value: unknown): BackgroundJob[] | null => (Array.isArray(value) ? value.filter(isBackgroundJob) : null);

/**
 * Refresh the background jobs of jobs that have an OpenCode session. The jobs
 * are updated in place; `persist` also saves the list on the job record.
 * Unreachable servers leave the jobs as they are.
 */
export async function refreshBackgroundJobs(workspace: string, jobs: SessionJob[], { persist = false }: { readonly persist?: boolean } = {}): Promise<void> {
  const withSession = jobs.filter((job) => typeof job.opencodeSessionId === "string" && job.opencodeSessionId);
  if (withSession.length === 0) return;
  let client: JobLister;
  try {
    client = await connect({ start: false, cwd: workspace });
  } catch {
    return;
  }
  await Promise.all(withSession.map(async (job) => {
    const fetched = await fetchBackgroundJobs(client, String(job.opencodeSessionId));
    if (!fetched) return;
    const backgroundJobs = mergeBackgroundJobs(savedBackgroundJobs(job.backgroundJobs), fetched);
    job.backgroundJobs = backgroundJobs;
    if (persist) upsertJob(workspace, { id: job.id, backgroundJobs });
  }));
}
