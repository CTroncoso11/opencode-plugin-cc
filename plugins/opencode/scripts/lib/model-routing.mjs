// Model routing: per-command models, profiles, escalation to the next
// profile after a failed task, and the model catalog.

import process from "node:process";

import { usageError } from "./errors.mjs";
import { configuredModel, getConfig, resolveProfile } from "./config.mjs";
import { parseModel } from "./opencode-server.mjs";
import { worktreeChanges } from "./git.mjs";
import { isProcessAlive } from "./process.mjs";
import { upsertJob, jobLogPath } from "./state.mjs";
import { findJob } from "./job-control.mjs";
import { createJobRecord } from "./tracked-jobs.mjs";
import { runTask } from "./task-runner.mjs";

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
  return { model, routing: { profile, source } };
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
      const known = Object.keys(config.profiles);
      throw usageError(`--escalate names "${ref}", which is not a profile. Profiles: ${known.length > 0 ? known.join(", ") : "(none)"}.`);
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
 * Why a failed job must not be retried with another model, or null.
 * @param {object|undefined} job
 * @returns {string|null}
 */
export function escalationBlocker(job) {
  if (!job) return "the job record is gone";
  if (job.status === "cancelled") return "the job was cancelled";
  if (!job.opencodeSessionId) return "the run never reached OpenCode";
  if (job.stopReason && job.verify?.passed !== false) return `the job was stopped: ${job.stopReason}`;
  return null;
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
 * @returns {{ jobId: string, request: object }|null}
 */
export function escalateJob(workspace, jobId, request, tried) {
  const job = findJob(workspace, jobId);
  const model = job?.model ?? request.model ?? null;
  tried.push(model);
  let reason = escalationBlocker(job);
  let step = null;
  if (!reason) {
    try {
      step = nextEscalation(escalationChain(request.flags.escalate, getConfig(workspace)), { profile: request.profile, model }, tried);
    } catch (error) {
      reason = error.message;
    }
    if (!step) reason ??= "no profile left in the escalate list";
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
    originalTaskText: request.originalTaskText ?? request.taskText,
    taskText: escalationPrompt(job, request, step.model),
    flags: { ...request.flags, model: step.ref },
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
 * Report the files changed since the first attempt of an escalated job.
 * @param {string} workspace
 * @param {string} jobId
 */
async function recordChainChanges(workspace, jobId) {
  const job = findJob(workspace, jobId);
  const root = job?.routing?.root ? findJob(workspace, job.routing.root) : null;
  if (!root?.worktreeBefore) return;
  const changes = await worktreeChanges(job.worktree?.path ?? workspace, root.worktreeBefore).catch(() => null);
  if (changes) upsertJob(workspace, { id: jobId, filesChanged: changes });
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
    await recordChainChanges(workspace, current.jobId);
    if (!error) return { jobId: current.jobId, ok: true };
    const next = current.request.flags?.escalate ? escalateJob(workspace, current.jobId, current.request, tried) : null;
    if (!next) return { jobId: current.jobId, ok: false, error };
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
