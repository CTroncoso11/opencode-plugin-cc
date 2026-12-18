// Prompt pack, first part: --topic (sticky sessions), --redact-secrets,
// --no-reuse (result reuse), --verify-related / --verify-full, and batching
// of small queued tasks. The prompt itself is shaped in wire.ts, after the
// other packs changed it. Option validators are synchronous by contract, so
// sticky-session lookup and redaction here use the promise-side helpers.

import { batchable, stickyJob, topicOf } from "../../core/domain/prompt-helpers.ts";
import { extendOptions, readPrompt, type ParsedOptions } from "../args.ts";
import { getConfig } from "../config.ts";
import { messageOf, usageError } from "../errors.ts";
import { findJob, workspaceJobs } from "../job-control.ts";
import { registerJobHook, type JobContext, type RunResult } from "../job-hooks.ts";
import { isRecord, stringField } from "../json.ts";
import { entryArgs } from "../plugin-paths.ts";
import { updatePack } from "../prompt-pack.ts";
import { registerRunShortcut } from "../run-shortcuts.ts";
import { redactSecrets } from "../secret-scan.ts";
import { verifyShell } from "../verify.ts";

const STICKY_JOB_FLAG = "sticky-job";
const RESUME_FLAGS = ["resume-last", "resume-job", "fresh", "approve"] as const;

function validateTopic(options: ParsedOptions): void {
  if (options["topic"] === undefined) return;
  const topic = String(options["topic"]).trim();
  if (!topic) throw usageError("--topic needs a name.");
  options["topic"] = topic;
}

function validateVerifyRelated(options: ParsedOptions): void {
  if (options["verify-related"] && options["verify-full"]) throw usageError("Use only one of --verify-related and --verify-full.");
  if ((options["verify-related"] || options["verify-full"]) && typeof options["verify"] !== "string") {
    throw usageError(`--${options["verify-related"] ? "verify-related" : "verify-full"} needs --verify <command>.`);
  }
}

/** --redact-secrets: the prompt is redacted before the job is recorded, so the secrets never reach the state either. */
function redactPrompt(options: ParsedOptions, positional: string[]): void {
  if (!options["redact-secrets"]) return;
  if (options["allow-secrets"]) throw usageError("Use only one of --redact-secrets and --allow-secrets.");
  const { text, count } = redactSecrets(readPrompt(options, positional));
  if (count === 0) return;
  delete options["prompt-file"];
  positional.splice(0, positional.length, text);
}

/** A topic resumes the session of its newest finished task, within `sessions.stickyTtlMs`. */
function stickySession(options: ParsedOptions, workspace: string): void {
  if (RESUME_FLAGS.some((flag) => options[flag])) return;
  const { sessions } = getConfig(workspace);
  const topic = topicOf(options, sessions.sticky === true);
  if (topic === null) return;
  const job = stickyJob(workspaceJobs(workspace), topic, Date.now(), sessions.stickyTtlMs ?? 0);
  if (!job) return;
  options["resume-job"] = job.id;
  options[STICKY_JOB_FLAG] = job.id;
}

extendOptions("task", {
  valueOptions: ["topic"],
  booleanOptions: ["redact-secrets", "no-reuse", "verify-related", "verify-full"],
  validate: (options, positional, workspace) => {
    validateTopic(options);
    validateVerifyRelated(options);
    redactPrompt(options, positional);
    stickySession(options, workspace);
  },
});

/** A word for the verify shell: sh quoting where verify runs sh, else cmd.exe quoting. */
export function shellWord(word: string, posix = !verifyShell("").shell): string {
  if (/^[\w./:=@+-]+$/.test(word)) return word;
  return posix ? `'${word.replace(/'/g, `'\\''`)}'` : `"${word.replace(/"/g, '""')}"`;
}

export interface RelatedVerify {
  readonly command: string;
  readonly since: string;
  readonly directory: string;
  readonly workspace: string;
}

/** The verify command that runs only the related tests: `verify-related` around the user's command. */
export function relatedVerifyCommand({ command, since, directory, workspace }: RelatedVerify): string {
  const index = directory === workspace ? [] : ["--index", workspace];
  const args = entryArgs("opencode-companion.mjs", ["verify-related", "--since", since, "--cwd", directory, ...index, "--", command]);
  return [process.execPath, ...args].map((word) => shellWord(word)).join(" ");
}

function useRelatedVerify(ctx: JobContext): void {
  const flags = ctx.options.flags ?? {};
  const command = flags["verify"];
  const since = stringField(ctx.job, "worktreeBefore");
  if (typeof command !== "string" || !since || flags["verify-full"]) return;
  if (!flags["verify-related"] && getConfig(ctx.workspace).verify.relatedTests !== true) return;
  ctx.options.flags = { ...flags, verify: relatedVerifyCommand({ command, since, directory: ctx.directory, workspace: ctx.workspace }) };
  ctx.log(`[verifying] Related tests only: ${command} is narrowed to the files this run changes`);
}

const batchMark = async (request: Readonly<Record<string, unknown>>) => {
  const [{ Option }, { batchMarkOf }] = await Promise.all([import("effect"), import("../../core/queue-batch.ts")]);
  return Option.getOrNull(batchMarkOf(request));
};

registerJobHook({
  id: "prompt",
  async onBeforePrompt(ctx) {
    const flags = ctx.options.flags ?? {};
    const topic = topicOf(flags, getConfig(ctx.workspace).sessions.sticky === true);
    const sticky = flags[STICKY_JOB_FLAG];
    const resumed = typeof sticky === "string" && ctx.options.resumeSessionId ? sticky : null;
    if (topic !== null) updatePack(ctx, { topic, ...(resumed ? { stickyFrom: resumed } : {}) });
    const batch = ctx.options["batch"] === undefined ? null : await batchMark(ctx.options);
    if (batch) updatePack(ctx, { batch });
    useRelatedVerify(ctx);
  },
  async onAfterRun(ctx, result) {
    if (!result.ok) return;
    await saveForReuse(ctx, result).catch((error: unknown) => ctx.log(`[reuse] Result not saved: ${messageOf(error)}`));
    await chainQueued(ctx).catch((error: unknown) => ctx.log(`[batch] Next queued task not chained: ${messageOf(error)}`));
  },
});

async function saveForReuse(ctx: JobContext, result: RunResult): Promise<void> {
  if ((getConfig(ctx.workspace).cache.resultTtlMs ?? 0) <= 0 || ctx.options.isWrite) return;
  const [{ Effect, Layer }, { saveResult, ResultCacheLive }, { SettingsLive }] = await Promise.all([
    import("effect"), import("../../core/result-cache.ts"), import("../../core/services/Settings.ts"),
  ]);
  const saved = await Effect.runPromise(saveResult({
    workspace: ctx.workspace, jobId: ctx.job.id, request: ctx.options, tree: stringField(ctx.job, "worktreeBefore") ?? null, text: result.text ?? "",
  }).pipe(Effect.provide(Layer.mergeAll(ResultCacheLive, SettingsLive))));
  if (saved) ctx.log("[reuse] Result saved: the same read-only prompt on the same tree reuses it");
}

async function chainQueued(ctx: JobContext): Promise<void> {
  if (!getConfig(ctx.workspace).batch.enabled || !ctx.job.parentJobId) return;
  if (findJob(ctx.workspace, ctx.job.parentJobId)?.type !== "queue") return;
  const [{ Effect, Layer, Option }, { chainNextQueued, batchMarkOf }, { FileLockLive }, { SettingsLive }] = await Promise.all([
    import("effect"), import("../../core/queue-batch.ts"), import("../../core/services/FileLock.ts"), import("../../core/services/Settings.ts"),
  ]);
  const index = Option.match(batchMarkOf(ctx.options), { onNone: () => 0, onSome: (mark) => mark.index });
  const shareable = ctx.directory === ctx.workspace && batchable({ taskText: ctx.options.taskText, flags: ctx.options.flags });
  const chained = await Effect.runPromise(chainNextQueued({ workspace: ctx.workspace, sessionId: ctx.sessionId, index, shareable }).pipe(
    Effect.provide(Layer.mergeAll(FileLockLive, SettingsLive)),
  ));
  if (Option.isSome(chained)) ctx.log(`[batch] The next queued task continues session ${ctx.sessionId} (task ${chained.value.index + 1} of the batch)`);
}

registerRunShortcut({
  id: "reuse-result",
  async run(workspace, jobId, request) {
    if ((getConfig(workspace).cache.resultTtlMs ?? 0) <= 0 || request["isWrite"] !== false) return false;
    const { reuseResultPromise } = await import("../../core/result-cache.ts");
    const job = findJob(workspace, jobId);
    const worktree = isRecord(job?.worktree) ? stringField(job.worktree, "path") : undefined;
    return reuseResultPromise(workspace, jobId, request, worktree ?? workspace);
  },
});
