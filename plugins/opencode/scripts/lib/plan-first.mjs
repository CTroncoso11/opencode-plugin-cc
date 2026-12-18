// --plan-first and approve: OpenCode's plan agent writes a plan, the job stops
// and returns it, and an approval continues the same session with the build agent.

import fs from "node:fs";
import { readPrompt } from "./args.mjs";
import { connectChecked, requireJob } from "./cli.mjs";
import { configuredModel } from "./config.mjs";
import { usageError } from "./errors.mjs";
import { isActiveJob } from "./job-control.mjs";
import { generateJobId, loadState, updateState, upsertJob } from "./state.mjs";
import { READ_ONLY_ACTIONS } from "./opencode-server.mjs";
import { createJobRecord } from "./tracked-jobs.mjs";
import { launchTask } from "./task-launch.mjs";
import { validateVerifyOptions } from "./verify.mjs";

export const DEFAULT_APPROVAL_NOTE = "Go ahead.";

/**
 * Flags of a plan job that an approval does not inherit: routing and the
 * plan phase itself.
 */
const NOT_INHERITED = new Set([
  "plan-first", "approve", "agent", "write", "background", "wait", "max-wait", "prompt-file", "resume-last", "resume-job", "fresh", "cwd", "workspace",
]);

const PLAN_ONLY = "Plan first. Do not edit files and do not run commands that change anything.";
const PLAN_CONTENTS = "the files to change, the change in each file, risks or open questions, and how to verify the result.";

/**
 * @param {string} task
 * @returns {string}
 */
export function planPrompt(task) {
  return [
    PLAN_ONLY,
    "Study the code, then reply with a concise numbered implementation plan for the task below:",
    PLAN_CONTENTS,
    "The plan is reviewed before anything is built.",
    "",
    "Task:",
    task,
  ].join("\n");
}

/**
 * The prompt that asks for a revised plan in the session of an earlier plan.
 * @param {string} feedback
 * @returns {string}
 */
export function revisePlanPrompt(feedback) {
  return [
    PLAN_ONLY,
    "Revise your plan above with the reviewer's feedback below. The task is still the one you planned;",
    "the feedback changes the plan, it does not replace the task. Reply with the complete revised numbered plan:",
    PLAN_CONTENTS,
    "The revised plan is reviewed before anything is built.",
    "",
    "Feedback:",
    feedback,
  ].join("\n");
}

/**
 * @param {string} [notes]
 * @returns {string}
 */
export function approvalPrompt(notes) {
  const text = String(notes ?? "").trim();
  return [
    "The plan above is approved. Implement it now, step by step, in this workspace.",
    "When you are done, summarize what you changed and how you checked it.",
    ...(text && text !== DEFAULT_APPROVAL_NOTE ? ["", "Notes from the reviewer:", text] : []),
  ].join("\n");
}

/**
 * Why `job` cannot be approved now, or null when it can.
 * @param {object} job
 * @param {object[]} jobs - every job of the workspace that owns `job`
 * @returns {string|null}
 */
function approvalBlocker(job, jobs) {
  const approval = job?.planApproval;
  if (job?.type !== "task" || !approval) return `Job ${job?.id} is not a --plan-first task; there is no plan to approve.`;
  if (isActiveJob(job)) return `Job ${job.id} is still ${job.status}; wait for its plan before approving it.`;
  if (job.status !== "completed" || approval.status === "planning") {
    return `Job ${job.id} ${job.status} before its plan was ready; start a new --plan-first task.`;
  }
  if (approval.status === "superseded") {
    return `The plan of job ${job.id} was revised; approve the revised plan of job ${approval.supersededBy} instead.`;
  }
  if (!job.opencodeSessionId) return `Job ${job.id} has no OpenCode session to continue.`;
  if (job.worktree && !fs.existsSync(job.worktree.path)) {
    return `Job ${job.id} planned in an isolated worktree that is gone (${job.worktree.path}); start a new --plan-first task.`;
  }
  if (approval.status === "approved") {
    const builder = jobs.find((other) => other.id === approval.approvedBy);
    if (!builder || !["failed", "cancelled"].includes(builder.status)) {
      return `The plan of job ${job.id} was already approved; job ${approval.approvedBy} builds it.`;
    }
  }
  const busy = jobs.find((other) => other.id !== job.id && isActiveJob(other) &&
    (other.opencodeSessionId ?? other.resumeSessionId) === job.opencodeSessionId);
  if (busy) return `Job ${busy.id} is ${busy.status} in the plan's OpenCode session; wait for it before approving.`;
  return null;
}

/**
 * Check that `job` is a finished plan that can be approved.
 * @param {object} job
 * @param {string} workspace - the workspace that owns the job
 */
export function assertApprovablePlan(job, workspace) {
  const blocker = approvalBlocker(job, loadState(workspace).jobs ?? []);
  if (blocker) throw usageError(blocker);
}

/**
 * Approve a plan for one builder job, under the state lock, so two
 * approvals that start together never both build it.
 * @param {string} workspace
 * @param {string} planJobId
 * @param {string} builderJobId
 */
export function reservePlanApproval(workspace, planJobId, builderJobId) {
  let blocker = null;
  updateState(workspace, (state) => {
    const jobs = state.jobs ?? [];
    const plan = jobs.find((job) => job.id === planJobId);
    blocker = approvalBlocker(plan ?? { id: planJobId }, jobs);
    if (!blocker) plan.planApproval = approvedBy(builderJobId);
  });
  if (blocker) throw usageError(blocker);
}

function approvedBy(builderJobId) {
  return { status: "approved", approvedBy: builderJobId, approvedAt: new Date().toISOString() };
}

/**
 * The flags an approval inherits from its plan job.
 * @param {Record<string, unknown>} [flags]
 * @returns {Record<string, unknown>}
 */
export function inheritedFlags(flags = {}) {
  return Object.fromEntries(Object.entries(flags).filter(([key]) => !NOT_INHERITED.has(key)));
}

/**
 * The flags of an approval: the plan's, overridden by the approval's own.
 * The plan's folder stays, so --verify runs where the plan was asked for.
 * @param {object} plan
 * @param {Record<string, unknown>} options - the approval's parsed options
 * @returns {Record<string, unknown>}
 */
export function approvalFlags(plan, options) {
  const planFlags = plan.request?.flags ?? {};
  const folder = planFlags.cwd ?? planFlags.workspace;
  return {
    ...inheritedFlags(planFlags),
    ...inheritedFlags(options),
    ...(folder === undefined ? {} : { cwd: folder }),
    approve: true,
    "resume-job": plan.id,
  };
}

/**
 * Record that `builderJobId` builds the plan of `planJobId`.
 * @param {string} workspace
 * @param {string} planJobId
 * @param {string} builderJobId
 */
export function markPlanApproved(workspace, planJobId, builderJobId) {
  upsertJob(workspace, { id: planJobId, planApproval: approvedBy(builderJobId) });
}

const isPendingPlanIn = (sessionId, exceptJobId) => (job) =>
  job.id !== exceptJobId && job.opencodeSessionId === sessionId && job.planApproval?.status === "pending";

/**
 * The plans in `sessionId` that wait for approval.
 * @param {string} workspace
 * @param {string} sessionId
 * @param {string} [exceptJobId]
 * @returns {string[]}
 */
export function pendingPlans(workspace, sessionId, exceptJobId) {
  return (loadState(workspace).jobs ?? []).filter(isPendingPlanIn(sessionId, exceptJobId)).map((job) => job.id);
}

/**
 * Mark the pending plans in `sessionId` as replaced by the plan of `byJobId`.
 * @param {string} workspace
 * @param {string} sessionId
 * @param {string} byJobId
 */
export function supersedePlans(workspace, sessionId, byJobId) {
  updateState(workspace, (state) => {
    for (const job of (state.jobs ?? []).filter(isPendingPlanIn(sessionId, byJobId))) {
      job.planApproval = { status: "superseded", approvedBy: null, supersededBy: byJobId };
    }
  });
}

/**
 * Remove the read-only denies the plan run left on the session, so the build
 * run of an approval may edit. Other rules stay.
 * @param {{ getSession: Function, setSessionPermissions: Function }} client
 * @param {string} sessionId
 */
export async function liftPlanRestrictions(client, sessionId) {
  const rules = (await client.getSession(sessionId)).permissions ?? [];
  const kept = rules.filter((rule) => !(rule.effect === "deny" && rule.resource === "*" && READ_ONLY_ACTIONS.includes(rule.action)));
  if (kept.length !== rules.length) await client.setSessionPermissions(sessionId, kept);
}

/**
 * Approve a plan and start its build job: for `approve` and for
 * `task --resume-job <plan> --approve`. The build inherits the plan's flags,
 * model and worktree; the approval's own options override them.
 * @param {string} cwdWorkspace - the caller's workspace
 * @param {string} ref - the plan job's ID or prefix
 * @param {Record<string, unknown>} options - the approval's parsed options
 * @param {string[]} noteWords - the reviewer's notes
 * @param {{ wait?: { startedAt: number, deadline: number }|null }} [opts] - wait for the build like `run` (--wait)
 * @returns {Promise<number>} the exit code
 */
export async function startApproval(cwdWorkspace, ref, options, noteWords, { wait = null } = {}) {
  const { job: plan, workspace } = requireJob(ref, cwdWorkspace);
  assertApprovablePlan(plan, workspace);
  const flags = approvalFlags(plan, options);
  validateVerifyOptions(flags);

  const notes = readPrompt(options, noteWords) || DEFAULT_APPROVAL_NOTE;
  const model = options.model
    ? configuredModel(String(options.model), { workspace, command: "task" }).model ?? null
    : plan.request?.model ?? null;
  await connectChecked(workspace, model ?? undefined);

  const id = generateJobId("task");
  reservePlanApproval(workspace, plan.id, id);
  const request = { taskText: notes, agentName: "build", isWrite: true, resumeSessionId: plan.opencodeSessionId, model, flags };
  const job = createJobRecord(workspace, "task", {
    id, agent: "build", model, resumeSessionId: plan.opencodeSessionId, request,
    parentJobId: plan.id, title: plan.title ?? null, recipe: plan.recipe ?? null, files: plan.files ?? [], worktree: plan.worktree ?? null,
  });
  return launchTask(workspace, job, { background: !!options.background, wait });
}
