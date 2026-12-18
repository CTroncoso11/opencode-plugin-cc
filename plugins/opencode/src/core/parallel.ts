// Parent jobs that run several task jobs (fanout, best-of, queue): child
// creation in worktrees, running the children with bounded concurrency,
// diff inspection, conflict-safe sequential apply, and the parent's
// snapshot in `job.parallel`. Parent coordinators always run detached; a
// foreground command only waits for them.

import fs from "node:fs";
import { Clock, Console, Effect, Layer } from "effect";
import { runVerifyCommand } from "../lib/verify.ts";
import { connectChecked } from "../lib/cli.ts";
import { EXIT, type ExitCode } from "../lib/errors.ts";
import { childAttempt } from "../lib/attempts.ts";
import { findJob, isActiveJob, type StoredJob } from "../lib/job-control.ts";
import { isRecord, isStringArray, numberValue, recordField, type JsonRecord } from "../lib/json.ts";
import { parseModel, validateModel } from "../lib/opencode-server.ts";
import {
  createChildJob, describeApply, entryFromJob, entryNumbers, isApplicable, markOverlaps, parentEntries, requireParent, statTotals,
} from "../lib/parallel.ts";
import { upsertJobIn } from "../lib/state.ts";
import { spawnJobProcess, startTaskWorker } from "../lib/task-launch.ts";
import { createJobRecord, type JobLog } from "../lib/tracked-jobs.ts";
import type { ParallelApplyOutcome, ChildSpec, ParallelEntry } from "./domain/parallel.ts";
import type { WorktreeInfo } from "./domain/worktree.ts";
import { CommandFailedError, fromLegacy, NotFoundError, UsageError, type CompanionFailure } from "./errors.ts";
import { awaitJobReport, runJobs, type JobWaitServices } from "./job-wait.ts";
import { legacy, legacyPromise } from "./legacy.ts";
import { AuditLogLive } from "./services/AuditLog.ts";
import { JobHealerLive } from "./services/JobHealer.ts";
import { Process, ProcessLive } from "./services/Process.ts";
import { StateStore, StateStoreWithLock } from "./services/StateStore.ts";
import { Worktree, WorktreeLive } from "./services/Worktree.ts";
import { trackedJob } from "./task-runner.ts";
import { settledPromise } from "./promise.ts";
import { nowIso } from "./time.ts";

/** The services of fanout and best-of: children in worktrees, tracked parent jobs. */
export const parentLayer = Layer.mergeAll(AuditLogLive, JobHealerLive, ProcessLive, StateStoreWithLock, WorktreeLive);

const REFRESH_CONCURRENCY = 4;


/** Connect once and reject any unknown model before a job is created. */
export const checkModels = (workspace: string, models: ReadonlyArray<string | null>): Effect.Effect<void, CompanionFailure> =>
  legacyPromise(async () => {
    const unique = [...new Set(models.filter((model): model is string => !!model))];
    for (const model of unique) parseModel(model);
    const client = await connectChecked(workspace, undefined);
    for (const model of unique) await validateModel(client, model);
  });

export interface Base {
  readonly base: string;
  readonly dirty: boolean;
}

/** The commit the children start from. Fails outside a git repository. */
export const resolveBase = (workspace: string, ref: string, command: string): Effect.Effect<Base, UsageError, Process> =>
  Effect.gen(function* () {
    const processes = yield* Process;
    const git = (args: ReadonlyArray<string>) => processes.run("git", args, { cwd: workspace });
    const inside = yield* git(["rev-parse", "--is-inside-work-tree"]);
    if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
      return yield* new UsageError({ message: `${command} runs each task in a git worktree; ${workspace} is not a git repository.` });
    }
    const resolved = yield* git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (resolved.exitCode !== 0) {
      const hasCommits = (yield* git(["rev-parse", "--verify", "--quiet", "HEAD"])).exitCode === 0;
      return yield* new UsageError({
        message: hasCommits
          ? `${command} runs each task in a git worktree; "${ref}" is not a commit in ${workspace}.`
          : `${command} runs each task in a git worktree from a commit; ${workspace} has no commits yet.`,
      });
    }
    const status = yield* git(["status", "--porcelain"]);
    return { base: resolved.stdout.trim(), dirty: status.stdout.trim() !== "" };
  });

/**
 * Save the parent's entries with what they add up to: the models used, and
 * the files changed in the workspace (the applied ones; for the queue every
 * child's, since queued tasks work in the workspace itself).
 */
export const saveEntries = (workspace: string, parentId: string, entries: ReadonlyArray<ParallelEntry>, extra: JsonRecord = {}) =>
  Effect.gen(function* () {
    const now = yield* nowIso;
    yield* (yield* StateStore).modify(workspace, (state) => {
      const parallel = recordField(state.jobs?.find((job) => job.id === parentId), "parallel") ?? {};
      const inWorkspace = parallel["kind"] === "queue" ? entries : entries.filter((entry) => entry.applied);
      const files = [...new Set(inWorkspace.flatMap((entry) => entry.files))].sort();
      const models = [...new Set(entries.flatMap((entry) => (entry.model ? [entry.model] : [])))];
      upsertJobIn(state, {
        id: parentId,
        parallel: { ...parallel, children: entries },
        model: models.length > 0 ? models.join(", ") : null,
        filesChanged: { files, stat: null },
        ...extra,
      }, now);
      return [undefined, state] as const;
    });
  });

const failChild = (workspace: string, jobId: string, errorMessage: string) =>
  Effect.gen(function* () {
    const completedAt = yield* nowIso;
    yield* (yield* StateStore).upsertJob(workspace, { id: jobId, status: "failed", phase: "failed", completedAt, errorMessage });
  });

/** Give a new child its worktree at `base`; a worktree that cannot be made or recorded fails the child at once. */
const withWorktree = (workspace: string, entry: ParallelEntry, base: string) =>
  Effect.scoped(Effect.gen(function* () {
    const worktree = yield* (yield* Worktree).acquire(workspace, entry.jobId, base, "keep");
    yield* (yield* StateStore).upsertJob(workspace, { id: entry.jobId, worktree: { ...worktree } });
    return { ...entry, worktree: { path: worktree.path, branch: worktree.branch } };
  })).pipe(
    Effect.catch((failure) => failChild(workspace, entry.jobId, failure.message).pipe(
      Effect.as({ ...entry, status: "failed", error: failure.message }),
    )),
  );

/** Create the child task jobs of a parent, each in its own worktree when `base` is given. */
export const createChildren = (workspace: string, parentId: string, specs: ReadonlyArray<ChildSpec>, base: string | null) =>
  Effect.gen(function* () {
    const entries: ParallelEntry[] = [];
    for (const [index, spec] of specs.entries()) {
      const entry = yield* legacy(() => createChildJob(workspace, parentId, spec, index + 1));
      entries.push(base ? yield* withWorktree(workspace, entry, base) : entry);
    }
    yield* saveEntries(workspace, parentId, entries);
    return entries;
  });

/** Refresh one entry from its job record and worktree. */
export const inspectEntry = (workspace: string, entry: ParallelEntry): Effect.Effect<ParallelEntry, never, Worktree> =>
  Effect.gen(function* () {
    const job = childAttempt(workspace, entry.jobId);
    const next = entryFromJob(entry, job);
    if (!job) return next;
    if (next.worktree && job.worktree) {
      return yield* (yield* Worktree).diff(workspace, job.worktree).pipe(
        Effect.map((diff): ParallelEntry => ({ ...next, files: diff.files, ...statTotals(diff.stat) })),
        Effect.catch((failure) => Effect.succeed({ ...next, error: next.error ?? failure.message })),
      );
    }
    const changed = recordField(job, "filesChanged");
    if (!job.worktree && changed && isStringArray(changed["files"])) {
      const stat = changed["stat"];
      return { ...next, files: changed["files"], ...statTotals(typeof stat === "string" ? stat : null) };
    }
    return next;
  });

/** The parent's entries, refreshed from the child jobs and their worktrees. */
export const refreshEntries = (workspace: string, parent: StoredJob | null) =>
  Effect.forEach(
    parentEntries(parent),
    (entry) => (entry.applied || entry.discarded ? Effect.succeed(entry) : inspectEntry(workspace, entry)),
    { concurrency: REFRESH_CONCURRENCY },
  ).pipe(Effect.map(markOverlaps));

/**
 * Refresh a settled child's entry and save the parent. The child's own
 * --verify hook has already checked it. An escalated child's entry follows
 * its last attempt. Changes `entries` in place; the child job (its last attempt).
 */
export const settleChild = (workspace: string, parentId: string, entries: ParallelEntry[], index: number) =>
  Effect.gen(function* () {
    const current = entries[index];
    if (!current) return null;
    const next = yield* inspectEntry(workspace, current);
    entries[index] = next;
    yield* saveEntries(workspace, parentId, entries);
    return findJob(workspace, next.jobId);
  });

/**
 * Remove a child's worktree and branch, and forget it on every job that
 * used it (the child and its escalation retries). A folder another process
 * still holds (Windows) stays on those jobs, marked `state`, so
 * `discard <child>` can remove it and its branch later.
 */
const removeWorktree = (workspace: string, entry: ParallelEntry, state: "applied" | "discarded") =>
  Effect.gen(function* () {
    const job = findJob(workspace, entry.jobId);
    const removed: ParallelEntry = { ...entry, worktree: null };
    if (!job?.worktree) return removed;
    const { path } = job.worktree;
    const { leftover } = yield* (yield* Worktree).discard(workspace, job.worktree);
    const at = yield* nowIso;
    yield* (yield* StateStore).modify(workspace, (current) => {
      for (const record of current.jobs ?? []) {
        if (recordField(record, "worktree")?.["path"] !== path) continue;
        record["isolation"] = { ...recordField(record, "isolation"), state, at };
        if (!leftover) record["worktree"] = null;
        record["updatedAt"] = at;
      }
      return [undefined, current] as const;
    });
    return leftover ? { ...removed, error: `Its worktree folder is still in use and was kept: ${leftover}. Remove it later with: discard ${job.id}` } : removed;
  });

/** Throw a child's changes away. */
export const discardEntry = (workspace: string, entry: ParallelEntry) =>
  removeWorktree(workspace, entry, "discarded").pipe(Effect.map((removed): ParallelEntry => ({ ...removed, discarded: true })));

/** True only when a fresh diff of the worktree succeeds and shows no change; a failed diff keeps it. */
const worktreeIsEmpty = (workspace: string, worktree: WorktreeInfo) =>
  Effect.gen(function* () {
    return yield* (yield* Worktree).diff(workspace, worktree);
  }).pipe(
    Effect.map((diff) => diff.files.length === 0),
    Effect.orElseSucceed(() => false),
  );

/**
 * Remove the worktrees of finished children that changed nothing: nothing
 * is left to apply, and a pending worktree would keep the job forever.
 */
const removeEmptyWorktrees = (workspace: string, entries: ReadonlyArray<ParallelEntry>) =>
  Effect.forEach(entries, (entry) => Effect.gen(function* () {
    if (!entry.worktree || entry.files.length > 0 || entry.applied || entry.discarded) return entry;
    const job = findJob(workspace, entry.jobId);
    if (isActiveJob(job)) return entry;
    if (job?.worktree && !(yield* worktreeIsEmpty(workspace, job.worktree))) return entry;
    return yield* removeWorktree(workspace, entry, "discarded").pipe(
      Effect.catch((failure) => Effect.succeed({ ...entry, error: entry.error ?? `Its empty worktree was not removed: ${failure.message}` })),
      Effect.map((removed): ParallelEntry => ({ ...removed, emptyRemoved: true })),
    );
  }));

/** Apply one child's worktree: applied, or the conflicting files (nothing written). */
const applyWorktree = (workspace: string, worktree: WorktreeInfo) =>
  Effect.gen(function* () {
    return yield* (yield* Worktree).apply(workspace, worktree);
  }).pipe(
    Effect.map((result) => ({ applied: result.applied, conflicts: [] as ReadonlyArray<string> })),
    Effect.catchTag("WorktreeConflictError", (conflict) => Effect.succeed({ applied: false, conflicts: conflict.conflicts })),
  );

export interface Applied {
  readonly entries: ParallelEntry[];
  readonly outcome: ParallelApplyOutcome;
}

/**
 * Apply children one after the other. Each patch is checked against the
 * working tree as the earlier ones left it; a child with a conflict writes
 * nothing and keeps its worktree. An applied child's worktree is removed.
 * A child whose verify command failed is skipped unless named in `only`.
 */
export const applyEntries = (workspace: string, entries: ReadonlyArray<ParallelEntry>, only?: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const next = [...entries];
    const applied: ParallelEntry[] = [];
    const conflicted: ParallelEntry[] = [];
    const skipped: ParallelEntry[] = [];
    for (const [index, entry] of entries.entries()) {
      if (only && !only.includes(entry.n)) continue;
      if (!isApplicable(entry)) continue;
      if (entry.verify?.passed === false && !only) {
        skipped.push(entry);
        continue;
      }
      const worktree = findJob(workspace, entry.jobId)?.worktree;
      if (!worktree) continue;
      const result = yield* applyWorktree(workspace, worktree);
      if (result.applied) {
        const done: ParallelEntry = { ...entry, applied: true, conflicts: [] };
        const removed = yield* removeWorktree(workspace, done, "applied").pipe(
          Effect.catch((failure) => Effect.succeed({ ...done, error: `Applied, but its worktree was not removed: ${failure.message}` })),
        );
        next[index] = removed;
        applied.push(removed);
      } else {
        const kept: ParallelEntry = { ...entry, applied: false, conflicts: result.conflicts };
        next[index] = kept;
        conflicted.push(kept);
      }
    }
    return { entries: next, outcome: { applied, conflicted, skipped } } satisfies Applied;
  });

export const isCancelled = (workspace: string, jobId: string): Effect.Effect<boolean> =>
  Effect.sync(() => findJob(workspace, jobId)?.status === "cancelled");

/**
 * Run the parent's --setup command in a child's worktree before the child
 * starts. A failed setup fails the child. Whether the child can start.
 */
const setupChild = (workspace: string, jobId: string, directory: string, cmd: string) =>
  Effect.gen(function* () {
    const result = yield* settledPromise((signal) => runVerifyCommand(cmd, { cwd: directory, signal }), fromLegacy);
    if (result.passed) return true;
    if (findJob(workspace, jobId)?.status === "pending") {
      yield* failChild(workspace, jobId, `The setup command failed (exit ${String(result.exitCode)}): ${result.output.slice(-500)}`);
    }
    return false;
  });

const startChild = (workspace: string, id: string, setup: string | null, log: JobLog) =>
  Effect.gen(function* () {
    const directory = findJob(workspace, id)?.worktree?.path;
    if (setup && directory) {
      yield* legacy(() => log.log(`Setting up ${id}: ${setup}`));
      if (!(yield* setupChild(workspace, id, directory, setup))) return;
    }
    if (findJob(workspace, id)?.status !== "pending") return;
    yield* legacy(() => log.log(`Starting ${id}`));
    yield* legacyPromise(() => startTaskWorker(workspace, id));
  });

const verifyNote = (job: StoredJob): string => {
  const verify = recordField(job, "verify");
  return verify ? `, verify ${verify["passed"] ? "passed" : "failed"}` : "";
};

export interface ChildRun {
  readonly concurrency: number | undefined;
  readonly setup: string | null;
  readonly log: JobLog;
}

/**
 * Run the children of a parent job and keep its snapshot current: each
 * child's entry is saved as soon as it settles. With `setup`, the command
 * runs in each child's worktree before the child starts. Empty worktrees are
 * removed at the end, unless the parent was cancelled: cancel keeps every
 * worktree for `discard`. The refreshed entries.
 */
export const runChildren = (workspace: string, parentId: string, { concurrency, setup, log }: ChildRun) =>
  Effect.gen(function* () {
    const entries = parentEntries(findJob(workspace, parentId));
    const total = entries.length;
    let done = entries.filter((entry) => !isActiveJob(findJob(workspace, entry.jobId))).length;
    yield* legacy(() => log.report("running", `Running ${total} task(s), ${done} already finished`));
    yield* runJobs(workspace, entries.map((entry) => entry.jobId), {
      start: (id) => startChild(workspace, id, setup, log),
      concurrency: concurrency ?? total,
      shouldStop: isCancelled(workspace, parentId),
      onSettled: (job, id) =>
        Effect.gen(function* () {
          const current = yield* settleChild(workspace, parentId, entries, entries.findIndex((e) => e.jobId === id || e.jobId === job?.id));
          done += 1;
          if (current) yield* legacy(() => log.log(`${current.id} ${current.status ?? "unknown"}${verifyNote(current)} (${done}/${total})`));
          yield* legacy(() => log.report("running", `${done}/${total} task(s) finished`));
        }),
    });
    const refreshed = yield* refreshEntries(workspace, findJob(workspace, parentId));
    const cleaned = (yield* isCancelled(workspace, parentId)) ? refreshed : yield* removeEmptyWorktrees(workspace, refreshed);
    yield* saveEntries(workspace, parentId, cleaned);
    return cleaned;
  });

export interface Finished {
  readonly text: string;
  readonly error?: string | undefined;
}


/** Run the parent's tracked job: children first, then `finish`. The exit code. */
export const coordinateParent = <R>(
  workspace: string,
  parentId: string,
  type: string,
  finish: (entries: ParallelEntry[], parent: StoredJob) => Effect.Effect<Finished, CompanionFailure, R>,
) =>
  Effect.gen(function* () {
    const parent = findJob(workspace, parentId);
    if (!parent || parent.type !== type) return yield* new UsageError({ message: `No ${type} job ${parentId} in ${workspace}.` });
    const request = recordField(parent, "request");
    const setup = request?.["setup"];
    yield* trackedJob(workspace, parentId, (log) =>
      Effect.gen(function* () {
        const entries = yield* runChildren(workspace, parentId, {
          concurrency: numberValue(request?.["concurrency"]), setup: typeof setup === "string" ? setup : null, log,
        });
        if (yield* isCancelled(workspace, parentId)) return yield* new CommandFailedError({ message: "Cancelled by user" });
        yield* legacy(() => log.report("finalizing", "Comparing results..."));
        const { text, error } = yield* finish(entries, parent);
        if (error) return yield* new CommandFailedError({ message: error });
        return { rendered: text, summary: text.slice(0, 500) };
      })).pipe(Effect.catchCause(() => Effect.void));
    return findJob(workspace, parentId)?.status === "completed" ? EXIT.OK : EXIT.FAILED;
  });

/** Start a parent job's coordinator (`<command> --job-id <id>`) in a detached process. */
export const spawnCoordinator = (workspace: string, parentId: string, command: string): Effect.Effect<void, CompanionFailure> =>
  Effect.asVoid(legacyPromise(() => spawnJobProcess(workspace, parentId, command)));

export interface Launch {
  readonly command: string;
  readonly background: boolean;
  readonly started: ReadonlyArray<string>;
  /** Seconds a foreground call waits for the report. */
  readonly maxWait: number;
}

/**
 * Start a parent job's coordinator in a detached process, so the children
 * are coordinated to the end even if this process is killed. In the
 * foreground, wait for it at most `maxWait` seconds, then print its report
 * or a "still running" line. Ctrl-C stops only the wait.
 */
export const launchParent = (workspace: string, parentId: string, { command, background, started, maxWait }: Launch): Effect.Effect<ExitCode, CompanionFailure, JobWaitServices> =>
  Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    yield* spawnCoordinator(workspace, parentId, command);
    for (const line of started) yield* Console.log(line);
    if (background) {
      yield* Console.log(`Wait for it with: wait-and-result ${parentId} --cwd "${workspace}"`);
      return EXIT.OK;
    }
    return yield* awaitJobReport(workspace, parentId, { startedAt, deadline: startedAt + maxWait * 1000 });
  });

export interface ParentStart {
  readonly title: string;
  readonly request: JsonRecord;
  readonly specs: ReadonlyArray<ChildSpec>;
  readonly base: string;
  readonly background: boolean;
  readonly maxWait: number;
  readonly describe: (entries: ReadonlyArray<ParallelEntry>) => ReadonlyArray<string>;
}

/** A checked new fanout or best-of: what startParent needs, and whether the workspace had uncommitted changes. */
export interface ParentPlan extends ParentStart {
  readonly dirty: boolean;
}

export interface CreatedParent {
  readonly parentId: string;
  readonly entries: ReadonlyArray<ParallelEntry>;
}

/** Create a fanout or best-of parent job and its children; nothing runs yet. */
export const createParentJobs = (workspace: string, type: "fanout" | "best-of", { title, request, specs, base }: ParentStart) =>
  Effect.gen(function* () {
    const parent = yield* legacy(() => createJobRecord(workspace, type, {
      title, agent: specs[0]?.request.agentName, model: null, request, parallel: { kind: type, base, children: [] },
    }));
    const entries = yield* createChildren(workspace, parent.id, specs, base);
    return { parentId: parent.id, entries } satisfies CreatedParent;
  });

/** Create a fanout or best-of parent job and its children, then start its coordinator. */
export const startParent = (workspace: string, type: "fanout" | "best-of", start: ParentStart) =>
  Effect.gen(function* () {
    const { parentId, entries } = yield* createParentJobs(workspace, type, start);
    const { background, maxWait, describe } = start;
    return yield* launchParent(workspace, parentId, {
      command: type,
      background,
      maxWait,
      started: [`OpenCode ${type} started${background ? " in background" : ""}: ${parentId}`, ...describe(entries)],
    });
  });

/** Print the diff of one child's worktree. */
const printEntryDiff = (workspace: string, entry: ParallelEntry) =>
  Effect.gen(function* () {
    const worktree = findJob(workspace, entry.jobId)?.worktree;
    if (!worktree || !fs.existsSync(worktree.path)) {
      return yield* new NotFoundError({
        message: `Entry ${entry.n} (${entry.jobId}) has no worktree any more${entry.applied ? "; it was applied" : ""}.`,
      });
    }
    const diff = yield* (yield* Worktree).diff(workspace, worktree);
    yield* Console.log(`# ${entry.n}. ${entry.label} (${entry.jobId})`);
    yield* Console.log(`Worktree: ${worktree.path} (branch ${worktree.branch})`);
    yield* Console.log("");
    yield* Console.log(diff.stat || "No changes.");
    if (diff.patch) {
      yield* Console.log("");
      yield* Console.log(diff.patch.replace(/\s+$/, ""));
    }
  });

const selected = (entry: ParallelEntry, only: ReadonlyArray<number> | undefined): boolean => !only || only.includes(entry.n);

/** Print the diffs of the entries that still have a worktree. */
const printDiffs = (workspace: string, entries: ReadonlyArray<ParallelEntry>, only: ReadonlyArray<number> | undefined) =>
  Effect.gen(function* () {
    const shown = entries.filter((entry) => entry.worktree && selected(entry, only));
    if (shown.length === 0) yield* Console.log("No entry has a worktree any more.");
    for (const entry of shown) {
      yield* printEntryDiff(workspace, entry);
      yield* Console.log("");
    }
  });

/** Remove the worktrees of the entries not applied yet, and save the parent. The entries discarded. */
export const discardEntries = (workspace: string, parentId: string, entries: ReadonlyArray<ParallelEntry>, only: ReadonlyArray<number> | undefined) =>
  Effect.gen(function* () {
    const isTarget = (entry: ParallelEntry) => !!entry.worktree && !entry.applied && selected(entry, only);
    const targets = entries.filter(isTarget);
    const next = yield* Effect.forEach(entries, (entry) => (isTarget(entry) ? discardEntry(workspace, entry) : Effect.succeed(entry)));
    yield* saveEntries(workspace, parentId, next);
    return targets;
  });

/** Apply the entries of a parent (all, or `only`) and save it. */
export const applyParentEntries = (workspace: string, parentId: string, entries: ReadonlyArray<ParallelEntry>, only: ReadonlyArray<number> | undefined) =>
  Effect.gen(function* () {
    const applied = yield* applyEntries(workspace, entries, only);
    yield* saveEntries(workspace, parentId, applied.entries);
    return applied;
  });

export interface FollowUp {
  readonly job: StoredJob;
  readonly workspace: string;
  readonly entries: ParallelEntry[];
  readonly only: number[] | undefined;
}

export type FollowUpAction<R> = (context: FollowUp) => Effect.Effect<ExitCode, CompanionFailure, R>;

export interface FollowUpOptions<R> {
  readonly type: string;
  /** "task" or "candidate". */
  readonly noun: string;
  readonly actions?: Readonly<Record<string, FollowUpAction<R>>>;
}

/** A finished parent of `type` with its refreshed entries and the entry numbers `words` name. */
export const followUpContext = (ref: string | undefined, words: ReadonlyArray<string>, cwdWorkspace: string, type: string) =>
  Effect.gen(function* () {
    const { job, workspace } = yield* legacy(() => requireParent(ref, cwdWorkspace, type));
    const entries = yield* refreshEntries(workspace, job);
    const only = yield* legacy(() => entryNumbers(words, entries));
    return { job, workspace, entries, only } satisfies FollowUp;
  });

/**
 * The follow-up actions on a finished parent: `diff`, `discard` and `apply`,
 * plus the command's own `actions`. `words` are the action, the job
 * reference and entry numbers.
 */
export const followUpParent = <R = never>(words: ReadonlyArray<string>, cwdWorkspace: string, { type, noun, actions = {} }: FollowUpOptions<R>) =>
  Effect.gen(function* () {
    const [action, ref, ...rest] = words;
    const context = yield* followUpContext(ref, rest, cwdWorkspace, type);
    const { job, workspace, entries, only } = context;
    const own = action !== undefined && Object.hasOwn(actions, action) ? actions[action] : undefined;
    if (own) return yield* own(context);
    if (action === "diff") {
      yield* printDiffs(workspace, entries, only);
      return EXIT.OK;
    }
    if (action === "discard") {
      const targets = yield* discardEntries(workspace, job.id, entries, only);
      yield* Console.log(targets.length > 0 ? `Discarded ${targets.map((entry) => `${noun} ${entry.n}`).join(", ")}.` : "Nothing to discard.");
      return EXIT.OK;
    }
    const { outcome } = yield* applyParentEntries(workspace, job.id, entries, only);
    const lines = describeApply(outcome, noun);
    yield* Console.log(lines.length > 0 ? lines.join("\n") : "Nothing to apply.");
    return outcome.conflicted.length > 0 ? EXIT.FAILED : EXIT.OK;
  });
