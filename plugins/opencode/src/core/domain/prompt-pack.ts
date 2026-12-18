// The prompt pack: sticky sessions, result reuse, shorter prompts, secret
// redaction, queued-task batching and codegraph. Pure helpers and the job
// record field (`promptPack`) the pack saves.

import { createHash } from "node:crypto";
import { Option, Schema } from "effect";

export const PROMPT_PACK_FIELD = "promptPack";

export const CodegraphMode = Schema.Literals(["server", "client", "none"]);
export type CodegraphMode = typeof CodegraphMode.Type;

export const CodegraphRecord = Schema.Struct({
  mode: CodegraphMode,
  mapped: Schema.Boolean,
  queries: Schema.Number,
  synced: Schema.Boolean,
});
export type CodegraphRecord = typeof CodegraphRecord.Type;

/** What the pack did to one job, saved as `promptPack` on the job record. */
export const PromptPackRecord = Schema.Struct({
  topic: Schema.optional(Schema.String),
  stickyFrom: Schema.optional(Schema.String),
  reusedFrom: Schema.optional(Schema.String),
  redacted: Schema.optional(Schema.Number),
  trimmedChars: Schema.optional(Schema.Number),
  droppedFiles: Schema.optional(Schema.Array(Schema.String)),
  summarized: Schema.optional(Schema.Number),
  inputTokens: Schema.optional(Schema.Number),
  batch: Schema.optional(Schema.Struct({ sessionId: Schema.String, index: Schema.Number })),
  codegraph: Schema.optional(CodegraphRecord),
});
export type PromptPackRecord = typeof PromptPackRecord.Type;

export const decodePromptPack = (value: unknown): Option.Option<PromptPackRecord> => Schema.decodeUnknownOption(PromptPackRecord)(value);

/** Shorter than this, a block is never trimmed: it is not a log. */
export const MIN_BLOCK_CHARS = 400;

const trimMarker = (count: number): string => `\n[... ${count} characters trimmed ...]\n`;

/** Keep the head and the tail of a text, at most `maxChars` characters with the marker. */
export function trimMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, maxChars - trimMarker(text.length).length);
  const head = Math.ceil(keep * 0.4);
  const tail = keep - head;
  return `${text.slice(0, head)}${trimMarker(text.length - keep)}${tail > 0 ? text.slice(-tail) : ""}`;
}

/** A piece of a prompt: plain text, or a block that may be trimmed (a fenced block, or a run of log lines). */
export interface PromptPart {
  readonly text: string;
  readonly block: boolean;
}

const FENCE = /^(```|~~~)/;
const LOG_LINE = /^\s*(?:\[?\d{4}-\d{2}-\d{2}|\[?\d{2}:\d{2}:\d{2}|at\s+\S+\s*\(|\s*at\s+\S+:\d+|(?:ERROR|WARN|INFO|DEBUG|TRACE|FAIL|PASS|ok|not ok)\b|#\s*\d+|>\s|\$\s|npm (?:ERR|WARN)|\S+:\d+:\d+)/;
const MIN_LOG_RUN = 8;

/** Split a prompt into fenced blocks, runs of log lines, and the text between. */
export function promptParts(prompt: string): PromptPart[] {
  const lines = prompt.split("\n");
  const parts: PromptPart[] = [];
  let text: string[] = [];
  const flushText = () => {
    if (text.length > 0) parts.push({ text: text.join("\n"), block: false });
    text = [];
  };
  for (let i = 0; i < lines.length;) {
    const line = lines[i] ?? "";
    const fence = FENCE.exec(line)?.[1];
    if (fence) {
      const end = lines.findIndex((next, index) => index > i && next.startsWith(fence));
      const stop = end === -1 ? lines.length - 1 : end;
      flushText();
      parts.push({ text: lines.slice(i, stop + 1).join("\n"), block: true });
      i = stop + 1;
      continue;
    }
    let run = i;
    while (run < lines.length && LOG_LINE.test(lines[run] ?? "")) run++;
    if (run - i >= MIN_LOG_RUN) {
      flushText();
      parts.push({ text: lines.slice(i, run).join("\n"), block: true });
      i = run;
      continue;
    }
    text.push(line);
    i++;
  }
  flushText();
  return parts;
}

export interface Trimmed {
  readonly text: string;
  readonly trimmedChars: number;
}

/**
 * Fit a prompt in `maxChars`: trim the longest blocks (logs, pasted output)
 * first, keeping their head and tail; cut the middle of the whole prompt
 * only when that is not enough.
 */
export function trimPrompt(prompt: string, maxChars: number): Trimmed {
  if (prompt.length <= maxChars) return { text: prompt, trimmedChars: 0 };
  const parts = promptParts(prompt).map((part) => ({ ...part }));
  let excess = prompt.length - maxChars;
  const blocks = parts.filter((part) => part.block && part.text.length > MIN_BLOCK_CHARS).sort((a, b) => b.text.length - a.text.length);
  for (const block of blocks) {
    if (excess <= 0) break;
    const target = Math.max(MIN_BLOCK_CHARS, block.text.length - excess - trimMarker(block.text.length).length);
    const trimmed = trimMiddle(block.text, target);
    excess -= block.text.length - trimmed.length;
    block.text = trimmed;
  }
  const joined = parts.map((part) => part.text).join("\n");
  const text = joined.length > maxChars ? trimMiddle(joined, maxChars) : joined;
  return { text, trimmedChars: prompt.length - text.length };
}

/** The tokens over a budget, or 0. */
export const overBudget = (tokens: number, budget: number | undefined): number => (budget && budget > 0 ? Math.max(0, tokens - budget) : 0);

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

const topicOfJob = (job: StickyCandidate): string | undefined =>
  decodePromptPack(job[PROMPT_PACK_FIELD]).pipe(Option.flatMap((record) => Option.fromNullishOr(record.topic)), Option.getOrUndefined);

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

/** What makes two task runs give the same result. */
export interface ResultKeyInput {
  readonly taskText: string;
  readonly agentName: string;
  readonly model: string | null;
  readonly tree: string;
}

export const resultKey = ({ taskText, agentName, model, tree }: ResultKeyInput): string =>
  createHash("sha256").update(JSON.stringify([taskText, agentName, model ?? "", tree])).digest("hex");

export const CachedResult = Schema.Struct({
  jobId: Schema.String,
  at: Schema.Number,
  rendered: Schema.String,
  summary: Schema.String,
});
export type CachedResult = typeof CachedResult.Type;

export const ResultCacheFile = Schema.Struct({ entries: Schema.Record(Schema.String, CachedResult) });
export type ResultCacheFile = typeof ResultCacheFile.Type;

/** The most entries a workspace's result cache keeps. */
export const MAX_CACHED_RESULTS = 50;

/** The entries still fresh at `nowMs`, newest first, at most MAX_CACHED_RESULTS. */
export function freshEntries(file: ResultCacheFile, nowMs: number, ttlMs: number): ResultCacheFile {
  const kept = Object.entries(file.entries)
    .filter(([, entry]) => nowMs - entry.at <= ttlMs)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, MAX_CACHED_RESULTS);
  return { entries: Object.fromEntries(kept) };
}

const FILE_MENTION = /(?:^|[\s`'"(])((?:[\w.-]+\/)*[\w.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|swift|c|cc|cpp|h|hpp|vue|svelte))(?=$|[\s`'"),:;])/g;
const CODE_SPAN = /`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?:\(\))?`/g;
const CALL = /\b([A-Za-z_$][\w$]*[A-Z_][\w$]*)\(\)/g;
const MAX_MENTIONS = 6;

/** The files and symbols a prompt names: `codegraph explore` maps them before the run. */
export function codeMentions(prompt: string): string[] {
  const found = new Set<string>();
  for (const pattern of [FILE_MENTION, CODE_SPAN, CALL]) {
    for (const match of prompt.matchAll(pattern)) {
      const name = match[1];
      if (name && name.length > 2) found.add(name);
    }
  }
  return [...found].slice(0, MAX_MENTIONS);
}

/** The most characters of a codegraph map put before a prompt. */
export const MAX_MAP_CHARS = 6_000;

export const codegraphMap = (mentions: ReadonlyArray<string>, output: string): string =>
  [
    `Codegraph map of ${mentions.join(", ")} (from \`codegraph explore\`; query codegraph again instead of reading or grepping files):`,
    "```",
    trimMiddle(output.trim(), MAX_MAP_CHARS),
    "```",
    "",
    "",
  ].join("\n");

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
