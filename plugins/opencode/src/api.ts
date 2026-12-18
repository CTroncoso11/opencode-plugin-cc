// Code mode: the companion's jobs as promise-based functions, for a script
// that chains several OpenCode jobs and prints only what it needs
// (`sh run.sh script <file>`), and for tools that wrap them. Every function
// runs the same core as the CLI subcommand of the same name; the core loads
// on the first call. Bundled to dist/api.mjs, typed by dist/api.d.ts.

import { trackCall } from "./lib/api-activity.ts";

/** Why a call failed; `exitCode` is the CLI exit code of the same failure. */
export type ErrorKind =
  | "usage"
  | "not_found"
  | "running"
  | "waiting"
  | "budget"
  | "failed"
  | "opencode"
  | "state"
  | "git"
  | "lock"
  | "timeout"
  | "size"
  | "conflict"
  | "verify"
  | "permission"
  | "capability"
  | "interrupted"
  | "internal";

export class OpenCodeApiError extends Error {
  readonly kind: ErrorKind;
  readonly exitCode: number;

  constructor(kind: ErrorKind, message: string, exitCode: number) {
    super(message);
    this.name = "OpenCodeApiError";
    this.kind = kind;
    this.exitCode = exitCode;
  }
}

export interface CallOptions {
  /** The workspace (--cwd): its git root is used. Default: the current folder, as the CLI resolves it. */
  readonly cwd?: string;
  /** Stops the call (a wait, a review run); a started job keeps running, use cancel for it. */
  readonly signal?: AbortSignal;
}

/** The flags of `task`, camelCased: maxCost is --max-cost, files is --file, allowPaths is --allow-path. */
export interface TaskOptions extends CallOptions {
  readonly model?: string;
  readonly agent?: string;
  readonly title?: string;
  readonly recipe?: string;
  readonly files?: ReadonlyArray<string>;
  readonly isolate?: boolean;
  readonly verify?: string;
  readonly verifyRetries?: number;
  readonly maxCost?: number;
  readonly maxSteps?: number;
  readonly maxFiles?: number;
  readonly maxLines?: number;
  /** Seconds, or a duration such as "10m". */
  readonly timeout?: number | string;
  /** true for the configured escalation profiles, or the profiles to try. */
  readonly escalate?: boolean | ReadonlyArray<string>;
  readonly planFirst?: boolean;
  readonly allowPaths?: ReadonlyArray<string>;
  readonly allowProtected?: boolean;
  readonly allowSecrets?: boolean;
  readonly unattended?: boolean;
  readonly noQuestions?: boolean;
  readonly notify?: boolean;
  readonly resumeJob?: string;
  readonly resumeLast?: boolean;
  readonly fresh?: boolean;
  /** A label for `@<name>` references (status("@nightly")); the newest job with the name wins. */
  readonly name?: string;
  /** Labels the status filters match (list({ tags })). */
  readonly tags?: ReadonlyArray<string>;
  /** Pause for an answer (or stop a run that cannot wait) after every N-th step; 0 is off. */
  readonly checkpointEvery?: number;
  /** Report a stall (stall.action) after N write steps in a row that change no file. */
  readonly stallSteps?: number;
  /** Continue the session of the newest recent task with the same topic, while its cache is warm. */
  readonly topic?: string;
  /** Redact secrets in the prompt instead of refusing it. */
  readonly redactSecrets?: boolean;
  /** Never reuse the saved result of an identical read-only task (cache.resultTtlMs). */
  readonly noReuse?: boolean;
  /** With verify: run only the tests the changed files affect. */
  readonly verifyRelated?: boolean;
  /** With verify: run the whole command even when verify.relatedTests is on. */
  readonly verifyFull?: boolean;
  /** Run routing.cheapModel first and escalate only when verify fails (needs verify and escalate profiles). */
  readonly cheapFirst?: boolean;
  /** Turn routing.cheapFirst off for this task. */
  readonly noCheapFirst?: boolean;
}

export interface WaitOptions extends CallOptions {
  /** Seconds to wait before returning a job that still runs (done: false). Default 480. */
  readonly maxWait?: number;
  /** Include the full Markdown report as `report`. */
  readonly full?: boolean;
}

export interface RunOptions extends TaskOptions {
  readonly maxWait?: number;
  readonly full?: boolean;
}

export interface ResultOptions extends CallOptions {
  readonly full?: boolean;
}

export interface ListOptions extends CallOptions {
  /** Every Claude session's jobs in every workspace, not only this session's in this workspace. */
  readonly all?: boolean;
  /** A job status, or a comma-separated list of them. */
  readonly status?: string;
  readonly title?: string;
  /** The exact job name (--name). */
  readonly name?: string;
  /** Tags every listed job carries. */
  readonly tags?: ReadonlyArray<string>;
  readonly limit?: number;
}

export interface ApplyOptions extends CallOptions {
  /** Keep the worktree after applying an isolated job. */
  readonly keep?: boolean;
  /** For a fanout or best-of: the entry numbers to apply (default: every completed one). */
  readonly entries?: ReadonlyArray<number>;
}

export interface DiscardOptions extends CallOptions {
  /** For a fanout or best-of: the entry numbers to discard (default: every one not applied). */
  readonly entries?: ReadonlyArray<number>;
}

export interface ReviewOptions extends CallOptions {
  readonly scope?: "auto" | "working-tree" | "branch" | "staged";
  readonly base?: string;
  readonly focus?: string;
  readonly adversarial?: boolean;
  readonly model?: string;
  readonly noCache?: boolean;
  readonly title?: string;
  readonly notify?: boolean;
  /** A label for `@<name>` references (status("@nightly")); the newest job with the name wins. */
  readonly name?: string;
  /** Labels the status filters match (list({ tags })). */
  readonly tags?: ReadonlyArray<string>;
  readonly full?: boolean;
  /** Called with the review's job id once its job exists, before the review runs. */
  readonly onJob?: (id: string) => void;
}

/** The task flags a fanout or best-of passes to each child, plus its own. */
export interface ParentOptions extends Omit<TaskOptions, "isolate" | "resumeJob" | "resumeLast" | "fresh" | "title" | "name" | "tags"> {
  /** The commit the children start from. Default HEAD. */
  readonly base?: string;
  /** A shell command run in each child's worktree before it starts. */
  readonly setup?: string;
  readonly title?: string;
}

export interface FanoutTask {
  readonly prompt: string;
  readonly title?: string;
  readonly model?: string;
  readonly agent?: string;
}

export interface FanoutOptions extends ParentOptions {
  readonly concurrency?: number;
  /** Apply every completed task when all are done. */
  readonly apply?: boolean;
}

export interface BestOfOptions extends ParentOptions {
  /** 2 to 5 different models or profile names. */
  readonly models: ReadonlyArray<string>;
}

export interface CostOptions extends CallOptions {
  readonly days?: number;
  /** The first day, YYYY-MM-DD. */
  readonly since?: string;
  readonly all?: boolean;
}

export interface TokenTotals {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface WorktreeState {
  readonly path: string;
  readonly branch: string;
  readonly base: string;
  /** pending (changes not applied yet), applied, discarded, undone or published (a pull request was opened). */
  readonly state: string;
}

export interface VerifyState {
  readonly cmd: string;
  readonly state: "passed" | "failed" | "pending";
  readonly attempts: number;
}

/** How the model of the job was chosen. */
export interface RoutingState {
  /** The routing rule: plan, build, adaptive, local, cheap, review or fallback; null when none applied. */
  readonly tier: string | null;
  readonly reason: string | null;
  /** Where the model came from: --model, a setting, routing or an escalation. */
  readonly source: string | null;
  readonly profile: string | null;
}

export interface VerdictFinding {
  readonly file: string;
  readonly line: number;
  readonly severity: "high" | "medium" | "low" | null;
  readonly summary: string;
}

export interface VerdictState {
  readonly verdict: "approve" | "needs-attention";
  readonly findings: ReadonlyArray<VerdictFinding>;
}

/** The verdicts of a review; `review` is null when the model gave no valid one. */
export interface ReviewVerdicts {
  readonly review: VerdictState | null;
  readonly adversarial: VerdictState | null;
  /** The two verdicts disagree, or one is missing. */
  readonly warning: string | null;
}

/** Why a run made no progress, and how to hand it over. */
export interface StallState {
  readonly reason: "idle" | "repeat" | "no-changes";
  readonly step: number;
  readonly message: string;
  readonly handoff: string;
}

/** The last pause of a run, at a checkpoint or a stall. */
export interface PauseState {
  readonly reason: "checkpoint" | "stall";
  readonly step: number;
  readonly state: "waiting" | "continued" | "rejected";
}

/** Where the time of a finished run went, in milliseconds. */
export interface TimeState {
  readonly totalMs: number;
  readonly waitingMs: number;
  readonly modelMs: number;
  readonly toolsMs: number;
  readonly verifyMs: number;
}

export interface Question {
  readonly id: string;
  readonly kind: string;
  readonly text: string;
}

/** One child of a fanout or best-of. */
export interface ChildEntry {
  readonly n: number;
  readonly jobId: string;
  readonly label: string;
  readonly status: string;
  readonly model: string | null;
  readonly files: ReadonlyArray<string>;
  readonly insertions: number;
  readonly deletions: number;
  readonly costUSD: number | null;
  readonly tokens: number | null;
  readonly durationMs: number | null;
  /** The child's --verify result; null without one. */
  readonly verifyPassed: boolean | null;
  /** Files another completed child changed too. */
  readonly overlaps: ReadonlyArray<string>;
  readonly applied: boolean | null;
  readonly conflicts: ReadonlyArray<string>;
  readonly discarded: boolean;
  readonly picked: boolean;
  readonly error: string | null;
  /** The worktree folder while the child's changes are not applied or discarded. */
  readonly worktree: string | null;
}

export interface JobSummary {
  readonly id: string;
  /** task, review, fanout, best-of or queue. */
  readonly type: string | null;
  readonly title: string | null;
  readonly name: string | null;
  readonly tags: ReadonlyArray<string>;
  /** pending, queued, running, waiting-input, completed, failed or cancelled. */
  readonly status: string | null;
  readonly phase: string | null;
  /** The job is completed, failed or cancelled. */
  readonly done: boolean;
  /**
   * The job waits for the user's answer (status waiting-input, see `questions`):
   * `wait` returns it at once until it is answered, so a wait loop must stop on it.
   */
  readonly waiting: boolean;
  readonly workspace: string;
  readonly parentJobId: string | null;
  readonly model: string | null;
  readonly agent: string | null;
  readonly createdAt: string | null;
  readonly completedAt: string | null;
  readonly elapsedMs: number | null;
  /** What a running job does now. */
  readonly activity: string | null;
  readonly files: ReadonlyArray<string>;
  readonly costUSD: number | null;
  readonly tokens: TokenTotals | null;
  readonly steps: number | null;
  readonly error: string | null;
  /** Why a watchdog stopped the job (budget:, size:, timeout:). */
  readonly stopReason: string | null;
  readonly worktree: WorktreeState | null;
  readonly verify: VerifyState | null;
  readonly routing: RoutingState | null;
  /** A review's verdicts; null for other jobs and for a review with nothing to review. */
  readonly verdict: ReviewVerdicts | null;
  readonly stall: StallState | null;
  readonly pause: PauseState | null;
  /** Checkpoints the run reached; null without one. */
  readonly checkpoints: number | null;
  readonly time: TimeState | null;
  /** What a waiting-input job waits on. */
  readonly questions: ReadonlyArray<Question>;
  /** The children of a fanout or best-of; null for other jobs. */
  readonly children: ReadonlyArray<ChildEntry> | null;
  readonly logFile: string;
  /** Calls that make sense next, such as `apply("task-1")`. */
  readonly next: ReadonlyArray<string>;
}

export interface JobResult extends JobSummary {
  /** The CLI exit code of the report: 0 completed, 1 failed or cancelled, 2 still running, 5 waiting for input, 6 stopped by the budget. */
  readonly exitCode: number;
  /** The start of the job's output (its error when it failed). */
  readonly summary: string;
  /** The output is longer than `summary`; the full report is in `reportFile`. */
  readonly truncated: boolean;
  /** The file with the full Markdown report; null while the job runs or waits for input. */
  readonly reportFile: string | null;
  /** The full Markdown report, with `full: true`. */
  readonly report?: string;
}

export interface StartedJob {
  readonly id: string;
  readonly workspace: string;
  readonly status: string | null;
  readonly logFile: string;
  readonly next: ReadonlyArray<string>;
}

export interface StartedChild {
  readonly n: number;
  readonly jobId: string;
  readonly label: string;
}

export interface StartedParent {
  readonly id: string;
  readonly type: "fanout" | "best-of";
  readonly workspace: string;
  /** The commit the children start from. */
  readonly base: string;
  /** The workspace has uncommitted changes, which the children do not see. */
  readonly dirty: boolean;
  readonly children: ReadonlyArray<StartedChild>;
  readonly next: ReadonlyArray<string>;
}

export interface CancelResult {
  /** The job the call named or found; null when nothing was active. */
  readonly id: string | null;
  /** The jobs this call stopped: the job, and the retries of its --escalate chain. */
  readonly cancelled: ReadonlyArray<string>;
  /** Child jobs of a fanout, best-of or queue this call stopped. */
  readonly children: ReadonlyArray<string>;
  /** The status of a job that had already stopped, else null. */
  readonly alreadyStopped: string | null;
  /** Child worktrees kept after the cancel; remove them with discard(id). */
  readonly keptWorktrees: number;
}

export interface EntryOutcome {
  readonly applied: ReadonlyArray<number>;
  readonly conflicted: ReadonlyArray<number>;
  readonly skipped: ReadonlyArray<number>;
}

export interface ApplyResult {
  readonly id: string;
  readonly workspace: string;
  /** Nothing conflicted; false means nothing of a conflicting job or entry was written. */
  readonly applied: boolean;
  readonly files: ReadonlyArray<string>;
  readonly conflicts: ReadonlyArray<string>;
  /** The worktree is still there (keep, or a conflict). */
  readonly kept: boolean;
  /** A folder another process still holds open (Windows); remove it later. */
  readonly leftover: string | null;
  /** For a fanout or best-of: the entries by outcome. */
  readonly entries: EntryOutcome | null;
}

export interface DiscardResult {
  readonly id: string;
  readonly workspace: string;
  readonly files: ReadonlyArray<string>;
  readonly leftover: string | null;
  /** The isolation state before the call. */
  readonly state: string;
  /** For a fanout or best-of: the entry numbers discarded. */
  readonly entries: ReadonlyArray<number> | null;
}

export interface SpendGroup {
  readonly key: string;
  readonly costUSD: number;
  readonly jobs: number;
  readonly tokens: number;
}

export interface ServerGroup {
  readonly key: string;
  readonly costUSD: number;
  readonly sessions?: number;
  readonly steps: number;
  readonly tokens: number;
}

export interface CostReport {
  readonly range: { readonly from: string; readonly to: string; readonly days: number };
  readonly scope: "all" | "workspace";
  readonly workspace: string;
  readonly auditLog: string | null;
  /** The plugin's jobs, from its audit log. */
  readonly plugin: {
    readonly costUSD: number;
    readonly jobs: number;
    readonly tokens: number;
    readonly byDay: ReadonlyArray<SpendGroup>;
    readonly byModel: ReadonlyArray<SpendGroup>;
    readonly byWorkspace: ReadonlyArray<SpendGroup>;
  };
  /** Every session of the OpenCode server; null when it cannot be read (see serverError). */
  readonly server: {
    readonly costUSD: number;
    readonly sessions: number;
    readonly steps: number;
    readonly tokens: number;
    readonly byDay: ReadonlyArray<ServerGroup>;
    readonly byModel: ReadonlyArray<ServerGroup>;
    readonly byWorkspace?: ReadonlyArray<ServerGroup>;
  } | null;
  readonly serverError: string | null;
  readonly budget: { readonly dailyUSD: number | null; readonly perJobUSD: number | null; readonly spentTodayUSD: number };
}

export type JsonValue = string | number | boolean | null | ReadonlyArray<JsonValue> | { readonly [key: string]: JsonValue };

export interface CommandOutput {
  /** The CLI exit code: 0 done, 1 failed, 2 still running, 3 usage, 4 not found, 5 waiting for input, 6 budget. */
  readonly exitCode: number;
  /** The `--json` output, parsed; null when the command printed no JSON. */
  readonly data: JsonValue | null;
  /** What the command printed on stdout. */
  readonly text: string;
}

type Outcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly kind: ErrorKind; readonly exitCode: number; readonly message: string };

type Core = typeof import("./core/api.ts");

/** Run one call of the core (loaded on the first call); a failure rejects with OpenCodeApiError. */
function settle<A>(call: (core: Core) => Promise<Outcome<A>>): Promise<A> {
  return trackCall(import("./core/api.ts").then(call).then((settled) => {
    if (settled.ok) return settled.value;
    throw new OpenCodeApiError(settled.kind, settled.message, settled.exitCode);
  }));
}

/** Start a task in a detached worker and return at once; `wait` or `run` gives its result. */
export function task(prompt: string, options: TaskOptions = {}): Promise<StartedJob> {
  return settle((core) => core.startTask(prompt, options));
}

/**
 * Wait for a job until it ends, waits for input, or `maxWait` seconds pass
 * (then `done` is false and `exitCode` 2). A job that waits for input returns
 * at once with `waiting: true` and `exitCode` 5: loop with
 * `while (!r.done && !r.waiting) r = await wait(r.id)`.
 */
export function wait(id: string, options: WaitOptions = {}): Promise<JobResult> {
  return settle((core) => core.waitJob(id, options));
}

/** `task` then `wait`. */
export function run(prompt: string, options: RunOptions = {}): Promise<JobResult> {
  return settle((core) => core.runTask(prompt, options));
}

export function status(id: string, options: CallOptions = {}): Promise<JobSummary> {
  return settle((core) => core.jobStatus(id, options));
}

/** Running jobs first, then finished ones, newest first. */
export function list(options: ListOptions = {}): Promise<ReadonlyArray<JobSummary>> {
  return settle((core) => core.listJobs(options));
}

/** The result of a settled job (the newest finished one without an id); fails with kind "running" while it runs. */
export function result(id?: string, options: ResultOptions = {}): Promise<JobResult> {
  return settle((core) => core.jobResult(id, options));
}

/** Cancel a job and what it started; without an id, the only active job. */
export function cancel(id?: string, options: CallOptions = {}): Promise<CancelResult> {
  return settle((core) => core.cancelJob(id, options));
}

/**
 * Apply an isolated job's worktree, or the completed children of a fanout or
 * best-of, to the workspace. A conflict does not reject: check `applied`.
 */
export function apply(id: string, options: ApplyOptions = {}): Promise<ApplyResult> {
  return settle((core) => core.applyJob(id, options));
}

/** Throw away an isolated job's worktree, or the children of a fanout or best-of that were not applied. */
export function discard(id: string, options: DiscardOptions = {}): Promise<DiscardResult> {
  return settle((core) => core.discardJob(id, options));
}

/** Apply best-of candidate `n` and remove the other candidates' worktrees. */
export function pick(id: string, n: number, options: CallOptions = {}): Promise<ApplyResult> {
  return settle((core) => core.pickCandidate(id, n, options));
}

/** Run a read-only code review to its end (in this process). */
export function review(options: ReviewOptions = {}): Promise<JobResult> {
  return settle((core) => core.runReview(options));
}

/** Start tasks in parallel, each in its own worktree; `wait(id)` gives the children. */
export function fanout(tasks: ReadonlyArray<string | FanoutTask>, options: FanoutOptions = {}): Promise<StartedParent> {
  return settle((core) => core.startFanout(tasks, options));
}

/** Run one task with 2 to 5 models, each in its own worktree; then `pick` the best and the rest is removed. */
export function bestOf(prompt: string, options: BestOfOptions): Promise<StartedParent> {
  return settle((core) => core.startBestOf(prompt, options));
}

/** Spend of the plugin's jobs and of the OpenCode server, and the budget. */
export function cost(options: CostOptions = {}): Promise<CostReport> {
  return settle((core) => core.costReport(options));
}

/**
 * Run any other companion subcommand with `--json` (added when missing), such
 * as command("costs", ["estimate", "--", "fix the test"]), command("route",
 * ["explain", "--", text]), command("history", [id]) or command("policy",
 * ["show"]). It resolves with the parsed output, also for a non-zero exit code
 * that printed JSON; a failure without JSON rejects with OpenCodeApiError.
 */
export function command(name: string, args: ReadonlyArray<string> = [], options: CallOptions = {}): Promise<CommandOutput> {
  return settle((core) => core.companionCommand(name, args, options));
}
