// Wakes a session wait loop when the OpenCode event stream reports activity
// on the session. Without a stream the loop polls as before.

import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "./json.ts";
import type { EventSource, SubscribeInput } from "./opencode-server.ts";

export const EVENT_FALLBACK_POLL_MS = Number(process.env["OPENCODE_EVENT_FALLBACK_POLL_MS"]) || 10_000;
const SETTLE_POLL_MS = 250;
const SETTLE_RETRIES = 20;
const COALESCE_MS = 50;
const MIN_WAKE_GAP_MS = Number(process.env["OPENCODE_EVENT_MIN_GAP_MS"]) || 1_000;

const SETTLE = [
  "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.idle", "permission.asked",
] as const;
const WAKE_TYPES = [
  ...SETTLE,
  "session.status", "session.step.ended", "session.tool.called", "session.tool.success", "session.tool.failed",
  "session.inbox.enqueued", "session.retry.scheduled", "session.compaction.ended", "experimental.job.updated",
] as const;
const SETTLE_TYPES: ReadonlySet<string> = new Set(SETTLE);
const WAKE_TYPE_SET: ReadonlySet<string> = new Set(WAKE_TYPES);

/** The session an event belongs to: `data.sessionID`, or `data.info.sessionID` for job events. */
export function eventSessionId(event: unknown): string | undefined {
  const data = isRecord(event) ? event["data"] : undefined;
  if (!isRecord(data)) return undefined;
  const info = data["info"];
  const id = data["sessionID"] ?? (isRecord(info) ? info["sessionID"] : undefined);
  return typeof id === "string" ? id : undefined;
}

export interface SessionWatch {
  /** Whether the event stream is connected. */
  readonly live: boolean;
  /** Resolve on the next relevant event, or after the poll interval; rejects when `signal` aborts. */
  readonly next: (pollMs: number, signal?: AbortSignal) => Promise<void>;
  readonly close: () => void;
}

interface Pending {
  readonly settle: boolean;
}

/**
 * Watch one session's events. `next(pollMs, signal)` resolves on the next
 * relevant event, or after the poll interval: `pollMs` while the stream is
 * down, the longer EVENT_FALLBACK_POLL_MS while it is live. Activity events
 * wake the loop at most once per MIN_WAKE_GAP_MS; an event that usually ends
 * a run wakes it at once, and the loop then re-checks quickly for a few
 * seconds, as the session record can lag the event.
 */
export function watchSession(client: EventSource, sessionID: string, { signal }: { readonly signal?: AbortSignal } = {}): SessionWatch {
  const controller = new AbortController();
  const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let live = false;
  let pending: Pending | null = null;
  let settleBudget = 0;
  let lastWake = 0;
  let wake: (() => void) | null = null;

  const notify = (settle: boolean) => {
    pending = { settle: settle || (pending?.settle ?? false) };
    wake?.();
  };

  const subscribe = client.subscribeEvents;
  if (typeof subscribe === "function") {
    const options: SubscribeInput = { signal: stop, types: [...WAKE_TYPES] };
    (async () => {
      for await (const event of subscribe(options)) {
        if (event.type === "server.connected") {
          live = true;
          notify(false);
        } else if (WAKE_TYPE_SET.has(event.type) && eventSessionId(event) === sessionID) {
          notify(SETTLE_TYPES.has(event.type));
        }
      }
    })().catch(() => {}).finally(() => {
      live = false;
      wake?.();
    });
  }

  const sleep = (ms: number, abortSignal: AbortSignal | undefined) => new Promise<void>((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(abortSignal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      wake = null;
      reject(abortSignal?.reason);
    };
    const done = () => {
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
      wake = null;
      resolve();
    };
    const timer = setTimeout(done, ms);
    wake = done;
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });

  return {
    get live() {
      return live;
    },
    async next(pollMs, abortSignal) {
      if (!pending) {
        const interval = live ? Math.max(pollMs, EVENT_FALLBACK_POLL_MS) : pollMs;
        const settling = settleBudget > 0;
        if (settling) settleBudget--;
        await sleep(settling ? Math.min(SETTLE_POLL_MS, interval) : interval, abortSignal);
      }
      if (!pending) return;
      let gap: number;
      while (!pending.settle && (gap = lastWake + MIN_WAKE_GAP_MS - Date.now()) > 0) await sleep(gap, abortSignal);
      await delay(COALESCE_MS, undefined, abortSignal ? { signal: abortSignal } : {});
      lastWake = Date.now();
      if (pending.settle) settleBudget = SETTLE_RETRIES;
      pending = null;
    },
    close() {
      controller.abort();
    },
  };
}
