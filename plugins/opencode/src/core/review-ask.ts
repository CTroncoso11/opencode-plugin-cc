// One review request in its own session: the prompt, the next model of
// routing.fallback after a rate limit or an outage, and one follow-up message
// when the answer has no valid verdict block.

import { Effect } from "effect";
import { escalationChain, nextEscalation, type CurrentModel, type EscalationStep } from "../lib/model-routing.ts";
import { getConfig } from "../lib/config.ts";
import { extractResponseText, type CompanionClient, type SessionMessage } from "../lib/opencode-server.ts";
import type { JobLog } from "../lib/tracked-jobs.ts";
import { passedLimit, withBudgetWatch, type BudgetWatchInput } from "./budget-watch.ts";
import { isOutageFailure } from "./domain/routing.ts";
import { parseVerdict, VERDICT_FOLLOW_UP, withVerdictRequest, type Verdict } from "./domain/verdict.ts";
import { attempt, defectsAsFailures, legacyErrorOfFailure, type CompanionFailure } from "./errors.ts";
import { apiOf } from "./opencode/client.ts";
import { validateModel } from "./opencode/models.ts";
import { OpenCode } from "./services/OpenCode.ts";
import type { StateStore } from "./services/StateStore.ts";

// Plan denies edits. Shell and subagents stay available, because a review
// runs git and may call Explore.
export const REVIEW_SESSION = { readOnly: true, allowShell: true, allowSubagent: true } as const;
export const REVIEW_AGENT = "plan";
const REVIEW_PROMPT = { agent: REVIEW_AGENT, allowShell: true, allowSubagent: true } as const;

/** A model that took over from one with a rate limit or an outage. */
export interface ReviewFallback extends EscalationStep {
  readonly reason: string;
}

export interface ReviewAsk {
  readonly client: CompanionClient;
  readonly prompt: string;
  readonly current: CurrentModel;
  readonly fallbacks: ReadonlyArray<EscalationStep>;
  readonly watch: BudgetWatchInput;
  readonly log: JobLog;
  /** Called before each fallback model is asked. */
  readonly onFallback: (fallback: ReviewFallback) => Effect.Effect<void, CompanionFailure, StateStore>;
}

export interface ReviewAnswer {
  readonly message: SessionMessage;
  readonly text: string;
  /** Null when the model gave none, also when asked again. */
  readonly verdict: Verdict | null;
  /** Another model than the requested one answered. */
  readonly fellBack: boolean;
}

/** The models of routing.fallback; empty without the setting. A name that is not a profile is a usage error. */
export function reviewFallbacks(workspace: string): ReadonlyArray<EscalationStep> {
  const config = getConfig(workspace);
  const refs = config.routing.fallback ?? [];
  return refs.length > 0 ? escalationChain(refs.join(","), config) : [];
}

const textOf = (message: SessionMessage): string => extractResponseText("content" in message ? message : null);

const send = ({ client, watch }: ReviewAsk, text: string, model: string | undefined) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode;
    return yield* withBudgetWatch(watch, opencode.prompt(client, watch.sessionId, text, { ...REVIEW_PROMPT, model }));
  });

/** The next fallback model the server knows; null when none is left. */
const nextFallback = ({ client, fallbacks, log }: ReviewAsk, current: CurrentModel, tried: Array<string | null>) =>
  Effect.gen(function* () {
    for (;;) {
      const step = nextEscalation(fallbacks, current, tried);
      if (!step) return null;
      tried.push(step.model);
      const usable = yield* validateModel((types) => apiOf(client).listModels({ types }), step.model).pipe(
        Effect.as(true),
        Effect.catch((failure) => attempt(() => log.log(`[routing] Fallback ${step.model} is not usable: ${failure.message}`)).pipe(Effect.as(false))),
      );
      if (usable) return step;
    }
  });

/** Send the review; a rate limit or an outage sends it again, in the same session, to the next fallback model. */
const sendWithFallback = (ask: ReviewAsk) =>
  Effect.gen(function* () {
    const { log } = ask;
    let current = ask.current;
    const tried = [current.model ?? null];
    for (;;) {
      const model = current.model ?? undefined;
      const sent = yield* send(ask, withVerdictRequest(ask.prompt), model).pipe(
        Effect.map((message) => ({ message })),
        Effect.catchTag("OpenCodeError", (failure) => (isOutageFailure(failure.message) ? Effect.succeed({ outage: failure }) : Effect.fail(failure))),
      );
      if ("message" in sent) return { message: sent.message, model, fellBack: tried.length > 1 };
      const step = yield* nextFallback(ask, current, tried);
      if (!step) return yield* sent.outage;
      const reason = `${model ?? "the agent default"} hit a rate limit or an outage: ${sent.outage.message}`;
      yield* attempt(() => log.log(`[routing] ${step.model}: ${reason}`));
      yield* ask.onFallback({ ...step, reason });
      current = step;
    }
  });

/** Ask the session once more for the verdict it left out. Never fails: the review is kept without one. */
const askVerdict = (ask: ReviewAsk, model: string | undefined) =>
  Effect.gen(function* () {
    const { log, watch } = ask;
    if (yield* passedLimit(watch)) {
      yield* attempt(() => log.log("[verdict] The review has no valid verdict, and its budget is used up."));
      return null;
    }
    yield* attempt(() => log.report("finalizing", "Asking for the verdict..."));
    const verdict = parseVerdict(textOf(yield* send(ask, VERDICT_FOLLOW_UP, model)));
    if (!verdict) yield* attempt(() => log.log("[verdict] The second answer has no valid verdict either."));
    return verdict;
  }).pipe(
    defectsAsFailures,
    Effect.catch((failure: CompanionFailure) =>
      attempt(() => ask.log.log(`[verdict] Asking again failed: ${legacyErrorOfFailure(failure).message}`)).pipe(Effect.ignore, Effect.as(null))),
  );

/** Run one review prompt to its answer and its verdict. */
export const askReview = (ask: ReviewAsk) =>
  Effect.gen(function* () {
    const { message, model, fellBack } = yield* sendWithFallback(ask);
    const text = textOf(message);
    const verdict = parseVerdict(text) ?? (text.trim() ? yield* askVerdict(ask, model) : null);
    return { message, text, verdict, fellBack } satisfies ReviewAnswer;
  });
