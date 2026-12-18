// Enforces the daily budget and the per-job limits (cost, steps) while a
// session runs. A fiber reads the session's usage whenever the event stream
// shows activity, and on a timer when the stream is down. A breach aborts the
// session, keeps what the session wrote so far, and fails the run with a
// BudgetExceededError; the loser of the race is interrupted.

import { Duration, Effect, Stream } from "effect";
import { getConfig } from "../lib/config.ts";
import { dailyBudget, limitBreaches, othersSpendUSD, resolveLimits, watchIntervalMs } from "../lib/limits.ts";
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
  /** When `spentBeforeUSD` was read (epoch ms); a check adds what other jobs spent since. */
  readonly plannedAtMs?: number;
}

/** Whether the plan limits anything. */
export const isLimited = ({ limits, dailyUSD }: BudgetPlan): boolean => Boolean(limits.maxCostUSD || limits.maxSteps || dailyUSD);

/** The limits of one run, from its flags and the settings, and today's spend. */
export const planBudget = (workspace: string, flags: Readonly<Record<string, unknown>>): Effect.Effect<BudgetPlan, CompanionFailure> =>
  attempt(() => {
    const { maxCostUSD, maxSteps } = resolveLimits(flags, getConfig(workspace));
    const plannedAtMs = Date.now();
    const { dailyUSD, spentUSD, reason } = dailyBudget(workspace);
    return { limits: { maxCostUSD, maxSteps }, dailyUSD, spentBeforeUSD: spentUSD, reason, plannedAtMs } satisfies BudgetPlan;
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
  /** False when another record of the job already adds this session's usage. */
  readonly recordUsage?: boolean;
}

const breachOf = (plan: BudgetPlan, usage: Usage, othersUSD: number): string | undefined =>
  limitBreaches(plan.limits, { usage, dailyUSD: plan.dailyUSD, spentBeforeUSD: plan.spentBeforeUSD + othersUSD })[0];

/**
 * What concurrent jobs (fanout, best-of and queue children, parallel tasks)
 * spent since the plan was made; 0 without a daily budget or when it cannot be read.
 */
const othersSpend = ({ plan, jobId }: BudgetWatchInput) =>
  plan.dailyUSD
    ? attempt(() => othersSpendUSD(plan.plannedAtMs ?? Date.now(), jobId)).pipe(Effect.orElseSucceed(() => 0))
    : Effect.succeed(0);

/** The plan for a second session of the same job: what the first one spent is no longer left. */
export const afterSpending = (plan: BudgetPlan, spent: Usage): BudgetPlan => {
  const { maxCostUSD, maxSteps } = plan.limits;
  return {
    ...plan,
    limits: {
      ...(maxCostUSD ? { maxCostUSD: Math.max(maxCostUSD - spent.costUSD, Number.EPSILON) } : {}),
      ...(maxSteps ? { maxSteps: Math.max(maxSteps - spent.steps, 1) } : {}),
    },
    spentBeforeUSD: plan.spentBeforeUSD + spent.costUSD,
  };
};

/** Fail before anything starts when today's spend already reached the daily budget. */
export const refuseOverBudget = ({ workspace, jobId, plan, log }: Pick<BudgetWatchInput, "workspace" | "jobId" | "plan" | "log">) =>
  Effect.gen(function* () {
    if (!plan.reason) return;
    const store = yield* StateStore;
    yield* attempt(() => log(`[stopped] ${plan.reason}`));
    yield* store.upsertJob(workspace, { id: jobId, stopReason: plan.reason });
    return yield* new BudgetExceededError({ message: plan.reason });
  });

/** Set once a breach is found, so a run that fails because of the abort still ends as the breach. */
interface Breach {
  reason: string | null;
}

/**
 * Keep the partial output and the stop reason, then abort the session, and fail with the reason. It cannot be interrupted: the run
 * may fail as soon as the session is aborted, and the record must be complete
 * by then.
 */
const stopRun = (input: BudgetWatchInput, breach: Breach, reason: string, usage: Usage | null) =>
  Effect.uninterruptible(Effect.gen(function* () {
    const opencode = yield* OpenCode;
    const store = yield* StateStore;
    const { workspace, jobId, client, sessionId, sinceMs, log } = input;
    breach.reason = reason;
    yield* attempt(() => log(`[stopped] ${reason}`));
    const partial = yield* opencode.partialOutput(client, sessionId, sinceMs);
    if (partial) yield* writeJsonAtomic(jobDataPath(workspace, jobId), { rendered: partial, summary: partial.slice(0, 500) });
    yield* store.upsertJob(workspace, { id: jobId, stopReason: reason, ...(usage && input.recordUsage !== false ? { usage } : {}) });
    yield* opencode.abortSession(client, sessionId).pipe(
      Effect.catch((error) => attempt(() => log(`[watchdog] the session could not be aborted: ${error.message}`))),
    );
    return yield* new BudgetExceededError({ message: reason });
  }));

/** The usage of the session, stored on the job as it grows; null when it cannot be read. */
const observe = (input: BudgetWatchInput) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode;
    const store = yield* StateStore;
    const { workspace, jobId, client, sessionId, sinceMs, log } = input;
    const usage = yield* opencode.sessionUsage(client, sessionId, sinceMs).pipe(
      Effect.catch((error) => attempt(() => log(`[watchdog] budget check skipped: ${error.message}`)).pipe(Effect.as(null))),
    );
    if (usage && input.recordUsage !== false) yield* store.upsertJob(workspace, { id: jobId, usage }).pipe(Effect.ignore);
    return usage;
  });

/** Whether the session already passed a limit, so no further turn may start in it. */
export const passedLimit = (input: BudgetWatchInput) =>
  Effect.gen(function* () {
    const usage = isLimited(input.plan) ? yield* observe(input) : null;
    return usage !== null && breachOf(input.plan, usage, yield* othersSpend(input)) !== undefined;
  });

/** Read the usage once and stop the run when it passed a limit. */
const check = (input: BudgetWatchInput, breach: Breach) =>
  Effect.gen(function* () {
    const usage = yield* observe(input);
    if (!usage) return;
    const reason = breachOf(input.plan, usage, yield* othersSpend(input));
    if (reason) return yield* stopRun(input, breach, reason, usage);
  });

/** Watch the session until a limit is passed; never returns, and fails with BudgetExceededError. */
const watch = (input: BudgetWatchInput, breach: Breach) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode;
    const { client, sessionId, log } = input;
    const pollMs = watchIntervalMs();
    const events = opencode.sessionActivity(client, sessionId).pipe(
      Stream.catch((error) => Stream.drain(Stream.fromEffect(attempt(() => log(`[watchdog] the event stream dropped, polling instead: ${error.message}`))))),
    );
    const polls = Stream.tick(Duration.millis(Math.max(pollMs, 1))).pipe(Stream.drop(1));
    yield* Stream.runForEach(Stream.merge(events, polls), () =>
      check(input, breach).pipe(Effect.andThen(Effect.sleep(Duration.millis(Math.min(pollMs, MIN_WAKE_GAP_MS))))));
    return yield* Effect.never;
  });

/**
 * Run `run` with the budget watched. A breach interrupts `run` (its release
 * interrupts the session) and fails with BudgetExceededError, also when the
 * run itself fails or ends because the session was aborted. A run that ends
 * before a check has seen a breach is not stopped; the task hook reports the
 * limits it passed in the warnings of the finished job. When today's spend
 * already reached the daily budget, `run` does not start. Without a limit `run` is returned
 * unchanged.
 */
export const withBudgetWatch = <A, E, R>(input: BudgetWatchInput, run: Effect.Effect<A, E, R>) => {
  if (!isLimited(input.plan)) return run;
  const breach: Breach = { reason: null };
  const stopped = () => new BudgetExceededError({ message: breach.reason ?? "" });
  const guarded = run.pipe(
    Effect.catch((error: E): Effect.Effect<never, E | BudgetExceededError> => Effect.fail(breach.reason ? stopped() : error)),
    Effect.flatMap((value) => (breach.reason ? Effect.fail(stopped()) : Effect.succeed(value))),
  );
  return refuseOverBudget(input).pipe(Effect.andThen(Effect.raceFirst(guarded, watch(input, breach))));
};
