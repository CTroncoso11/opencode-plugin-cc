// Relays OpenCode questions and permission requests of detached task runs:
// the job shows status "waiting-input" with its inbox until `answer` replies.

import { extendOptions } from "../args.ts";
import { commandName } from "../command-name.ts";
import { saveInbox } from "../inbox-state.ts";
import { findJob } from "../job-control.ts";
import { registerJobHook, type JobContext } from "../job-hooks.ts";
import { readPendingInput, WAITING_STATUS } from "../inbox.ts";
import { announceWaiting } from "../tracked-jobs.ts";

extendOptions("task", { booleanOptions: ["no-questions", "unattended"] });

/**
 * Only a detached worker can wait for an answer; a foreground run would
 * block its caller, so it keeps failing fast on a permission request.
 * `--unattended` keeps that for a background run nobody will answer.
 */
function relays(ctx: JobContext): boolean {
  const flags = ctx.options.flags;
  if (flags?.["unattended"]) return false;
  return commandName() === "task-worker" || flags?.["background"] === true;
}

registerJobHook({
  id: "interactive",
  onBeforePrompt(ctx) {
    if (!relays(ctx)) return;
    const allowQuestion = ctx.options.flags?.["no-questions"] ? {} : { allowQuestion: true };
    ctx.promptOptions = { ...ctx.promptOptions, relayInput: true, ...allowQuestion };
  },
  async onProgress(ctx) {
    if (!ctx.promptOptions.relayInput) return;
    const items = await readPendingInput(ctx.client, ctx.sessionId).catch(() => null);
    if (!items) return;
    const waitedBefore = findJob(ctx.workspace, ctx.job.id)?.status === WAITING_STATUS;
    saveInbox(ctx.workspace, ctx.job.id, items);
    if (!waitedBefore && findJob(ctx.workspace, ctx.job.id)?.status === WAITING_STATUS) void announceWaiting(ctx.workspace, ctx.job.id);
  },
  onAfterRun(ctx) {
    if (!ctx.promptOptions.relayInput) return;
    const inbox = findJob(ctx.workspace, ctx.job.id)?.["inbox"];
    if (Array.isArray(inbox) && inbox.length > 0) ctx.update({ inbox: [] });
  },
});
