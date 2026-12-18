import { readPrompt } from "../lib/args.mjs";
import { usageError } from "../lib/errors.mjs";
import { commandContext, connectChecked, printJobReport } from "../lib/cli.mjs";
import { routeModel } from "../lib/model-routing.mjs";
import { dailyBudget } from "../lib/limits.mjs";
import { extractResponseText, formatModel, parseModel, validateModel } from "../lib/opencode-server.mjs";
import { snapshotWorktree } from "../lib/git.mjs";
import { upsertJob } from "../lib/state.mjs";
import { findJob } from "../lib/job-control.mjs";
import { createJobRecord, runTrackedJob, recordOutcome } from "../lib/tracked-jobs.mjs";
import { emptyUsage, usageForSession } from "../lib/usage.mjs";
import {
  REVIEW_SCOPES, addUsage, adversarialModel, buildAdversarialPrompt, buildReviewPrompt, nothingToReview, readReviewCache,
  assertReviewBase, renderReview, resolveReviewTarget, reviewCacheKey, targetHasChanges, usesNativeReview, writeReviewCache,
} from "../lib/review.mjs";

// Permissions for a review session. Plan denies edits. Shell and subagents
// stay available because OpenCode's /review command runs git and may call Explore.
const REVIEW_SESSION = { readOnly: true, allowShell: true, allowSubagent: true };
const REVIEW_PROMPT = { agent: "plan", allowShell: true, allowSubagent: true };

export const schema = {
  valueOptions: ["base", "scope", "model", "prompt-file", "focus"],
  booleanOptions: ["wait", "background", "adversarial", "no-cache"],
};

function reviewOptions(options, positional) {
  if (readPrompt(options, positional)) {
    throw usageError("review takes no free text. Use --focus \"<text>\" to steer it, or /opencode:delegate --agent plan (task --agent plan --prompt-file <file>) for a review with your own instructions.");
  }
  const scope = options.scope ?? "auto";
  if (!REVIEW_SCOPES.includes(scope)) {
    throw usageError(`Unsupported review scope "${scope}". Use one of: ${REVIEW_SCOPES.join(", ")}, or pass --base <ref>.`);
  }
  if (options.base && options.scope && scope !== "branch") {
    throw usageError(`--base reviews a branch diff; it cannot be combined with --scope ${scope}.`);
  }
  const focus = options.focus === undefined ? null : String(options.focus).trim();
  if (focus === "") throw usageError("--focus needs text, for example --focus \"error handling\".");
  return { scope, focus, adversarial: Boolean(options.adversarial), useCache: !options["no-cache"] };
}

/**
 * Ask a second model to challenge the first review. A failure keeps the first
 * review and is returned as `error`, so a finished, paid review is not lost.
 * @returns {Promise<{ model: string|null, text?: string, error?: string }>}
 */
async function runAdversarialReview({ client, workspace, job, adversary, target, focus, firstReview, saveReview, log }) {
  let sessionId = null;
  const save = (fields) => saveReview({ adversarial: { model: adversary.model ?? null, source: adversary.source, sessionId, ...fields } });
  try {
    const second = await client.createSession({ title: `Adversarial Review ${job.id}`, ...REVIEW_SESSION });
    sessionId = second.id;
    save({});
    const answer = await client.sendPrompt(second.id, buildAdversarialPrompt(target, focus, firstReview), { ...REVIEW_PROMPT, model: adversary.model });
    const model = formatModel(answer?.model) ?? adversary.model ?? null;
    save({ model });
    return { model, text: extractResponseText(answer) };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log(`Adversarial review failed: ${error}`);
    save({ error });
    return { model: adversary.model ?? null, error };
  } finally {
    if (sessionId) {
      const usage = await usageForSession(client, sessionId).catch(() => null);
      upsertJob(workspace, { id: job.id, usage: addUsage(findJob(workspace, job.id)?.usage ?? null, usage) });
    }
  }
}

export async function run(argv) {
  const { options, positional, workspace } = await commandContext(argv, schema);
  const { scope, focus, adversarial, useCache } = reviewOptions(options, positional);
  await assertReviewBase(workspace, options.base);
  const { model, routing } = routeModel(options.model, workspace, "review");
  const adversary = adversarial ? adversarialModel(workspace, model) : null;
  if (adversary?.model) parseModel(adversary.model);
  const client = await connectChecked(workspace, model);
  if (adversary?.model && adversary.model !== model) await validateModel(client, adversary.model);
  const request = { agentName: REVIEW_PROMPT.agent, model: model ?? null };
  const review = { scope, focus, cache: null, adversarial: null };
  const job = createJobRecord(workspace, "review", { base: options.base, agent: request.agentName, model: request.model, routing, review, title: options.title ?? null, notify: options.notify === true });
  const saveReview = (fields) => upsertJob(workspace, { id: job.id, review: Object.assign(review, fields) });
  const finishWithoutSession = (fields) => upsertJob(workspace, {
    id: job.id, filesChanged: { files: [], stat: null, lines: 0 }, usage: emptyUsage(), ...fields,
  });

  try {
    await runTrackedJob(workspace, job, async ({ report, log }) => {
      report("reviewing", "Resolving the review target...");
      const target = await resolveReviewTarget(client, workspace, { scope, base: options.base });
      log(`Review target: ${target.label}`);
      if (target.note) log(target.note);
      saveReview({ target: target.label, note: target.note ?? null });

      if (await targetHasChanges(workspace, target) === false) {
        log(`Nothing to review in the ${target.label}.`);
        finishWithoutSession({});
        saveReview({ empty: true });
        const text = nothingToReview(target);
        return { rendered: renderReview(text, target, { focus }), summary: text };
      }

      const key = await reviewCacheKey(workspace, target, {
        model: request.model, focus, adversarial: adversary ? adversary.model ?? "agent default" : false,
      });
      const cached = key && useCache ? readReviewCache(workspace, key) : null;
      if (cached) {
        log(`Review cache hit: ${cached.jobId}`);
        finishWithoutSession({ model: cached.model, agent: cached.agent });
        saveReview({ cache: { hit: true, sourceJobId: cached.jobId, createdAt: cached.createdAt, savedUSD: cached.usage?.costUSD ?? null } });
        return { rendered: cached.rendered, summary: cached.summary };
      }
      if (key && !useCache) saveReview({ cache: { hit: false, bypassed: true } });

      const { reason } = dailyBudget(workspace);
      if (reason) {
        upsertJob(workspace, { id: job.id, stopReason: reason });
        log(`[stopped] ${reason}`);
        throw new Error(reason);
      }

      const before = await snapshotWorktree(workspace);
      upsertJob(workspace, { id: job.id, worktreeBefore: before });
      report("reviewing", "Creating review session...");
      const session = await client.createSession({ title: `Code Review ${job.id}`, ...REVIEW_SESSION });
      upsertJob(workspace, { id: job.id, opencodeSessionId: session.id });

      const outcomeOf = (response) => ({ client, sessionId: session.id, response, before, request });

      const native = usesNativeReview(target, focus);
      report("reviewing", native ? "Running OpenCode /review..." : "Running the focused review...");
      let response;
      try {
        response = native
          ? await client.sendCommand(session.id, "review", target.commandText, { ...REVIEW_PROMPT, model })
          : await client.sendPrompt(session.id, buildReviewPrompt(target, focus), { ...REVIEW_PROMPT, model });
      } catch (error) {
        await recordOutcome(workspace, job.id, outcomeOf(null)).catch(() => {});
        throw error;
      }
      report("finalizing", "Processing review output...");
      await recordOutcome(workspace, job.id, outcomeOf(response));
      const text = extractResponseText(response);

      let challenge = null;
      if (adversary) {
        report("challenging", "Running the adversarial review...");
        challenge = await runAdversarialReview({ client, workspace, job, adversary, target, focus, firstReview: text, saveReview, log });
      }

      const result = { rendered: renderReview(text, target, { focus, adversarial: challenge }), summary: text.slice(0, 500) };
      if (key && !challenge?.error) {
        const finished = findJob(workspace, job.id);
        const failure = writeReviewCache(workspace, key, {
          jobId: job.id, model: finished?.model ?? null, agent: finished?.agent ?? null, usage: finished?.usage ?? null, ...result,
        });
        if (failure) log(`The review was not cached: ${failure}`);
      }
      return result;
    });
  } catch {
    // The failure is stored in the job and shown by the report below.
  }
  return printJobReport(workspace, job.id);
}
