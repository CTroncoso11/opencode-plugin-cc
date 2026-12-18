import { Console, Effect, Layer } from "effect";
import { readPrompt } from "../../lib/args.ts";
import { EXIT } from "../../lib/errors.ts";
import { findJob } from "../../lib/job-control.ts";
import { isRecord } from "../../lib/json.ts";
import { createChildJob, deriveTitle, parentMaxWait, taskRequest, withTaskOptions } from "../../lib/parallel.ts";
import {
  claimIn, enqueueIn, findItem, isRunnerAlive, newItem, queueFile, readQueue, reconcileQueue, updateItemIn, type QueueFile, type QueueItem,
} from "../../lib/queue.ts";
import { generateJobId } from "../../lib/state.ts";
import { startTaskWorker } from "../../lib/task-launch.ts";
import { TASK_SCHEMA } from "../../lib/task-options.ts";
import { createJobRecord } from "../../lib/tracked-jobs.ts";
import { QueueOptions, type QueueFlags } from "../domain/flags.ts";
import type { ParallelEntry } from "../domain/parallel.ts";
import { CommandFailedError, fromLegacy, NotFoundError, UsageError, type CompanionFailure } from "../errors.ts";
import { writeJsonAtomic } from "../fs.ts";
import { extendedCommandInput, legacy, legacyPromise, loadPacks } from "../legacy.ts";
import { runJobs } from "../job-wait.ts";
import { checkModels, isCancelled, launchParent, saveEntries, settleChild } from "../parallel.ts";
import { AuditLogLive } from "../services/AuditLog.ts";
import { FileLock, FileLockLive } from "../services/FileLock.ts";
import { JobHealerLive } from "../services/JobHealer.ts";
import { ProcessLive } from "../services/Process.ts";
import { StateStoreWithLock } from "../services/StateStore.ts";
import { WorktreeLive } from "../services/Worktree.ts";
import { trackedJob } from "../task-runner.ts";
import { nowIso } from "../time.ts";

const ACTIONS: ReadonlyArray<string> = ["add", "list", "remove", "clear", "run"];

/**
 * Read, change and write the queue file under its lock; the lock is dropped
 * on interruption too. A failed change writes nothing.
 */
const changeQueue = <A, E>(workspace: string, change: (queue: QueueFile, now: string) => Effect.Effect<A, E>): Effect.Effect<A, E | CompanionFailure, FileLock> =>
  Effect.scoped(Effect.gen(function* () {
    const file = queueFile(workspace);
    yield* (yield* FileLock).lock(`${file}.lock`);
    const now = yield* nowIso;
    const queue = readQueue(workspace);
    const result = yield* change(queue, now);
    yield* Effect.uninterruptible(writeJsonAtomic(file, queue));
    return result;
  }));

const modifyQueue = <A>(workspace: string, change: (queue: QueueFile, now: string) => A): Effect.Effect<A, CompanionFailure, FileLock> =>
  changeQueue(workspace, (queue, now) => Effect.try({ try: () => change(queue, now), catch: fromLegacy }));

const reconciled = (workspace: string) =>
  modifyQueue(workspace, (queue, now) => {
    reconcileQueue(workspace, queue, now);
    return queue;
  });

/** The runner's title after it took `count` tasks. */
const queueTitle = (count: number): string => (count > 0 ? `Queue run of ${count} task(s)` : "Queue run");

const add = (workspace: string, options: QueueFlags, raw: Readonly<Record<string, unknown>>, words: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const taskText = yield* legacy(() => readPrompt(raw, words));
    if (!taskText) return yield* new UsageError({ message: "No task text. Pass the prompt with --prompt-file <path> or as text after add." });
    const request = yield* legacy(() => taskRequest(workspace, raw, taskText));
    yield* checkModels(workspace, [request.model]);
    const title = options.title ?? deriveTitle(taskText, "Queued task");
    const { item, position } = yield* modifyQueue(workspace, (queue, now) => enqueueIn(queue, newItem(title, request, now)));
    yield* Console.log(`Queued ${item.id} (position ${position}): ${title}`);
    yield* Console.log(`Run the queue with: queue run --cwd "${workspace}"`);
    return EXIT.OK;
  });

const remove = (workspace: string, ref: string | undefined) =>
  Effect.gen(function* () {
    if (!ref) return yield* new UsageError({ message: "Name the queue item to remove." });
    const removed = yield* changeQueue(workspace, (queue): Effect.Effect<QueueItem, NotFoundError | UsageError> => {
      const item = findItem(queue, ref);
      if (!item) return Effect.fail(new NotFoundError({ message: `No queue item matches "${ref}".` }));
      if (item.status !== "queued") return Effect.fail(new UsageError({ message: `Item ${item.id} is ${item.status}; only queued items can be removed.` }));
      queue.items = queue.items.filter((i) => i !== item);
      return Effect.succeed(item);
    });
    yield* Console.log(`Removed ${removed.id}: ${removed.title}`);
    return EXIT.OK;
  });

const clear = (workspace: string, all: boolean) =>
  Effect.gen(function* () {
    const count = yield* modifyQueue(workspace, (queue, now) => {
      reconcileQueue(workspace, queue, now);
      const before = queue.items.length;
      queue.items = queue.items.filter((i) => i.status === "running" || (!all && i.status === "queued"));
      return before - queue.items.length;
    });
    yield* Console.log(`Removed ${count} item(s) from the queue${all ? "" : " (finished items only; --all also removes queued items)"}.`);
    return EXIT.OK;
  });

const list = (workspace: string, json: boolean) =>
  Effect.gen(function* () {
    const queue = yield* reconciled(workspace);
    const runner = isRunnerAlive(workspace, queue.runner) ? queue.runner : null;
    const items = queue.items.map(({ id, title, status, jobId, addedAt, startedAt, finishedAt }) => ({
      id, title, status, jobId, addedAt, startedAt, finishedAt,
    }));
    if (json) {
      yield* Console.log(JSON.stringify({ workspaceRoot: workspace, runner, items }));
      return EXIT.OK;
    }
    if (items.length === 0) {
      yield* Console.log("The OpenCode queue is empty.");
      return EXIT.OK;
    }
    yield* Console.log([
      "## OpenCode queue", "", `Runner: ${runner ?? "not running"}`, "", "| # | Item | Status | Title | Job |", "| --- | --- | --- | --- | --- |",
      ...items.map((item, index) => `| ${index + 1} | ${item.id} | ${item.status} | ${item.title.replace(/\|/g, "\\|")} | ${item.jobId ?? "-"} |`),
    ].join("\n"));
    return EXIT.OK;
  });

type Claim =
  | { readonly kind: "busy"; readonly runner: string | null }
  | { readonly kind: "empty" }
  | { readonly kind: "started"; readonly runner: string; readonly waiting: number };

const start = (workspace: string, options: QueueFlags, raw: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* () {
    const maxWait = yield* legacy(() => parentMaxWait(raw));
    const claim = yield* modifyQueue(workspace, (queue, now): Claim => {
      reconcileQueue(workspace, queue, now);
      if (isRunnerAlive(workspace, queue.runner)) return { kind: "busy", runner: queue.runner };
      const waiting = queue.items.filter((i) => i.status === "queued").length;
      if (waiting === 0) return { kind: "empty" };
      const runner = createJobRecord(workspace, "queue", {
        id: generateJobId("queue"),
        title: queueTitle(0),
        request: { stopOnFailure: !!options["stop-on-failure"] },
        parallel: { kind: "queue", base: null, children: [] },
        filesChanged: { files: [], stat: null },
      });
      queue.runner = runner.id;
      return { kind: "started", runner: runner.id, waiting };
    });
    if (claim.kind === "busy") {
      yield* Console.log(`The queue runner ${claim.runner ?? ""} is already running; it also takes tasks added later.`);
      return EXIT.OK;
    }
    if (claim.kind === "empty") {
      yield* Console.log("Nothing is queued.");
      return EXIT.OK;
    }
    return yield* launchParent(workspace, claim.runner, {
      command: "queue",
      background: !options.wait,
      maxWait,
      started: [`OpenCode queue runner started${options.wait ? "" : " in background"}: ${claim.runner} (${claim.waiting} task(s) queued)`],
    });
  });

/** The runner job: take queued items one after another until none is left, the runner is cancelled, or a failure stops it. */
const runQueue = (workspace: string, runnerId: string) =>
  Effect.gen(function* () {
    const runner = findJob(workspace, runnerId);
    if (!runner || runner.type !== "queue") return yield* new UsageError({ message: `No queue runner ${runnerId} in ${workspace}.` });
    const request = runner["request"];
    const stopOnFailure = isRecord(request) && request["stopOnFailure"] === true;
    const cancelled = isCancelled(workspace, runnerId);
    // Released before the job records its end too, so a caller that waits for
    // the job never sees the queue still held by a finished runner.
    const releaseRunner = modifyQueue(workspace, (queue) => {
      if (queue.runner === runnerId) queue.runner = null;
    }).pipe(Effect.ignore);
    yield* trackedJob(workspace, runnerId, ({ report, log }) =>
      Effect.gen(function* () {
        const entries: ParallelEntry[] = [];
        let failed = 0;
        while (!(yield* cancelled)) {
          const claimed = yield* modifyQueue(workspace, (queue, now) =>
            claimIn(queue, runnerId, (item) => createChildJob(workspace, runnerId, { label: item.title, title: item.title, request: item.request }, entries.length + 1), now));
          if (!claimed) break;
          const { item, job: entry } = claimed;
          entries.push(entry);
          yield* saveEntries(workspace, runnerId, entries, { title: queueTitle(entries.length) });
          yield* legacy(() => report("running", `Running ${item.id} as ${entry.jobId}`));
          yield* runJobs(workspace, [entry.jobId], {
            start: (id) => legacyPromise(() => startTaskWorker(workspace, id)), concurrency: 1, shouldStop: cancelled,
          });
          const job = yield* settleChild(workspace, runnerId, entries, entries.length - 1);
          const status = job?.status ?? "missing";
          const finishedAt = job?.completedAt ?? (yield* nowIso);
          yield* modifyQueue(workspace, (queue) => updateItemIn(queue, item.id, { jobId: job?.id ?? entry.jobId, status, finishedAt }));
          yield* legacy(() => log(`${item.id} ${status}`));
          if (status !== "completed") {
            failed += 1;
            if (stopOnFailure) break;
          }
        }
        if (yield* cancelled) return yield* new CommandFailedError({ message: "Cancelled by user" });
        const text = `Ran ${entries.length} queued task(s): ${entries.length - failed} completed, ${failed} did not.`;
        if (failed > 0) return yield* new CommandFailedError({ message: text });
        return { rendered: text, summary: text };
      }).pipe(Effect.ensuring(releaseRunner))).pipe(
      Effect.catchCause(() => Effect.void),
      Effect.ensuring(releaseRunner),
    );
    return findJob(workspace, runnerId)?.status === "completed" ? EXIT.OK : EXIT.FAILED;
  });

export const queue = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, raw, positional, workspace } = yield* extendedCommandInput(argv, QueueOptions, withTaskOptions(TASK_SCHEMA, QueueOptions, 1), "queue");
    if (options["job-id"]) return yield* runQueue(workspace, options["job-id"]);
    const [action = "list", ...rest] = positional;
    if (!ACTIONS.includes(action)) return yield* new UsageError({ message: `Unknown queue action "${action}". Use ${ACTIONS.join(", ")}.` });
    if (action === "add") return yield* add(workspace, options, raw, rest);
    if (action === "remove") return yield* remove(workspace, rest[0]);
    if (action === "clear") return yield* clear(workspace, !!options.all);
    if (action === "run") return yield* start(workspace, options, raw);
    return yield* list(workspace, !!options.json);
  });

export const layer = Layer.mergeAll(AuditLogLive, FileLockLive, JobHealerLive, ProcessLive, StateStoreWithLock, WorktreeLive);
