// The code mode API (src/api.ts) on the core: each call builds the argv of
// its subcommand, runs the subcommand's data program with its services, and
// returns plain data or the failure's kind and exit code.

import { Clock, Effect, Exit, Layer } from "effect";
import type * as Api from "../api.ts";
import { readJobReport, reportExitCode, requireJob } from "../lib/cli.ts";
import { isCommand } from "../lib/commands.ts";
import { EXIT } from "../lib/errors.ts";
import { parseJobFilters, parseLimit } from "../lib/job-filters.ts";
import { enrichJob, findJob, type StoredJob } from "../lib/job-control.ts";
import { isActiveJob, jobReferenceMiss } from "../lib/jobs.ts";
import { liveEntries } from "../lib/parallel.ts";
import { entryArgs } from "../lib/plugin-paths.ts";
import { renderResult } from "../lib/render.ts";
import { stringField } from "../lib/json.ts";
import { outputExcerpt, writeFullReport } from "../lib/report-summary.ts";
import { jobLogPath } from "../lib/state.ts";
import { bestOfInput, bestOfPlan, layer as parentLayer, pickCandidate as pickEntry } from "./commands/best-of.ts";
import { cancelJobRef, layer as cancelLayer, WORKTREE_PARENTS } from "./commands/cancel.ts";
import { costReport as spendReport, layer as costLayer } from "./commands/cost.ts";
import { checkTasks, fanoutInput, fanoutPlan, type TaskInput } from "./commands/fanout.ts";
import { latestShown, settledAttempt } from "./commands/result.ts";
import { layer as reviewLayer, runReview as reviewJob } from "./commands/review.ts";
import { currentJob, jobView, listJobs as listedJobs, snapshotViews, layer as statusLayer } from "./commands/status.ts";
import { layer as taskLayer, startTask as startTaskJob } from "./commands/task.ts";
import { controlOf } from "./domain/control.ts";
import type { JobView } from "./domain/job-view.ts";
import type { ParallelApplyOutcome, ParallelEntry } from "./domain/parallel.ts";
import { WAITING_STATUS } from "./domain/inbox.ts";
import { verdictRecordOf, type Verdict } from "./domain/verdict.ts";
import {
  BudgetExceededError, CommandFailedError, failureInfo, JobRunningError, JobWaitingError, NotFoundError, UsageError, type CompanionFailure,
} from "./errors.ts";
import { applyJobRef, discardJobRef } from "./isolation.ts";
import { layer as waitLayer, waitForJob } from "./job-wait.ts";
import { legacy, loadPacks } from "./legacy.ts";
import { applyParentEntries, createParentJobs, discardEntries, followUpContext, spawnCoordinator, type ParentPlan } from "./parallel.ts";
import { Logging } from "./runtime.ts";
import { Process, ProcessLive } from "./services/Process.ts";
import { StateStoreWithLock } from "./services/StateStore.ts";
import { Workspace, WorkspaceOnGit } from "./services/Workspace.ts";
import { WorktreeLive } from "./services/Worktree.ts";

export type Outcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly kind: Api.ErrorKind; readonly exitCode: number; readonly message: string };

const KIND_BY_TAG = {
  UsageError: "usage",
  NotFoundError: "not_found",
  JobRunningError: "running",
  JobWaitingError: "waiting",
  CommandFailedError: "failed",
  OpenCodeError: "opencode",
  StateError: "state",
  GitError: "git",
  LockTimeoutError: "lock",
  BudgetExceededError: "budget",
  SizeExceededError: "size",
  TimeoutExceededError: "timeout",
  WorktreeConflictError: "conflict",
  VerifyFailedError: "verify",
  PermissionNeededError: "permission",
  CapabilityMissingError: "capability",
  Interrupted: "interrupted",
  Defect: "internal",
} as const satisfies Record<ReturnType<typeof failureInfo>["tag"], Api.ErrorKind>;

/** Run a data program with its services and the companion's logging; never rejects. */
function call<A, R>(program: Effect.Effect<A, CompanionFailure, R>, services: Layer.Layer<R>, signal: AbortSignal | undefined): Promise<Outcome<A>> {
  const provided = Effect.andThen(loadPacks, program).pipe(Effect.provide(Layer.mergeAll(services, Logging)));
  return Effect.runPromiseExit(provided, signal ? { signal } : undefined).then((exit): Outcome<A> => {
    if (Exit.isSuccess(exit)) return { ok: true, value: exit.value };
    const { tag, exitCode, message } = failureInfo(exit.cause);
    return { ok: false, kind: KIND_BY_TAG[tag], exitCode, message };
  });
}

type Started<J> = (job: J) => Effect.Effect<void>;

/**
 * Run a program that starts a job. The start (job records, worktrees, the
 * worker) runs uninterrupted once it begins, and it calls `started` with the
 * job; when the signal aborts after that, the call still gives the job (or
 * names it in the "interrupted" failure), so no started job is lost.
 */
function startCall<J, A, R>(
  program: (started: Started<J>) => Effect.Effect<A, CompanionFailure, R>,
  services: Layer.Layer<R>,
  signal: AbortSignal | undefined,
  recover: (job: J) => Outcome<A>,
): Promise<Outcome<A>> {
  let job: { readonly value: J } | null = null;
  const started = (value: J) => Effect.sync(() => {
    job = { value };
  });
  return call(program(started), services, signal).then((outcome) => (!outcome.ok && outcome.kind === "interrupted" && job ? recover(job.value) : outcome));
}

const succeeded = <A>(value: A): Outcome<A> => ({ ok: true, value });

const keptRunning = (id: string): Outcome<never> => ({
  ok: false, kind: "interrupted", exitCode: EXIT.FAILED, message: `The call was interrupted; job ${id} keeps running.`,
});

type FlagValue = string | number | boolean | ReadonlyArray<string> | undefined;

const keysOf = <K extends string>(record: Readonly<Record<K, string>>): K[] => Object.keys(record).filter((key): key is K => key in record);

/** `--flag` for true, `--flag=value` for a value, one `--flag=value` per list item. */
function flagArgs<K extends string>(options: { readonly [P in NoInfer<K>]?: FlagValue }, flags: Readonly<Record<K, string>>): string[] {
  return keysOf(flags).flatMap((key) => {
    const value = options[key];
    const flag = `--${flags[key]}`;
    if (value === undefined || value === false) return [];
    if (value === true) return [flag];
    if (typeof value === "string" || typeof value === "number") return [`${flag}=${value}`];
    return value.map((item) => `${flag}=${item}`);
  });
}

const cwdArgs = (options: Api.CallOptions): string[] => (options.cwd === undefined ? [] : [`--cwd=${options.cwd}`]);
const textArgs = (text: string): string[] => ["--", text];

type ChildTaskFlags = Omit<Api.ParentOptions, keyof Api.CallOptions | "base" | "setup" | "title">;

const CHILD_TASK_FLAGS = {
  model: "model", agent: "agent", recipe: "recipe", files: "file", verify: "verify", verifyRetries: "verify-retries",
  maxCost: "max-cost", maxSteps: "max-steps", maxFiles: "max-files", maxLines: "max-lines", timeout: "timeout",
  escalate: "escalate", planFirst: "plan-first", allowPaths: "allow-path", allowProtected: "allow-protected",
  allowSecrets: "allow-secrets", unattended: "unattended", noQuestions: "no-questions", notify: "notify",
  checkpointEvery: "checkpoint-every", stallSteps: "stall-steps", topic: "topic", redactSecrets: "redact-secrets", noReuse: "no-reuse",
  verifyRelated: "verify-related", verifyFull: "verify-full", cheapFirst: "cheap-first", noCheapFirst: "no-cheap-first",
} as const satisfies Record<keyof ChildTaskFlags, string>;

const LABEL_FLAGS = { name: "name", tags: "tag" } as const;

const TASK_FLAGS = {
  ...CHILD_TASK_FLAGS, title: "title", isolate: "isolate", resumeJob: "resume-job", resumeLast: "resume-last", fresh: "fresh", ...LABEL_FLAGS,
} as const satisfies Record<keyof Omit<Api.TaskOptions, keyof Api.CallOptions>, string>;

const PARENT_FLAGS = { ...CHILD_TASK_FLAGS, base: "base", setup: "setup", title: "title" } as const;

const REVIEW_FLAGS = {
  scope: "scope", base: "base", focus: "focus", adversarial: "adversarial", model: "model", noCache: "no-cache", title: "title", notify: "notify",
  ...LABEL_FLAGS,
} as const satisfies Record<keyof Omit<Api.ReviewOptions, keyof Api.CallOptions | "full" | "onJob">, string>;

/** --escalate alone, or --escalate=<profiles> with the list joined by commas. */
const escalation = <O extends { readonly escalate?: boolean | ReadonlyArray<string> }>(options: O) => {
  const { escalate } = options;
  return { ...options, escalate: escalate === undefined || typeof escalate === "boolean" ? escalate : escalate.join(",") };
};

const taskArgv = (prompt: string, options: Api.TaskOptions): string[] =>
  [...cwdArgs(options), ...flagArgs(escalation(options), TASK_FLAGS), ...textArgs(prompt)];

const DEFAULT_MAX_WAIT_SECONDS = 480;

const apiCall = (id: string, method: string, extra = ""): string => `${method}(${JSON.stringify(id)}${extra})`;

function childEntry(entry: ParallelEntry): Api.ChildEntry {
  return {
    n: entry.n, jobId: entry.jobId, label: entry.label, status: entry.status, model: entry.model, files: entry.files,
    insertions: entry.insertions, deletions: entry.deletions, costUSD: entry.costUSD, tokens: entry.tokens, durationMs: entry.durationMs,
    verifyPassed: entry.verify?.passed ?? null, overlaps: entry.overlaps, applied: entry.applied, conflicts: entry.conflicts,
    discarded: entry.discarded, picked: entry.picked === true, error: entry.error, worktree: entry.worktree?.path ?? null,
  };
}

/** The calls that make sense next for a job in this state. */
function nextSteps(view: JobView, children: ReadonlyArray<Api.ChildEntry> | null): string[] {
  const { id } = view;
  if (view.status === "waiting-input") return [`sh "$CLAUDE_PLUGIN_ROOT/scripts/run.sh" answer ${id} <answer>`, apiCall(id, "cancel")];
  if (isActiveJob(view)) return [apiCall(id, "wait"), apiCall(id, "cancel")];
  const steps: string[] = [];
  if (view.isolation?.state === "pending" || (view.worktree && !view.isolation)) steps.push(apiCall(id, "apply"), apiCall(id, "discard"));
  const open = (children ?? []).filter((child) => child.worktree && !child.applied && !child.discarded);
  if (open.length > 0) {
    const completed = open.filter((child) => child.status === "completed" && child.files.length > 0);
    if (view.type === "best-of") steps.push(...completed.map((child) => apiCall(id, "pick", `, ${child.n}`)));
    else if (completed.length > 0) steps.push(apiCall(id, "apply"));
    steps.push(apiCall(id, "discard"));
  }
  if (view.status !== "completed") steps.push(apiCall(id, "result", ", { full: true }"));
  return steps;
}

const questionText = (item: JobView["inbox"][number]): string =>
  item.kind === "permission" ? item.message ?? `${item.action} ${item.resources.join(", ")}` : item.title;

const routingState = ({ routing }: JobView): Api.RoutingState | null =>
  routing && {
    tier: stringField(routing, "tier") ?? null,
    reason: stringField(routing, "reason") ?? null,
    source: routing.source ?? null,
    profile: routing.profile ?? null,
  };

const verdictState = (verdict: Verdict | null): Api.VerdictState | null =>
  verdict && { verdict: verdict.verdict, findings: verdict.findings.map((finding) => ({ ...finding, severity: finding.severity ?? null })) };

function verdictsOf(job: StoredJob | null): Api.ReviewVerdicts | null {
  const record = verdictRecordOf(job?.["verdict"]);
  return record && { review: verdictState(record.review), adversarial: verdictState(record.adversarial), warning: record.warning ?? null };
}

function controlState(job: StoredJob | null): Pick<Api.JobSummary, "stall" | "pause" | "checkpoints" | "time"> {
  const { stall, pause, checkpoints, time } = controlOf(job ?? {});
  return {
    stall: stall ? { reason: stall.reason, step: stall.step, message: stall.message, handoff: stall.handoff } : null,
    pause: pause ? { reason: pause.reason, step: pause.step, state: pause.state } : null,
    checkpoints: checkpoints ?? null,
    time: time ?? null,
  };
}

/** The compact summary of a job's `status --json` view; `stored` gives a parent's children. */
function summaryOf(view: JobView, stored: StoredJob | null): Api.JobSummary {
  const children = stored && view.type && WORKTREE_PARENTS.has(view.type) ? liveEntries(stored).map(childEntry) : null;
  const usage = view.usage;
  return {
    id: view.id,
    type: view.type,
    title: view.title,
    name: view.name,
    tags: view.tags,
    status: view.status,
    phase: view.phase,
    done: !isActiveJob(view),
    waiting: view.status === WAITING_STATUS,
    workspace: view.workspace,
    parentJobId: view.parentJobId,
    model: view.model,
    agent: view.agent,
    createdAt: view.createdAt,
    completedAt: view.completedAt,
    elapsedMs: view.elapsedMs,
    activity: isActiveJob(view) ? view.breadcrumb ?? view.progressPreview : null,
    files: view.filesChanged?.files ?? [],
    costUSD: usage?.costUSD ?? view.budget.spentUSD,
    tokens: usage?.tokens ?? null,
    steps: usage?.steps ?? null,
    error: view.errorMessage,
    stopReason: view.budget.stopReason,
    worktree: view.worktree ? { ...view.worktree, state: view.isolation?.state ?? "pending" } : null,
    verify: view.verify ? { cmd: view.verify.cmd, state: view.verify.state, attempts: view.verify.attempts } : null,
    routing: routingState(view),
    verdict: verdictsOf(stored),
    ...controlState(stored),
    questions: view.inbox.map((item) => ({ id: item.id, kind: item.kind, text: questionText(item) })),
    children,
    logFile: view.logFile,
    next: nextSteps(view, children),
  };
}

/** The current view of the job `ref` names; NotFoundError when none or several match. */
const located = (ref: string, cwdWorkspace: string) =>
  Effect.gen(function* () {
    const found = yield* currentJob(ref, cwdWorkspace);
    if (!found.found) return yield* new NotFoundError({ message: jobReferenceMiss(ref, found.ambiguous) });
    const view = yield* jobView(found.workspace, found.job);
    return { workspace: found.workspace, view, summary: summaryOf(view, findJob(found.workspace, found.job.id)) };
  });

const workspaceOf = (options: Api.CallOptions) =>
  Effect.gen(function* () {
    return yield* (yield* Workspace).resolve(options.cwd);
  });

/** A job's result: its summary, plus the report of a settled job or a note that it still runs. */
const resultOf = (jobId: string, cwdWorkspace: string, { full = false, running = false }: { readonly full?: boolean; readonly running?: boolean }) =>
  Effect.gen(function* () {
    const { workspace, view, summary } = yield* located(jobId, cwdWorkspace);
    if (running) {
      const result: Api.JobResult = {
        ...summary, exitCode: EXIT.RUNNING, summary: `Job ${view.id} is still ${view.status ?? "running"}${view.elapsed ? ` after ${view.elapsed}` : ""}.`,
        truncated: false, reportFile: null,
      };
      return result;
    }
    const { job, data } = yield* legacy(() => readJobReport(workspace, view.id));
    const reportJob = enrichJob(job, workspace);
    const report = renderResult(reportJob, data);
    const reportFile = summary.waiting ? null : yield* legacy(() => writeFullReport(workspace, view.id, report));
    const shown = outputExcerpt(reportJob, data);
    const waiting = summary.questions.map((question) => question.text).join("; ");
    const result: Api.JobResult = {
      ...summary,
      exitCode: reportExitCode(job),
      summary: shown?.text ?? `Waiting for input: ${waiting}`,
      truncated: (shown?.omittedLines ?? 0) > 0,
      reportFile,
      ...(full ? { report } : {}),
    };
    return result;
  });

const waitFor = (jobId: string, workspace: string, options: Api.WaitOptions, since?: number) =>
  Effect.gen(function* () {
    const startedAt = since ?? (yield* Clock.currentTimeMillis);
    const maxWait = options.maxWait ?? DEFAULT_MAX_WAIT_SECONDS;
    const outcome = yield* waitForJob(workspace, jobId, { startedAt, deadline: startedAt + Math.max(0, maxWait) * 1000 });
    return yield* resultOf(outcome.jobId, workspace, { full: options.full === true, running: outcome.kind === "running" });
  });

const startedJob = (workspace: string, jobId: string): Api.StartedJob => ({
  id: jobId,
  workspace,
  status: findJob(workspace, jobId)?.status ?? null,
  logFile: jobLogPath(workspace, jobId),
  next: [apiCall(jobId, "wait"), apiCall(jobId, "status"), apiCall(jobId, "cancel")],
});

const resultServices = Layer.mergeAll(statusLayer, waitLayer);

/** Start the task; `started` gets the job once its worker runs. */
const startTaskWith = (prompt: string, options: Api.TaskOptions, started: Started<Api.StartedJob>) =>
  Effect.map(
    startTaskJob(taskArgv(prompt, options), ({ workspace, job }) => started(startedJob(workspace, job.id))),
    ({ workspace, job }) => startedJob(workspace, job.id),
  );

export const startTask = (prompt: string, options: Api.TaskOptions): Promise<Outcome<Api.StartedJob>> =>
  startCall((started: Started<Api.StartedJob>) => startTaskWith(prompt, options, started), taskLayer, options.signal, succeeded);

export const waitJob = (id: string, options: Api.WaitOptions): Promise<Outcome<Api.JobResult>> =>
  call(Effect.gen(function* () {
    const cwdWorkspace = yield* workspaceOf(options);
    const { job, workspace } = yield* legacy(() => requireJob(id, cwdWorkspace));
    return yield* waitFor(job.id, workspace, options);
  }), resultServices, options.signal);

export const runTask = (prompt: string, options: Api.RunOptions): Promise<Outcome<Api.JobResult>> =>
  startCall((started: Started<Api.StartedJob>) => Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    const job = yield* startTaskWith(prompt, options, started);
    return yield* waitFor(job.id, job.workspace, options, startedAt);
  }), Layer.mergeAll(taskLayer, resultServices), options.signal, (job) => keptRunning(job.id));

export const jobStatus = (id: string, options: Api.CallOptions): Promise<Outcome<Api.JobSummary>> =>
  call(Effect.gen(function* () {
    return (yield* located(id, yield* workspaceOf(options))).summary;
  }), statusLayer, options.signal);

export const listJobs = (options: Api.ListOptions): Promise<Outcome<ReadonlyArray<Api.JobSummary>>> =>
  call(Effect.gen(function* () {
    const workspace = yield* workspaceOf(options);
    const { filters, limit } = yield* legacy(() => ({
      filters: parseJobFilters({ status: options.status, title: options.title, name: options.name, tag: options.tags }),
      limit: parseLimit(options.limit === undefined ? undefined : String(options.limit)),
    }));
    const { snapshot } = yield* listedJobs({ workspace, all: options.all === true, filters, limit });
    const views = yield* snapshotViews(workspace, snapshot);
    return [...views.running, ...views.recent].map((view) => summaryOf(view, findJob(view.workspace, view.id)));
  }), statusLayer, options.signal);

export const jobResult = (id: string | undefined, options: Api.ResultOptions): Promise<Outcome<Api.JobResult>> =>
  call(Effect.gen(function* () {
    const cwdWorkspace = yield* workspaceOf(options);
    const { job, workspace } = id === undefined
      ? { job: yield* latestShown(cwdWorkspace), workspace: cwdWorkspace }
      : yield* legacy(() => requireJob(id, cwdWorkspace));
    const last = yield* settledAttempt(workspace, job);
    return yield* resultOf(last.id, workspace, { full: options.full === true });
  }), statusLayer, options.signal);

export const cancelJob = (id: string | undefined, options: Api.CallOptions): Promise<Outcome<Api.CancelResult>> =>
  call(Effect.gen(function* () {
    const outcome = yield* cancelJobRef(id, yield* workspaceOf(options));
    const result: Api.CancelResult = {
      id: outcome.jobId,
      cancelled: outcome.cancelled,
      children: outcome.children,
      alreadyStopped: outcome.already?.status ?? null,
      keptWorktrees: outcome.kept?.count ?? 0,
    };
    return result;
  }), cancelLayer, options.signal);

const changeServices = Layer.mergeAll(StateStoreWithLock, WorkspaceOnGit, WorktreeLive, parentLayer);

/** The finished parent `id` names when it is a fanout or best-of, else null. */
const parentType = (id: string, cwdWorkspace: string) =>
  Effect.map(legacy(() => requireJob(id, cwdWorkspace)), ({ job }) => (job.type && WORKTREE_PARENTS.has(job.type) ? job.type : null));

const numbers = (entries: ReadonlyArray<ParallelEntry>): number[] => entries.map((entry) => entry.n);
const unique = (lists: ReadonlyArray<ReadonlyArray<string>>): string[] => [...new Set(lists.flat())].sort();

function entriesApplied(id: string, workspace: string, outcome: ParallelApplyOutcome): Api.ApplyResult {
  return {
    id,
    workspace,
    applied: outcome.conflicted.length === 0,
    files: unique(outcome.applied.map((entry) => entry.files)),
    conflicts: unique(outcome.conflicted.map((entry) => entry.conflicts)),
    kept: outcome.conflicted.length > 0,
    leftover: null,
    entries: { applied: numbers(outcome.applied), conflicted: numbers(outcome.conflicted), skipped: numbers(outcome.skipped) },
  };
}

const entryWords = (entries: ReadonlyArray<number> | undefined): string[] => (entries ?? []).map(String);

export const applyJob = (id: string, options: Api.ApplyOptions): Promise<Outcome<Api.ApplyResult>> =>
  call(Effect.gen(function* () {
    const cwdWorkspace = yield* workspaceOf(options);
    const type = yield* parentType(id, cwdWorkspace);
    if (type) {
      const { job, workspace, entries, only } = yield* followUpContext(id, entryWords(options.entries), cwdWorkspace, type);
      const { outcome } = yield* applyParentEntries(workspace, job.id, entries, only);
      return entriesApplied(job.id, workspace, outcome);
    }
    const { job, workspace, result } = yield* applyJobRef(id, cwdWorkspace, options.keep === true);
    const applied: Api.ApplyResult = { id: job.id, workspace, ...result, entries: null };
    return applied;
  }), changeServices, options.signal);

export const discardJob = (id: string, options: Api.DiscardOptions): Promise<Outcome<Api.DiscardResult>> =>
  call(Effect.gen(function* () {
    const cwdWorkspace = yield* workspaceOf(options);
    const type = yield* parentType(id, cwdWorkspace);
    if (type) {
      const { job, workspace, entries, only } = yield* followUpContext(id, entryWords(options.entries), cwdWorkspace, type);
      const targets = yield* discardEntries(workspace, job.id, entries, only);
      const discarded: Api.DiscardResult = {
        id: job.id, workspace, files: unique(targets.map((entry) => entry.files)), leftover: null, state: "pending", entries: numbers(targets),
      };
      return discarded;
    }
    const { job, workspace, result } = yield* discardJobRef(id, cwdWorkspace);
    const discarded: Api.DiscardResult = { id: job.id, workspace, ...result, entries: null };
    return discarded;
  }), changeServices, options.signal);

export const pickCandidate = (id: string, n: number, options: Api.CallOptions): Promise<Outcome<Api.ApplyResult>> =>
  call(Effect.gen(function* () {
    const context = yield* followUpContext(id, [String(n)], yield* workspaceOf(options), "best-of");
    const { outcome } = yield* pickEntry(context);
    return entriesApplied(context.job.id, context.workspace, outcome);
  }), changeServices, options.signal);

export const runReview = (options: Api.ReviewOptions): Promise<Outcome<Api.JobResult>> =>
  call(Effect.gen(function* () {
    const { workspace, jobId } = yield* reviewJob([...cwdArgs(options), ...flagArgs(options, REVIEW_FLAGS)], options.onJob);
    return yield* resultOf(jobId, workspace, { full: options.full === true });
  }), Layer.mergeAll(reviewLayer, statusLayer), options.signal);

/** Create the parent and its children, then start its coordinator, uninterrupted; `started` gets the parent. */
const launch = (type: "fanout" | "best-of", workspace: string, plan: ParentPlan, started: Started<Api.StartedParent>) =>
  Effect.uninterruptible(Effect.gen(function* () {
    const { parentId, entries } = yield* createParentJobs(workspace, type, plan);
    yield* spawnCoordinator(workspace, parentId, type);
    const parent: Api.StartedParent = {
      id: parentId,
      type,
      workspace,
      base: plan.base,
      dirty: plan.dirty,
      children: entries.map((entry) => ({ n: entry.n, jobId: entry.jobId, label: entry.label })),
      next: [apiCall(parentId, "wait"), apiCall(parentId, "status"), apiCall(parentId, "cancel")],
    };
    yield* started(parent);
    return parent;
  }));

const parentArgv = (options: Api.ParentOptions): string[] => [...cwdArgs(options), ...flagArgs(escalation(options), PARENT_FLAGS)];

const taskInputOf = (task: string | Api.FanoutTask): TaskInput =>
  typeof task === "string" ? { prompt: task.trim() } : { ...task, prompt: task.prompt.trim() };

export const startFanout = (tasks: ReadonlyArray<string | Api.FanoutTask>, options: Api.FanoutOptions): Promise<Outcome<Api.StartedParent>> =>
  startCall((started: Started<Api.StartedParent>) => Effect.gen(function* () {
    const own = flagArgs(options, { concurrency: "concurrency", apply: "apply" });
    const input = yield* fanoutInput([...parentArgv(options), ...own]);
    const checked = yield* legacy(() => checkTasks(tasks.map(taskInputOf)));
    return yield* launch("fanout", input.workspace, yield* fanoutPlan(input, checked), started);
  }), parentLayer, options.signal, succeeded);

export const startBestOf = (prompt: string, options: Api.BestOfOptions): Promise<Outcome<Api.StartedParent>> =>
  startCall((started: Started<Api.StartedParent>) => Effect.gen(function* () {
    const input = yield* bestOfInput([...parentArgv(options), ...flagArgs({ models: options.models }, { models: "models" }), ...textArgs(prompt)]);
    return yield* launch("best-of", input.workspace, yield* bestOfPlan(input), started);
  }), parentLayer, options.signal, succeeded);

export const costReport = (options: Api.CostOptions): Promise<Outcome<Api.CostReport>> =>
  call(Effect.gen(function* () {
    const workspace = yield* workspaceOf(options);
    return yield* spendReport({ days: options.days === undefined ? undefined : String(options.days), since: options.since, all: options.all === true ? true : undefined }, workspace);
  }), costLayer, options.signal);

/** Subcommands that the other calls cover, or that only the companion itself starts. */
const NOT_A_COMMAND_CALL: ReadonlySet<string> = new Set(["task-worker", "task-resume-candidate", "wait-and-result"]);

/** The failure a subcommand's exit code stands for, so the call rejects with the same kind and exit code. */
const failureOfExit = (exitCode: number, message: string): CompanionFailure => {
  switch (exitCode) {
    case EXIT.RUNNING: return new JobRunningError({ message });
    case EXIT.USAGE: return new UsageError({ message });
    case EXIT.NOT_FOUND: return new NotFoundError({ message });
    case EXIT.WAITING: return new JobWaitingError({ message });
    case EXIT.BUDGET: return new BudgetExceededError({ message });
    default: return new CommandFailedError({ message });
  }
};

const isJson = (value: unknown): value is Api.JsonValue =>
  value === null || ["string", "number", "boolean"].includes(typeof value) ||
  (Array.isArray(value) ? value.every(isJson) : typeof value === "object" && Object.values(value).every(isJson));

const parsedJson = (text: string): Api.JsonValue | null => {
  try {
    const parsed: unknown = JSON.parse(text);
    return isJson(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export const companionCommand = (name: string, args: ReadonlyArray<string>, options: Api.CallOptions): Promise<Outcome<Api.CommandOutput>> =>
  call(Effect.gen(function* () {
    if (!isCommand(name) || NOT_A_COMMAND_CALL.has(name)) return yield* new UsageError({ message: `Unknown command: ${name}.` });
    const workspace = yield* workspaceOf(options);
    const end = args.indexOf("--");
    const [flags, text] = end === -1 ? [args, []] : [args.slice(0, end), args.slice(end)];
    const argv = [name, ...flags.filter((arg) => arg !== "--json"), "--json", `--cwd=${workspace}`, ...text];
    const ran = yield* (yield* Process).run(process.execPath, entryArgs("opencode-companion.mjs", argv), { cwd: workspace });
    const data = parsedJson(ran.stdout.trim());
    if (ran.exitCode === EXIT.OK || data !== null) return { exitCode: ran.exitCode, data, text: ran.stdout } satisfies Api.CommandOutput;
    const message = (ran.stderr.trim() || ran.stdout.trim()) || `${name} exited with code ${ran.exitCode}.`;
    return yield* Effect.fail(failureOfExit(ran.exitCode, message));
  }), Layer.mergeAll(ProcessLive, WorkspaceOnGit), options.signal);
