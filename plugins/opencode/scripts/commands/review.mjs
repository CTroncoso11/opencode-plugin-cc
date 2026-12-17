import { readPrompt } from "../lib/args.mjs";
import { usageError } from "../lib/errors.mjs";
import { commandContext, connectChecked, printJobReport } from "../lib/cli.mjs";
import { configuredModel } from "../lib/config.mjs";
import { extractResponseText } from "../lib/opencode-server.mjs";
import { snapshotWorktree } from "../lib/git.mjs";
import { upsertJob } from "../lib/state.mjs";
import { createJobRecord, runTrackedJob, recordOutcome } from "../lib/tracked-jobs.mjs";
import { renderNativeReview } from "../lib/render.mjs";

const REVIEW_SCOPES = new Set(["auto", "working-tree", "branch"]);

// Permissions for a review session. Plan denies edits. Shell and subagents
// stay available because OpenCode's /review command runs git and may call Explore.
const REVIEW_SESSION = { readOnly: true, allowShell: true, allowSubagent: true };
const REVIEW_PROMPT = { agent: "plan", allowShell: true, allowSubagent: true };

export const schema = {
  valueOptions: ["base", "scope", "model", "prompt-file"],
  booleanOptions: ["wait", "background"],
};

export async function run(argv) {
  const { options, positional, workspace } = await commandContext(argv, schema);

  if (readPrompt(options, positional)) {
    throw usageError("review runs OpenCode's built-in /review, which takes no custom instructions. For a review with your own instructions use /opencode:delegate --agent plan, or task --agent plan --prompt-file <file>.");
  }
  const scope = options.scope ?? "auto";
  if (!REVIEW_SCOPES.has(scope)) {
    throw usageError(`Unsupported review scope "${scope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`);
  }
  const { model } = configuredModel(options.model, { workspace, command: "review" });
  const client = await connectChecked(workspace, model);
  const request = { agentName: REVIEW_PROMPT.agent, model: model ?? null };
  const job = createJobRecord(workspace, "review", { base: options.base, agent: request.agentName, model: request.model, title: options.title ?? null, notify: options.notify === true });

  try {
    await runTrackedJob(workspace, job, async ({ report, log }) => {
      const before = await snapshotWorktree(workspace);
      upsertJob(workspace, { id: job.id, worktreeBefore: before });
      report("reviewing", "Creating review session...");
      const session = await client.createSession({ title: `Code Review ${job.id}`, ...REVIEW_SESSION });
      upsertJob(workspace, { id: job.id, opencodeSessionId: session.id });

      let target;
      if (options.base) {
        target = { label: `branch diff against ${options.base}`, commandText: options.base };
      } else if (scope === "working-tree" || (scope === "auto" && (await client.vcsStatus()).length > 0)) {
        target = { label: "working tree changes", commandText: "" };
      } else {
        const base = await client.vcsBase();
        if (!base?.name) {
          throw new Error("Unable to detect the repository review base. Pass --base <ref> or use --scope working-tree.");
        }
        target = { label: `branch diff against ${base.name}`, commandText: base.name };
      }
      report("reviewing", "Running OpenCode /review...");
      log(`Built-in /review target: ${target.label}`);

      const response = await client.sendCommand(session.id, "review", target.commandText, { ...REVIEW_PROMPT, model });
      report("finalizing", "Processing review output...");
      await recordOutcome(workspace, job.id, { client, sessionId: session.id, response, before, request });
      const text = extractResponseText(response);
      return { rendered: renderNativeReview(text, target), summary: text.slice(0, 500) };
    });
  } catch {
    // The failure is stored in the job and shown by the report below.
  }
  return printJobReport(workspace, job.id);
}
