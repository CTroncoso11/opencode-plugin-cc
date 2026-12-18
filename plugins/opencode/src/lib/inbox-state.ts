// Keeps a job's saved inbox and waiting-input status in step with its
// OpenCode session.

import { readPendingInput, WAITING_STATUS, type InboxItem } from "./inbox.ts";
import { findJob, isActiveJob } from "./job-control.ts";
import { isStringArray } from "./json.ts";
import { appendLogLine } from "./log-rotation.ts";
import { connect } from "./opencode-server.ts";
import { jobLogPath, updateState, type StateData } from "./state.ts";

const ANSWERED_KEEP = 20;

/** A stored job record; an inbox change reads its status, inbox and answeredInput. */
export type InboxRecord = Readonly<Record<string, unknown>>;

export interface InboxFields {
  readonly answeredInput?: string[];
  readonly inbox?: InboxItem[];
  readonly status?: string;
  readonly phase?: string;
}

export interface InboxChange {
  readonly fields: InboxFields;
  /** The job log line; null when only the answered IDs change. */
  readonly message: string | null;
}

/** The job a session that waits belongs to: its OpenCode session, and its worktree when isolated. */
export interface InboxJobRef {
  readonly id: string;
  readonly opencodeSessionId?: string | null | undefined;
  readonly worktree?: { readonly path: string } | null | undefined;
}

/**
 * The fields to save for a new list of waiting items, or null when nothing
 * changes. Items answered earlier are dropped: a worker poll that read the
 * server just before the reply cannot bring them back.
 */
export function inboxChange(stored: InboxRecord | null | undefined, items: ReadonlyArray<InboxItem>, answered: ReadonlyArray<string>): InboxChange | null {
  const status = stored?.["status"];
  if (!stored || !isActiveJob({ status: typeof status === "string" ? status : null })) return null;
  const previous = stored["answeredInput"];
  const done = [...(isStringArray(previous) ? previous : []), ...answered].slice(-ANSWERED_KEEP);
  const pending = items.filter((item) => !done.includes(item.id));
  const waiting = pending.length > 0;
  const same = waiting === (status === WAITING_STATUS) && JSON.stringify(stored["inbox"] ?? []) === JSON.stringify(pending);
  if (same && answered.length === 0) return null;
  const answeredInput = answered.length > 0 ? { answeredInput: done } : {};
  if (same) return { fields: answeredInput, message: null };
  return waiting
    ? {
      fields: { ...answeredInput, inbox: pending, status: WAITING_STATUS, phase: WAITING_STATUS },
      message: `[${WAITING_STATUS}] OpenCode waits for input: ${pending.map((item) => `${item.kind} ${item.id}`).join(", ")}`,
    }
    : {
      fields: { ...answeredInput, inbox: [], status: "running", phase: "investigating" },
      message: "[investigating] Input answered; OpenCode continues",
    };
}

/**
 * Apply a new list of waiting items to the job in a state read for an
 * update; changes `state` in place. The change, or null when there is none.
 */
export function applyInboxChange(
  state: StateData, jobId: string, items: ReadonlyArray<InboxItem>, answered: ReadonlyArray<string>, now: string,
): InboxChange | null {
  const stored = state.jobs?.find((job) => job.id === jobId);
  const change = inboxChange(stored, items, answered);
  if (stored && change) Object.assign(stored, change.fields, { updatedAt: now });
  return change;
}

/** The job log line of an inbox change. */
export const inboxLogLine = (now: string, message: string): string => `[${now}] ${message}`;

export interface SaveInboxOptions {
  /** Item IDs just replied to. */
  readonly answered?: ReadonlyArray<string>;
}

/**
 * Save the waiting items on the job and switch it between running and
 * waiting-input. The check and the write run under the state lock, so a job
 * that finished or was cancelled meanwhile is left alone. Whether the record
 * changed.
 */
export function saveInbox(workspace: string, jobId: string, items: ReadonlyArray<InboxItem>, { answered = [] }: SaveInboxOptions = {}): boolean {
  if (answered.length === 0 && !inboxChange(findJob(workspace, jobId), items, [])) return false;
  const now = new Date().toISOString();
  let message: string | null | undefined;
  updateState(workspace, (state) => {
    message = applyInboxChange(state, jobId, items, answered, now)?.message;
  });
  if (!message) return false;
  appendLogLine(jobLogPath(workspace, jobId), inboxLogLine(now, message));
  return true;
}

/** The folder OpenCode works in for a job: its worktree, or the workspace. */
export const jobDirectory = (workspace: string, job: InboxJobRef): string => job.worktree?.path ?? workspace;

/**
 * Re-read what the job's session waits on, for a job whose worker is gone.
 * Leaves the record as it is when the server cannot be reached.
 */
export async function refreshInbox(workspace: string, job: InboxJobRef | null | undefined): Promise<void> {
  const sessionId = job?.opencodeSessionId;
  if (!job || !sessionId) return;
  try {
    const client = await connect({ start: false, cwd: jobDirectory(workspace, job) });
    saveInbox(workspace, job.id, await readPendingInput(client, sessionId));
  } catch {
    // The saved inbox stays until the server answers again.
  }
}
