// Resource hygiene that runs with `prune`: the audit log keeps a bounded
// history, and what a killed process leaves behind (job worktrees whose job
// record is gone, lock files of dead holders) is removed. Worker processes
// are not found here: a worker whose job record is gone has no pid on record,
// and the workers of recorded jobs are settled by heal and status.

import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { auditLogPath } from "../lib/audit.ts";
import { keptLines, moveChainStart } from "../lib/audit-log-chain.ts";
import { isStaleLock, releaseLock, tryAcquireLock } from "../lib/file-lock.ts";
import { isRecord } from "../lib/json.ts";
import { loadState, stateRoot } from "../lib/state.ts";
import { DAY_MS } from "./domain/config.ts";
import { stateError, type LockTimeoutError, type StateError } from "./errors.ts";
import { writeTextAtomic } from "./fs.ts";
import { lockFile } from "./services/FileLock.ts";
import { Worktree } from "./services/Worktree.ts";

/** The audit log keeps at least this many days: monthly budgets and quarterly reports read it. */
export const AUDIT_KEEP_DAYS = 92;
/** A worktree folder claimed or created more recently than this may belong to a job whose record is not written yet. */
export const ORPHAN_WORKTREE_GRACE_MS = 15 * 60_000;

export interface ResourceReport {
  readonly auditRemoved: number;
  readonly orphanWorktrees: ReadonlyArray<string>;
  readonly staleLocks: number;
}

export interface ResourceRequest {
  readonly days: number;
  readonly dryRun: boolean;
  readonly now: number;
}

/** The oldest audit time a prune keeps. */
export const auditCutoff = (now: number, retentionDays: number): number => now - Math.max(retentionDays, AUDIT_KEEP_DAYS) * DAY_MS;

const lineTime = (line: string): number => {
  try {
    const entry: unknown = JSON.parse(line);
    return isRecord(entry) && typeof entry["ts"] === "string" ? Date.parse(entry["ts"]) : Number.NaN;
  } catch {
    return Number.NaN;
  }
};

/**
 * The audit lines to keep: those at or after the cutoff, lines without a
 * readable time, and old lines of the hash chain behind a line that stays.
 */
export const keptAuditLines = (text: string, cutoff: number): ReadonlyArray<string> =>
  keptLines(text, (line) => lineTime(line) < cutoff);

const readText = (file: string): Effect.Effect<string | null, StateError> =>
  Effect.try({ try: () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null), catch: stateError });

/** Drop audit lines older than the cutoff, under the audit lock; the number of lines removed. */
export const pruneAudit = (workspace: string, cutoff: number, dryRun: boolean): Effect.Effect<number, StateError | LockTimeoutError> =>
  Effect.scoped(Effect.gen(function* () {
    const file = auditLogPath(workspace);
    if (!dryRun) yield* lockFile(`${file}.lock`);
    const text = yield* readText(file);
    if (text === null) return 0;
    const total = text.split("\n").filter((line) => line.trim() !== "").length;
    const kept = keptAuditLines(text, cutoff);
    const removed = total - kept.length;
    if (removed > 0 && !dryRun) {
      yield* Effect.try({ try: () => moveChainStart(file, text, kept), catch: stateError });
      yield* writeTextAtomic(file, kept.map((line) => `${line}\n`).join(""));
    }
    return removed;
  }));

const listDir = (dir: string): ReadonlyArray<fs.Dirent> => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

const ownedWorktrees = (workspace: string): ReadonlySet<string> => {
  const jobs = loadState(workspace).jobs ?? [];
  return new Set(jobs.flatMap((job) => {
    const worktree = job["worktree"];
    return isRecord(worktree) && typeof worktree["path"] === "string" ? [path.resolve(worktree["path"]), job.id] : [job.id];
  }));
};

/** Job worktree folders that no job record owns and that are older than the grace time. */
export const orphanWorktrees = (workspace: string, now: number): Effect.Effect<ReadonlyArray<string>> =>
  Effect.sync(() => {
    const dir = path.join(stateRoot(workspace), "worktrees");
    const owned = ownedWorktrees(workspace);
    return listDir(dir)
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dir, entry.name))
      .filter((folder) => !owned.has(path.basename(folder)) && !owned.has(path.resolve(folder)))
      .filter((folder) => {
        try {
          return now - fs.statSync(folder).mtimeMs >= ORPHAN_WORKTREE_GRACE_MS;
        } catch {
          return false;
        }
      });
  });

const LOCK_FOLDERS = ["", "jobs", "pool"];

/** Lock files of dead or hung holders in the workspace's state folder, removed unless it is a dry run; how many. */
export const sweepStaleLocks = (workspace: string, dryRun: boolean): Effect.Effect<number> =>
  Effect.sync(() => {
    const root = stateRoot(workspace);
    let removed = 0;
    for (const folder of LOCK_FOLDERS) {
      for (const entry of listDir(path.join(root, folder))) {
        if (!entry.isFile() || !entry.name.endsWith(".lock")) continue;
        const lock = path.join(root, folder, entry.name);
        if (dryRun) {
          if (isStaleLock(lock)) removed += 1;
          continue;
        }
        const attempt = tryAcquireLock(lock);
        if (attempt.kind === "retry") removed += 1;
        if (attempt.kind === "acquired") releaseLock(lock);
      }
    }
    return removed;
  });

/** The report fields that found something: a prune that removes nothing reports as before. */
export const resourceFields = ({ auditRemoved, orphanWorktrees, staleLocks }: ResourceReport): Partial<ResourceReport> => ({
  ...(auditRemoved > 0 ? { auditRemoved } : {}),
  ...(orphanWorktrees.length > 0 ? { orphanWorktrees } : {}),
  ...(staleLocks > 0 ? { staleLocks } : {}),
});

/** Prune the audit log and remove what killed processes left behind. */
export const pruneResources = (workspace: string, { days, dryRun, now }: ResourceRequest): Effect.Effect<ResourceReport, StateError | LockTimeoutError, Worktree> =>
  Effect.gen(function* () {
    const worktrees = yield* Worktree;
    const auditRemoved = yield* pruneAudit(workspace, auditCutoff(now, days), dryRun);
    const orphans = yield* orphanWorktrees(workspace, now);
    if (!dryRun) {
      yield* Effect.forEach(orphans, (folder) =>
        worktrees.discard(workspace, { path: folder, branch: `opencode/${path.basename(folder)}`, base: "" }).pipe(Effect.ignore),
      { discard: true });
    }
    const staleLocks = yield* sweepStaleLocks(workspace, dryRun);
    return { auditRemoved, orphanWorktrees: orphans, staleLocks };
  });
