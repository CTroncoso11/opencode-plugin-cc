import { EXIT, CompanionError, usageError } from "../lib/errors.mjs";
import { commandContext, requireJob } from "../lib/cli.mjs";
import { connect } from "../lib/opencode-server.mjs";
import { isActiveJob } from "../lib/job-control.mjs";
import { answerInboxItem, describeInboxItem, pickInboxItem, readPendingInput } from "../lib/inbox.mjs";
import { saveInbox } from "../lib/inbox-state.mjs";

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

  const client = await connect({ start: false, cwd: job.worktree?.path ?? workspace });
  const pending = await readPendingInput(client, job.opencodeSessionId);
  if (pending.length === 0) {
    saveInbox(workspace, job.id, []);
    throw new CompanionError(`Job ${job.id} has no question or permission request waiting.`);
  }
  const item = pickInboxItem(pending, options.item);
  const reply = await answerInboxItem(client, job.opencodeSessionId, item, { text, fields, reject: !!options.reject });
  const remaining = pending.filter((other) => other.id !== item.id);
  saveInbox(workspace, job.id, remaining);

  if (options.json) {
    const { summary, ...details } = reply;
    console.log(JSON.stringify({ jobId: job.id, workspace, item: { id: item.id, kind: item.kind }, reply: details, summary, remaining }));
    return EXIT.OK;
  }
  const lines = [`Answered ${item.kind} ${item.id} of job ${job.id}: ${reply.summary}.`];
  if (remaining.length > 0) {
    lines.push("", "Still waiting:", ...remaining.flatMap((other) => describeInboxItem(other)));
  } else {
    lines.push(`OpenCode continues. Wait for the result with: wait-and-result ${job.id}`);
  }
  console.log(lines.join("\n"));
  return EXIT.OK;
}
