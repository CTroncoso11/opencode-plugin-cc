// Relays OpenCode questions and permission requests of detached task runs:
// the job shows status "waiting-input" with its inbox until `answer` replies.

import { extendOptions } from "../args.mjs";
import { commandName } from "../cli.mjs";
import { registerJobHook } from "../job-hooks.mjs";
import { findJob } from "../job-control.mjs";
import { readPendingInput } from "../inbox.mjs";
import { saveInbox } from "../inbox-state.mjs";

extendOptions("task", { booleanOptions: ["no-questions", "unattended"] });

/**
 * Only a detached worker can wait for an answer; a foreground run would
 * block its caller, so it keeps failing fast on a permission request.
 * `--unattended` keeps that for a background run nobody will answer.
 * @param {import("../job-hooks.mjs").JobContext} ctx
 */
function relays(ctx) {
  if (ctx.options.flags?.unattended) return false;
  return commandName() === "task-worker" || ctx.options.flags?.background === true;
}

registerJobHook({
  id: "interactive",
  onBeforePrompt(ctx) {
    if (!relays(ctx)) return;
    ctx.promptOptions.relayInput = true;
    if (!ctx.options.flags?.["no-questions"]) ctx.promptOptions.allowQuestion = true;
  },
  async onProgress(ctx) {
    if (!ctx.promptOptions.relayInput) return;
    const items = await readPendingInput(ctx.client, ctx.sessionId).catch(() => null);
    if (items) saveInbox(ctx.workspace, ctx.job.id, items);
  },
  onAfterRun(ctx) {
    if (ctx.promptOptions.relayInput && (findJob(ctx.workspace, ctx.job.id)?.inbox?.length ?? 0) > 0) ctx.update({ inbox: [] });
  },
});
