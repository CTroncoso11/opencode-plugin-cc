// Runs one task job to the end. Shared by foreground tasks and the detached worker.

import { connect, extractResponseText } from "./opencode-server.mjs";
import { snapshotWorktree } from "./git.mjs";
import { upsertJob } from "./state.mjs";
import { runTrackedJob, recordOutcome } from "./tracked-jobs.mjs";

/**
 * @param {string} workspace
 * @param {string} jobId
 * @param {{ taskText: string, agentName: string, isWrite: boolean, resumeSessionId: string|null, model: string|null }} request
 */
export async function runTask(workspace, jobId, request) {
  return runTrackedJob(workspace, { id: jobId }, async ({ report, log }) => {
    report("starting", "Connecting to OpenCode server...");
    const client = await connect({ cwd: workspace });
    const before = await snapshotWorktree(workspace);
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

    report("investigating", "Sending task to OpenCode...");
    log(`Agent: ${request.agentName}, Model: ${request.model ?? "agent default"}, Write: ${request.isWrite}, Prompt: ${request.taskText.length} chars`);
    const response = await client.sendPrompt(sessionId, request.taskText, {
      agent: request.agentName,
      model: request.model ?? undefined,
      readOnly: !request.isWrite,
    });

    report("finalizing", "Collecting results...");
    await recordOutcome(workspace, jobId, { client, sessionId, response, before, request });
    const text = extractResponseText(response);
    return { rendered: text, summary: text.slice(0, 500) };
  });
}
