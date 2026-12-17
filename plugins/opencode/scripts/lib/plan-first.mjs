// --plan-first and approve: OpenCode's plan agent writes a plan, the job stops
// and returns it, and an approval continues the same session with the build agent.

import fs from "node:fs";
import { usageError } from "./errors.mjs";
import { findJob, isActiveJob } from "./job-control.mjs";
import { upsertJob } from "./state.mjs";
import { READ_ONLY_ACTIONS } from "./opencode-server.mjs";

export const DEFAULT_APPROVAL_NOTE = "Go ahead.";

/**
 * Flags of a plan job that an approval does not inherit: routing and the
 * plan phase itself.
 */
const NOT_INHERITED = new Set([
  "plan-first", "approve", "background", "wait", "prompt-file", "resume-last", "resume-job", "fresh", "cwd", "workspace",
]);

/**
 * @param {string} task
 * @returns {string}
 */
export function planPrompt(task) {
  return [
    "Plan first. Do not edit files and do not run commands that change anything.",
    "Study the code, then reply with a concise numbered implementation plan for the task below:",
    "the files to change, the change in each file, risks or open questions, and how to verify the result.",
    "The plan is reviewed before anything is built.",
    "",
    "Task:",
    task,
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
 * Check that `job` is a finished plan that can be approved.
 * @param {object} job
 * @param {string} workspace - the workspace that owns the job
 */
export function assertApprovablePlan(job, workspace) {
  const approval = job?.planApproval;
  if (job?.type !== "task" || !approval) {
    throw usageError(`Job ${job?.id} is not a --plan-first task; there is no plan to approve.`);
  }
  if (isActiveJob(job)) throw usageError(`Job ${job.id} is still ${job.status}; wait for its plan before approving it.`);
  if (job.status !== "completed" || approval.status === "planning") {
    throw usageError(`Job ${job.id} ${job.status} before its plan was ready; start a new --plan-first task.`);
  }
  if (!job.opencodeSessionId) throw usageError(`Job ${job.id} has no OpenCode session to continue.`);
  if (job.worktree && !fs.existsSync(job.worktree.path)) {
    throw usageError(`Job ${job.id} planned in an isolated worktree that is gone (${job.worktree.path}); start a new --plan-first task.`);
  }
  if (approval.status === "approved" && approval.approvedBy) {
    const builder = findJob(workspace, approval.approvedBy);
    if (builder && !["failed", "cancelled"].includes(builder.status)) {
      throw usageError(`The plan of job ${job.id} was already approved; job ${builder.id} builds it.`);
    }
  }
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
 * Record that `builderJobId` builds the plan of `planJobId`.
 * @param {string} workspace
 * @param {string} planJobId
 * @param {string} builderJobId
 */
export function markPlanApproved(workspace, planJobId, builderJobId) {
  upsertJob(workspace, {
    id: planJobId,
    planApproval: { status: "approved", approvedBy: builderJobId, approvedAt: new Date().toISOString() },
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
