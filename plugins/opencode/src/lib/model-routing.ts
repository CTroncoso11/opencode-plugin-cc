// Model routing: per-command models, profiles, and escalation to the next
// profile after a failed task. No Effect import: the extension packs and the
// hooks read escalation chains too.

import process from "node:process";
import { worktreeChanges } from "./git.ts";
import { usageForSession } from "./usage.ts";
import type { Config, ModelChoice } from "../core/domain/config.ts";
import type { Usage } from "../core/domain/usage.ts";
import { configuredModel, getConfig, resolveProfile } from "./config.ts";
import { escalationVeto } from "./escalation-gates.ts";
import { EXIT, messageOf, usageError } from "./errors.ts";
import { findJob, type StoredJob } from "./job-control.ts";
import { isRecord, recordField, stringField, type JsonRecord } from "./json.ts";
import { connect, parseModel } from "./opencode-server.ts";
import { isProcessAlive } from "./process.ts";
import { takeRunShortcut } from "./run-shortcuts.ts";
import { runSignal } from "./run-signal.ts";
import { jobLogPath, updateState, upsertJob, upsertJobIn } from "./state.ts";
import { runTask } from "./task-runner.ts";
import { newJobRecord } from "./tracked-jobs.ts";

const VERIFY_OUTPUT_CHARS = 4000;

/** The model of one command, with the routing details a job record keeps. */
export interface RoutedModel {
  readonly model: string | undefined;
  readonly routing: { readonly profile: string | null; readonly source: string };
}

/** One entry of an `--escalate` list: a profile name or a model, and the model it means. */
export interface EscalationStep {
  readonly ref: string;
  readonly model: string;
  readonly profile: string | null;
}

export interface CurrentModel {
  readonly profile?: string | null | undefined;
  readonly model?: string | null | undefined;
}

/** What the attempts of an escalation chain used so far. */
export type ChainSpend = Pick<Usage, "costUSD" | "steps">;

/** The configured per-job defaults: budgets.perJobUSD and limits.maxSteps. */
export interface LimitDefaults {
  readonly "max-cost"?: number | undefined;
  readonly "max-steps"?: number | undefined;
}

export interface RemainingLimits {
  readonly flags: JsonRecord;
  readonly exhausted: string | null;
}

/** How an attempt ended and what the chain used. */
export interface AttemptEnd {
  readonly error?: unknown;
  readonly spent?: ChainSpend | null;
}

/** The job that retries a failed one, with the request it runs. */
export interface EscalatedJob {
  readonly jobId: string;
  readonly request: Readonly<JsonRecord>;
}

/** The last job a routed task ran. */
export interface RoutedRun {
  readonly jobId: string;
  readonly ok: boolean;
  readonly error?: unknown;
}

type EscalationProfiles = Pick<Config, "escalate" | "profiles">;

/** The model for one command, with the routing details a job record keeps. */
export function routeModel(explicit: unknown, workspace: string, command: string): RoutedModel {
  return routedModel(configuredModel(explicit, { workspace, command }), () => getConfig(workspace).profiles);
}

/** A model choice with its routing details; throws when it names no model and no profile. */
export function routedModel({ model, source, profile }: ModelChoice, profiles: () => Readonly<Record<string, string>>): RoutedModel {
  if (model && !model.includes("/")) throw unknownProfile(model, source, profiles());
  return { model, routing: { profile, source } };
}

function unknownProfile(ref: string, source: string, profiles: Readonly<Record<string, string>>): Error {
  return usageError(`Unknown model or profile "${ref}" (${source}). Use provider/model, provider/model#variant or a profile name. Profiles: ${profileNames(profiles)}.`);
}

function profileNames(profiles: Readonly<Record<string, string>>): string {
  const known = Object.keys(profiles);
  return known.length > 0 ? known.join(", ") : "(none)";
}

/**
 * The profiles or models `--escalate` walks through: the flag's own list
 * (`--escalate=a,b`) or the `escalate` setting.
 */
export function escalationChain(flag: unknown, config: EscalationProfiles): EscalationStep[] {
  const refs = typeof flag === "string" ? flag.split(",").map((ref) => ref.trim()).filter(Boolean) : config.escalate;
  if (refs.length === 0) {
    throw usageError("--escalate needs profiles to try: set them with config --set escalate=cheap,smart, or pass --escalate=cheap,smart.");
  }
  return refs.map((ref) => {
    if (ref.includes("/")) parseModel(ref);
    else if (!Object.hasOwn(config.profiles, ref)) {
      throw usageError(`--escalate names "${ref}", which is not a profile. Profiles: ${profileNames(config.profiles)}.`);
    }
    const { model, profile } = resolveProfile(ref, config.profiles);
    return { ref, model: model ?? ref, profile };
  });
}

/**
 * The step after the current one: the first entry after the current profile
 * (or model) whose model was not tried yet.
 */
export function nextEscalation(chain: ReadonlyArray<EscalationStep>, { profile, model }: CurrentModel, tried: ReadonlyArray<string | null> = []): EscalationStep | null {
  const byProfile = profile ? chain.findIndex((step) => step.profile === profile) : -1;
  const at = byProfile >= 0 ? byProfile : chain.findIndex((step) => step.model === model);
  return chain.slice(at + 1).find((step) => step.model !== model && !tried.includes(step.model)) ?? null;
}

/** Every step a run can still move up to from its first model, in order. */
export function remainingEscalations(chain: ReadonlyArray<EscalationStep>, first: CurrentModel): EscalationStep[] {
  const steps: EscalationStep[] = [];
  const tried: Array<string | null> = [first.model ?? null];
  for (let step = nextEscalation(chain, first, tried); step; step = nextEscalation(chain, step, tried)) {
    steps.push(step);
    tried.push(step.model);
  }
  return steps;
}

/** Why `nextEscalation` found no step. */
export function noEscalationReason(chain: ReadonlyArray<EscalationStep>, { profile, model }: CurrentModel): string {
  const at = chain.find((step) => (profile && step.profile === profile) || step.model === model);
  const list = chain.map((step) => step.ref).join(", ");
  return at
    ? `no untried profile after ${at.ref} in the escalate list (${list})`
    : `every profile in the escalate list (${list}) was tried`;
}

const PERMISSION_ERROR = /^OpenCode needs permission for /;

/**
 * Why a failed job must not be retried with another model, or null. A
 * cancel, a stop by a limit, a missing permission, a bad request or a hook
 * that failed before the prompt was sent would fail the same way again.
 */
export function escalationBlocker(job: Readonly<JsonRecord> | null | undefined, error?: unknown): string | null {
  if (!job) return "the job record is gone";
  if (job["status"] === "cancelled") return "the job was cancelled";
  const vetoed = escalationVeto(job, error);
  if (vetoed) return vetoed;
  if (!job["opencodeSessionId"]) return "the run never reached OpenCode";
  const stopReason = job["stopReason"];
  if (stopReason && recordField(job, "verify")?.["passed"] !== false) return `the job was stopped: ${String(stopReason)}`;
  if (!isRecord(error)) return null;
  const message = messageOf(error);
  if (error["beforePrompt"]) return `the run failed before the prompt was sent: ${message}`;
  if (error["exitCode"] === EXIT.USAGE) return `the request is not valid: ${message}`;
  if (PERMISSION_ERROR.test(message)) return "OpenCode needs a permission, and another model needs it too";
  return null;
}

const CHAIN_LIMITS = [["max-cost", "costUSD", "USD"], ["max-steps", "steps", "steps"]] as const;

/**
 * The per-job limit flags of the next attempt: what the chain has left of
 * the flag, or of the configured per-job default when the flag is not given.
 */
export function remainingLimits(flags: Readonly<JsonRecord>, spent: ChainSpend | null, defaults: LimitDefaults = {}): RemainingLimits {
  const next: JsonRecord = { ...flags };
  if (!spent) return { flags: next, exhausted: null };
  for (const [flag, key, unit] of CHAIN_LIMITS) {
    const given = flags[flag] ?? defaults[flag];
    const limit = Number(given);
    if (given === undefined || !Number.isFinite(limit)) continue;
    const left = +(limit - spent[key]).toFixed(6);
    if (left <= 0) return { flags: next, exhausted: `the attempts used the whole --${flag} (${+spent[key].toFixed(6)} of ${limit} ${unit})` };
    next[flag] = String(left);
  }
  return { flags: next, exhausted: null };
}

/**
 * The prompt for the next attempt. It resumes the failed session, so it says
 * what went wrong and repeats the original task.
 */
export function escalationPrompt(job: Readonly<JsonRecord>, request: Readonly<JsonRecord>, nextModel: string): string {
  const verify = recordField(job, "verify");
  const verifyLines = verify?.["passed"] === false
    ? ["", `The verification command \`${String(verify["cmd"])}\` failed:`, "```", String(verify["output"] ?? "").slice(-VERIFY_OUTPUT_CHARS), "```"]
    : [];
  const previous = stringField(job, "model") ?? stringField(request, "model") ?? "the default model";
  return [
    `A previous attempt with ${previous} did not finish this task: ${stringField(job, "errorMessage") ?? "it failed"}.`,
    ...verifyLines,
    "",
    `You now run as ${nextModel}. Check the current state of the workspace first, then complete the original task.`,
    "",
    "Original task:",
    "",
    stringField(request, "originalTaskText") ?? stringField(request, "taskText") ?? "",
  ].join("\n");
}

type Decision = { readonly reason: string } | { readonly step: EscalationStep; readonly flags: JsonRecord };

interface EscalationInput {
  readonly job: StoredJob;
  readonly request: Readonly<JsonRecord>;
  readonly model: string | null;
  readonly tried: ReadonlyArray<string | null>;
  readonly config: Config;
}

function decideEscalation({ job, request, model, tried, config }: EscalationInput, { error, spent = null }: AttemptEnd): Decision {
  const blocker = escalationBlocker(job, error);
  if (blocker) return { reason: blocker };
  const flags = recordField(request, "flags") ?? {};
  let step: EscalationStep | null;
  try {
    const chain = escalationChain(flags["escalate"], config);
    const current = { profile: stringField(request, "profile") ?? null, model };
    step = nextEscalation(chain, current, tried);
    if (!step) return { reason: noEscalationReason(chain, current) };
  } catch (err) {
    return { reason: messageOf(err) };
  }
  const limits = remainingLimits(flags, spent, { "max-cost": config.budgets.perJobUSD, "max-steps": config.limits.maxSteps });
  return limits.exhausted ? { reason: limits.exhausted } : { step, flags: limits.flags };
}

/**
 * Create the job that retries `jobId` with the next model, or record why
 * there is none. `tried` collects the models already used; the failed model
 * is added.
 */
export function escalateJob(workspace: string, jobId: string, request: Readonly<JsonRecord>, tried: Array<string | null>, attempt: AttemptEnd = {}): EscalatedJob | null {
  const job = findJob(workspace, jobId);
  const model = job?.model ?? stringField(request, "model") ?? null;
  tried.push(model);
  if (!job) return null;
  const routing = recordField(job, "routing");
  const record = (escalation: JsonRecord) => upsertJob(workspace, { id: jobId, routing: { ...routing, escalation } });
  const decision = decideEscalation({ job, request, model, tried, config: getConfig(workspace) }, attempt);
  if ("reason" in decision) {
    record({ to: null, reason: decision.reason });
    return null;
  }

  const { step, flags } = decision;
  const childRequest: JsonRecord = {
    ...request,
    model: step.model,
    profile: step.profile,
    resumeSessionId: job.opencodeSessionId,
    chainSinceMs: chainSince(job, request),
    worktreeBefore: job.worktreeBefore ?? null,
    originalTaskText: request["originalTaskText"] ?? request["taskText"],
    taskText: escalationPrompt(job, request, step.model),
    flags: { ...flags, model: step.ref },
  };
  const child = newJobRecord(workspace, "task", {
    sessionId: job.sessionId,
    agent: request["agentName"],
    model: step.model,
    resumeSessionId: job.opencodeSessionId,
    request: childRequest,
    parentJobId: jobId,
    title: job.title,
    recipe: job["recipe"],
    files: job["files"],
    worktree: job.worktree,
    routing: { profile: step.profile, source: "escalation", from: jobId, root: stringField(routing, "root") ?? jobId },
    pid: process.pid,
  });
  // One write: a cancel that stops this worker finds either no retry, or a
  // retry the failed job already points to.
  let created = false;
  updateState(workspace, (state) => {
    if (state.jobs?.find((stored) => stored.id === jobId)?.["status"] === "cancelled") return;
    const now = new Date().toISOString();
    upsertJobIn(state, { ...child, logFile: jobLogPath(workspace, child.id) }, now);
    upsertJobIn(state, { id: jobId, routing: { ...routing, escalation: { to: child.id, profile: step.profile, model: step.model } } }, now);
    created = true;
  });
  return created ? { jobId: child.id, request: childRequest } : null;
}

/**
 * When the chain of attempts started, on the session's clock: a new session
 * counts whole, a resumed one from the first attempt's start.
 */
function chainSince(job: StoredJob, request: Readonly<JsonRecord>): number {
  const since = request["chainSinceMs"];
  if (typeof since === "number") return since;
  return request["resumeSessionId"] ? Date.parse(job.createdAt ?? "") || 0 : 0;
}

/** Tokens, cost and steps of every attempt so far; they share one session. */
async function chainUsage(workspace: string, jobId: string, request: Readonly<JsonRecord>): Promise<Usage | null> {
  const job = findJob(workspace, jobId);
  if (!job?.opencodeSessionId) return null;
  try {
    const client = await connect({ start: false, cwd: job.worktree?.path ?? workspace });
    return await usageForSession(client, job.opencodeSessionId, chainSince(job, request));
  } catch {
    return null;
  }
}

const escalatedTo = (job: StoredJob): string | undefined => stringField(recordField(job, "routing")?.["escalation"], "to");

/** The jobs of an escalation chain from `job` on: the job, then each retry that replaced it. */
export function escalationAttempts(workspace: string, job: StoredJob | null | undefined): StoredJob[] {
  const attempts: StoredJob[] = [];
  const seen = new Set<string>();
  for (let current = job; current && !seen.has(current.id);) {
    seen.add(current.id);
    attempts.push(current);
    const next = escalatedTo(current);
    current = next ? findJob(workspace, next) : null;
  }
  return attempts;
}

/** The last attempt of the chain that starts at `job`: the job itself when it was not escalated. */
export function latestAttempt(workspace: string, job: StoredJob): StoredJob {
  return escalationAttempts(workspace, job).at(-1) ?? job;
}

/**
 * Record the chain on the last attempt of an escalated task: the files
 * changed since the first attempt (when the attempt failed, so its own
 * outcome was not recorded) and the usage of all attempts.
 */
async function recordChain(workspace: string, jobId: string, request: Readonly<JsonRecord>): Promise<void> {
  const job = findJob(workspace, jobId);
  const routing = recordField(job, "routing");
  const rootId = stringField(routing, "root");
  if (!job || !rootId) return;
  if (!job["filesChanged"] && job.worktreeBefore) {
    const changes = await worktreeChanges(job.worktree?.path ?? workspace, job.worktreeBefore).catch(() => null);
    if (changes) upsertJob(workspace, { id: jobId, filesChanged: changes });
  }
  const usage = await chainUsage(workspace, jobId, request);
  const attempts = escalationAttempts(workspace, findJob(workspace, rootId)).length;
  upsertJob(workspace, { id: jobId, routing: { ...routing, chain: { attempts, usage } } });
}

/**
 * Run a task; with --escalate, retry a failed run with the next profile until
 * one succeeds or the list ends. An interrupted run is not retried.
 */
export async function runRoutedTask(workspace: string, jobId: string, request: Readonly<JsonRecord>): Promise<RoutedRun> {
  if (await takeRunShortcut(workspace, jobId, request)) return { jobId, ok: true };
  const tried: Array<string | null> = [];
  let current: EscalatedJob = { jobId, request };
  for (;;) {
    let failed = false;
    let error: unknown;
    try {
      await runTask(workspace, current.jobId, current.request);
    } catch (err) {
      failed = true;
      error = err;
    }
    const escalate = failed && !runSignal()?.aborted && Boolean(recordField(current.request, "flags")?.["escalate"]);
    const spent = escalate ? await chainUsage(workspace, current.jobId, current.request) : null;
    const next = escalate ? escalateJob(workspace, current.jobId, current.request, tried, { error, spent }) : null;
    if (!next) {
      await recordChain(workspace, current.jobId, current.request);
      return failed ? { jobId: current.jobId, ok: false, error } : { jobId: current.jobId, ok: true };
    }
    current = next;
  }
}

/**
 * Whether a failed job may still hand over to an escalation job: its worker
 * is alive and has not recorded a decision yet.
 */
export function escalationPending(job: StoredJob | null | undefined): boolean {
  if (job?.status !== "failed") return false;
  const escalate = recordField(recordField(job, "request"), "flags")?.["escalate"];
  return Boolean(escalate) && !recordField(job, "routing")?.["escalation"] && isProcessAlive(job.pid);
}
