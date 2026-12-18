// Runs one task job to the end. Shared by foreground tasks and the detached worker.

import { connect, extractResponseText } from "./opencode-server.mjs";
import { snapshotWorktree } from "./git.mjs";
import { upsertJob } from "./state.mjs";
import { findJob } from "./job-control.mjs";
import { runTrackedJob, recordOutcome } from "./tracked-jobs.mjs";
import { createJobContext, listJobHooks, runJobHooks } from "./job-hooks.mjs";

/**
 * @param {string} workspace
 * @param {string} jobId
 * @param {{ taskText: string, agentName: string, isWrite: boolean, resumeSessionId: string|null, model: string|null, flags?: object, worktreeBefore?: string|null }} request
 *   `worktreeBefore` is the snapshot to count changed files from; without it the worktree is snapshotted now.
 */
export async function runTask(workspace, jobId, request) {
  return runTrackedJob(workspace, { id: jobId }, async ({ report, log }) => {
    report("starting", "Connecting to OpenCode server...");
    const directory = findJob(workspace, jobId)?.worktree?.path ?? workspace;
    const client = await connect({ cwd: directory });
    const before = request.worktreeBefore ?? await snapshotWorktree(directory);
    upsertJob(workspace, { id: jobId, worktreeBefore: before });

    let sessionId = request.resumeSessionId;
    if (sessionId) {
      report("starting", `Resuming OpenCode session ${sessionId}`);
    } else {
      const session = await client.createSession({ title: `Task ${jobId}`, readOnly: !request.isWrite });
      sessionId = session.id;
      report("starting", `Created OpenCode session ${sessionId}`);
    }
    upsertJob(workspace, { id: jobId, opencodeSessionId: sessionId });

    const ctx = createJobContext({ job: findJob(workspace, jobId), workspace, directory, client, sessionId, options: request, log });
    const sinceMs = request.resumeSessionId ? Date.now() : 0;
    const outcomeOf = (response) => ({ client, sessionId, response, before, request, directory, sinceMs });
    let afterRunStarted = false;
    try {
      await runJobHooks("onBeforePrompt", ctx).catch((error) => {
        if (error instanceof Error) error.beforePrompt = true;
        throw error;
      });
      report("investigating", "Sending task to OpenCode...");
      log(`Agent: ${request.agentName}, Model: ${request.model ?? "agent default"}, Write: ${request.isWrite}, Prompt: ${ctx.prompt.length} chars`);
      const response = await client.sendPrompt(sessionId, ctx.prompt, {
        ...ctx.promptOptions,
        agent: request.agentName,
        model: request.model ?? undefined,
        readOnly: !request.isWrite,
        files: ctx.files,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        onProgress: listJobHooks("onProgress").length > 0 ? (snapshot) => runJobHooks("onProgress", ctx, snapshot) : undefined,
      });

      report("finalizing", "Collecting results...");
      await recordOutcome(workspace, jobId, outcomeOf(response));
      const outcome = { ok: true, text: extractResponseText(response), response };
      afterRunStarted = true;
      await runJobHooks("onAfterRun", ctx, outcome);
      if (!outcome.ok) throw outcome.error ?? new Error("A job hook failed the run.");
      return { rendered: outcome.text, summary: outcome.text.slice(0, 500) };
    } catch (error) {
      if (!afterRunStarted) {
        await recordOutcome(workspace, jobId, outcomeOf(null)).catch(() => {});
        await runJobHooks("onAfterRun", ctx, { ok: false, error }).catch(() => {});
      }
      throw error;
    }
  });
}
