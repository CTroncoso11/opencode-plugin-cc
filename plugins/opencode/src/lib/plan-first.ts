// --plan-first and approve: OpenCode's plan agent writes a plan, the job stops
// and returns it, and an approval continues the same session with the build agent.

import fs from "node:fs";
import type { PlanApproval } from "../core/domain/job.ts";
import { isActiveJob } from "./jobs.ts";
import { isRecord, type JsonRecord } from "./json.ts";
import { READ_ONLY_ACTIONS, type CompanionClient } from "./opencode-server.ts";
import { loadState, updateState, upsertJob } from "./state.ts";

export type { PlanApproval };

export const DEFAULT_APPROVAL_NOTE = "Go ahead.";

/** Flags of a plan job that an approval does not inherit: routing and the plan phase itself. */
const NOT_INHERITED: ReadonlySet<string> = new Set([
  "plan-first", "approve", "agent", "write", "background", "wait", "max-wait", "prompt-file", "resume-last", "resume-job", "fresh", "cwd", "workspace",
]);

const PLAN_ONLY = "Plan first. Do not edit files and do not run commands that change anything.";
const PLAN_CONTENTS = "the files to change, the change in each file, risks or open questions, and how to verify the result.";

export function planPrompt(task: string): string {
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

/** The prompt that asks for a revised plan in the session of an earlier plan. */
export function revisePlanPrompt(feedback: string): string {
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

export function approvalPrompt(notes?: string | null): string {
  const text = String(notes ?? "").trim();
  return [
    "The plan above is approved. Implement it now, step by step, in this workspace.",
    "When you are done, summarize what you changed and how you checked it.",
    ...(text && text !== DEFAULT_APPROVAL_NOTE ? ["", "Notes from the reviewer:", text] : []),
  ].join("\n");
}

/** The approval state of a stored job, or null when it has none. */
export function planApprovalOf(value: unknown): PlanApproval | null {
  if (!isRecord(value) || typeof value["status"] !== "string") return null;
  const text = (key: string): string | null => {
    const field = value[key];
    return typeof field === "string" ? field : null;
  };
  const supersededBy = text("supersededBy");
  return { ...value, status: value["status"], approvedBy: text("approvedBy"), ...(supersededBy === null ? {} : { supersededBy }) };
}

/** What an approval check reads of a job: the stored record, or its typed view. */
export interface PlanJob {
  readonly id: string;
  readonly type?: string | null | undefined;
  readonly status?: string | null | undefined;
  readonly opencodeSessionId?: string | null | undefined;
  readonly resumeSessionId?: unknown;
  readonly worktree?: { readonly path: string } | null | undefined;
  readonly planApproval?: unknown;
}

const RETRYABLE_BUILDS: ReadonlySet<string> = new Set(["failed", "cancelled"]);

/** Why `job` cannot be approved now, or null when it can. `jobs` are every job of the workspace that owns it. */
export function approvalBlocker(job: PlanJob, jobs: ReadonlyArray<PlanJob>): string | null {
  const approval = planApprovalOf(job.planApproval);
  if (job.type !== "task" || !approval) return `Job ${job.id} is not a --plan-first task; there is no plan to approve.`;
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
    if (!builder || !RETRYABLE_BUILDS.has(builder.status ?? "")) {
      return `The plan of job ${job.id} was already approved; job ${approval.approvedBy} builds it.`;
    }
  }
  const busy = jobs.find((other) => other.id !== job.id && isActiveJob(other)
    && (other.opencodeSessionId ?? other.resumeSessionId) === job.opencodeSessionId);
  if (busy) return `Job ${busy.id} is ${busy.status} in the plan's OpenCode session; wait for it before approving.`;
  return null;
}

/** The approval record of a plan that `builderJobId` builds, approved at `at` (ISO). */
export const approvedBy = (builderJobId: string, at: string): PlanApproval => ({ status: "approved", approvedBy: builderJobId, approvedAt: at });

/** The flags an approval inherits from its plan job. */
export function inheritedFlags(flags: Readonly<Record<string, unknown>> = {}): JsonRecord {
  return Object.fromEntries(Object.entries(flags).filter(([key]) => !NOT_INHERITED.has(key)));
}

/** The flags a job was started with (`job.request.flags`). */
export function requestFlags(job: { readonly id: string; readonly request?: unknown }): JsonRecord {
  const request = job.request;
  return isRecord(request) && isRecord(request["flags"]) ? request["flags"] : {};
}

/**
 * The flags of an approval: the plan's, overridden by the approval's own.
 * The plan's folder stays, so --verify runs where the plan was asked for.
 */
export function approvalFlags(plan: { readonly id: string; readonly request?: unknown }, options: Readonly<Record<string, unknown>>): JsonRecord {
  const planFlags = requestFlags(plan);
  const folder = planFlags["cwd"] ?? planFlags["workspace"];
  return {
    ...inheritedFlags(planFlags),
    ...inheritedFlags(options),
    ...(folder === undefined ? {} : { cwd: folder }),
    approve: true,
    "resume-job": plan.id,
  };
}

/** Record that `builderJobId` builds the plan of `planJobId`. */
export function markPlanApproved(workspace: string, planJobId: string, builderJobId: string): void {
  upsertJob(workspace, { id: planJobId, planApproval: approvedBy(builderJobId, new Date().toISOString()) });
}

const isPendingPlanIn = (sessionId: string, exceptJobId?: string) => (job: JsonRecord): boolean =>
  job["id"] !== exceptJobId && job["opencodeSessionId"] === sessionId && planApprovalOf(job["planApproval"])?.status === "pending";

/** The plans in `sessionId` that wait for approval. */
export function pendingPlans(workspace: string, sessionId: string, exceptJobId?: string): string[] {
  return (loadState(workspace).jobs ?? []).filter(isPendingPlanIn(sessionId, exceptJobId)).map((job) => job.id);
}

/** Mark the pending plans in `sessionId` as replaced by the plan of `byJobId`. */
export function supersedePlans(workspace: string, sessionId: string, byJobId: string): void {
  updateState(workspace, (state) => {
    for (const job of (state.jobs ?? []).filter(isPendingPlanIn(sessionId, byJobId))) {
      job["planApproval"] = { status: "superseded", approvedBy: null, supersededBy: byJobId };
    }
  });
}

type SessionAccess = Pick<CompanionClient, "getSession" | "setSessionPermissions">;

/**
 * Remove the read-only denies the plan run left on the session, so the build
 * run of an approval may edit. Other rules stay.
 */
export async function liftPlanRestrictions(client: SessionAccess, sessionId: string): Promise<void> {
  const rules = (await client.getSession(sessionId)).permissions ?? [];
  const kept = rules.filter((rule) => !(rule.effect === "deny" && rule.resource === "*" && READ_ONLY_ACTIONS.includes(rule.action)));
  if (kept.length !== rules.length) await client.setSessionPermissions(sessionId, kept);
}
