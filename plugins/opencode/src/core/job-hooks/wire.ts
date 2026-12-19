// Prompt pack, second part: the last hook before the prompt goes on the wire
// (the registration is in src/lib/job-hooks/wire.ts). Codegraph: the session
// gets the codegraph tools and the prompt a short map; queries are counted and
// the index is synced after edits. Then the prompt and attachments are
// redacted, trimmed and fitted to the input token budget.

import fs from "node:fs";
import path from "node:path";
import { Effect, Exit, Layer, Scope } from "effect";
import { displayPath } from "../../lib/attachments.ts";
import { getConfig } from "../../lib/config.ts";
import { findJob } from "../../lib/job-control.ts";
import { isRecord, isStringArray } from "../../lib/json.ts";
import { packOf, updatePack } from "../../lib/prompt-pack.ts";
import { scanSecrets } from "../../lib/secret-scan.ts";
import { jobDataPath } from "../../lib/state.ts";
import { registerStepHook, unregisterStepHook, type StepHook } from "../../lib/step-hooks.ts";
import { prepareCodegraph, syncAfterEdits } from "../codegraph-run.ts";
import { codegraphCalls } from "../domain/prompt-helpers.ts";
import type { CodegraphRecord } from "../domain/prompt-pack.ts";
import type { JobContext } from "../domain/hooks.ts";
import { messageOf } from "../errors.ts";
import { NoSummarizer, shapePrompt, summarizerOn } from "../prompt-shape.ts";
import { CodegraphLive } from "../services/Codegraph.ts";
import { SettingsLive } from "../services/Settings.ts";

interface CodegraphState {
  /** Keeps the codegraph tools served until the run ends. */
  readonly scope: Scope.Closeable;
  record: CodegraphRecord;
}

const codegraphRuns = new WeakMap<JobContext, CodegraphState>();

const codegraphLayer = Layer.mergeAll(CodegraphLive, SettingsLive);

const attachmentsDir = (ctx: JobContext): string => path.join(path.dirname(jobDataPath(ctx.workspace, ctx.job.id)), `${ctx.job.id}-attachments`);

const countQueries: StepHook = {
  id: "codegraph-queries",
  events: ["ToolCalled"],
  onStep(event, ctx) {
    const state = codegraphRuns.get(ctx);
    if (!state || event._tag !== "ToolCalled" || !event.tool) return;
    const calls = codegraphCalls(event.tool, event.input);
    if (calls === 0) return;
    state.record = { ...state.record, queries: state.record.queries + calls };
    updatePack(ctx, { codegraph: state.record });
  },
};

// Subscribed only while a run uses codegraph: without a step hook the runner follows no events.
let watching = 0;

const watchQueries = (): void => {
  if (watching++ === 0) registerStepHook(countQueries);
};

const unwatchQueries = (): void => {
  if (--watching === 0) unregisterStepHook(countQueries.id);
};

const startCodegraph = (ctx: JobContext) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const run = yield* prepareCodegraph({ workspace: ctx.workspace, directory: ctx.directory, prompt: ctx.prompt }).pipe(
      Scope.provide(scope),
      Effect.provide(codegraphLayer),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
    codegraphRuns.set(ctx, { scope, record: run.record });
    if (run.record.mode === "none") return;
    watchQueries();
    ctx.prompt = run.prefix + ctx.prompt;
    updatePack(ctx, { codegraph: run.record });
    ctx.log(`[codegraph] The session queries the codegraph index (${run.record.mode} MCP)${run.record.mapped ? "; a map of the named code goes first" : ""}`);
  });

const finishCodegraph = (ctx: JobContext) =>
  Effect.gen(function* () {
    const state = codegraphRuns.get(ctx);
    if (!state) return;
    codegraphRuns.delete(ctx);
    yield* Scope.close(state.scope, Exit.void);
    if (state.record.mode === "none") return;
    unwatchQueries();
    const changed = findJob(ctx.workspace, ctx.job.id)?.filesChanged;
    const files = isRecord(changed) && isStringArray(changed["files"]) ? changed["files"].length : 0;
    const synced = yield* syncAfterEdits(ctx.workspace, ctx.directory, files).pipe(Effect.provide(codegraphLayer));
    if (synced) ctx.log("[codegraph] Index synced with the run's edits");
    updatePack(ctx, { codegraph: { ...state.record, synced } });
  });

/** Whether the prompt needs shaping: attachments, a prompt setting, or secrets to redact. */
function needsShaping(ctx: JobContext, redact: boolean): boolean {
  const { maxChars, maxFiles, maxFileBytes, inputTokenBudget } = getConfig(ctx.workspace).prompt;
  return ctx.files.length > 0 || [maxChars, maxFiles, maxFileBytes, inputTokenBudget].some((value) => (value ?? 0) > 0) ||
    (redact && scanSecrets(ctx.prompt).length > 0);
}

const shape = (ctx: JobContext) =>
  Effect.gen(function* () {
    const redact = !ctx.options.flags?.["allow-secrets"];
    if (!needsShaping(ctx, redact)) return;
    const config = getConfig(ctx.workspace);
    const cheapModel = config.routing.cheapModel ?? null;
    const summarizer = config.prompt.inputTokenBudget && cheapModel ? summarizerOn(ctx.client, cheapModel) : NoSummarizer;
    const shaped = yield* shapePrompt({
      prompt: ctx.prompt, files: ctx.files, settings: config.prompt, redact, copyDir: attachmentsDir(ctx), display: (file) => displayPath(ctx.workspace, file),
    }).pipe(Effect.provide(summarizer));
    ctx.prompt = shaped.prompt;
    ctx.files.splice(0, ctx.files.length, ...shaped.files);
    updatePack(ctx, shaped.record);
    const { redacted, trimmedChars, summarized, droppedFiles } = shaped.record;
    const notes = [
      redacted ? `${redacted} secret(s) redacted` : "", trimmedChars ? `${trimmedChars} characters trimmed` : "",
      summarized ? `${summarized} piece(s) summarized` : "", droppedFiles?.length ? `${droppedFiles.length} attachment(s) left out` : "",
    ].filter(Boolean);
    if (notes.length > 0) ctx.log(`[prompt] ${notes.join(", ")}; about ${shaped.record.inputTokens ?? 0} input tokens`);
  });

/** Before the prompt goes out: codegraph tools and map, then redaction, trimming and the token budget. */
export const shapeRun = (ctx: JobContext) =>
  Effect.gen(function* () {
    if (getConfig(ctx.workspace).codegraph.enabled) {
      yield* startCodegraph(ctx).pipe(Effect.catchDefect((defect) => Effect.sync(() => ctx.log(`[codegraph] Not used: ${messageOf(defect)}`))));
    }
    yield* shape(ctx);
  });

/** After the run: stop serving the codegraph tools, sync the index, and remove the attachment copies. */
export const finishWire = (ctx: JobContext) =>
  Effect.gen(function* () {
    yield* finishCodegraph(ctx).pipe(Effect.catchDefect((defect) => Effect.sync(() => ctx.log(`[codegraph] ${messageOf(defect)}`))));
    if (packOf(ctx.job).inputTokens !== undefined) fs.rmSync(attachmentsDir(ctx), { recursive: true, force: true });
  });

