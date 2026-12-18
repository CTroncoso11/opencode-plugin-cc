// Enforces the daily budget and the per-job limits (cost, steps) while a
// session runs. A fiber reads the session's usage whenever the event stream
// shows activity, and on a timer when the stream is down. A breach aborts the
// session, keeps what the session wrote so far, and fails the run with a
// BudgetExceededError; the loser of the race is interrupted.

import { Duration, Effect, Stream } from "effect";
import { getConfig } from "../lib/config.ts";
import { dailyBudget, limitBreaches, resolveLimits, watchIntervalMs } from "../lib/limits.ts";
import { MIN_WAKE_GAP_MS } from "../lib/session-events.ts";
import { jobDataPath } from "../lib/state.ts";
import type { CompanionClient } from "../lib/opencode-server.ts";
import type { Limits } from "./domain/limits.ts";
import type { Usage } from "./domain/usage.ts";
import { attempt, BudgetExceededError, type CompanionFailure } from "./errors.ts";
import { writeJsonAtomic } from "./fs.ts";
import { OpenCode } from "./services/OpenCode.ts";
import { StateStore } from "./services/StateStore.ts";

/** What a run may spend: its own limits, and what the day has left. */
export interface BudgetPlan {
  readonly limits: Pick<Limits, "maxCostUSD" | "maxSteps">;
  readonly dailyUSD: number | null;
  readonly spentBeforeUSD: number;
  /** Set when today's spend already reached the daily budget before the run started. */
  readonly reason: string | null;
}

/** Whether the plan limits anything. */
export const isLimited = ({ limits, dailyUSD }: BudgetPlan): boolean => Boolean(limits.maxCostUSD || limits.maxSteps || dailyUSD);

/** The limits of one run, from its flags and the settings, and today's spend. */
export const planBudget = (workspace: string, flags: Readonly<Record<string, unknown>>): Effect.Effect<BudgetPlan, CompanionFailure> =>
  attempt(() => {
    const { maxCostUSD, maxSteps } = resolveLimits(flags, getConfig(workspace));
    const { dailyUSD, spentUSD, reason } = dailyBudget(workspace);
    return { limits: { maxCostUSD, maxSteps }, dailyUSD, spentBeforeUSD: spentUSD, reason } satisfies BudgetPlan;
  });

export interface BudgetWatchInput {
  readonly workspace: string;
  readonly jobId: string;
  readonly client: CompanionClient;
  readonly sessionId: string;
  readonly plan: BudgetPlan;
  /** Usage counts from this time on (epoch ms); a resumed session does not count what it spent before. */
  readonly sinceMs: number;
  readonly log: (message: string) => void;
}

const breachOf = (plan: BudgetPlan, usage: Usage): string | undefined =>
  limitBreaches(plan.limits, { usage, dailyUSD: plan.dailyUSD, spentBeforeUSD: plan.spentBeforeUSD })[0];

/** Stop the session, keep its partial output and the stop reason, and fail with the reason. */
const stopRun = (input: BudgetWatchInput, reason: string, usage: Usage | null) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode;
    const store = yield* StateStore;
    const { workspace, jobId, client, sessionId, sinceMs, log } = input;
    yield* attempt(() => log(`[stopped] ${reason}`));
    yield* opencode.abortSession(client, sessionId).pipe(
      Effect.catch((error) => attempt(() => log(`[watchdog] the session could not be aborted: ${error.message}`))),
    );
    const partial = yield* opencode.partialOutput(client, sessionId, sinceMs);
    if (partial) yield* writeJsonAtomic(jobDataPath(workspace, jobId), { rendered: partial, summary: partial.slice(0, 500) });
    yield* store.upsertJob(workspace, { id: jobId, stopReason: reason, ...(usage ? { usage } : {}) });
    return yield* new BudgetExceededError({ message: reason });
  });

/** Watch the session until a limit is passed; never returns, and fails with BudgetExceededError. */
const watch = (input: BudgetWatchInput) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode;
    const { client, sessionId, sinceMs, plan, log } = input;
    const pollMs = watchIntervalMs();
    const events = opencode.sessionActivity(client, sessionId).pipe(Stream.catch(() => Stream.empty));
    const polls = Stream.tick(Duration.millis(Math.max(pollMs, 1))).pipe(Stream.drop(1));
    const ticks = Stream.merge(events, polls);
    const check = Effect.gen(function* () {
      const usage = yield* opencode.sessionUsage(client, sessionId, sinceMs).pipe(
        Effect.catch((error) => attempt(() => log(`[watchdog] budget check skipped: ${error.message}`)).pipe(Effect.as(null))),
      );
      const reason = usage && breachOf(plan, usage);
      if (usage && reason) return yield* stopRun(input, reason, usage);
      yield* Effect.sleep(Duration.millis(Math.min(pollMs, MIN_WAKE_GAP_MS)));
    });
    yield* Stream.runForEach(ticks, () => check);
    return yield* Effect.never;
  });

/**
 * Run `run` with the budget watched. A breach interrupts `run` (its release
 * interrupts the session) and fails with BudgetExceededError. When today's
 * spend already reached the daily budget, `run` does not start. Without a
 * limit `run` is returned unchanged.
 */
export const withBudgetWatch = <A, E, R>(input: BudgetWatchInput, run: Effect.Effect<A, E, R>) => {
  const { plan } = input;
  if (plan.reason) return stopRun(input, plan.reason, null);
  return isLimited(plan) ? Effect.raceFirst(run, watch(input)) : run;
};
