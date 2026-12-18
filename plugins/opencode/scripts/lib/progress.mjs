// Live progress of a running task and the OpenCode background jobs of its session.

import { sessionMessages, sumUsage } from "./usage.mjs";
import { toolChangedFiles } from "./session-diff.mjs";
import { connect } from "./opencode-server.mjs";
import { upsertJob } from "./state.mjs";

import { MAX_BACKGROUND_JOBS, mergeBackgroundJobs } from "../../src/lib/progress-text.ts";

export { describeBackgroundJobs, describeProgress, hasRunningBackgroundJobs, mergeBackgroundJobs } from "../../src/lib/progress-text.ts";


/**
 * @typedef {{ updatedAt: string, steps: number|null, tool: string|null, files: string[]|null, tokens: import("./usage.mjs").TokenTotals|null, costUSD: number|null }} JobProgress
 * @typedef {{ id: string, kind: string, status: string, title: string|null, startedAt: number|null, completedAt: number|null, message: string|null }} BackgroundJob
 */

function toolTarget(tool, input) {
  if (tool === "shell") return String(input.command || input.cmd || "");
  if (["edit", "write", "read"].includes(tool)) return String(input.filePath || input.file_path || input.path || "");
  return JSON.stringify(input).slice(0, 120);
}

/**
 * The last tool call or text of an assistant message.
 * @param {{ content?: object[], time?: { created?: number, completed?: number } }} message
 * @param {number} [now]
 * @returns {{ kind: "tool", tool: string, command: string, ageSec: number|null }|{ kind: "text", text: string, ageSec: number|null }|{ kind: "none", ageSec: number|null }}
 */
export function describeActivity(message, now = Date.now()) {
  const updatedMs = Math.max(
    typeof message?.time?.completed === "number" ? message.time.completed : 0,
    typeof message?.time?.created === "number" ? message.time.created : 0,
  );
  const ageSec = updatedMs ? Math.max(0, Math.floor((now - updatedMs) / 1000)) : null;
  const parts = Array.isArray(message?.content) ? message.content : [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part?.type === "tool") {
      const tool = part.name || part.tool || "tool";
      const command = toolTarget(tool, part.state?.input || part.input || {});
      return { kind: "tool", tool, command: command.slice(0, 80), ageSec };
    }
    if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
      return { kind: "text", text: part.text.trim().slice(0, 80), ageSec };
    }
  }
  return { kind: "none", ageSec };
}

/**
 * @param {object} job - an OpenCode JobInfo
 * @returns {BackgroundJob}
 */
function summarizeBackgroundJob(job) {
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    title: job.title ?? job.command ?? job.description ?? job.path ?? null,
    startedAt: job.time?.started ?? null,
    completedAt: job.time?.completed ?? null,
    message: job.progress?.message ?? null,
  };
}

/**
 * The background jobs (shells, subagents, media) of a session and its children.
 * @param {{ listJobs: (sessionID: string) => Promise<object[]> }} client
 * @param {string} sessionId
 * @returns {Promise<BackgroundJob[]|null>} null when the server cannot list them
 */
export async function fetchBackgroundJobs(client, sessionId) {
  try {
    const jobs = await client.listJobs(sessionId);
    return (Array.isArray(jobs) ? jobs : [])
      .sort((a, b) => (b.time?.started ?? 0) - (a.time?.started ?? 0))
      .slice(0, MAX_BACKGROUND_JOBS)
      .map(summarizeBackgroundJob);
  } catch {
    return null;
  }
}

const OPEN_TYPES = new Set(["assistant", "shell", "compaction"]);

/**
 * A reader of a running session's messages created at or after `sinceMs`.
 * Finished messages are kept between reads, so each read fetches only the
 * messages from the oldest unfinished one on.
 * @param {Parameters<typeof sessionMessages>[0]} client
 * @param {string} sessionId
 * @param {number} [sinceMs]
 * @returns {() => Promise<object[]>}
 */
export function messageReader(client, sessionId, sinceMs = 0) {
  const known = new Map();
  let from = sinceMs;
  const created = (message) => message.time?.created ?? 0;
  return async () => {
    for (const message of await sessionMessages(client, sessionId, from)) known.set(message.id, message);
    const all = [...known.values()];
    const open = all.filter((message) => OPEN_TYPES.has(message.type) && !message.time?.completed);
    from = Math.max(sinceMs, ...(open.length ? [Math.min(...open.map(created))] : all.map(created)));
    return all;
  };
}

/**
 * @param {import("./usage.mjs").SessionUsage|null} usage
 * @param {string[]|null} files
 * @param {string|null} [tool]
 * @returns {JobProgress}
 */
export function progressFromUsage(usage, files, tool = null) {
  return {
    updatedAt: new Date().toISOString(),
    steps: usage?.steps ?? null,
    tool,
    files,
    tokens: usage?.tokens ?? null,
    costUSD: usage?.costUSD ?? null,
  };
}

/**
 * Measure a running task: steps, tokens and cost so far, the current tool,
 * the files its write tools touched and the session's background jobs.
 * @param {object} client
 * @param {string} sessionId
 * @param {{ sinceMs?: number, message?: object, directory?: string, readMessages?: () => Promise<object[]> }} [options] - `message` is the last assistant message
 * @returns {Promise<{ progress: JobProgress, backgroundJobs: BackgroundJob[]|null }>}
 */
export async function collectProgress(client, sessionId, { sinceMs = 0, message, directory, readMessages } = {}) {
  const [messages, backgroundJobs] = await Promise.all([
    (readMessages ? readMessages() : sessionMessages(client, sessionId, sinceMs)).catch(() => null),
    fetchBackgroundJobs(client, sessionId),
  ]);
  const activity = message ? describeActivity(message) : null;
  const tool = activity?.kind === "tool" ? `${activity.tool}${activity.command ? `: ${activity.command}` : ""}` : null;
  return {
    progress: progressFromUsage(messages ? sumUsage(messages) : null, messages ? toolChangedFiles(messages, directory) : null, tool),
    backgroundJobs,
  };
}

/**
 * Refresh the background jobs of jobs that have an OpenCode session. The jobs
 * are updated in place; `persist` also saves the list on the job record.
 * Unreachable servers leave the jobs as they are.
 * @param {string} workspace
 * @param {object[]} jobs
 * @param {{ persist?: boolean }} [options]
 */
export async function refreshBackgroundJobs(workspace, jobs, { persist = false } = {}) {
  const withSession = jobs.filter((job) => job?.opencodeSessionId);
  if (withSession.length === 0) return;
  let client;
  try {
    client = await connect({ start: false, cwd: workspace });
  } catch {
    return;
  }
  await Promise.all(withSession.map(async (job) => {
    const fetched = await fetchBackgroundJobs(client, job.opencodeSessionId);
    if (!fetched) return;
    const backgroundJobs = mergeBackgroundJobs(job.backgroundJobs, fetched);
    job.backgroundJobs = backgroundJobs;
    if (persist) upsertJob(workspace, { id: job.id, backgroundJobs });
  }));
}
