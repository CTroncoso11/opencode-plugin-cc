// Dependency-free helpers of the prompt pack. The hooks in src/lib/job-hooks/
// use them, so this file must not import Effect or Schema (cold start); the
// Schema of the same record is in prompt-pack.ts.

import type { CodegraphRecord, PromptPackRecord } from "./prompt-pack.ts";

export const PROMPT_PACK_FIELD = "promptPack";

const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const numberOf = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
const field = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined);

function readCodegraph(value: unknown): CodegraphRecord | undefined {
  const mode = field(value, "mode");
  const mapped = field(value, "mapped");
  const synced = field(value, "synced");
  const queries = numberOf(field(value, "queries"));
  if ((mode !== "server" && mode !== "client" && mode !== "none") || typeof mapped !== "boolean" || typeof synced !== "boolean" || queries === undefined) {
    return undefined;
  }
  return { mode, mapped, queries, synced };
}

function readBatch(value: unknown): PromptPackRecord["batch"] {
  const sessionId = stringOf(field(value, "sessionId"));
  const index = numberOf(field(value, "index"));
  return sessionId !== undefined && index !== undefined ? { sessionId, index } : undefined;
}

/** The `promptPack` field of a job record, read without Schema; fields of the wrong type are left out. */
export function readPromptPack(value: unknown): PromptPackRecord {
  const dropped = field(value, "droppedFiles");
  const droppedFiles = Array.isArray(dropped) && dropped.every((file): file is string => typeof file === "string") ? dropped : undefined;
  const entries = {
    topic: stringOf(field(value, "topic")),
    stickyFrom: stringOf(field(value, "stickyFrom")),
    reusedFrom: stringOf(field(value, "reusedFrom")),
    redacted: numberOf(field(value, "redacted")),
    trimmedChars: numberOf(field(value, "trimmedChars")),
    droppedFiles,
    summarized: numberOf(field(value, "summarized")),
    inputTokens: numberOf(field(value, "inputTokens")),
    batch: readBatch(field(value, "batch")),
    codegraph: readCodegraph(field(value, "codegraph")),
  };
  return Object.fromEntries(Object.entries(entries).filter(([, entry]) => entry !== undefined));
}

/** The topic of a sticky task: --topic, else its first tag when `sessions.sticky` is on. */
export function topicOf(flags: Readonly<Record<string, unknown>>, sticky: boolean): string | null {
  const topic = flags["topic"];
  if (typeof topic === "string" && topic.trim()) return topic.trim();
  const tags = flags["tag"];
  if (!sticky || !Array.isArray(tags)) return null;
  const first: unknown = tags[0];
  return typeof first === "string" && first.trim() ? first.trim() : null;
}

/** What sticky-session selection needs of a job record. */
export interface StickyCandidate {
  readonly id: string;
  readonly type?: string | null | undefined;
  readonly status?: string | null | undefined;
  readonly opencodeSessionId?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly worktree?: unknown;
  readonly [key: string]: unknown;
}

const FINISHED = new Set(["completed", "failed", "cancelled"]);

const topicOfJob = (job: StickyCandidate): string | undefined => {
  const pack = job[PROMPT_PACK_FIELD];
  const topic: unknown = typeof pack === "object" && pack !== null ? Reflect.get(pack, "topic") : undefined;
  return typeof topic === "string" ? topic : undefined;
};

/**
 * The newest finished task job of a topic whose session may be resumed: it
 * ran in the workspace (no worktree) and finished less than `ttlMs` ago.
 */
export function stickyJob(jobs: ReadonlyArray<StickyCandidate>, topic: string, nowMs: number, ttlMs: number): StickyCandidate | null {
  let best: StickyCandidate | null = null;
  let bestAt = -Infinity;
  for (const job of jobs) {
    if (job.type !== "task" || !job.opencodeSessionId || !FINISHED.has(job.status ?? "") || job.worktree) continue;
    if (topicOfJob(job) !== topic) continue;
    const at = Date.parse(job.completedAt ?? "");
    if (!Number.isFinite(at) || nowMs - at > ttlMs || at <= bestAt) continue;
    best = job;
    bestAt = at;
  }
  return best;
}

/** Whether a tool call is a codegraph query, from the server's MCP or from the companion's. */
export const isCodegraphTool = (tool: string): boolean => /^codegraph[_-]/i.test(tool);

const CODE_MODE_CALL = /\btools\.codegraph\.\w+\s*\(/g;
const DIRECT_CALL = /\bcodegraph_\w+\s*\(/g;

/**
 * The codegraph queries of one tool call: 1 for a codegraph tool; in code
 * mode (an `execute` call whose code runs `tools.codegraph.<tool>(...)`),
 * one per call in the code.
 */
export function codegraphCalls(tool: string, input: unknown): number {
  if (isCodegraphTool(tool)) return 1;
  const code: unknown = typeof input === "object" && input !== null ? Reflect.get(input, "code") : undefined;
  if (typeof code !== "string") return 0;
  const viaTools = code.match(CODE_MODE_CALL)?.length ?? 0;
  return viaTools > 0 ? viaTools : code.match(DIRECT_CALL)?.length ?? 0;
}

/** The longest prompt a queued task may have and still share a session with its neighbours. */
export const SMALL_TASK_CHARS = 2_000;

/** What batching reads of a queued task request. */
export interface BatchCandidate {
  readonly taskText?: unknown;
  readonly resumeSessionId?: unknown;
  readonly flags?: unknown;
}

const ISOLATING_FLAGS = ["isolate", "isolation", "worktree", "fresh", "resume-job", "resume-last", "topic"] as const;

/** A queued task that may run in the session of the task before it. */
export function batchable(request: BatchCandidate): boolean {
  if (typeof request.taskText !== "string" || request.taskText.length > SMALL_TASK_CHARS || request.resumeSessionId) return false;
  const flags = request.flags;
  if (flags === undefined || flags === null) return true;
  if (typeof flags !== "object") return false;
  return ISOLATING_FLAGS.every((flag) => !(flag in flags) || !Reflect.get(flags, flag));
}
