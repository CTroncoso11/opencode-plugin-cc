// review: the companion's review prompt as a tracked job that ends with a
// verdict. A cached review of the same changes is reused; with --adversarial a
// second model challenges the first review.

import { Effect, Layer, Option } from "effect";
import { routeModel, type EscalationStep } from "../../lib/model-routing.ts";
import { getConfig } from "../../lib/config.ts";
import { usageForSession } from "../../lib/usage.ts";
import { readPrompt } from "../../lib/args.ts";
import { connectChecked, printJobReport } from "../../lib/cli.ts";
import type { ExitCode } from "../../lib/errors.ts";
import { findJob } from "../../lib/job-control.ts";
import {
  formatModel, parseModel, validateModel, type CompanionClient, type SessionMessage,
} from "../../lib/opencode-server.ts";
import {
  addUsage, adversarialModel, assertReviewBase, buildAdversarialPrompt, buildReviewPrompt, nothingToReview, readReviewCache,
  renderReview, resolveReviewTarget, REVIEW_SCHEMA, REVIEW_SCOPES, reviewCacheKey, targetHasChanges, writeReviewCache,
} from "../../lib/review.ts";
import { upsertJobIn } from "../../lib/state.ts";
import { jobLabels } from "../../lib/job-labels.ts";
import { createJobRecord, recordOutcome, type JobLog, type RunOutcome } from "../../lib/tracked-jobs.ts";
import { afterSpending, planBudget, refuseOverBudget, type BudgetWatchInput } from "../budget-watch.ts";
import { ReviewOptions, type ReviewFlags } from "../domain/flags.ts";
import type { AdversarialRecord, AdversarialResult, AdversaryChoice, ReviewRecord, ReviewTarget } from "../domain/review.ts";
import { emptyUsage, usageOrNull } from "../domain/usage.ts";
import { verdictRecord } from "../domain/verdict.ts";
import { attempt, attemptPromise, defectsAsFailures, legacyErrorOfFailure, UsageError, type CompanionFailure } from "../errors.ts";
import { extendedCommandInput, legacy, legacyPromise, loadPacks } from "../legacy.ts";
import { AuditLog, AuditLogLive } from "../services/AuditLog.ts";
import { Git, GitLive } from "../services/Git.ts";
import { askReview, REVIEW_AGENT, REVIEW_SESSION, reviewFallbacks, type ReviewFallback } from "../review-ask.ts";
import { routeReviewModel, type RoutedReview } from "../review-routing.ts";
import { OpenCode, OpenCodeLive } from "../services/OpenCode.ts";
import { StateStore, StateStoreWithLock } from "../services/StateStore.ts";
import { trackedJob } from "../task-runner.ts";
import { nowIso } from "../time.ts";

interface ReviewSettings {
  readonly scope: string;
  readonly focus: string | null;
  readonly adversarial: boolean;
  readonly useCache: boolean;
}

const usageFailure = (message: string) => new UsageError({ message });

const reviewSettings = (options: ReviewFlags, raw: Readonly<Record<string, unknown>>, positional: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (yield* legacy(() => readPrompt(raw, positional))) {
      return yield* usageFailure("review takes no free text. Use --focus \"<text>\" to steer it, or /opencode:delegate --agent plan (task --agent plan --prompt-file <file>) for a review with your own instructions.");
    }
    const scope = options.scope ?? "auto";
    if (!REVIEW_SCOPES.includes(scope)) {
      return yield* usageFailure(`Unsupported review scope "${scope}". Use one of: ${REVIEW_SCOPES.join(", ")}, or pass --base <ref>.`);
    }
    if (options.base && options.scope && scope !== "branch") {
      return yield* usageFailure(`--base reviews a branch diff; it cannot be combined with --scope ${scope}.`);
    }
    const focus = options.focus === undefined ? null : options.focus.trim();
    if (focus === "") return yield* usageFailure("--focus needs text, for example --focus \"error handling\".");
    const settings: ReviewSettings = { scope, focus, adversarial: options.adversarial === true, useCache: options["no-cache"] !== true };
    return settings;
  });

/** Everything a review run needs once its job exists. */
interface ReviewRun {
  readonly workspace: string;
  readonly jobId: string;
  readonly client: CompanionClient;
  readonly base: string | undefined;
  readonly model: string | undefined;
  readonly routing: RoutedReview["routing"];
  /** The models to try after a rate limit or an outage (routing.fallback). */
  readonly fallbacks: ReadonlyArray<EscalationStep>;
  readonly settings: ReviewSettings;
  readonly adversary: AdversaryChoice | null;
  /** Merge fields into `job.review` and store it. */
  readonly saveReview: (fields: Partial<ReviewRecord>) => Effect.Effect<void, CompanionFailure>;
}

/** Add a session's usage to the job's, under the state lock. Never fails. */
const addSessionUsage = (run: ReviewRun, sessionId: string) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const session = yield* Effect.promise(() => usageForSession(run.client, sessionId).catch(() => null));
    const now = yield* nowIso;
    yield* store.modify(run.workspace, (state) => {
      const stored = state.jobs?.find((job) => job.id === run.jobId)?.["usage"];
      upsertJobIn(state, { id: run.jobId, usage: addUsage(usageOrNull(stored), session) }, now);
      return [undefined, state] as const;
    });
  }).pipe(Effect.ignore);

/** What the adversarial pass is held to: the budget left after the first review. */
type AdversaryWatch = Pick<BudgetWatchInput, "workspace" | "jobId" | "client" | "plan" | "sinceMs" | "log">;

/**
 * Ask a second model to challenge the first review. A failure keeps the first
 * review and is returned as `error`, so a finished, paid review is not lost.
 */
const adversarialReview = (run: ReviewRun, adversary: AdversaryChoice, target: ReviewTarget, firstReview: string, log: JobLog, watch: AdversaryWatch) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode;
    let sessionId: string | null = null;
    let record: AdversarialRecord = { model: adversary.model ?? null, source: adversary.source, sessionId };
    const save = (fields: Partial<AdversarialRecord>) => {
      record = { ...record, ...fields };
      return run.saveReview({ adversarial: record });
    };
    const challenge = Effect.gen(function* () {
      sessionId = yield* opencode.createSession(run.client, { title: `Adversarial Review ${run.jobId}`, ...REVIEW_SESSION });
      yield* save({ sessionId });
      const answer = yield* askReview({
        client: run.client,
        prompt: yield* attempt(() => buildAdversarialPrompt(target, run.settings.focus, firstReview)),
        current: { model: adversary.model },
        fallbacks: run.fallbacks,
        watch: { ...watch, sessionId, recordUsage: false },
        log,
        onFallback: ({ model }) => save({ model, source: `fallback of ${adversary.source}` }),
      });
      const model = ("model" in answer.message ? formatModel(answer.message.model) : null) ?? record.model;
      yield* save({ model });
      const result: AdversarialResult = { model, text: answer.text, verdict: answer.verdict, fellBack: answer.fellBack };
      return result;
    });
    return yield* challenge.pipe(
      defectsAsFailures,
      Effect.catch((failure: CompanionFailure) => Effect.gen(function* () {
        const error = legacyErrorOfFailure(failure).message;
        yield* attempt(() => log.log(`Adversarial review failed: ${error}`));
        yield* save({ error });
        const result: AdversarialResult = { model: record.model, error };
        return result;
      })),
      Effect.ensuring(Effect.suspend(() => (sessionId ? addSessionUsage(run, sessionId) : Effect.void))),
    );
  });

const reviewBody = (run: ReviewRun, log: JobLog) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const { workspace, jobId, settings, adversary } = run;
    const { focus } = settings;
    const report = (phase: string, message: string) => attempt(() => log.report(phase, message));
    const note = (message: string) => attempt(() => log.log(message));
    const upsert = (fields: Record<string, unknown>) => store.upsertJob(workspace, { id: jobId, ...fields });
    const finishWithoutSession = (fields: Record<string, unknown>) =>
      upsert({ filesChanged: { files: [], stat: null, lines: 0 }, usage: emptyUsage(), ...fields });

    yield* report("reviewing", "Resolving the review target...");
    const target = yield* attemptPromise(() => resolveReviewTarget(run.client, workspace, { scope: settings.scope, base: run.base }));
    yield* note(`Review target: ${target.label}`);
    if (target.note) yield* note(target.note);
    yield* run.saveReview({ target: target.label, note: target.note ?? null });

    if ((yield* attemptPromise(() => targetHasChanges(workspace, target))) === false) {
      yield* note(`Nothing to review in the ${target.label}.`);
      yield* finishWithoutSession({});
      yield* run.saveReview({ empty: true });
      const text = nothingToReview(target);
      return { rendered: yield* attempt(() => renderReview(text, target, { focus })), summary: text };
    }

    const modelName = run.model ?? null;
    const key = yield* attemptPromise(() => reviewCacheKey(workspace, target, {
      model: modelName, focus, adversarial: adversary ? adversary.model ?? "agent default" : false,
    }));
    const cached = key && settings.useCache ? yield* attempt(() => readReviewCache(workspace, key)) : null;
    if (cached) {
      yield* note(`Review cache hit: ${cached.jobId}`);
      yield* finishWithoutSession({ model: cached.model, agent: cached.agent });
      if (cached.verdict) yield* upsert({ verdict: cached.verdict });
      yield* run.saveReview({ cache: { hit: true, sourceJobId: cached.jobId, createdAt: cached.createdAt, savedUSD: cached.usage?.costUSD ?? null } });
      return { rendered: cached.rendered, summary: cached.summary };
    }
    if (key && !settings.useCache) yield* run.saveReview({ cache: { hit: false, bypassed: true } });

    const plan = yield* planBudget(workspace, {});
    const watched = { workspace, jobId, client: run.client, plan, sinceMs: 0, log: log.log };
    yield* refuseOverBudget(watched);

    const before = Option.getOrNull(yield* (yield* Git).snapshot(workspace));
    yield* upsert({ worktreeBefore: before });
    yield* report("reviewing", "Creating review session...");
    const sessionId = yield* (yield* OpenCode).createSession(run.client, { title: `Code Review ${jobId}`, ...REVIEW_SESSION });
    yield* upsert({ opencodeSessionId: sessionId });
    let usedModel = modelName;
    const outcome = (response: SessionMessage | null): RunOutcome =>
      ({ client: run.client, sessionId, response, before, request: { agentName: REVIEW_AGENT, model: usedModel } });
    const onFallback = ({ model, profile, reason }: ReviewFallback) => {
      usedModel = model;
      return upsert({ model, routing: { ...run.routing, profile, source: "routing fallback", tier: "fallback", reason } });
    };

    yield* report("reviewing", "Running the review...");
    const { message, text, verdict, fellBack } = yield* askReview({
      client: run.client,
      prompt: yield* attempt(() => buildReviewPrompt(target, focus)),
      current: { model: run.model, profile: run.routing.profile },
      fallbacks: run.fallbacks,
      watch: { ...watched, sessionId },
      log,
      onFallback,
    }).pipe(
      Effect.onError(() => Effect.promise(() => recordOutcome(workspace, jobId, outcome(null)).catch(() => undefined))),
    );
    yield* report("finalizing", "Processing review output...");
    yield* attemptPromise(() => recordOutcome(workspace, jobId, outcome(message)));

    let challenge: AdversarialResult | null = null;
    if (adversary) {
      yield* report("challenging", "Running the adversarial review...");
      const spent = yield* (yield* OpenCode).sessionUsage(run.client, sessionId, 0).pipe(Effect.catch(() => Effect.succeed(emptyUsage())));
      challenge = yield* adversarialReview(run, adversary, target, text, log, { ...watched, plan: afterSpending(plan, spent) });
    }

    const verdicts = verdictRecord(verdict, challenge?.verdict, getConfig(workspace).routing.warnDisagreement !== false);
    yield* upsert({ verdict: verdicts });
    const result = { rendered: yield* attempt(() => renderReview(text, target, { focus, adversarial: challenge })), summary: text.slice(0, 500) };
    // Another model than the one the key names answered a fallback review.
    if (key && verdicts.review && !challenge?.error && !fellBack && !challenge?.fellBack) {
      const finished = yield* attempt(() => findJob(workspace, jobId));
      const createdAt = yield* nowIso;
      const failure = writeReviewCache(workspace, key, {
        jobId, model: finished?.model ?? null, agent: finished?.agent ?? null, usage: usageOrNull(finished?.["usage"]), verdict: verdicts, ...result,
      }, createdAt);
      if (failure) yield* note(`The review was not cached: ${failure}`);
    }
    return result;
  });

type ReviewServices = AuditLog | Git | OpenCode | StateStore;

/**
 * Run a review as a tracked job to its end; a failed review is stored in its job.
 * `onJob` gets the job id once the job exists. The job and its workspace.
 */
export const runReview = (
  argv: ReadonlyArray<string>,
  onJob?: (jobId: string) => void,
): Effect.Effect<{ readonly workspace: string; readonly jobId: string }, CompanionFailure, ReviewServices> =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, raw, positional, workspace } = yield* extendedCommandInput(argv, ReviewOptions, REVIEW_SCHEMA, "review");
    const settings = yield* reviewSettings(options, raw, positional);
    yield* legacyPromise(() => assertReviewBase(workspace, options.base));
    const routed = yield* legacy(() => routeModel(options.model, workspace, "review"));
    const { model, routing } = yield* routeReviewModel(workspace, { base: options.base, scope: settings.scope }, routed);
    const adversary = settings.adversarial ? yield* legacy(() => adversarialModel(workspace, model)) : null;
    const adversaryModel = adversary?.model;
    const fallbacks = yield* legacy(() => reviewFallbacks(workspace));
    if (adversaryModel) yield* legacy(() => parseModel(adversaryModel));
    const client = yield* legacyPromise(() => connectChecked(workspace, model));
    if (adversaryModel && adversaryModel !== model) yield* legacyPromise(() => validateModel(client, adversaryModel));

    let record: ReviewRecord = { scope: settings.scope, focus: settings.focus, cache: null, adversarial: null };
    const job = yield* legacy(() => createJobRecord(workspace, "review", {
      base: options.base, agent: REVIEW_AGENT, model: model ?? null, routing, review: record, title: options.title ?? null, notify: options.notify === true,
      ...jobLabels(raw),
    }));
    if (onJob) yield* Effect.sync(() => onJob(job.id));
    const store = yield* StateStore;
    const run: ReviewRun = {
      workspace, jobId: job.id, client, base: options.base, model, routing, fallbacks, settings, adversary,
      saveReview: (fields) => Effect.suspend(() => {
        record = { ...record, ...fields };
        return store.upsertJob(workspace, { id: job.id, review: record });
      }),
    };
    // A failure is stored in the job and shown by the report.
    yield* trackedJob(workspace, job.id, (log) => defectsAsFailures(reviewBody(run, log))).pipe(Effect.ignore);
    return { workspace, jobId: job.id };
  });

export const review = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, ReviewServices> =>
  Effect.gen(function* () {
    const { workspace, jobId } = yield* runReview(argv);
    return yield* legacy(() => printJobReport(workspace, jobId));
  });

export const layer = Layer.mergeAll(AuditLogLive, GitLive, OpenCodeLive, StateStoreWithLock);
