import { Effect } from "effect";
import { jobDirectory, type InboxJobRef } from "../../lib/inbox-state.ts";
import { Inbox } from "../services/Inbox.ts";

/**
 * Re-read what the job's session waits on, for a job whose worker is gone.
 * Leaves the record as it is when the server cannot be reached.
 */
export const refreshInbox = (workspace: string, job: InboxJobRef | null | undefined) =>
  Effect.gen(function* () {
    const sessionId = job?.opencodeSessionId;
    if (!job || !sessionId) return;
    const inbox = yield* Inbox;
    const waiting = yield* inbox.pending(jobDirectory(workspace, job), sessionId);
    yield* inbox.save(workspace, job.id, waiting.items);
  }).pipe(Effect.ignore);
