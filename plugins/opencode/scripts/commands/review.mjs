import { readPrompt } from "../lib/args.mjs";
import { usageError } from "../lib/errors.mjs";
import { commandContext, connectChecked, printJobReport } from "../lib/cli.mjs";
import { configuredModel } from "../lib/config.mjs";
import { extractResponseText, formatModel, parseModel, validateModel } from "../lib/opencode-server.mjs";
import { snapshotWorktree } from "../lib/git.mjs";
import { upsertJob } from "../lib/state.mjs";
import { findJob } from "../lib/job-control.mjs";
import { createJobRecord, runTrackedJob, recordOutcome } from "../lib/tracked-jobs.mjs";
import { emptyUsage, usageForSession } from "../lib/usage.mjs";
import {
  REVIEW_SCOPES, addUsage, adversarialModel, buildAdversarialPrompt, buildReviewPrompt, readReviewCache,
  renderReview, resolveReviewTarget, reviewCacheKey, usesNativeReview, writeReviewCache,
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

export async function run(argv) {
  const { options, positional, workspace } = await commandContext(argv, schema);
  const { scope, focus, adversarial, useCache } = reviewOptions(options, positional);
  const { model } = configuredModel(options.model, { workspace, command: "review" });
  const adversary = adversarial ? adversarialModel(workspace, model) : null;
  if (adversary?.model) parseModel(adversary.model);
  const client = await connectChecked(workspace, model);
  if (adversary?.model && adversary.model !== model) await validateModel(client, adversary.model);
  const request = { agentName: REVIEW_PROMPT.agent, model: model ?? null };
  const review = { scope, focus, cache: null, adversarial: null };
  const job = createJobRecord(workspace, "review", { base: options.base, agent: request.agentName, model: request.model, review });
  const saveReview = (fields) => upsertJob(workspace, { id: job.id, review: Object.assign(review, fields) });

  try {
    await runTrackedJob(workspace, job, async ({ report, log }) => {
      report("reviewing", "Resolving the review target...");
      const target = await resolveReviewTarget(client, workspace, { scope, base: options.base });
      log(`Review target: ${target.label}`);
      if (target.note) log(target.note);
      saveReview({ target: target.label, note: target.note ?? null });

      const key = await reviewCacheKey(workspace, target, {
        model: request.model, focus, adversarial: adversary ? adversary.model ?? "agent default" : false,
      });
      const cached = key && useCache ? readReviewCache(workspace, key) : null;
      if (cached) {
        log(`Review cache hit: ${cached.jobId}`);
        upsertJob(workspace, {
          id: job.id, model: cached.model, agent: cached.agent, filesChanged: { files: [], stat: null }, usage: emptyUsage(),
        });
        saveReview({ cache: { hit: true, sourceJobId: cached.jobId, createdAt: cached.createdAt, savedUSD: cached.usage?.costUSD ?? null } });
        return { rendered: cached.rendered, summary: cached.summary };
      }
      if (key && !useCache) saveReview({ cache: { hit: false, bypassed: true } });

      const before = await snapshotWorktree(workspace);
      upsertJob(workspace, { id: job.id, worktreeBefore: before });
      report("reviewing", "Creating review session...");
      const session = await client.createSession({ title: `Code Review ${job.id}`, ...REVIEW_SESSION });
      upsertJob(workspace, { id: job.id, opencodeSessionId: session.id });

      const native = usesNativeReview(target, focus);
      report("reviewing", native ? "Running OpenCode /review..." : "Running the focused review...");
      const response = native
        ? await client.sendCommand(session.id, "review", target.commandText, { ...REVIEW_PROMPT, model })
        : await client.sendPrompt(session.id, buildReviewPrompt(target, focus), { ...REVIEW_PROMPT, model });
      report("finalizing", "Processing review output...");
      await recordOutcome(workspace, job.id, { client, sessionId: session.id, response, before, request });
      const text = extractResponseText(response);

      let challenge = null;
      if (adversary) {
        report("challenging", "Running the adversarial review...");
        const second = await client.createSession({ title: `Adversarial Review ${job.id}`, ...REVIEW_SESSION });
        saveReview({ adversarial: { model: adversary.model ?? null, source: adversary.source, sessionId: second.id } });
        const answer = await client.sendPrompt(second.id, buildAdversarialPrompt(target, focus, text), { ...REVIEW_PROMPT, model: adversary.model });
        const used = formatModel(answer?.model) ?? adversary.model ?? null;
        challenge = { model: used, text: extractResponseText(answer) };
        saveReview({ adversarial: { model: used, source: adversary.source, sessionId: second.id } });
        const usage = await usageForSession(client, second.id).catch(() => null);
        upsertJob(workspace, { id: job.id, usage: addUsage(findJob(workspace, job.id)?.usage ?? null, usage) });
      }

      const result = { rendered: renderReview(text, target, { focus, adversarial: challenge }), summary: text.slice(0, 500) };
      if (key) {
        const finished = findJob(workspace, job.id);
        writeReviewCache(workspace, key, {
          jobId: job.id, model: finished?.model ?? null, agent: finished?.agent ?? null, usage: finished?.usage ?? null, ...result,
        });
      }
      return result;
    });
  } catch {
    // The failure is stored in the job and shown by the report below.
  }
  return printJobReport(workspace, job.id);
}
