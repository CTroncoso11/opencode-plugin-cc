import { EXIT, CompanionError, usageError } from "../lib/errors.mjs";
import { commandContext, requireJob } from "../lib/cli.mjs";
import { isActiveJob } from "../lib/job-control.mjs";
import { answerInboxItem, describeInboxItem, pickInboxItem } from "../lib/inbox.mjs";
import { readJobInbox, saveInbox } from "../lib/inbox-state.mjs";
import { upsertJob } from "../lib/state.mjs";

export const schema = {
  valueOptions: ["item"],
  booleanOptions: ["reject", "json"],
  listOptions: ["field"],
};

export async function run(argv) {
  const { options, positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const [ref, ...words] = positional;
  if (!ref) throw usageError("answer needs a job ID, then the answer text.");
  const text = words.join(" ").trim();
  const fields = options.field ?? [];
  if (!text && fields.length === 0 && !options.reject) {
    throw usageError("Give the answer text after the job ID, --field <key>=<value>, or --reject.");
  }

  const { job, workspace } = requireJob(ref, cwdWorkspace);
  if (!isActiveJob(job)) throw new CompanionError(`Job ${job.id} is ${job.status}; nothing waits for an answer.`);
  if (!job.opencodeSessionId) throw new CompanionError(`Job ${job.id} has no OpenCode session yet.`);

  const { client, items: pending } = await readJobInbox(workspace, job);
  if (pending.length === 0) {
    saveInbox(workspace, job.id, []);
    throw new CompanionError(`Job ${job.id} has no question or permission request waiting.`);
  }
  const item = pickInboxItem(pending, options.item);
  const reply = await answerInboxItem(client, job.opencodeSessionId, item, { text, fields, reject: !!options.reject });
  const remaining = pending.filter((other) => other.id !== item.id);
  saveInbox(workspace, job.id, remaining, { answered: [item.id] });
  if (reply.dismissed) upsertJob(workspace, { id: job.id, dismissedInput: { id: item.id, at: new Date().toISOString() } });

  if (options.json) {
    const { summary, ...details } = reply;
    console.log(JSON.stringify({ jobId: job.id, workspace, item: { id: item.id, kind: item.kind }, reply: details, summary, remaining }));
    return EXIT.OK;
  }
  const lines = [`Answered ${item.kind} ${item.id} of job ${job.id}: ${reply.summary}.`];
  if (reply.dismissed) {
    lines.push(
      "Dismissing a question ends OpenCode's current step, so the job stops and fails (\"Step interrupted\").",
      `To go on, continue the session with: followup ${job.id} "<message>"`,
    );
  } else if (remaining.length > 0) {
    lines.push("", "Still waiting:", ...remaining.flatMap((other) => describeInboxItem(other)));
  } else {
    lines.push(`OpenCode continues. Wait for the result with: wait-and-result ${job.id}`);
  }
  console.log(lines.join("\n"));
  return EXIT.OK;
}
