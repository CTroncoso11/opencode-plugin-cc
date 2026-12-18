// Reuse of identical results: a read-only task with the same prompt, agent,
// model and working tree as a finished one, within `cache.resultTtlMs`, gets
// that job's result without a prompt (0 tokens).

import { createHash, type Hash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { stateRoot } from "../lib/state.ts";
import { JobRequest } from "./domain/job.ts";
import {
  CachedResult, freshEntries, PROMPT_PACK_FIELD, ResultCacheFile, resultFlags, resultKey, type PromptPackRecord,
} from "./domain/prompt-pack.ts";
import type { CompanionFailure } from "./errors.ts";
import { writeJsonAtomic } from "./fs.ts";
import { AuditLog } from "./services/AuditLog.ts";
import { FileLock, FileLockLive } from "./services/FileLock.ts";
import { Git } from "./services/Git.ts";
import { Settings, SettingsLive } from "./services/Settings.ts";
import { StateStore } from "./services/StateStore.ts";
import { layer as taskLayer, trackedJob } from "./task-runner.ts";

export const RESULT_CACHE_FILE = "result-cache.json";

const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(ResultCacheFile));
const EMPTY: ResultCacheFile = { entries: {} };

/** The saved results of a workspace's read-only tasks: `<state dir>/result-cache.json`. */
export class ResultCache extends Context.Service<ResultCache, {
  readonly lookup: (workspace: string, key: string, ttlMs: number) => Effect.Effect<Option.Option<CachedResult>>;
  readonly save: (workspace: string, key: string, entry: CachedResult, ttlMs: number) => Effect.Effect<void, CompanionFailure>;
}>()("opencode/ResultCache") {}

const cachePath = (workspace: string): string => path.join(stateRoot(workspace), RESULT_CACHE_FILE);

const readFile = (file: string) =>
  Effect.sync(() => {
    try {
      return Option.getOrElse(decodeFile(fs.readFileSync(file, "utf8")), () => EMPTY);
    } catch {
      return EMPTY;
    }
  });

export const ResultCacheLive = Layer.effect(ResultCache, Effect.gen(function* () {
  const lock = yield* FileLock;
  return {
    lookup: (workspace, key, ttlMs) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const file = yield* readFile(cachePath(workspace));
        return Option.fromNullishOr(freshEntries(file, now, ttlMs).entries[key]);
      }),
    save: (workspace, key, entry, ttlMs) =>
      Effect.scoped(Effect.gen(function* () {
        const file = cachePath(workspace);
        yield* lock.lock(`${file}.lock`);
        const now = yield* Clock.currentTimeMillis;
        const current = yield* readFile(file);
        yield* writeJsonAtomic(file, freshEntries({ entries: { ...current.entries, [key]: entry } }, now, ttlMs));
      })),
  };
})).pipe(Layer.provide(FileLockLive));

/** Why a task's result may not be saved or reused; null when it may. */
export function notCacheable(request: Pick<JobRequest, "isWrite" | "resumeSessionId" | "flags">, ttlMs: number): string | null {
  if (ttlMs <= 0) return "cache.resultTtlMs is 0";
  if (request.isWrite) return "the task may edit files";
  if (request.resumeSessionId) return "the task continues a session";
  if (request.flags?.["no-reuse"]) return "--no-reuse";
  return null;
}

const digestPath = (hash: Hash, file: string): void => {
  hash.update(file);
  try {
    const stat = fs.statSync(file);
    if (stat.isFile()) {
      hash.update(fs.readFileSync(file));
      return;
    }
    for (const entry of fs.readdirSync(file, { recursive: true, encoding: "utf8" })) {
      const inner = fs.statSync(path.join(file, entry), { throwIfNoEntry: false });
      hash.update(`${entry}:${inner?.size ?? -1}:${inner?.mtimeMs ?? 0}`);
    }
  } catch {
    hash.update("unreadable");
  }
};

/** One digest per `--file` attachment: its path and content (a folder: its entries). */
export const attachmentDigests = (flags: JobRequest["flags"]): string[] => {
  const files: unknown = flags?.["file"];
  const list = Array.isArray(files) ? files.filter((file): file is string => typeof file === "string") : [];
  return list.map((file) => {
    const hash = createHash("sha256");
    digestPath(hash, file);
    return hash.digest("hex");
  });
};

const keyOf = (request: JobRequest, tree: string) =>
  Effect.sync(() => resultKey({
    taskText: request.taskText ?? "", agentName: request.agentName ?? "", model: request.model ?? null, tree,
    flags: resultFlags(request.flags), attachments: attachmentDigests(request.flags),
  }));

const packOf = (fields: PromptPackRecord) => ({ [PROMPT_PACK_FIELD]: fields });

/**
 * Finish the job with a saved result when one matches: no session, no
 * prompt. False when the cache is off, the task cannot reuse a result, or
 * nothing matches.
 */
export const reuseResult = (workspace: string, jobId: string, request: JobRequest, directory: string) =>
  Effect.gen(function* () {
    const ttlMs = (yield* (yield* Settings).get(workspace)).cache.resultTtlMs ?? 0;
    if (notCacheable(request, ttlMs) !== null) return false;
    const tree = yield* (yield* Git).snapshot(directory);
    if (Option.isNone(tree)) return false;
    const hit = yield* (yield* ResultCache).lookup(workspace, yield* keyOf(request, tree.value), ttlMs);
    if (Option.isNone(hit)) return false;
    const cached = hit.value;
    yield* (yield* StateStore).upsertJob(workspace, { id: jobId, worktreeBefore: tree.value, ...packOf({ reusedFrom: cached.jobId }) });
    yield* trackedJob(workspace, jobId, (log) =>
      Effect.sync(() => log.log(`[reused] Same prompt and working tree as job ${cached.jobId}: its result is reused, 0 tokens`)).pipe(
        Effect.as({ rendered: cached.rendered, summary: cached.summary }),
      ));
    return true;
  });

export interface FinishedRun {
  readonly workspace: string;
  readonly jobId: string;
  readonly request: JobRequest;
  /** The working tree before the run. */
  readonly tree: string | null;
  readonly text: string;
}

/** Save a finished read-only run's result for reuse. */
export const saveResult = ({ workspace, jobId, request, tree, text }: FinishedRun) =>
  Effect.gen(function* () {
    const ttlMs = (yield* (yield* Settings).get(workspace)).cache.resultTtlMs ?? 0;
    if (tree === null || notCacheable(request, ttlMs) !== null) return false;
    const at = yield* Clock.currentTimeMillis;
    yield* (yield* ResultCache).save(workspace, yield* keyOf(request, tree), { jobId, at, rendered: text, summary: text.slice(0, 500) }, ttlMs);
    return true;
  });

/** saveResult for the promise-based job hooks. */
export const saveResultPromise = (run: FinishedRun): Promise<boolean> =>
  Effect.runPromise(saveResult(run).pipe(Effect.provide(Layer.mergeAll(ResultCacheLive, SettingsLive))));

const decodeRequest = Schema.decodeUnknownOption(JobRequest);

/** reuseResult for runRoutedTask (a run shortcut); false when the request does not decode. */
export function reuseResultPromise(workspace: string, jobId: string, request: unknown, directory: string): Promise<boolean> {
  return Option.match(decodeRequest(request), {
    onNone: () => Promise.resolve(false),
    onSome: (decoded) => Effect.runPromise(reuseResult(workspace, jobId, decoded, directory).pipe(
      Effect.provide(Layer.mergeAll(taskLayer, ResultCacheLive, SettingsLive)),
    )),
  });
}
