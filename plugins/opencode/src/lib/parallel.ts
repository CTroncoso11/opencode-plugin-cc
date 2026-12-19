// Parent jobs that run several task jobs: fanout, best-of and the queue.
// Each child is a normal task job run by its own task worker; fanout and
// best-of children run in their own git worktree. The parent keeps a
// snapshot of its children in `job.parallel`. This module has the parts the
// report section and the task options need; the coordination runs in the Effect
// core (src/core/parallel.ts).

import fs from "node:fs";
import { parseMaxWait } from "./job-wait.ts";
import type { Config } from "../core/domain/config.ts";
import type {
  ParallelApplyOutcome, ChildRequest, ChildSpec, EntryWorktree, ParallelEntry, ParallelInfo, ParallelKind,
} from "../core/domain/parallel.ts";
import { commandSchema, type FullOptionSchema, type OptionSchema, type OptionValidator } from "./args.ts";
import { commandName, requireJob, type LocatedJob } from "./cli.ts";
import { configuredModel, getConfig } from "./config.ts";
import { CompanionError, EXIT, usageError } from "./errors.ts";
import { childAttempt } from "./attempts.ts";
import { activeChildJobs, isActiveJob, type StoredJob } from "./job-control.ts";
import { isRecord, isStringArray, numberOrNull, recordField, stringField, stringValue, type JsonRecord } from "./json.ts";
import { applyRoutingFlags } from "./task-routing.ts";
import { createJobRecord } from "./tracked-jobs.ts";

export type { ParallelApplyOutcome, ChildRequest, ChildSpec, EntryWorktree, ParallelEntry, ParallelInfo, ParallelKind };

export const FOREGROUND_WAIT_SECONDS = 570;

const TASK_OPTIONS_NOT_ACCEPTED: ReadonlySet<string> = new Set(["resume-last", "resume-job", "fresh", "wait", "approve"]);
const NOT_FORWARDED: ReadonlySet<string> = new Set([
  "cwd", "workspace", "background", "wait", "resume-last", "resume-job", "fresh", "prompt-file", "isolate", "isolation", "progress", "quiet",
  "job-id", "title", "task", "tasks-file", "models", "concurrency", "apply", "base", "json", "stop-on-failure", "all",
  "setup", "max-wait",
]);

type OptionListKey = "valueOptions" | "booleanOptions" | "listOptions" | "optionalValueOptions";

/**
 * --isolate has no effect on a parent command: fanout and best-of always run
 * each child in its own worktree, queued tasks always run in the workspace.
 */
const rejectIsolate: OptionValidator = (options) => {
  if (!options["isolate"] && options["isolation"] === undefined) return;
  const command = commandName();
  throw usageError(command === "queue"
    ? "Queued tasks run in the workspace one after another; --isolate is not supported. Use fanout to run tasks in worktrees."
    : `${command} already runs each task in its own git worktree; leave out --isolate.`);
};

const skipLeading = (words: number) => (validator: OptionValidator): OptionValidator =>
  words === 0 ? validator : (options, positional, workspace) => validator(options, positional.slice(words), workspace);

/**
 * A parent command's schema: its own options plus every task option (also
 * those other modules added with extendOptions), so task flags such as
 * --model, --agent, --verify or --max-cost reach each child. The task
 * validators read the prompt from the positional words, so `leadingWords`
 * (the queue's action) are left out of what they see.
 */
export function withTaskOptions(taskSchema: OptionSchema, own: OptionSchema, leadingWords = 0): FullOptionSchema {
  const task = commandSchema("task", taskSchema);
  const merge = (key: OptionListKey): string[] =>
    [...new Set([...task[key].filter((name) => !TASK_OPTIONS_NOT_ACCEPTED.has(name)), ...(own[key] ?? [])])];
  return {
    valueOptions: merge("valueOptions"),
    booleanOptions: merge("booleanOptions"),
    listOptions: merge("listOptions"),
    optionalValueOptions: merge("optionalValueOptions"),
    validators: [...task.validators.map(skipLeading(leadingWords)), rejectIsolate, ...(own.validators ?? [])],
  };
}

/** The parsed options a child task keeps as `request.flags`. */
export function forwardedFlags(options: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(options).filter(([key]) => !NOT_FORWARDED.has(key)));
}

/**
 * The flags of one child. The parent's routing flags were set without a
 * model; a child with its own model gets the ones a task with --model gets.
 */
export function childFlags(options: Readonly<Record<string, unknown>>, model: string | undefined, config: () => Config): Record<string, unknown> {
  const flags = forwardedFlags(options);
  if (!model || !flags["cheap-first"]) return flags;
  const { "cheap-first": _cheapFirst, "cheap-escalate": addedEscalate, ...own } = flags;
  if (addedEscalate) delete own["escalate"];
  const routed = { ...own, model };
  applyRoutingFlags(routed, config());
  return routed;
}

export interface RequestOverrides {
  readonly model?: string | undefined;
  readonly agent?: string | undefined;
}

/** A task request like `task` builds, for a child job. */
export function taskRequest(workspace: string, options: Readonly<Record<string, unknown>>, taskText: string, overrides: RequestOverrides = {}): ChildRequest {
  const agentName = overrides.agent ?? stringField(options, "agent") ?? "build";
  const { model, profile, source } = configuredModel(overrides.model ?? options["model"], { workspace, command: "task" });
  return {
    taskText, agentName, isWrite: agentName !== "plan", resumeSessionId: null, model: model ?? null, profile, routing: { profile, source },
    flags: childFlags(options, overrides.model, () => getConfig(workspace)),
  };
}

/** Create one child task job of a parent, and its entry number `n`. */
export function createChildJob(workspace: string, parentId: string, spec: ChildSpec<Readonly<Record<string, unknown>>>, n: number): ParallelEntry {
  const { request } = spec;
  const model = stringValue(request["model"]) ?? null;
  const child = createJobRecord(workspace, "task", { title: spec.title, agent: request["agentName"], model, request: { ...request }, routing: recordField(request, "routing"), parentJobId: parentId });
  return {
    n, jobId: child.id, label: spec.label, title: spec.title, model, status: "pending",
    files: [], insertions: 0, deletions: 0, costUSD: null, tokens: null, durationMs: null, verify: null,
    overlaps: [], applied: null, conflicts: [], discarded: false, error: null, worktree: null,
  };
}
const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const strings = (value: unknown): string[] => (isStringArray(value) ? value : []);

function entryWorktree(value: unknown): EntryWorktree | null {
  if (!isRecord(value)) return null;
  const { path, branch } = value;
  return typeof path === "string" && typeof branch === "string" ? { ...value, path, branch } : null;
}

/**
 * A stored entry. Fields this version does not know are kept, so a later
 * save writes them back; one without a number or job ID is left out, a
 * known field of the wrong type takes its default.
 */
export function readEntry(value: unknown): ParallelEntry | null {
  if (!isRecord(value)) return null;
  const { n, jobId, verify, picked, emptyRemoved, ...rest } = value;
  if (typeof n !== "number" || typeof jobId !== "string") return null;
  return {
    ...rest,
    n,
    jobId,
    label: stringValue(rest["label"]) ?? jobId,
    title: stringValue(rest["title"]) ?? jobId,
    model: stringValue(rest["model"]) ?? null,
    status: stringValue(rest["status"]) ?? "pending",
    files: strings(rest["files"]),
    insertions: numberOrNull(rest["insertions"]) ?? 0,
    deletions: numberOrNull(rest["deletions"]) ?? 0,
    costUSD: numberOrNull(rest["costUSD"]),
    tokens: numberOrNull(rest["tokens"]),
    durationMs: numberOrNull(rest["durationMs"]),
    verify: isRecord(verify) && typeof verify["passed"] === "boolean" ? { ...verify, passed: verify["passed"] } : null,
    overlaps: strings(rest["overlaps"]),
    applied: flag(rest["applied"]),
    conflicts: strings(rest["conflicts"]),
    discarded: flag(rest["discarded"]) ?? false,
    error: stringValue(rest["error"]) ?? null,
    worktree: entryWorktree(rest["worktree"]),
    ...(typeof picked === "boolean" ? { picked } : {}),
    ...(typeof emptyRemoved === "boolean" ? { emptyRemoved } : {}),
  };
}

const PARALLEL_KINDS: ReadonlyArray<ParallelKind> = ["fanout", "best-of", "queue"];
const isKind = (value: unknown): value is ParallelKind => PARALLEL_KINDS.some((kind) => kind === value);

/** `job.parallel` of a parent job; null when it has none or an unknown kind. */
export function readParallel(value: unknown): ParallelInfo | null {
  if (!isRecord(value) || !isKind(value["kind"])) return null;
  const children = Array.isArray(value["children"]) ? value["children"] : [];
  return {
    kind: value["kind"],
    base: stringValue(value["base"]) ?? null,
    children: children.flatMap((child) => readEntry(child) ?? []),
  };
}

/** The parent job's child entries. */
export function parentEntries(parent: StoredJob | null | undefined): ParallelEntry[] {
  return [...(readParallel(parent?.["parallel"])?.children ?? [])];
}

/** Totals of a `git diff --stat` summary line. */
export function statTotals(stat: string | null | undefined): { insertions: number; deletions: number } {
  const last = String(stat ?? "").trim().split("\n").pop() ?? "";
  const total = (word: string): number => Number(new RegExp(`(\\d+) ${word}`).exec(last)?.[1] ?? 0);
  return { insertions: total("insertion"), deletions: total("deletion") };
}

const timeOf = (iso: string | null | undefined): number => (iso ? new Date(iso).getTime() : Number.NaN);

function tokensOf(usage: JsonRecord | undefined): number | null {
  if (!usage) return null;
  const tokens = recordField(usage, "tokens");
  return ["input", "output", "reasoning"].reduce((sum, key) => sum + Number(tokens?.[key]), 0);
}

/** An entry updated from its child job's record, without reading git. */
export function entryFromJob(entry: ParallelEntry, job: StoredJob | null): ParallelEntry {
  if (!job) return { ...entry, status: entry.status === "pending" ? "missing" : entry.status };
  const duration = timeOf(job.completedAt) - timeOf(job.createdAt);
  const usage = recordField(job, "usage");
  const chainUsage = recordField(recordField(recordField(job, "routing"), "chain"), "usage");
  const verify = recordField(job, "verify");
  const worktree = job.worktree && fs.existsSync(job.worktree.path) ? { path: job.worktree.path, branch: job.worktree.branch } : null;
  return {
    ...entry,
    jobId: job.id,
    status: job.status ?? entry.status,
    model: job.model ?? entry.model,
    costUSD: numberOrNull((chainUsage ?? usage)?.["costUSD"]),
    tokens: tokensOf(usage),
    durationMs: Number.isFinite(duration) ? duration : null,
    verify: verify ? { passed: verify["passed"] === true } : null,
    error: job.errorMessage ?? null,
    worktree,
  };
}

/**
 * The parent's entries with the current state of each child job not applied
 * or discarded yet. Reads no git, so a report stays true while the children
 * run, after a cancel, or after the coordinator stopped.
 */
export function liveEntries(parent: StoredJob): ParallelEntry[] {
  const entries = parentEntries(parent);
  const workspace = stringValue(parent["workspace"]);
  if (entries.length === 0 || !workspace) return entries;
  return entries.map((entry) => (entry.applied || entry.discarded ? entry : entryFromJob(entry, childAttempt(workspace, entry.jobId))));
}

/** A short title from a prompt's first line. */
export function deriveTitle(prompt: string, fallback: string): string {
  const first = prompt.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  return (first.length > 60 ? `${first.slice(0, 57)}...` : first) || fallback;
}

/** Files that more than one completed child changed: the entries with `overlaps` set. */
export function markOverlaps(entries: ReadonlyArray<ParallelEntry>): ParallelEntry[] {
  const owners = new Map<string, number[]>();
  for (const entry of entries) {
    if (entry.status !== "completed" || entry.discarded) continue;
    for (const file of entry.files) owners.set(file, [...(owners.get(file) ?? []), entry.n]);
  }
  return entries.map((entry) => ({
    ...entry,
    overlaps: entry.files.filter((file) => (owners.get(file) ?? []).length > 1),
  }));
}

/** Whether an entry still has a worktree with changes to apply. */
export function isApplicable(entry: ParallelEntry): boolean {
  return entry.status === "completed" && !entry.applied && !entry.discarded && !!entry.worktree && entry.files.length > 0;
}

/** Describe an apply outcome in a few lines; `noun` is "task" or "candidate". */
export function describeApply(outcome: ParallelApplyOutcome, noun: string): string[] {
  return [
    ...outcome.applied.map((e) => `Applied ${noun} ${e.n} (${e.jobId}): ${e.files.length} file(s).${e.error ? ` ${e.error}` : ""}`),
    ...outcome.conflicted.map((e) => `Conflict in ${noun} ${e.n} (${e.jobId}): ${e.conflicts.join(", ")}. Nothing of it was written; its worktree is kept.`),
    ...outcome.skipped.map((e) => `Skipped ${noun} ${e.n} (${e.jobId}): its verify command failed. Apply it by number to force it.`),
  ];
}

/** --max-wait of a foreground parent command, in seconds. */
export function parentMaxWait(options: Readonly<Record<string, unknown>>): number {
  return parseMaxWait(stringField(options, "max-wait"), FOREGROUND_WAIT_SECONDS);
}

/**
 * The parent job named on the command line, for the follow-up actions.
 * Refused while the parent or any of its children is still active.
 */
export function requireParent(ref: string | undefined, cwdWorkspace: string, type: string): LocatedJob {
  if (!ref) throw usageError(`Name the ${type} job.`);
  const located = requireJob(ref, cwdWorkspace);
  const { job, workspace } = located;
  if (job.type !== type) throw usageError(`Job ${job.id} is a ${job.type ?? "unknown"} job, not a ${type} job.`);
  if (isActiveJob(job)) {
    throw new CompanionError(`Job ${job.id} is still ${job.status ?? "active"}. Use wait-and-result ${job.id}.`, EXIT.RUNNING);
  }
  const active = activeChildJobs(workspace, job.id).map((child) => child.id);
  if (active.length > 0) {
    throw new CompanionError(
      `Job ${job.id} stopped, but its child job(s) ${active.join(", ")} still run. Wait for them, or stop them with: cancel ${job.id}`,
      EXIT.RUNNING,
    );
  }
  return located;
}

/** Entry numbers from the command line; undefined when none are given. */
export function entryNumbers(words: ReadonlyArray<string>, entries: ReadonlyArray<ParallelEntry>): number[] | undefined {
  if (words.length === 0) return undefined;
  return words.flatMap((word) => word.split(",")).filter(Boolean).map((word) => {
    const n = Number(word);
    if (!entries.some((entry) => entry.n === n)) throw usageError(`No entry ${word}; use a number from 1 to ${entries.length}.`);
    return n;
  });
}
