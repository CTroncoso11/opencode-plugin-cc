// The events that wake a session wait loop and the timings of the wake-up;
// the loop itself is core/opencode/session-wake.ts.

import { isRecord } from "./json.ts";

export const EVENT_FALLBACK_POLL_MS = Number(process.env["OPENCODE_EVENT_FALLBACK_POLL_MS"]) || 10_000;
export const SETTLE_POLL_MS = 250;
export const SETTLE_RETRIES = 20;
export const COALESCE_MS = 50;
export const MIN_WAKE_GAP_MS = Number(process.env["OPENCODE_EVENT_MIN_GAP_MS"]) || 1_000;

const SETTLE = [
  "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.idle", "permission.asked",
] as const;
export const WAKE_TYPES = [
  ...SETTLE,
  "session.status", "session.step.ended", "session.tool.called", "session.tool.success", "session.tool.failed",
  "session.inbox.enqueued", "session.retry.scheduled", "session.compaction.ended", "experimental.job.updated",
] as const;
export const SETTLE_TYPES: ReadonlySet<string> = new Set(SETTLE);
export const WAKE_TYPE_SET: ReadonlySet<string> = new Set(WAKE_TYPES);

/** The session an event belongs to: `data.sessionID`, or `data.info.sessionID` for job events. */
export function eventSessionId(event: unknown): string | undefined {
  const data = isRecord(event) ? event["data"] : undefined;
  if (!isRecord(data)) return undefined;
  const info = data["info"];
  const id = data["sessionID"] ?? (isRecord(info) ? info["sessionID"] : undefined);
  return typeof id === "string" ? id : undefined;
}
