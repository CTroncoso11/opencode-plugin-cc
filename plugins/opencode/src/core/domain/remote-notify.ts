// Notifications of finished jobs to ntfy, Discord or Slack: which event a job
// ending is, and the HTTP request each configured service gets.

import { oneLine } from "../../lib/errors.ts";
import { jobTitle } from "../../lib/jobs.ts";
import type { NotificationEvent, NotificationSettings } from "./config.ts";
import type { JobRecord } from "./job.ts";

export const REMOTE_TARGETS = ["ntfy", "discord", "slack"] as const;
export type RemoteTarget = (typeof REMOTE_TARGETS)[number];

export interface RemoteMessage {
  readonly event: NotificationEvent;
  readonly title: string;
  readonly body: string;
}

export interface HttpRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface RemoteRequest {
  readonly target: RemoteTarget;
  readonly request: HttpRequest;
}

/** A job shorter than this many seconds does not notify unless `notifications.minSeconds` says otherwise. */
export const MIN_NOTIFY_SECONDS = 30;
const BUDGET_STOP = /^budget:/;
const MAX_BODY = 500;
const HEADER_SAFE = /[^\x20-\x7e]/g;

const TITLES: Readonly<Record<NotificationEvent, string>> = {
  completed: "OpenCode job completed",
  failed: "OpenCode job failed",
  stopped: "OpenCode job stopped",
  waiting: "OpenCode job waits for input",
  budget: "OpenCode job hit its budget",
};

/** The event a finished job is (waiting-input counts as waiting); none for a cancelled job, which the user ended. */
export function notificationEventOf(job: Pick<JobRecord, "status" | "stopReason">): NotificationEvent | null {
  if (job.status === "cancelled") return null;
  if (job.status === "completed") return "completed";
  if (job.status === "waiting-input") return "waiting";
  if (job.stopReason) return BUDGET_STOP.test(job.stopReason) ? "budget" : "stopped";
  return "failed";
}

const ranSeconds = ({ createdAt, completedAt, status }: Pick<JobRecord, "createdAt" | "completedAt" | "status">, nowMs: number): number | null => {
  const started = Date.parse(createdAt ?? "");
  const ended = status === "waiting-input" ? nowMs : Date.parse(completedAt ?? "");
  return Number.isNaN(started) || Number.isNaN(ended) ? null : (ended - started) / 1000;
};

const clip = (text: string): string => (text.length > MAX_BODY ? `${text.slice(0, MAX_BODY - 3)}...` : text);

const waitingReason = ({ inbox }: Pick<JobRecord, "inbox">): string =>
  `waits for input: ${(inbox ?? []).map((item) => (item.kind === "permission" ? `permission ${item.action}` : item.title)).join("; ") || "an answer"}`;

export interface NotifyTiming {
  /** Jobs that ran fewer seconds than this do not notify. */
  readonly minSeconds: number;
  /** The clock; a job that waits is measured up to it. */
  readonly nowMs: number;
}

/** The message for a job, or none when it is not an event the user asked for or it ran under `minSeconds`. */
export function remoteMessage(
  job: Pick<JobRecord, "id" | "type" | "status" | "createdAt" | "completedAt" | "stopReason" | "errorMessage" | "title" | "recipe" | "request" | "name" | "inbox">,
  events: ReadonlyArray<NotificationEvent>,
  { minSeconds, nowMs }: NotifyTiming = { minSeconds: MIN_NOTIFY_SECONDS, nowMs: Date.now() },
): RemoteMessage | null {
  const event = notificationEventOf(job);
  if (event === null || !events.includes(event)) return null;
  const seconds = ranSeconds(job, nowMs);
  if (seconds !== null && seconds < minSeconds) return null;
  const label = `${job.name ?? jobTitle(job) ?? job.type ?? "job"} (${job.id})`;
  const reason = event === "completed" ? null : oneLine(event === "waiting" ? waitingReason(job) : job.stopReason ?? job.errorMessage ?? "no details");
  return { event, title: TITLES[event], body: clip(reason ? `${label}: ${reason}` : label) };
}

const json = (url: string, payload: Readonly<Record<string, string>>): HttpRequest => ({
  url,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(payload),
});

const requestFor = (target: RemoteTarget, url: string, { event, title, body }: RemoteMessage): HttpRequest => {
  switch (target) {
    case "ntfy":
      return {
        url,
        headers: { title: title.replace(HEADER_SAFE, "?"), priority: event === "completed" ? "default" : "high", tags: event === "completed" ? "white_check_mark" : "warning" },
        body,
      };
    case "discord":
      return json(url, { content: `**${title}**\n${body}` });
    case "slack":
      return json(url, { text: `*${title}*\n${body}` });
  }
};

/** One request per service that has a URL. */
export function remoteRequests(settings: NotificationSettings, message: RemoteMessage): ReadonlyArray<RemoteRequest> {
  return REMOTE_TARGETS.flatMap((target) => {
    const url = settings[target];
    return url ? [{ target, request: requestFor(target, url, message) }] : [];
  });
}
