// `costs batch`: non-agentic jobs (a review of a diff, a summary of files)
// through a provider's batch API. About half the price; the answer comes
// later (up to a day). Not available without the provider's batch API, its
// API key in the environment, and `batch.enabled`.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Clock, Console, Effect, Layer } from "effect";
import { formatUSD } from "../../lib/cost.ts";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { assertNoSecrets } from "../../lib/secret-scan.ts";
import { commandInput } from "../cli.ts";
import {
  BATCH_KINDS, BATCH_PRICE_FACTOR, batchProviderOf, batchUnavailable, createdId, FINAL_STATUSES, parseResults, parseState, resultsCall, reviewPrompt,
  statusCall, submitCalls, summaryPrompt,
  type BatchKind, type BatchProvider, type BatchRecord, type BatchRequest,
} from "../domain/batch.ts";
import { isOk, type HttpRequest } from "../domain/http.ts";
import type { Env } from "../domain/provider.ts";
import { CommandFailedError, fromLegacy, NotFoundError, UsageError, type CompanionFailure } from "../errors.ts";
import { BatchStore, BatchStoreLive } from "../services/CostStore.ts";
import { Http, HttpLive } from "../services/Http.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { TokenEstimator, TokenEstimatorWithServer } from "../services/TokenEstimator.ts";
import { Workspace, WorkspaceOnGit } from "../services/Workspace.ts";
import { checkDiff, readDiff } from "./diff.ts";
import { BatchOptions, type BatchFlags } from "./options.ts";

const SNIPPET_CHARS = 200;
const unavailable = (reason: string) => new CommandFailedError({ message: `Batch is not available: ${reason}` });

/** One provider call; a failed call or a status outside 2xx fails with what the provider said. */
const call = (provider: BatchProvider, request: HttpRequest) =>
  Effect.gen(function* () {
    const response = yield* (yield* Http).send(request).pipe(Effect.mapError((error) => new CommandFailedError({ message: error.message, cause: error })));
    if (!isOk(response)) {
      return yield* new CommandFailedError({ message: `${provider} answered ${response.status}: ${response.text.slice(0, SNIPPET_CHARS).replace(/\s+/g, " ")}` });
    }
    return response.text;
  });

const insideWorkspace = (workspace: string, target: string): boolean => {
  const relative = path.relative(workspace, target);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

/** A file of the workspace as text: a batch sends it to a provider, so nothing outside the workspace is read. */
/** The real path, so a symlink in the workspace cannot point the batch at a file outside it. */
const realOrSelf = (file: string): string => (fs.existsSync(file) ? fs.realpathSync(file) : file);

const readText = (workspace: string, file: string) =>
  Effect.try({
    try: () => {
      const target = realOrSelf(path.resolve(workspace, file));
      if (!insideWorkspace(realOrSelf(workspace), target)) return undefined;
      return fs.readFileSync(target, "utf8").replace(/^\uFEFF/, "");
    },
    catch: () => new UsageError({ message: `Cannot read ${file}.` }),
  }).pipe(Effect.flatMap((text) =>
    text === undefined ? Effect.fail(new UsageError({ message: `${file} is outside the workspace; a batch sends file contents to the provider, so it reads only workspace files.` })) : Effect.succeed(text)));

const kindOf = (flags: BatchFlags): Effect.Effect<BatchKind, UsageError> => {
  const kind = BATCH_KINDS.find((known) => known === flags.kind);
  return kind ? Effect.succeed(kind) : Effect.fail(new UsageError({ message: `--kind is ${BATCH_KINDS.join(" or ")}${flags.kind ? `, not "${flags.kind}"` : ""}.` }));
};

/** The requests of a batch: one review per diff, one summary per file. */
const requestsOf = (kind: BatchKind, flags: BatchFlags, workspace: string) =>
  Effect.gen(function* () {
    const requests: BatchRequest[] = [];
    if (kind === "review") {
      const named = flags["diff-file"] ?? [];
      const diffs = named.length > 0
        ? yield* Effect.forEach(named, (file) => Effect.map(readText(workspace, file), (text) => [file, text] as const))
        : [[flags.base ? `changes since ${flags.base}` : "working tree changes", yield* readDiff(workspace, flags.base)] as const];
      for (const [index, [title, diff]] of diffs.entries()) {
        requests.push({ customId: `review-${index + 1}`, title, prompt: reviewPrompt(yield* checkDiff(diff, title), flags.focus) });
      }
      return requests;
    }
    const sources = [
      ...(yield* Effect.forEach(flags.file ?? [], (file) => Effect.map(readText(workspace, file), (text) => [file, text] as const))),
      ...(flags["prompt-file"] ? [[flags["prompt-file"], yield* readText(workspace, flags["prompt-file"])] as const] : []),
    ];
    for (const [index, [title, content]] of sources.entries()) requests.push({ customId: `summary-${index + 1}`, title, prompt: summaryPrompt(title, content) });
    return requests;
  });

const checkSecrets = (requests: ReadonlyArray<BatchRequest>) =>
  Effect.try({
    try: () => { for (const { prompt, title } of requests) assertNoSecrets(prompt, { what: title }); },
    catch: fromLegacy,
  });

const submit = (flags: BatchFlags, workspace: string, env: Env) =>
  Effect.gen(function* () {
    const kind = yield* kindOf(flags);
    const settings = yield* Settings;
    const config = yield* settings.get(workspace);
    const { model } = yield* settings.model(flags.model, { workspace, command: "review" });
    if (!model) return yield* new UsageError({ message: "Batch needs a model: pass --model <provider/model>." });
    const reason = batchUnavailable(model, config.batch.enabled === true, env);
    const provider = batchProviderOf(model);
    if (reason || !provider) return yield* unavailable(reason ?? "this model has no batch API.");

    const requests = yield* requestsOf(kind, flags, workspace);
    if (requests.length === 0) return yield* new UsageError({ message: kind === "review" ? "Nothing to review." : "Nothing to summarize: pass --file <path> (repeatable) or --prompt-file <path>." });
    const max = config.batch.maxTasks ?? 10;
    if (requests.length > max) return yield* new UsageError({ message: `A batch holds at most ${max} jobs (batch.maxTasks); got ${requests.length}.` });
    yield* checkSecrets(requests);

    const estimator = yield* TokenEstimator;
    const estimates = yield* Effect.forEach(requests, ({ prompt }) => estimator.estimate({ directory: workspace, prompt, model }));
    const standardUSD = estimates.some(({ costUSD }) => costUSD === null) ? null : estimates.reduce((sum, { costUSD }) => sum + (costUSD ?? 0), 0);

    const calls = submitCalls({ provider, model, requests }, env);
    const fileId = calls.upload ? yield* call(provider, calls.upload).pipe(Effect.flatMap((text) => idOf(text, "file"))) : "";
    const providerBatchId = yield* call(provider, calls.create(fileId)).pipe(
      Effect.flatMap((text) => idOf(text, "batch")),
      Effect.mapError((error) => fileId ? new CommandFailedError({ message: `${error.message} The uploaded file ${fileId} stays on ${provider}; delete it there if you do not retry.` }) : error),
    );

    const record: BatchRecord = {
      id: `batch-${crypto.randomUUID().slice(0, 8)}`, provider, providerBatchId, model, kind, workspace,
      createdAt: new Date(yield* Clock.currentTimeMillis).toISOString(), status: "submitted",
      items: requests.map(({ customId, title }) => ({ customId, title })),
      estimatedCostUSD: standardUSD === null ? null : standardUSD * BATCH_PRICE_FACTOR,
    };
    yield* (yield* BatchStore).update(({ batches }) => ({ batches: [...batches, record] }));
    return { record, standardUSD };
  });

const idOf = (text: string, what: string) =>
  Effect.fromOption(createdId(text)).pipe(Effect.mapError(() => new CommandFailedError({ message: `The provider's answer has no ${what} id.` })));

const refresh = (record: BatchRecord, env: Env) =>
  Effect.gen(function* () {
    if (FINAL_STATUSES.includes(record.status)) return record;
    const state = parseState(record.provider, yield* call(record.provider, statusCall(record, env)));
    if (state._tag === "None") return record;
    const next: BatchRecord = { ...record, status: state.value.status, ...(state.value.outputFileId ? { outputFileId: state.value.outputFileId } : {}) };
    yield* (yield* BatchStore).update(({ batches }) => ({ batches: batches.map((stored) => (stored.id === next.id ? next : stored)) }));
    return next;
  });

/** The stored batches of this workspace, or of every workspace with `all`. */
const storedBatches = (workspace: string, all: boolean) =>
  Effect.gen(function* () {
    const { batches } = yield* (yield* BatchStore).read;
    return all ? batches : batches.filter((batch) => batch.workspace === workspace);
  });

const findBatch = (ref: string | undefined, workspace: string, all: boolean) =>
  Effect.gen(function* () {
    if (!ref) return yield* new UsageError({ message: "Pass the batch id (costs batch list shows them)." });
    const batches = yield* storedBatches(workspace, all);
    const matches = batches.filter((batch) => batch.id === ref || batch.id.startsWith(ref));
    const found = matches.find((batch) => batch.id === ref) ?? (matches.length === 1 ? matches[0] : undefined);
    if (!found) return yield* new NotFoundError({ message: matches.length > 1 ? `"${ref}" matches ${matches.length} batches; use more of the id.` : `No batch "${ref}".` });
    return found;
  });

interface Listed {
  readonly batch: BatchRecord;
  /** Why the provider's state could not be read; the stored state is shown instead. */
  readonly refreshError?: string;
}

const describe = ({ batch, refreshError }: Listed): string =>
  `- **${batch.id}**: ${batch.status}, ${batch.kind} x${batch.items.length} on ${batch.model}${batch.estimatedCostUSD == null ? "" : `, about ${formatUSD(batch.estimatedCostUSD)}`} (${batch.createdAt.slice(0, 16).replace("T", " ")})`
  + (refreshError ? ` (could not refresh: ${refreshError})` : "");

const list = (ref: string | undefined, env: Env, flags: { readonly json: boolean; readonly all: boolean; readonly workspace: string }) =>
  Effect.gen(function* () {
    const stored = ref ? [yield* findBatch(ref, flags.workspace, flags.all)] : yield* storedBatches(flags.workspace, flags.all);
    const listed = yield* Effect.forEach(stored, (batch): Effect.Effect<Listed, never, BatchStore | Http> => refresh(batch, env).pipe(
      Effect.map((fresh): Listed => ({ batch: fresh })),
      Effect.catch((error) => Effect.succeed<Listed>({ batch, refreshError: error.message })),
    ));
    const json = JSON.stringify(listed.map(({ batch, refreshError }) => ({ ...batch, ...(refreshError ? { refreshError } : {}) })), null, 2);
    yield* Console.log(flags.json ? json : listed.length > 0 ? ["## Batches", "", ...listed.map(describe)].join("\n") : "No batches yet. Start one: costs batch submit --kind review --model <provider/model>");
    return EXIT.OK;
  });

const results = (ref: string | undefined, env: Env, flags: { readonly json: boolean; readonly all: boolean; readonly workspace: string }) =>
  Effect.gen(function* () {
    const batch = yield* refresh(yield* findBatch(ref, flags.workspace, flags.all), env);
    if (batch.status === "submitted") {
      yield* Console.log(`Batch ${batch.id} is not finished. The provider answers within a day; check again later: costs batch results ${batch.id}`);
      return EXIT.RUNNING;
    }
    const request = resultsCall(batch, env);
    if (batch.status !== "completed" || !request) return yield* new CommandFailedError({ message: `Batch ${batch.id} ended as ${batch.status}; it has no results.` });
    const { results: answers, skipped } = parseResults(batch.provider, yield* call(batch.provider, request));
    const titleOf = (customId: string): string => batch.items.find((item) => item.customId === customId)?.title ?? customId;
    yield* Console.log(flags.json
      ? JSON.stringify(answers.map((answer) => ({ ...answer, title: titleOf(answer.customId) })), null, 2)
      : answers.map((answer) => `### ${titleOf(answer.customId)}${answer.ok ? "" : " (failed)"}\n\n${answer.text}`).join("\n\n"));
    if (skipped > 0 || answers.length < batch.items.length) {
      yield* Console.error(`Warning: ${answers.length} of ${batch.items.length} answers could be read (${skipped} result line(s) were not valid JSON); the rest are missing.`);
    }
    return EXIT.OK;
  });

const ACTIONS = ["submit", "status", "results", "list"] as const;

export const batchCommand = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, Settings | TokenEstimator | Process | Http | BatchStore | Workspace> =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, BatchOptions);
    const [action, ref] = positional;
    const env: Env = process.env;
    if (action === "submit") {
      const { record, standardUSD } = yield* submit(options, workspace, env);
      const cost = record.estimatedCostUSD == null ? "cost unknown (no price for the model)" : `about ${formatUSD(record.estimatedCostUSD)} as a batch (${formatUSD(standardUSD ?? 0)} one by one)`;
      yield* Console.log(options.json ? JSON.stringify(record, null, 2) : `Batch ${record.id} sent to ${record.provider}: ${record.items.length} job(s), ${cost}.\nThe answer comes within a day. Check: costs batch status ${record.id}`);
      return EXIT.OK;
    }
    const flags = { json: Boolean(options.json), all: Boolean(options.all), workspace };
    if (action === "status" || action === "list") return yield* list(ref, env, flags);
    if (action === "results") return yield* results(ref, env, flags);
    return yield* new UsageError({ message: `batch needs an action: ${ACTIONS.join(", ")}.` });
  });

export const program = batchCommand;
export const layer = Layer.mergeAll(SettingsLive, TokenEstimatorWithServer, ProcessLive, HttpLive, BatchStoreLive, WorkspaceOnGit);
