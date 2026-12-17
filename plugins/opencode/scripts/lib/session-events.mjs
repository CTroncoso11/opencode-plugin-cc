// Wakes a session wait loop when the OpenCode event stream reports activity
// on the session. Without a stream the loop polls as before.

import { setTimeout as delay } from "node:timers/promises";

export const EVENT_FALLBACK_POLL_MS = Number(process.env.OPENCODE_EVENT_FALLBACK_POLL_MS) || 10_000;
const SETTLE_POLL_MS = 250;
const SETTLE_RETRIES = 20;
const COALESCE_MS = 50;
const MIN_WAKE_GAP_MS = Number(process.env.OPENCODE_EVENT_MIN_GAP_MS) || 1_000;

const SETTLE_TYPES = new Set([
  "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.idle", "permission.asked",
]);
const WAKE_TYPES = new Set([
  ...SETTLE_TYPES,
  "session.status", "session.step.ended", "session.tool.called", "session.tool.success", "session.tool.failed",
  "session.inbox.enqueued", "session.retry.scheduled", "session.compaction.ended", "experimental.job.updated",
]);

/**
 * @param {{ type: string, data?: { sessionID?: string, info?: { sessionID?: string } } }} event
 * @returns {string|undefined}
 */
export function eventSessionId(event) {
  return event?.data?.sessionID ?? event?.data?.info?.sessionID;
}

/**
 * Watch one session's events. `next(pollMs, signal)` resolves on the next
 * relevant event, or after the poll interval: `pollMs` while the stream is
 * down, the longer EVENT_FALLBACK_POLL_MS while it is live. Activity events
 * wake the loop at most once per MIN_WAKE_GAP_MS; an event that usually ends
 * a run wakes it at once, and the loop then re-checks quickly for a few
 * seconds, as the session record can lag the event.
 * @param {{ subscribeEvents?: (options: { signal: AbortSignal, types?: string[] }) => AsyncIterable<object> }} client
 * @param {string} sessionID
 * @param {{ signal?: AbortSignal }} [options]
 */
export function watchSession(client, sessionID, { signal } = {}) {
  const controller = new AbortController();
  const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let live = false;
  let pending = null;
  let settleBudget = 0;
  let lastWake = 0;
  let wake = null;

  const notify = (settle) => {
    pending = { settle: settle || !!pending?.settle };
    wake?.();
  };

  if (typeof client.subscribeEvents === "function") {
    (async () => {
      for await (const event of client.subscribeEvents({ signal: stop, types: [...WAKE_TYPES] })) {
        if (event.type === "server.connected") {
          live = true;
          notify(false);
        } else if (WAKE_TYPES.has(event.type) && eventSessionId(event) === sessionID) {
          notify(SETTLE_TYPES.has(event.type));
        }
      }
    })().catch(() => {}).finally(() => {
      live = false;
      wake?.();
    });
  }

  const sleep = (ms, abortSignal) => new Promise((resolve, reject) => {
    if (abortSignal?.aborted) return reject(abortSignal.reason);
    const done = () => {
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
      wake = null;
      resolve();
    };
    const onAbort = () => {
      clearTimeout(timer);
      wake = null;
      reject(abortSignal.reason);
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
      let gap;
      while (!pending.settle && (gap = lastWake + MIN_WAKE_GAP_MS - Date.now()) > 0) await sleep(gap, abortSignal);
      await delay(COALESCE_MS, undefined, { signal: abortSignal });
      lastWake = Date.now();
      if (pending.settle) settleBudget = SETTLE_RETRIES;
      pending = null;
    },
    close() {
      controller.abort();
    },
  };
}
