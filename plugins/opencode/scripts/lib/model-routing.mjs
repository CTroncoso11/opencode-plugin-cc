// Model routing: per-command models, profiles, escalation to the next
// profile after a failed task, and the model catalog.

import process from "node:process";

import { EXIT, usageError } from "./errors.mjs";
import { configuredModel, getConfig, resolveProfile } from "./config.mjs";
import { connect, parseModel } from "./opencode-server.mjs";
import { worktreeChanges } from "./git.mjs";
import { isProcessAlive } from "./process.mjs";
import { upsertJob, jobLogPath } from "./state.mjs";
import { findJob } from "./job-control.mjs";
import { createJobRecord } from "./tracked-jobs.mjs";
import { runTask } from "./task-runner.mjs";
import { usageForSession } from "./usage.mjs";

export const ROUTED_COMMANDS = ["task", "review", "gate", "verify"];

const VERIFY_OUTPUT_CHARS = 4000;

/**
 * The model for one command, with the routing details a job record keeps.
 * @param {string|boolean|undefined} explicit - the --model value
 * @param {string} workspace
 * @param {string} command
 * @returns {{ model: string|undefined, routing: { profile: string|null, source: string } }}
 */
export function routeModel(explicit, workspace, command) {
  const { model, source, profile } = configuredModel(explicit, { workspace, command });
  if (model && !model.includes("/")) throw unknownProfile(model, source, getConfig(workspace).profiles);
  return { model, routing: { profile, source } };
}

/**
 * @param {string} ref
 * @param {string} source - where the value came from
 * @param {Record<string, string>} profiles
 * @returns {Error}
 */
function unknownProfile(ref, source, profiles) {
  return usageError(`Unknown model or profile "${ref}" (${source}). Use provider/model, provider/model#variant or a profile name. Profiles: ${profileNames(profiles)}.`);
}

/**
 * @param {Record<string, string>} profiles
 * @returns {string}
 */
function profileNames(profiles) {
  const known = Object.keys(profiles);
  return known.length > 0 ? known.join(", ") : "(none)";
}

/**
 * The resolved model of every routed command.
 * @param {string} workspace
 * @returns {{ command: string, model: string|null, source: string, profile: string|null }[]}
 */
export function routingTable(workspace) {
  return ROUTED_COMMANDS.map((command) => {
    const { model, source, profile } = configuredModel(undefined, { workspace, command });
    return { command, model: model ?? null, source, profile };
  });
}

/**
 * Markdown lines for profiles, per-command models and the escalate list.
 * @param {string} workspace
 * @returns {string[]}
 */
export function renderRouting(workspace) {
  const config = getConfig(workspace);
  const lines = ["### Model routing", ""];
  for (const row of routingTable(workspace)) {
    const via = row.profile ? `profile ${row.profile}, ` : "";
    lines.push(`- ${row.command}: ${row.model ?? "(agent default)"} [${via}${row.source}]`);
  }
  const profiles = Object.entries(config.profiles);
  lines.push("", "Profiles:");
  if (profiles.length === 0) lines.push("- (none) Add one with: config --set profiles.<name>=<provider/model>");
  for (const [name, model] of profiles) lines.push(`- ${name} = ${model}`);
  lines.push("", `Escalate list: ${config.escalate.length > 0 ? config.escalate.join(" -> ") : "(none)"}`);
  return lines;
}

/**
 * The profiles or models `--escalate` walks through: the flag's own list
 * (`--escalate=a,b`) or the `escalate` setting.
 * @param {string|boolean} flag
 * @param {{ escalate: string[], profiles: Record<string, string> }} config
 * @returns {{ ref: string, model: string, profile: string|null }[]}
 */
export function escalationChain(flag, config) {
  const refs = typeof flag === "string" ? flag.split(",").map((ref) => ref.trim()).filter(Boolean) : config.escalate;
  if (refs.length === 0) {
    throw usageError("--escalate needs profiles to try: set them with config --set escalate=cheap,smart, or pass --escalate=cheap,smart.");
  }
  return refs.map((ref) => {
    if (ref.includes("/")) parseModel(ref);
    else if (!Object.hasOwn(config.profiles, ref)) {
      throw usageError(`--escalate names "${ref}", which is not a profile. Profiles: ${profileNames(config.profiles)}.`);
    }
    return { ref, ...resolveProfile(ref, config.profiles) };
  });
}

/**
 * The step after the current one: the first entry after the current profile
 * (or model) whose model was not tried yet.
 * @param {{ ref: string, model: string, profile: string|null }[]} chain
 * @param {{ profile?: string|null, model?: string|null }} current
 * @param {(string|null)[]} [tried]
 * @returns {{ ref: string, model: string, profile: string|null }|null}
 */
export function nextEscalation(chain, { profile, model }, tried = []) {
  const byProfile = profile ? chain.findIndex((step) => step.profile === profile) : -1;
  const at = byProfile >= 0 ? byProfile : chain.findIndex((step) => step.model === model);
  return chain.slice(at + 1).find((step) => step.model !== model && !tried.includes(step.model)) ?? null;
}

/**
 * Why `nextEscalation` found no step.
 * @param {{ ref: string, model: string, profile: string|null }[]} chain
 * @param {{ profile?: string|null, model?: string|null }} current
 * @returns {string}
 */
export function noEscalationReason(chain, { profile, model }) {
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
 * @param {object|undefined} job
 * @param {Error} [error] - the error the attempt ended with
 * @returns {string|null}
 */
export function escalationBlocker(job, error) {
  if (!job) return "the job record is gone";
  if (job.status === "cancelled") return "the job was cancelled";
  if (!job.opencodeSessionId) return "the run never reached OpenCode";
  if (job.stopReason && job.verify?.passed !== false) return `the job was stopped: ${job.stopReason}`;
  if (error?.beforePrompt) return `the run failed before the prompt was sent: ${error.message}`;
  if (error?.exitCode === EXIT.USAGE) return `the request is not valid: ${error.message}`;
  if (PERMISSION_ERROR.test(error?.message ?? "")) return "OpenCode needs a permission, and another model needs it too";
  return null;
}

const CHAIN_LIMITS = [["max-cost", "costUSD", "USD"], ["max-steps", "steps", "steps"]];

/**
 * The per-job limit flags of the next attempt: what the chain has left of
 * the flag, or of the configured per-job default when the flag is not given.
 * @param {object} flags
 * @param {{ costUSD: number, steps: number }|null} spent - usage of the chain so far
 * @param {{ "max-cost"?: number, "max-steps"?: number }} [defaults] - budgets.perJobUSD and limits.maxSteps
 * @returns {{ flags: object, exhausted: string|null }}
 */
export function remainingLimits(flags, spent, defaults = {}) {
  const next = { ...flags };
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
 * @param {object} job - the failed job
 * @param {{ taskText: string, originalTaskText?: string, model?: string|null }} request
 * @param {string} nextModel
 * @returns {string}
 */
export function escalationPrompt(job, request, nextModel) {
  const verify = job.verify?.passed === false
    ? ["", `The verification command \`${job.verify.cmd}\` failed:`, "```", String(job.verify.output ?? "").slice(-VERIFY_OUTPUT_CHARS), "```"]
    : [];
  return [
    `A previous attempt with ${job.model ?? request.model ?? "the default model"} did not finish this task: ${job.errorMessage ?? "it failed"}.`,
    ...verify,
    "",
    `You now run as ${nextModel}. Check the current state of the workspace first, then complete the original task.`,
    "",
    "Original task:",
    "",
    request.originalTaskText ?? request.taskText,
  ].join("\n");
}

/**
 * Create the job that retries `jobId` with the next model, or record why
 * there is none.
 * @param {string} workspace
 * @param {string} jobId
 * @param {object} request
 * @param {(string|null)[]} tried - models already used; the failed model is added
 * @param {{ error?: Error, spent?: { costUSD: number, steps: number }|null }} [attempt] - how the attempt ended and what the chain used
 * @returns {{ jobId: string, request: object }|null}
 */
export function escalateJob(workspace, jobId, request, tried, { error, spent = null } = {}) {
  const job = findJob(workspace, jobId);
  const model = job?.model ?? request.model ?? null;
  tried.push(model);
  const config = getConfig(workspace);
  let reason = escalationBlocker(job, error);
  let step = null;
  let limits = null;
  if (!reason) {
    try {
      const chain = escalationChain(request.flags.escalate, config);
      const current = { profile: request.profile, model };
      step = nextEscalation(chain, current, tried);
      if (!step) reason = noEscalationReason(chain, current);
    } catch (err) {
      reason = err.message;
    }
  }
  if (!reason) {
    limits = remainingLimits(request.flags, spent, { "max-cost": config.budgets.perJobUSD, "max-steps": config.limits.maxSteps });
    reason = limits.exhausted;
  }
  const record = (escalation) => upsertJob(workspace, { id: jobId, routing: { ...job?.routing, escalation } });
  if (reason) {
    if (job) record({ to: null, reason });
    return null;
  }

  const childRequest = {
    ...request,
    model: step.model,
    profile: step.profile,
    resumeSessionId: job.opencodeSessionId,
    chainSinceMs: chainSince(job, request),
    worktreeBefore: job.worktreeBefore ?? null,
    originalTaskText: request.originalTaskText ?? request.taskText,
    taskText: escalationPrompt(job, request, step.model),
    flags: { ...limits.flags, model: step.ref },
  };
  const child = createJobRecord(workspace, "task", {
    sessionId: job.sessionId,
    agent: request.agentName,
    model: step.model,
    resumeSessionId: job.opencodeSessionId,
    request: childRequest,
    parentJobId: jobId,
    title: job.title,
    recipe: job.recipe,
    files: job.files,
    worktree: job.worktree,
    routing: { profile: step.profile, source: "escalation", from: jobId, root: job.routing?.root ?? jobId },
    pid: process.pid,
  });
  upsertJob(workspace, { id: child.id, logFile: jobLogPath(workspace, child.id) });
  record({ to: child.id, profile: step.profile, model: step.model });
  return { jobId: child.id, request: childRequest };
}

/**
 * When the chain of attempts started, on the session's clock: a new session
 * counts whole, a resumed one from the first attempt's start.
 * @param {object} job
 * @param {object} request
 * @returns {number}
 */
function chainSince(job, request) {
  if (request.chainSinceMs !== undefined) return request.chainSinceMs;
  return request.resumeSessionId ? Date.parse(job.createdAt) || 0 : 0;
}

/**
 * Tokens, cost and steps of every attempt so far; they share one session.
 * @param {string} workspace
 * @param {string} jobId
 * @param {object} request
 * @returns {Promise<import("./usage.mjs").SessionUsage|null>}
 */
async function chainUsage(workspace, jobId, request) {
  const job = findJob(workspace, jobId);
  if (!job?.opencodeSessionId) return null;
  try {
    const client = await connect({ start: false, cwd: job.worktree?.path ?? workspace });
    return await usageForSession(client, job.opencodeSessionId, chainSince(job, request));
  } catch {
    return null;
  }
}

/**
 * The jobs of an escalation chain from `job` on: the job, then each retry
 * that replaced it.
 * @param {string} workspace
 * @param {object|null} job
 * @returns {object[]}
 */
export function escalationAttempts(workspace, job) {
  const attempts = [];
  const seen = new Set();
  for (let current = job; current && !seen.has(current.id); current = current.routing?.escalation?.to ? findJob(workspace, current.routing.escalation.to) : null) {
    seen.add(current.id);
    attempts.push(current);
  }
  return attempts;
}

/**
 * The last attempt of the chain that starts at `job`: the job itself when
 * it was not escalated.
 * @param {string} workspace
 * @param {object} job
 * @returns {object}
 */
export function latestAttempt(workspace, job) {
  return escalationAttempts(workspace, job).at(-1) ?? job;
}

/**
 * Record the chain on the last attempt of an escalated task: the files
 * changed since the first attempt (when the attempt failed, so its own
 * outcome was not recorded) and the usage of all attempts.
 * @param {string} workspace
 * @param {string} jobId
 * @param {object} request
 */
async function recordChain(workspace, jobId, request) {
  const job = findJob(workspace, jobId);
  const rootId = job?.routing?.root;
  if (!rootId) return;
  if (!job.filesChanged && job.worktreeBefore) {
    const changes = await worktreeChanges(job.worktree?.path ?? workspace, job.worktreeBefore).catch(() => null);
    if (changes) upsertJob(workspace, { id: jobId, filesChanged: changes });
  }
  const usage = await chainUsage(workspace, jobId, request);
  const attempts = escalationAttempts(workspace, findJob(workspace, rootId)).length;
  upsertJob(workspace, { id: jobId, routing: { ...job.routing, chain: { attempts, usage } } });
}

/**
 * Run a task; with --escalate, retry a failed run with the next profile until
 * one succeeds or the list ends.
 * @param {string} workspace
 * @param {string} jobId
 * @param {object} request
 * @returns {Promise<{ jobId: string, ok: boolean, error?: Error }>} the last job run
 */
export async function runRoutedTask(workspace, jobId, request) {
  const tried = [];
  let current = { jobId, request };
  for (;;) {
    let error;
    try {
      await runTask(workspace, current.jobId, current.request);
    } catch (err) {
      error = err;
    }
    const escalate = Boolean(error && current.request.flags?.escalate);
    const spent = escalate ? await chainUsage(workspace, current.jobId, current.request) : null;
    const next = escalate ? escalateJob(workspace, current.jobId, current.request, tried, { error, spent }) : null;
    if (!next) {
      await recordChain(workspace, current.jobId, current.request);
      return error ? { jobId: current.jobId, ok: false, error } : { jobId: current.jobId, ok: true };
    }
    current = next;
  }
}

/**
 * Whether a failed job may still hand over to an escalation job: its worker
 * is alive and has not recorded a decision yet.
 * @param {object} job
 * @returns {boolean}
 */
export function escalationPending(job) {
  return job?.status === "failed" && Boolean(job.request?.flags?.escalate) && !job.routing?.escalation && isProcessAlive(job.pid);
}
