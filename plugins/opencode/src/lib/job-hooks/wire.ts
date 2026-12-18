// Prompt pack, second part: the last hook before the prompt goes on the wire
// (it loads after the other packs, so it sees their prompt and attachments).
// Codegraph: the session gets the codegraph tools and the prompt a short map;
// queries are counted and the index is synced after edits. Then the prompt and
// attachments are redacted, trimmed and fitted to the input token budget.

import fs from "node:fs";
import path from "node:path";
import type { Scope } from "effect";
import { codegraphCalls } from "../../core/domain/prompt-helpers.ts";
import type { CodegraphRecord } from "../../core/domain/prompt-pack.ts";
import { displayPath } from "../attachments.ts";
import { getConfig } from "../config.ts";
import { messageOf } from "../errors.ts";
import { findJob } from "../job-control.ts";
import { registerJobHook, type JobContext } from "../job-hooks.ts";
import { isRecord, isStringArray } from "../json.ts";
import { packOf, updatePack } from "../prompt-pack.ts";
import { scanSecrets } from "../secret-scan.ts";
import { jobDataPath } from "../state.ts";
import { registerStepHook, unregisterStepHook, type StepHook } from "../step-hooks.ts";

interface CodegraphState {
  readonly scope: Scope.Closeable;
  record: CodegraphRecord;
}

const codegraphRuns = new WeakMap<JobContext, CodegraphState>();

const attachmentsDir = (ctx: JobContext): string => path.join(path.dirname(jobDataPath(ctx.workspace, ctx.job.id)), `${ctx.job.id}-attachments`);

const layers = async () => {
  const [{ Layer }, { CodegraphLive }, { SettingsLive }] = await Promise.all([
    import("effect"), import("../../core/services/Codegraph.ts"), import("../../core/services/Settings.ts"),
  ]);
  return Layer.mergeAll(CodegraphLive, SettingsLive);
};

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

function watchQueries(): void {
  if (watching++ === 0) registerStepHook(countQueries);
}

function unwatchQueries(): void {
  if (--watching === 0) unregisterStepHook(countQueries.id);
}

async function startCodegraph(ctx: JobContext): Promise<void> {
  const [{ Effect, Exit, Scope }, { prepareCodegraph }] = await Promise.all([import("effect"), import("../../core/codegraph-run.ts")]);
  const scope = await Effect.runPromise(Scope.make());
  const run = await Effect.runPromise(prepareCodegraph({ workspace: ctx.workspace, directory: ctx.directory, prompt: ctx.prompt }).pipe(
    Scope.provide(scope),
    Effect.provide(await layers()),
  )).catch(async (error: unknown) => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  });
  codegraphRuns.set(ctx, { scope, record: run.record });
  if (run.record.mode === "none") return;
  watchQueries();
  ctx.prompt = run.prefix + ctx.prompt;
  updatePack(ctx, { codegraph: run.record });
  ctx.log(`[codegraph] The session queries the codegraph index (${run.record.mode} MCP)${run.record.mapped ? "; a map of the named code goes first" : ""}`);
}

async function finishCodegraph(ctx: JobContext): Promise<void> {
  const state = codegraphRuns.get(ctx);
  if (!state) return;
  codegraphRuns.delete(ctx);
  const { Effect, Exit, Scope } = await import("effect");
  await Effect.runPromise(Scope.close(state.scope, Exit.void));
  if (state.record.mode === "none") return;
  unwatchQueries();
  const { syncAfterEdits } = await import("../../core/codegraph-run.ts");
  const changed = findJob(ctx.workspace, ctx.job.id)?.filesChanged;
  const files = isRecord(changed) && isStringArray(changed["files"]) ? changed["files"].length : 0;
  const synced = await Effect.runPromise(syncAfterEdits(ctx.workspace, ctx.directory, files).pipe(Effect.provide(await layers())));
  if (synced) ctx.log("[codegraph] Index synced with the run's edits");
  updatePack(ctx, { codegraph: { ...state.record, synced } });
}

/** Whether the prompt needs shaping: attachments, a prompt setting, or secrets to redact. */
function needsShaping(ctx: JobContext, redact: boolean): boolean {
  const { maxChars, maxFiles, maxFileBytes, inputTokenBudget } = getConfig(ctx.workspace).prompt;
  return ctx.files.length > 0 || [maxChars, maxFiles, maxFileBytes, inputTokenBudget].some((value) => (value ?? 0) > 0) ||
    (redact && scanSecrets(ctx.prompt).length > 0);
}

async function shape(ctx: JobContext): Promise<void> {
  const redact = !ctx.options.flags?.["allow-secrets"];
  if (!needsShaping(ctx, redact)) return;
  const config = getConfig(ctx.workspace);
  const [{ Effect }, { shapePrompt, summarizerOn, NoSummarizer }] = await Promise.all([import("effect"), import("../../core/prompt-shape.ts")]);
  const cheapModel = config.routing.cheapModel ?? null;
  const summarizer = config.prompt.inputTokenBudget && cheapModel ? summarizerOn(ctx.client, cheapModel) : NoSummarizer;
  const shaped = await Effect.runPromise(shapePrompt({
    prompt: ctx.prompt, files: ctx.files, settings: config.prompt, redact, copyDir: attachmentsDir(ctx), display: (file) => displayPath(ctx.workspace, file),
  }).pipe(Effect.provide(summarizer)));
  ctx.prompt = shaped.prompt;
  ctx.files.splice(0, ctx.files.length, ...shaped.files);
  updatePack(ctx, shaped.record);
  const { redacted, trimmedChars, summarized, droppedFiles } = shaped.record;
  const notes = [
    redacted ? `${redacted} secret(s) redacted` : "", trimmedChars ? `${trimmedChars} characters trimmed` : "",
    summarized ? `${summarized} piece(s) summarized` : "", droppedFiles?.length ? `${droppedFiles.length} attachment(s) left out` : "",
  ].filter(Boolean);
  if (notes.length > 0) ctx.log(`[prompt] ${notes.join(", ")}; about ${shaped.record.inputTokens ?? 0} input tokens`);
}

registerJobHook({
  id: "wire",
  async onBeforePrompt(ctx) {
    if (getConfig(ctx.workspace).codegraph.enabled) await startCodegraph(ctx).catch((error: unknown) => ctx.log(`[codegraph] Not used: ${messageOf(error)}`));
    await shape(ctx);
  },
  async onAfterRun(ctx) {
    await finishCodegraph(ctx).catch((error: unknown) => ctx.log(`[codegraph] ${messageOf(error)}`));
    if (packOf(ctx.job).inputTokens !== undefined) fs.rmSync(attachmentsDir(ctx), { recursive: true, force: true });
  },
});
