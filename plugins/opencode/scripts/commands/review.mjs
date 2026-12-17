import { readPrompt } from "../lib/args.mjs";
import { usageError } from "../lib/errors.mjs";
import { commandContext, connectChecked, printJobReport } from "../lib/cli.mjs";
import { routeModel } from "../lib/model-routing.mjs";
import { extractResponseText } from "../lib/opencode-server.mjs";
import { snapshotWorktree } from "../lib/git.mjs";
import { upsertJob } from "../lib/state.mjs";
import { createJobRecord, runTrackedJob, recordOutcome } from "../lib/tracked-jobs.mjs";
import { renderNativeReview } from "../lib/render.mjs";
import { dailyBudget } from "../lib/limits.mjs";

const REVIEW_SCOPES = new Set(["auto", "working-tree", "branch"]);

// Permissions for a review session. Plan denies edits. Shell and subagents
// stay available because OpenCode's /review command runs git and may call Explore.
const REVIEW_SESSION = { readOnly: true, allowShell: true, allowSubagent: true };
const REVIEW_PROMPT = { agent: "plan", allowShell: true, allowSubagent: true };

export const schema = {
  valueOptions: ["base", "scope", "model", "prompt-file"],
  booleanOptions: ["wait", "background"],
};

/**
 * The review target: an explicit base, the working tree, or the branch base.
 * @param {object} client
 * @param {Record<string, unknown>} options
 * @param {string} scope
 * @returns {Promise<{ label: string, commandText: string }>}
 */
async function reviewTarget(client, options, scope) {
  if (options.base) return { label: `branch diff against ${options.base}`, commandText: options.base };
  if (scope === "working-tree" || (scope === "auto" && (await client.vcsStatus()).length > 0)) {
    return { label: "working tree changes", commandText: "" };
  }
  const base = await client.vcsBase();
  if (!base?.name) {
    throw new Error("Unable to detect the repository review base. Pass --base <ref> or use --scope working-tree.");
  }
  return { label: `branch diff against ${base.name}`, commandText: base.name };
}

export async function run(argv) {
  const { options, positional, workspace } = await commandContext(argv, schema);

  if (readPrompt(options, positional)) {
    throw usageError("review runs OpenCode's built-in /review, which takes no custom instructions. For a review with your own instructions use /opencode:delegate --agent plan, or task --agent plan --prompt-file <file>.");
  }
  const scope = options.scope ?? "auto";
  if (!REVIEW_SCOPES.has(scope)) {
    throw usageError(`Unsupported review scope "${scope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`);
  }
  const { model, routing } = routeModel(options.model, workspace, "review");
  const client = await connectChecked(workspace, model);
  const request = { agentName: REVIEW_PROMPT.agent, model: model ?? null };
  const job = createJobRecord(workspace, "review", { base: options.base, agent: request.agentName, model: request.model, routing });

  try {
    await runTrackedJob(workspace, job, async ({ report, log }) => {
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

      let response;
      let target;
      try {
        target = await reviewTarget(client, options, scope);
        report("reviewing", "Running OpenCode /review...");
        log(`Built-in /review target: ${target.label}`);
        response = await client.sendCommand(session.id, "review", target.commandText, { ...REVIEW_PROMPT, model });
      } catch (error) {
        await recordOutcome(workspace, job.id, outcomeOf(null)).catch(() => {});
        throw error;
      }
      report("finalizing", "Processing review output...");
      await recordOutcome(workspace, job.id, outcomeOf(response));
      const text = extractResponseText(response);
      return { rendered: renderNativeReview(text, target), summary: text.slice(0, 500) };
    });
  } catch {
    // The failure is stored in the job and shown by the report below.
  }
  return printJobReport(workspace, job.id);
}
