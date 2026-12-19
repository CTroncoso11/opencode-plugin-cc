// Model routing: per-command models, profiles, and escalation to the next
// profile after a failed task. The chain, the prompts and the limits are pure
// and live here. The programs that run a task and retry it (src/core/model-routing.ts)
// load on first use. No Effect import: the extension packs load this module.

import type { Config, ModelChoice } from "../core/domain/config.ts";
import type { Usage } from "../core/domain/usage.ts";
import { configuredModel, getConfig, resolveProfile } from "./config.ts";
import { escalationVeto } from "./escalation-gates.ts";
import { EXIT, messageOf, usageError } from "./errors.ts";
import type { StoredJob } from "./job-control.ts";
import { isRecord, recordField, stringField, type JsonRecord } from "./json.ts";
import { parseModel } from "./opencode-server.ts";
import { runSignal } from "./run-signal.ts";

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

export type Decision = { readonly reason: string } | { readonly step: EscalationStep; readonly flags: JsonRecord };

export interface EscalationInput {
  readonly job: StoredJob;
  readonly request: Readonly<JsonRecord>;
  readonly model: string | null;
  readonly tried: ReadonlyArray<string | null>;
  readonly config: Config;
}

/** The step a failed job moves up to, or why there is none. */
export function decideEscalation({ job, request, model, tried, config }: EscalationInput, { error, spent = null }: AttemptEnd): Decision {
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
 * When the chain of attempts started, on the session's clock: a new session
 * counts whole, a resumed one from the first attempt's start.
 */
export function chainSince(job: StoredJob, request: Readonly<JsonRecord>): number {
  const since = request["chainSinceMs"];
  if (typeof since === "number") return since;
  return request["resumeSessionId"] ? Date.parse(job.createdAt ?? "") || 0 : 0;
}

const core = () => import("../core/model-routing.ts");

/**
 * Create the job that retries `jobId` with the next model, or record why
 * there is none. `tried` collects the models already used; the failed model
 * is added.
 */
export const escalateJob = async (workspace: string, jobId: string, request: Readonly<JsonRecord>, tried: Array<string | null>, attempt: AttemptEnd = {}): Promise<EscalatedJob | null> =>
  (await core()).escalateJobPromise(workspace, jobId, request, tried, attempt);

/**
 * Run a task; with --escalate, retry a failed run with the next profile until
 * one succeeds or the list ends. An interrupted run is not retried.
 */
export const runRoutedTask = async (workspace: string, jobId: string, request: Readonly<JsonRecord>): Promise<RoutedRun> =>
  (await core()).runRoutedTaskPromise(workspace, jobId, request, runSignal());
