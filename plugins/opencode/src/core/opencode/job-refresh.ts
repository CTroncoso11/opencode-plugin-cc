import { Effect } from "effect";
import type { BackgroundJob } from "../domain/progress.ts";
import { mergeBackgroundJobs } from "../../lib/progress-text.ts";
import { isBackgroundJob, type SessionJob } from "../../lib/progress.ts";
import { OpenCode } from "../services/OpenCode.ts";
import { StateStore } from "../services/StateStore.ts";
import { apiOf } from "./client.ts";
import { fetchBackgroundJobs } from "./progress.ts";

const savedBackgroundJobs = (value: unknown): BackgroundJob[] | null => (Array.isArray(value) ? value.filter(isBackgroundJob) : null);

/**
 * Refresh the background jobs of jobs that have an OpenCode session. The jobs
 * are updated in place; `persist` also saves the list on the job record.
 * Unreachable servers leave the jobs as they are.
 */
export const refreshBackgroundJobs = (workspace: string, jobs: SessionJob[], { persist = false }: { readonly persist?: boolean } = {}) =>
  Effect.gen(function* () {
    const withSession = jobs.filter((job) => typeof job.opencodeSessionId === "string" && job.opencodeSessionId);
    if (withSession.length === 0) return;
    const client = yield* Effect.option((yield* OpenCode).client(workspace, { start: false }));
    if (client._tag === "None") return;
    const api = apiOf(client.value);
    const store = yield* StateStore;
    yield* Effect.forEach(withSession, (job) =>
      Effect.gen(function* () {
        const fetched = yield* fetchBackgroundJobs(api, String(job.opencodeSessionId));
        if (!fetched) return;
        const backgroundJobs = mergeBackgroundJobs(savedBackgroundJobs(job.backgroundJobs), fetched);
        job.backgroundJobs = backgroundJobs;
        if (persist) yield* store.upsertJob(workspace, { id: job.id, backgroundJobs });
      }), { concurrency: "unbounded" });
  });
