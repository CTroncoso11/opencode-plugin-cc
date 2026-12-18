import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { describeInboxItem, pickInboxItem, planReply } from "../../lib/inbox.ts";
import { jobDirectory } from "../../lib/inbox-state.ts";
import { isActiveJob } from "../../lib/jobs.ts";
import { commandInput } from "../cli.ts";
import { AnswerOptions } from "../domain/flags.ts";
import { CommandFailedError, UsageError } from "../errors.ts";
import { requireJob } from "../job-lookup.ts";
import { legacy, loadPacks } from "../legacy.ts";
import { Inbox, InboxWithDeps } from "../services/Inbox.ts";
import { StateStore } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import { nowIso } from "../time.ts";

/** Reply to a question or permission request a job's OpenCode session waits on. */
export const answer = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, positional, workspace: cwdWorkspace } = yield* commandInput(argv, AnswerOptions);
    const [ref, ...words] = positional;
    if (!ref) return yield* new UsageError({ message: "answer needs a job ID, then the answer text." });
    const text = words.join(" ").trim();
    const fields = options.field ?? [];
    const reject = options.reject === true;
    if (!text && fields.length === 0 && !reject) {
      return yield* new UsageError({ message: "Give the answer text after the job ID, --field <key>=<value>, or --reject." });
    }

    const { job, workspace } = yield* requireJob(ref, cwdWorkspace);
    if (!isActiveJob(job)) {
      return yield* new CommandFailedError({ message: `Job ${job.id} is ${String(job.status)}; nothing waits for an answer.` });
    }
    const sessionId = job.opencodeSessionId;
    if (!sessionId) return yield* new CommandFailedError({ message: `Job ${job.id} has no OpenCode session yet.` });

    const inbox = yield* Inbox;
    const pending = yield* inbox.pending(jobDirectory(workspace, job), sessionId);
    if (pending.items.length === 0) {
      yield* inbox.save(workspace, job.id, []);
      return yield* new CommandFailedError({ message: `Job ${job.id} has no question or permission request waiting.` });
    }
    const item = yield* legacy(() => pickInboxItem(pending.items, options.item));
    const reply = yield* legacy(() => planReply(item, { text, fields, reject }));
    yield* pending.send(item.id, reply);
    const remaining = pending.items.filter((other) => other.id !== item.id);
    yield* inbox.save(workspace, job.id, remaining, [item.id]);
    const dismissed = "dismissed" in reply;
    if (dismissed) {
      yield* (yield* StateStore).upsertJob(workspace, { id: job.id, dismissedInput: { id: item.id, at: yield* nowIso } });
    }

    if (options.json) {
      const { summary, ...details } = reply;
      yield* Console.log(JSON.stringify({ jobId: job.id, workspace, item: { id: item.id, kind: item.kind }, reply: details, summary, remaining }));
      return EXIT.OK;
    }
    const lines = [`Answered ${item.kind} ${item.id} of job ${job.id}: ${reply.summary}.`];
    if (dismissed) {
      lines.push(
        "Dismissing a question ends OpenCode's current step. The model can go on or ask again, or the job fails (\"Step interrupted\").",
        `See which with: wait-and-result ${job.id}`,
        `If the job failed, continue the session with: followup ${job.id} "<message>"`,
      );
    } else if (remaining.length > 0) {
      lines.push("", "Still waiting:", ...remaining.flatMap((other) => describeInboxItem(other)));
    } else {
      lines.push(`OpenCode continues. Wait for the result with: wait-and-result ${job.id}`);
    }
    yield* Console.log(lines.join("\n"));
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(InboxWithDeps, WorkspaceOnGit);
